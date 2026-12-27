// Host counters from Linux /proc and /sys. `root` exists so tests can use a fixture tree.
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

// Physical and virtual hardware disks: they have a `device` link; loop, ram, dm and md do not.
// ponytail: usage covers filesystems mounted straight from a disk or its partitions; LVM, LUKS,
// md and ZFS members report no usage. Follow /sys/block/*/holders if that is ever needed.
export async function disks(root = "") {
  const mounted = await filesystems(root)
  const names = await readdir(`${root}/sys/block`).catch(() => [])
  const list = await Promise.all(
    names.sort().map(async (name) => {
      const dir = `${root}/sys/block/${name}`
      const entries = await readdir(dir).catch(() => [])
      // SCSI type 5 is an optical drive.
      if (!entries.includes("device") || (await text(`${dir}/device/type`)) === "5") return null
      const size = Number(await text(`${dir}/size`)) * 512
      if (!size) return null
      const parts = [name, ...entries.filter((e) => e.startsWith(name))].map((p) => mounted.get(p)).filter(Boolean)
      const sum = (key) => (parts.length ? parts.reduce((a, p) => a + p[key], 0) : null)
      return { name, model: await text(`${dir}/device/model`), size, used: sum("used"), free: sum("free") }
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
