// Host counters from Linux /proc and /sys. `root` exists so tests can use a fixture tree.
import { execFile } from "node:child_process"
import { readdir, readFile, realpath, stat, statfs } from "node:fs/promises"
import { loadavg, uptime } from "node:os"

const text = (path) => readFile(path, "utf8").then((s) => s.trim(), () => "")

async function cpuTimes(root) {
  // user nice system idle iowait irq softirq steal; guest time is already in user.
  const t = (await text(`${root}/proc/stat`)).split("\n")[0].trim().split(/\s+/).slice(1, 9).map(Number)
  return { total: t.reduce((a, b) => a + b, 0), idle: (t[3] || 0) + (t[4] || 0) }
}

async function memory(root) {
  const info = await text(`${root}/proc/meminfo`)
  const kib = (key) => Number(info.match(new RegExp(`^${key}:\\s+(\\d+)`, "m"))?.[1] ?? 0) * 1024
  return { total: kib("MemTotal"), used: kib("MemTotal") - kib("MemAvailable") }
}

async function network(root) {
  const all = (await text(`${root}/proc/net/dev`)).split("\n").slice(2).filter(Boolean)
    .map((line) => {
      const [name, rest] = line.split(":")
      const f = rest.trim().split(/\s+/).map(Number)
      return { name: name.trim(), rx: f[0], tx: f[8] }
    })
    .filter((i) => !/^(lo$|veth)/.test(i.name))
  // Hardware interfaces only, so bridges, bonds, VLANs and tunnels do not count traffic twice.
  // Containers have none: count what is there.
  const hardware = await Promise.all(all.map((i) => stat(`${root}/sys/class/net/${i.name}/device`).then(() => true, () => false)))
  const used = hardware.includes(true) ? all.filter((_, n) => hardware[n]) : all
  return { rx: used.reduce((a, i) => a + i.rx, 0), tx: used.reduce((a, i) => a + i.tx, 0) }
}

// /proc/mounts escapes spaces and friends as octal.
const unescape = (s) => s.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)))

// Device name (sda2) to the usage of its filesystem, each device counted once.
async function filesystems(root) {
  const out = new Map()
  for (const line of (await text(`${root}/proc/mounts`)).split("\n")) {
    const [device, mount] = line.split(" ")
    if (!device?.startsWith("/dev/")) continue
    const name = (await realpath(root + device).catch(() => device)).split("/").pop()
    if (out.has(name)) continue
    const s = await statfs(root + unescape(mount)).catch(() => null)
    if (s) out.set(name, { used: (s.blocks - s.bfree) * s.bsize, free: s.bavail * s.bsize })
  }
  return out
}

// ZFS pool name to usage. Needs /dev/zfs, which sandboxed services often hide.
const zpools = async () => {
  // Without the device `zpool` hangs instead of failing.
  if (!(await stat("/dev/zfs").catch(() => null))) return new Map()
  return new Promise((resolve) => {
    execFile("zpool", ["list", "-Hp", "-o", "name,alloc,free"], { timeout: 3000 }, (error, out) => {
      const rows = error ? [] : out.trim().split("\n").map((line) => line.split("\t"))
      resolve(new Map(rows.map(([name, used, free]) => [name, { used: Number(used), free: Number(free) }])))
    })
  })
}

// What udev recorded about a block device: filesystem type, label, block and filesystem size.
async function probe(root, dir) {
  const data = await text(`${root}/run/udev/data/b${await text(`${dir}/dev`)}`)
  return Object.fromEntries([...data.matchAll(/^E:ID_FS_(\w+)=(.*)$/gm)].map((m) => [m[1], m[2]]))
}

