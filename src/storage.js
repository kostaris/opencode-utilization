import { execFile } from "node:child_process"
import { readdir, readFile, stat, statfs } from "node:fs/promises"
import { homedir } from "node:os"
import { promisify } from "node:util"

const text = (path) => readFile(path, "utf8").then((s) => s.trim(), () => "")
const entries = (path) => readdir(path).catch(() => [])
const unescape = (s) => s.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)))
const deviceId = /^\d+:\d+$/
const poolName = /^[A-Za-z][A-Za-z0-9_.:-]*$/

async function mounts(root) {
  const rows = []
  // PID 1 also lists host paths a sandboxed server cannot reach: they name a disk or pool.
  // Usage is only read from a path whose device matches, see filesystem().
  const tables = await Promise.all(["self", "1"].map((pid) => text(`${root}/proc/${pid}/mountinfo`)))
  for (const line of tables.join("\n").split("\n")) {
    const [left, right] = line.split(" - ")
    const [, , id, , mount] = left.split(" ")
    const [type, source] = right?.split(" ") ?? []
    if (deviceId.test(id) && mount?.startsWith("/") && source) rows.push({ id, mount: unescape(mount), type, source: unescape(source) })
  }
  return rows
}

async function inventory(root) {
  const groups = []
  for (const name of (await entries(`${root}/sys/block`)).sort()) {
    const dir = `${root}/sys/block/${name}`
    const children = await entries(dir)
    if (await text(`${dir}/device/type`) === "5") continue
    // Logical devices with backing storage (dm, md, etc.) own their mounted usage.
    if (!children.includes("device") && !(await entries(`${dir}/slaves`)).length) continue
    const size = Number(await text(`${dir}/size`)) * 512
    if (!size) continue
    const parts = []
    for (const path of [dir, ...children.map((child) => `${dir}/${child}`)]) {
      if (path !== dir && !(await text(`${path}/partition`))) continue
      const id = await text(`${path}/dev`)
      if (deviceId.test(id)) parts.push({ id, path, name: path.split("/").pop() })
    }
    groups.push({ name, size, parts })
  }
  return groups
}

async function filesystem(mounts, root) {
  for (const { id, mount } of mounts) {
    // An overmount can hide a mountinfo entry; never charge its capacity to the covered device.
    if (!root) {
      const target = await stat(mount, { bigint: true }).catch(() => null)
      if (!target) continue
      const d = target.dev
      const major = ((d >> 8n) & 0xfffn) | ((d >> 32n) & ~0xfffn)
      const minor = (d & 0xffn) | ((d >> 12n) & ~0xffn)
      if (`${major}:${minor}` !== id) continue
    }
    const s = await statfs(root + mount).catch(() => null)
    if (s?.blocks > 0) return { size: s.blocks * s.bsize, used: (s.blocks - s.bfree) * s.bsize, free: s.bavail * s.bsize }
  }
  return null
}

