// Server half: serves host stats and the shared settings over plugin RPC.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir, hostname } from "node:os"
import { dirname, join } from "node:path"
import { OPTIONS, parseSettings, validSettings } from "./settings.js"
import { createSampler, disks } from "./stats.js"

const file = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode", "utilization.json")
// Read on every use: each project location has its own plugin instance.
const readSettings = async () => parseSettings(await readFile(file(), "utf8").catch(() => ""))

async function writeSettings(change) {
  const next = { ...(await readSettings()), ...change }
  await mkdir(dirname(file()), { recursive: true })
  await writeFile(`${file()}.${process.pid}.tmp`, JSON.stringify(next), { mode: 0o600 })
  await rename(`${file()}.${process.pid}.tmp`, file())
  return next
}

const object = { type: "object" }
const method = { input: object, output: object }

export default {
  id: "utilization",
  async setup(ctx) {
    const sample = createSampler()
    await ctx.rpc.register(
      { id: "utilization", methods: { stats: method, configure: method }, events: {} },
      {
        stats: async () => ({ host: hostname(), ...(await sample()), disks: await disks(), settings: await readSettings() }),
        configure: async (input) => {
          if (!validSettings(input)) return { ok: false, options: OPTIONS }
          return { ok: true, settings: await writeSettings(input) }
        },
      },
    )
  },
}