// An ext4 filesystem mounted where we cannot reach it still lists free blocks per group.
// Filesystem overhead counts as used, so this reads slightly higher than df.
async function ext4Usage(root, name, fs) {
  const groups = [...(await text(`${root}/proc/fs/ext4/${name}/mb_groups`)).matchAll(/^#\d+\s*:\s*(\d+)/gm)]
  const free = groups.reduce((a, g) => a + Number(g[1]), 0) * Number(fs.BLOCKSIZE)
  return groups.length && Number(fs.SIZE) ? { used: Math.max(0, Number(fs.SIZE) - free), free } : null
}

// Source device or ZFS pool to its shortest mount path. PID 1 also lists mounts hidden from a
// sandboxed server.
async function mountPaths(root) {
  const table = (await text(`${root}/proc/1/mounts`)) || (await text(`${root}/proc/mounts`))
  const out = new Map()
  for (const line of table.split("\n")) {
    const [source, mount, type] = line.split(" ")
    let key
    if (type === "zfs") key = source.split("/")[0]
    else if (source?.startsWith("/dev/")) key = (await realpath(root + source).catch(() => source)).split("/").pop()
    else continue
    const path = unescape(mount)
    if (!out.has(key) || path.length < out.get(key).length) out.set(key, path)
  }
  return out
}

// Physical and virtual hardware disks: they have a `device` link; loop, ram, dm and md do not.
// ponytail: LVM, LUKS and md members report no usage. Follow /sys/block/*/holders if needed.
export async function disks(root = "", pools = zpools) {
  const mounted = await filesystems(root)
  const zfs = await pools()
  const paths = await mountPaths(root)
  const names = await readdir(`${root}/sys/block`).catch(() => [])
  const list = await Promise.all(
    names.sort().map(async (name) => {
      const dir = `${root}/sys/block/${name}`
      const entries = await readdir(dir).catch(() => [])
      // SCSI type 5 is an optical drive.
      if (!entries.includes("device") || (await text(`${dir}/device/type`)) === "5") return null
      const size = Number(await text(`${dir}/size`)) * 512
      if (!size) return null
      const usage = new Map()
      const notes = new Set()
      const mounts = new Set()
      for (const part of [name, ...entries.filter((e) => e.startsWith(name))]) {
        const fs = await probe(root, part === name ? dir : `${dir}/${part}`)
        const pool = fs.TYPE === "zfs_member" ? fs.LABEL : undefined
        const found = mounted.get(part) ?? (pool ? zfs.get(pool) : fs.TYPE === "ext4" ? await ext4Usage(root, part, fs) : null)
        if (pool) notes.add(`ZFS pool ${pool}`)
        const path = paths.get(pool ?? part)
        if (path) mounts.add(path)
        if (found) usage.set(pool ?? part, found)
        else if (pool) notes.add("usage needs access to /dev/zfs")
        else if (fs.TYPE) notes.add(`${fs.TYPE}: usage not visible to the server`)
      }
      const sum = (key) => (usage.size ? [...usage.values()].reduce((a, p) => a + p[key], 0) : null)
      const note = [...notes].join(", ") || (usage.size ? "" : "no filesystem found")
      // One path: the fewest levels below /, then the shortest.
      const depth = (p) => p.split("/").filter(Boolean).length
      const mount = [...mounts].sort((a, b) => depth(a) - depth(b) || a.length - b.length || a.localeCompare(b))[0] ?? ""
      return { name, mount, model: await text(`${dir}/device/model`), size, used: sum("used"), free: sum("free"), note }
    }),
  )
  return list.filter(Boolean)
}

// Rates need two readings, so each sampler keeps its previous one.
export function createSampler(root = "", now = Date.now) {
  let last
  let previous
  return async () => {
    // Several clients may poll at once; rates over a few milliseconds are noise.
    if (last && now() - last.time < 1000) return previous
    const [cpu, mem, net] = await Promise.all([cpuTimes(root), memory(root), network(root)])
    const time = now()
    const total = last ? cpu.total - last.cpu.total : 0
    const seconds = last ? (time - last.time) / 1000 : 0
    // null until there are two readings.
    const rate = (key) => (seconds > 0 ? Math.max(0, (net[key] - last.net[key]) / seconds) : null)
    const sample = {
      // iowait can go backwards, hence the clamp.
      cpu: total > 0 ? Math.min(100, Math.max(0, 100 * (1 - (cpu.idle - last.cpu.idle) / total))) : null,
      memory: mem,
      rx: rate("rx"),
      tx: rate("tx"),
      load: loadavg(),
      uptime: uptime(),
    }
    last = { cpu, net, time }
    return (previous = sample)
  }
}
