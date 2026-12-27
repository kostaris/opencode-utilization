import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { parseSettings, validSettings } from "../src/settings.js"
import { createSampler, disks } from "../src/stats.js"

async function fixture(t, files) {
  const root = await mkdtemp(join(tmpdir(), "hm-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), content)
  }
  return root
}

test("disks: hardware disks only, usage from directly mounted partitions", async (t) => {
  const root = await fixture(t, {
    "sys/block/sda/size": "2048",
    "sys/block/sda/device/model": "Disk A",
    "sys/block/sda/sda1/size": "1024",
    "sys/block/sdb/size": "4096",
    "sys/block/sdb/device/model": "Unmounted",
    "sys/block/sr0/size": "100",
    "sys/block/sr0/device/type": "5",
    "sys/block/loop0/size": "100",
    "sys/block/dm-0/size": "100",
    "dev/sda1": "",
    mnt: "",
    "proc/mounts": "/dev/sda1 /mnt ext4 rw 0 0\n/dev/sda1 /mnt ext4 rw 0 0\n",
  })
  await mkdir(join(root, "dev/disk"))
  await symlink("../sda1", join(root, "dev/disk/alias"))
  const list = await disks(root)
  assert.deepEqual(list.map((d) => [d.name, d.model, d.size]), [["sda", "Disk A", 1048576], ["sdb", "Unmounted", 2097152]])
  assert.ok(list[0].used >= 0 && list[0].free >= 0)
  assert.equal(list[1].used, null)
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
  const shown = JSON.stringify(specs.map((s) => s.render?.()))
  for (const text of ["CPU 95%", "sdb", "not mounted directly", "Refresh every"]) assert.ok(shown.includes(text), text)
})
