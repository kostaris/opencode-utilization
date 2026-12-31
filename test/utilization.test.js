import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, statfs, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { parseSettings, validSettings } from "../src/settings.js"
import { createSampler, disks } from "../src/stats.js"
import { poolUsage } from "../src/storage.js"

async function fixture(t, files) {
  const root = await mkdtemp(join(tmpdir(), "hm-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), content)
  }
  return root
}

test("storage groups mounted partitions, stacked devices, and pools without /dev", async (t) => {
  const root = await fixture(t, {
    "sys/block/sda/size": "2048",
    "sys/block/sda/device/model": "Disk A",
    "sys/block/sda/sda1/partition": "1",
    "sys/block/sda/sda1/dev": "8:1",
    "sys/block/sda/sda2/partition": "2",
    "sys/block/sda/sda2/dev": "8:2",
    "sys/block/sdb/size": "4096",
    "sys/block/sdb/device/model": "Pool member",
    "sys/block/sdb/sdb1/partition": "1",
    "sys/block/sdb/sdb1/dev": "8:17",
    "sys/block/sdb/sdb1/size": "4000",
    "run/udev/data/b8:17": "E:ID_FS_TYPE=zfs_member\nE:ID_FS_LABEL=tank\n",
    "sys/block/sdc/size": "4096",
    "sys/block/sdc/device/model": "Second member",
    "sys/block/sdc/dev": "8:32",
    "run/udev/data/b8:32": "E:ID_FS_TYPE=zfs_member\nE:ID_FS_LABEL=tank\n",
    "sys/block/dm-0/size": "4096",
    "sys/block/dm-0/dev": "253:0",
    "sys/block/dm-0/slaves/sdd1": "",
    "sys/block/sdd/size": "8192",
    "sys/block/sdd/device/model": "Backer",
    "sys/block/sdd/sdd1/partition": "1",
    "sys/block/sdd/sdd1/dev": "8:49",
    "sys/block/sdd/sdd1/holders/dm-0": "",
    "run/udev/data/b8:2": "E:ID_FS_TYPE=ext4\nE:ID_FS_BLOCKSIZE=4096\nE:ID_FS_SIZE=409600\n",
    "proc/fs/ext4/sda2/mb_groups": "#group: free frags\n#0 : 30 1\n#1 : 10 1\n",
    "proc/spl/kstat/zfs/tank/state": "ONLINE",
    "proc/spl/kstat/zfs/other/state": "DEGRADED",
    "mounted space/file": "",
    "logical/file": "",
    "proc/self/mountinfo": [
      "1 0 8:1 / /mounted\\040space rw - ext4 /dev/root rw",
      "2 0 8:1 /sub /bind rw - ext4 /dev/alias rw",
      "3 0 8:2 / /absent rw - ext4 /dev/whatever rw",
      "4 0 253:0 / /logical rw - xfs /dev/mapper/logical rw",
      "5 0 0:80 / /p rw - zfs tank/child rw",
      "6 0 0:81 / /tank-root rw - zfs tank rw",
      "7 0 0:82 / /child-only rw - zfs other/child rw",
    ].join("\n"),
  })
  const list = await disks(root, async () => "tank\t10\t7\t3\nother\t10\t7\t5\n")
  // Sorted by mount point, unmounted last.
  assert.deepEqual(list.map((d) => d.name), ["sda", "other", "dm-0", "tank", "sdd"])
  const [sda, hidden, dm, tank] = list
  const live = await statfs(join(root, "mounted space"))
  assert.equal(dm.size, live.blocks * live.bsize)
  assert.equal(sda.size, dm.size + 409600)
  assert.equal(sda.mount, "/bind")
  assert.deepEqual([tank.mount, tank.size, tank.used, tank.free], ["/tank-root", 10, 7, 3])
  assert.deepEqual([hidden.mount, hidden.used], ["/child-only", null])
  // Size checked against `zpool list` on a 100 GiB single-disk pool.
  assert.deepEqual(poolUsage(107363696640, 96530333696), { size: 106837311488, used: 6968311808, free: 99868999680 })
  // Without zpool, mounted datasets give the usage.
  await mkdir(join(root, "child-only"))
  const other = (await disks(root, async () => "")).find((d) => d.name === "other")
  assert.equal(other.size, other.used + other.free)
  assert.ok(other.size > 0)
  // Public paths beat ours under home, which beat other users' homes.
  const shown = async (...paths) => {
    await writeFile(join(root, "proc/self/mountinfo"), paths.map((p) => `1 0 0:90 / ${p} rw - zfs p/d rw`).join("\n"))
    return (await disks(root, async () => "")).find((d) => d.name === "p").mount
  }
  const ours = `${homedir()}/Dev`
  assert.equal(await shown("/home/other/Dev", ours, "/srv/a/b/c"), "/srv/a/b/c")
  assert.equal(await shown("/home/other/Dev", `${ours}/deep`, ours), "~/Dev")
  // Host paths hidden from the server still name the disk.
  await mkdir(join(root, "proc/1"), { recursive: true })
  await writeFile(join(root, "proc/1/mountinfo"), "1 0 8:32 / /mnt/Docker rw - ext4 /dev/sdc rw")
  assert.equal((await disks(root, async () => "")).find((d) => d.name === "sdc").mount, "/mnt/Docker")
})

test("sampler: CPU share and network rates between two readings", async (t) => {
  const net = (rx, tx) => `h\nh\n lo: 9 0 0 0 0 0 0 0 9\n eth0: ${rx} 0 0 0 0 0 0 0 ${tx} 0\n`
  const root = await fixture(t, {
    "proc/stat": "cpu  100 0 0 100 0 0 0 0\n",
    "proc/meminfo": "MemTotal: 1000 kB\nMemAvailable: 250 kB\n",
    "proc/net/dev": net(1000, 2000),
  })
  let time = 0
  const sample = createSampler(root, () => time)
  assert.equal((await sample()).cpu, null)
  await writeFile(join(root, "proc/stat"), "cpu  175 0 0 125 0 0 0 0\n")
  await writeFile(join(root, "proc/net/dev"), net(3000, 2000))
  time = 2000
  const next = await sample()
  assert.equal(next.cpu, 75)
  assert.equal(next.rx, 1000)
  assert.equal(next.tx, 0)
  assert.deepEqual(next.memory, { total: 1024000, used: 768000 })
  // ARC above c_min counts as available; never below zero used, nor added when under c_min.
  const used = async (size) => {
    await mkdir(join(root, "proc/spl/kstat/zfs"), { recursive: true })
    await writeFile(join(root, "proc/spl/kstat/zfs/arcstats"), `name type data\nc_min 4 100000\nsize 4 ${size}\n`)
    time += 2000
    return (await sample()).memory.used
  }
  assert.equal(await used(300000), 568000)
  assert.equal(await used(50000), 768000)
  assert.equal(await used(9000000), 0)
})

test("settings: unknown keys and values are rejected", () => {
  assert.ok(validSettings({ cpu: false, interval: 5 }))
  for (const bad of [null, [], { interval: 1 }, { nope: true }, JSON.parse('{"__proto__": 1}')]) assert.ok(!validSettings(bad))
  assert.equal(parseSettings("not json").interval, 2)
  assert.equal(parseSettings('{"interval":10}').interval, 10)
})

test("server: rejects bad input, keeps concurrent saves and good stored keys", async (t) => {
  const root = await fixture(t, { "opencode/utilization.json": '{"cpu":false,"interval":1}' })
  const old = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = root
  t.after(() => (old === undefined ? delete process.env.XDG_CONFIG_HOME : (process.env.XDG_CONFIG_HOME = old)))
  let rpc
  const { default: server } = await import("../src/server.js")
  await server.setup({ rpc: { register: async (_, handlers) => (rpc = handlers) } })
  assert.equal((await rpc.configure({ interval: 1 })).ok, false)
  await Promise.all([rpc.configure({ memory: false }), rpc.configure({ disk: false })])
  const { settings } = await rpc.stats()
  assert.deepEqual([settings.cpu, settings.memory, settings.disk, settings.interval], [false, false, false, 2])
})

test("GUI renders footer, details and settings", async (t) => {
  const { readFile } = await import("node:fs/promises")
  const source = await readFile(new URL("../gui/init.js", import.meta.url), "utf8")
  const ui = new Proxy({}, { get: (_, node) => (...args) => ({ node, args }) })
  const specs = []
  const data = { host: "h", cpu: 95, memory: { total: 10, used: 5 }, rx: 1, tx: 2, load: [0, 0, 0], uptime: 1, settings: parseSettings(""), disks: [{ name: "sda", model: "m", size: 10, used: 5, free: 5 }, { name: "sdb", model: "", size: 10, used: null, free: null }] }
  const services = { App: { Route: () => ({}), VisibilityChanged: { Connect() {} } }, Server: { RpcAsync: async () => ({ ok: true, json: { output: data } }) } }
  const ctx = new Proxy({ GetService: (n) => services[n] ?? {}, CreateSignal: () => ({ Fire() {} }) }, { get: (o, k) => o[k] ?? ((spec) => specs.push(spec)) })
  let loop
  globalThis.task = { spawn: (fn) => (loop = fn), wait: () => new Promise(() => {}) }
  t.after(() => delete globalThis.task)
  const module = {}
  new Function("require", "module", source)((id) => (id === "@opencode/ui" ? ui : { defineWindow: (f) => f }), module)
  module.exports(ctx)
  loop()
  await new Promise(setImmediate)
  // The top-bar pill appears only once the sidebar stops drawing.
  const slot = (id) => specs.find((s) => s.id === id && s.at).render()
  slot("footer")
  assert.equal(slot("pill"), null)
  for (let i = 0; i < 2; i++) {
    loop()
    await new Promise(setImmediate)
  }
  assert.ok(JSON.stringify(slot("pill")).includes("util-cpu"))
  // The side card shows only after the sidebar button is pressed.
  const render = (id) => specs.find((s) => s.id === id && s.at).render()
  assert.equal(render("card"), null)
  render("footer").args[0].onPress()
  const [backdrop, panel] = render("card").args[1]
  backdrop.args[0].onPress()
  assert.equal(render("card"), null)
  render("footer").args[0].onPress()
  panel.args[1][0].args[1][1].args[0].onPress()
  const pinned = render("card")
  assert.equal(pinned.args[0].key, "details-overlay")
  assert.deepEqual(pinned.args[1].map((node) => node.args[0].key), ["details-panel"], "pin removes only the backdrop")
  const shown = JSON.stringify(specs.map((s) => s.render?.()))
  for (const text of ["CPU 95%", "sdb", "sda", "Refresh every"]) assert.ok(shown.includes(text), text)
})
