// Host counters from Linux /proc and /sys. `root` exists so tests can use a fixture tree.
import { readFile, stat } from "node:fs/promises"
import { loadavg, uptime } from "node:os"
export { disks } from "./storage.js"

const text = (path) => readFile(path, "utf8").then((s) => s.trim(), () => "")

async function cpuTimes(root) {
  // user nice system idle iowait irq softirq steal; guest time is already in user.
  const t = (await text(`${root}/proc/stat`)).split("\n")[0].trim().split(/\s+/).slice(1, 9).map(Number)
  return { total: t.reduce((a, b) => a + b, 0), idle: (t[3] || 0) + (t[4] || 0) }
}

async function memory(root) {
  const info = await text(`${root}/proc/meminfo`)
  const kib = (key) => Number(info.match(new RegExp(`^${key}:\\s+(\\d+)`, "m"))?.[1] ?? 0) * 1024
  // MemAvailable leaves out the ZFS ARC, which shrinks under pressure down to c_min.
  // ponytail: counts all of it above c_min, though eviction can lag or skip pinned buffers.
  const arc = await text(`${root}/proc/spl/kstat/zfs/arcstats`)
  const arcstat = (key) => Number(arc.match(new RegExp(`^${key}\\s+\\d+\\s+(\\d+)`, "m"))?.[1] ?? 0)
  const reclaimable = Math.max(0, arcstat("size") - arcstat("c_min"))
  return { total: kib("MemTotal"), used: Math.max(0, kib("MemTotal") - kib("MemAvailable") - reclaimable) }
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