// What is known about a partition without a reachable mount.
async function fallback(root, part) {
  if ((await entries(`${part.path}/holders`)).length) return {}
  const data = await text(`${root}/run/udev/data/b${part.id}`)
  const fs = Object.fromEntries([...data.matchAll(/^E:ID_FS_(\w+)=(.*)$/gm)].map((m) => [m[1], m[2]]))
  if (fs.TYPE === "zfs_member" && fs.LABEL) {
    return { pool: fs.LABEL, raw: Number(await text(`${part.path}/size`)) * 512 }
  }
  if (fs.TYPE === "ext4") {
    const groups = [...(await text(`${root}/proc/fs/ext4/${part.name}/mb_groups`)).matchAll(/^#\d+\s*:\s*(\d+)/gm)]
    const size = Number(fs.SIZE)
    const free = groups.reduce((a, g) => a + Number(g[1]), 0) * Number(fs.BLOCKSIZE)
    if (groups.length && Number(fs.BLOCKSIZE) > 0 && Number.isSafeInteger(size) && size > 0 && free <= size) {
      return { usage: { size, used: size - free, free } }
    }
  }
  return {}
}

async function livePools(root) {
  const device = await stat(`${root}/dev/zfs`).catch(() => null)
  if (!device?.isCharacterDevice()) return ""
  const result = await promisify(execFile)("zpool", ["list", "-Hp", "-o", "name,size,alloc,free"], { timeout: 3000 }).catch(() => null)
  return result?.stdout ?? ""
}

function poolCapacity(output) {
  const pools = new Map()
  for (const line of output.trim().split("\n")) {
    const [name, ...values] = line.split("\t")
    if (!poolName.test(name) || values.length !== 3 || !values.every((v) => /^\d+$/.test(v))) continue
    const [size, used, free] = values.map(Number)
    if ([size, used, free].every(Number.isSafeInteger) && size > 0 && used + free === size) pools.set(name, { size, used, free })
  }
  return pools
}

// The one path to show: the pool's own dataset, then public paths, then ours under home (as ~),
// then other users' homes. Ties: topmost dataset, closest to / or home, shortest.
function mainMount(mounts) {
  const home = homedir()
  const levels = (s) => s.split("/").filter(Boolean).length
  const main = (m) => Number(m.type === "zfs" && !m.source.includes("/"))
  const rank = (p) => (p === home || p.startsWith(`${home}/`) ? 1 : p.startsWith("/home/") ? 2 : 0)
  const best = [...mounts].sort((a, b) => main(b) - main(a) || rank(a.mount) - rank(b.mount) ||
    (a.type === "zfs" ? levels(a.source) - levels(b.source) : 0) ||
    levels(a.mount) - levels(b.mount) || a.mount.length - b.mount.length || a.mount.localeCompare(b.mount))[0]?.mount ?? ""
  return rank(best) === 1 ? `~${best.slice(home.length)}` : best
}

// Pool usage from its mounted datasets: each holds its own data, all share the free space.
// ponytail: misses snapshots and unmounted datasets; `zpool` is used instead when it works.
async function datasetUsage(root, mounts) {
  const datasets = Map.groupBy(mounts, (m) => m.source)
  const found = (await Promise.all([...datasets.values()].map((m) => filesystem(m, root)))).filter(Boolean)
  if (!found.length) return null
  const used = found.reduce((a, f) => a + f.used, 0)
  const free = Math.max(...found.map((f) => f.free))
  return { size: used + free, used, free }
}

// `zpool list` figures from one member partition and a dataset's available space, following
// OpenZFS vdev_metaslab_set_size() and spa_get_slop_space() with default tunables.
export function poolUsage(partition, available) {
  const MiB = 1024 ** 2
  // Aligned to 256 KiB, less the 4 MiB front and 512 KiB back labels.
  const asize = Math.floor(partition / 262144) * 262144 - 4.5 * MiB
  const count = Math.floor(asize / (512 * MiB))
  const target = count < 16 ? 16 : count > 200 ? 200 : 0
  const shift = target ? Math.min(34, Math.max(24, Math.floor(Math.log2(asize / target)) + 1)) : 29
  const size = Math.floor(asize / 2 ** shift) * 2 ** shift
  // ZFS holds back 1/32 of the pool: between 128 MiB and 128 GiB.
  const slop = Math.max(Math.min(size / 32, 128 * 1024 * MiB), Math.min(size / 2, 128 * MiB))
  const used = Math.round(size - slop - available)
  return used >= 0 ? { size, used, free: size - used } : null
}

// One row per pool.
async function zfsRows(root, table, queryPools, members) {
  const poolMounts = table.filter((m) => m.type === "zfs")
  const capacities = poolCapacity(await queryPools(root))
  const kstats = `${root}/proc/spl/kstat/zfs`
  const names = new Set([...capacities.keys(), ...poolMounts.map((m) => m.source.split("/")[0]), ...members.map((m) => m.pool)])
  for (const name of await entries(kstats)) if (await text(`${kstats}/${name}/state`)) names.add(name)
  return Promise.all([...names].filter((n) => poolName.test(n)).sort().map(async (name) => {
    const own = poolMounts.filter((m) => m.source.split("/")[0] === name)
    const devices = members.filter((m) => m.pool === name)
    const raw = devices.reduce((a, m) => a + m.raw, 0)
    let usage = capacities.get(name)
    if (!usage) {
      usage = await datasetUsage(root, own)
      // ponytail: several members could be mirror, stripe or raidz, which sysfs does not say,
      // so those pools keep the mounted-dataset sum.
      if (usage && devices.length === 1) usage = poolUsage(raw, usage.free) ?? usage
    }
    return { kind: "pool", name, mount: mainMount(own), ...(usage ?? { size: raw || null, used: null, free: null }) }
  }))
}

export async function disks(root = "", queryPools = livePools) {
  const [table, groups] = await Promise.all([mounts(root), inventory(root)])
  const byId = Map.groupBy(table.filter((m) => m.type !== "zfs"), (m) => m.id)
  const members = []
  const rows = await Promise.all(groups.map(async ({ name, size, parts }) => {
    const totals = { size: 0, used: 0, free: 0 }
    let pooled = false
    const own = []
    for (const part of parts) {
      const candidates = byId.get(part.id) ?? []
      own.push(...candidates)
      const live = await filesystem(candidates, root)
      const cached = live ? {} : await fallback(root, part)
      const usage = live ?? cached.usage
      if (cached.pool) {
        pooled = true
        members.push(cached)
      }
      if (usage) for (const key of Object.keys(totals)) totals[key] += usage[key]
    }
    // A disk that only belongs to a pool is part of the pool's row.
    if (pooled && !own.length && !totals.size) return null
    return { row: { name, mount: mainMount(own), ...(totals.size ? totals : { size, used: null, free: null }) } }
  }))
  const shown = rows.filter(Boolean)
  const all = [...shown.map((r) => r.row), ...(await zfsRows(root, table, queryPools, members))]
  // By mount point; unmounted last, by name.
  return all.sort((a, b) => Number(!a.mount) - Number(!b.mount) || a.mount.localeCompare(b.mount) || a.name.localeCompare(b.name))
}
