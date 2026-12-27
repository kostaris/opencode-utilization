const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

const RPC = "utilization"
const HISTORY = 90

const bytes = (n) => {
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"]
  let i = 0
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return `${n.toFixed(i && n < 100 ? 1 : 0)} ${units[i]}`
}
const percent = (n) => `${n.toFixed(n < 10 ? 1 : 0)}%`
const duration = (s) => `${Math.floor(s / 86400)}d ${Math.floor(s / 3600) % 24}h ${Math.floor(s / 60) % 60}m`
// Like df: space reserved for root counts as neither used nor free.
const diskPercent = (used, free) => (used + free ? (100 * used) / (used + free) : 0)

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Toast = ctx.GetService("Toast")
  const App = ctx.GetService("App")
  const changed = ctx.CreateSignal()

  let data = null
  let error = ""
  let saves = 0
  let visible = true
  const history = { cpu: [], memory: [], rx: [], tx: [] }

  async function call(method, input) {
    try {
      const directory = App.Route().directory
      const res = await Server.RpcAsync(RPC, method, input, directory ? { directory } : undefined)
      if (res.ok) return res.json.output
      error = `Utilization: ${res.status} ${res.error || ""}`
    } catch (e) {
      error = `Utilization: ${e}`
    }
    return null
  }

  const memoryPercent = () => (data.memory.total ? (100 * data.memory.used) / data.memory.total : 0)

  async function refresh() {
    const before = saves
    const next = await call("stats", {})
    if (next) {
      // A setting saved while this request ran is newer than what it carries.
      data = before === saves || !data ? next : { ...next, settings: data.settings }
      error = ""
      const values = { cpu: data.cpu, memory: memoryPercent(), rx: data.rx, tx: data.tx }
      for (const key in history) if (values[key] !== null) history[key] = history[key].concat(values[key]).slice(-HISTORY)
    }
    changed.Fire()
  }

  async function configure(change) {
    const out = await call("configure", change)
    if (!out || !out.ok) return Toast.Error("Utilization: could not save the setting")
    saves++
    if (data) data = { ...data, settings: out.settings }
    changed.Fire()
  }

  const tone = (value) => (value >= data.settings.critical ? "danger" : value >= data.settings.warn ? "warning" : "success")
  const color = (value) => (value >= data.settings.warn ? `status-${tone(value)}` : "text-weak")
  const hint = (text) => ui.text(text, { size: 12, color: "text-weak" })

  // The fullest disk, so that an empty one cannot hide it.
  const fullest = () => {
    const known = data.disks.filter((d) => d.used !== null)
    return known.length ? Math.max(...known.map((d) => diskPercent(d.used, d.free))) : null
  }
  // Text marker, so that a warning does not rest on color alone.
  const mark = (value) => (value >= data.settings.critical ? " !!" : value >= data.settings.warn ? " !" : "")
  const shown = (value) => (value === null ? "…" : percent(value))
  const speed = (value) => (value === null ? "…" : `${bytes(value)}/s`)

  let expanded = false
  const expand = (value = !expanded) => {
    expanded = value
    changed.Fire()
  }

  function footer() {
    if (data && !data.settings.footer) return null
    const spoken = []
    const say = (words, props) => {
      spoken.push(words)
      return ui.text(words, { size: 12, ...props })
    }
    // Each cell keeps its icon, value and meter together and shares its line evenly.
    const group = (icon, children) => ui.row({ grow: 1, minW: 0, gap: 4, align: "center" }, [ui.icon(icon, { size: 14, color: "icon-weak" }), ...children])
    const item = (icon, name, value) => {
      spoken.push(`${name} ${shown(value)}${mark(value)}`)
      return group(icon, [
        ui.text(`${shown(value)}${mark(value)}`, { size: 12, color: color(value) }),
        value === null ? null : ui.progressBar({ grow: 1, minW: 0, height: 4, value, max: 100, tone: tone(value), label: name }),
      ].filter(Boolean))
    }
    const s = data && data.settings
    const disk = data && fullest()
    // Two fixed lines, so nothing reflows with the sidebar's width.
    const line = (cells) => (cells.some(Boolean) ? ui.row({ w: "full", minW: 0, gap: 10, align: "center" }, cells.filter(Boolean)) : null)
    const lines = !data
      ? [hint(error || "Utilization…")]
      : [
          line([
            s.cpu ? item("util-cpu", "CPU", data.cpu) : null,
            s.memory ? item("util-memory", "Memory", memoryPercent()) : null,
            s.disk && disk !== null ? item("util-disk", "Disk", disk) : null,
          ]),
          line([s.network ? group("util-network", [say(`↓ ${speed(data.rx)}  ↑ ${speed(data.tx)}`, { color: "text-weak", truncate: true, minW: 0 })]) : null]),
          error ? ui.text("stale", { size: 12, color: "status-warning", help: error }) : null,
        ].filter(Boolean)
    return ui.col(
      { key: "utilization", w: "full", minW: 0, px: 8, py: 6, gap: 4, radius: 6, hover: "surface-hover", press: "surface-press", focusable: true, role: "button", cursor: "pointer", label: ["Utilization", ...spoken, expanded ? "hide details" : "show details"].join(", "), onPress: () => expand() },
      lines.length ? lines : [hint("Utilization")],
    )
  }

  const section = (title, value, extra) => ui.col({ w: "full", gap: 4 }, [
    ui.row({ w: "full", gap: 8 }, [ui.text(title, { grow: 1, size: 13, weight: "semibold" }), hint(value)]),
    ...extra,
  ])
  const spark = (values, range) => ui.chart({ w: "full", height: 30, kind: "sparkline", series: [{ values }], ...(range ? { range } : {}) })

  function diskRow(d) {
    const value = d.used === null ? null : diskPercent(d.used, d.free)
    return ui.col({ key: d.name, w: "full", gap: 4 }, [
      ui.row({ w: "full", minW: 0, gap: 8 }, [
        ui.text(`${d.name} ${d.model}`, { grow: 1, minW: 0, size: 12, truncate: true, help: d.model }),
        hint(bytes(d.size)),
      ]),
      value === null ? null : hint(`${percent(value)}${mark(value)}: ${bytes(d.used)} of ${bytes(d.used + d.free)}`),
      d.note ? hint(d.note) : null,
      value === null ? null : ui.progressBar({ w: "full", value, max: 100, tone: tone(value), label: `${d.name} ${percent(value)} used` }),
    ].filter(Boolean))
  }

  function details() {
    if (!data) return ui.col({ w: "full", pad: 12 }, [hint(error || "Waiting for the server…")])
    const s = data.settings
    return ui.col({ w: "full", pad: 16, gap: 12, maxH: 560, scrollY: true }, [
      hint(`${data.host} · up ${duration(data.uptime)} · load ${data.load.map((n) => n.toFixed(2)).join(" ")}`),
      s.cpu ? section("CPU", shown(data.cpu), [spark(history.cpu, [0, 100])]) : null,
      s.memory ? section("Memory", `${bytes(data.memory.used)} of ${bytes(data.memory.total)}`, [spark(history.memory, [0, 100])]) : null,
      s.network ? section("Download", speed(data.rx), [spark(history.rx)]) : null,
      s.network ? section("Upload", speed(data.tx), [spark(history.tx)]) : null,
      s.disk ? section("Disks", `${data.disks.length}`, data.disks.map(diskRow)) : null,
    ].filter(Boolean))
  }

  const row = (id, title, control, description) => ui.settingsRow({ id, title, ...(description ? { description } : {}) }, control)
  const toggle = (key, title) => row(key, title, ui.switch({ key, label: title, checked: data.settings[key], onChange: (e) => configure({ [key]: e.checked }) }))
  const choice = (key, title, values, suffix) => row(key, title, ui.select({
    key,
    label: title,
    value: String(data.settings[key]),
    options: values.map((v) => ({ value: String(v), label: `${v}${suffix}` })),
    onChange: (e) => configure({ [key]: Number(e.value) }),
  }))

  function settings() {
    if (!data) return ui.col({ w: "full" }, [hint(error || "Waiting for the server…")])
    return ui.col({ w: "full", gap: 20 }, [
      ui.settingsList({ title: "Sidebar" }, [
        toggle("footer", "Show in sidebar"),
        toggle("cpu", "CPU"),
        toggle("memory", "Memory"),
        toggle("disk", "Disks"),
        toggle("network", "Network"),
      ]),
      ui.settingsList({ title: "Sampling and colors" }, [
        choice("interval", "Refresh every", [2, 5, 10, 30], " s"),
        choice("warn", "Warning from", [50, 60, 70], "%"),
        choice("critical", "Critical from", [80, 90, 95], "%"),
      ]),
    ])
  }

  // A floating card at the side: the app stays usable while it shows.
  function card() {
    if (!expanded) return null
    return ui.col({ w: 320, radius: 10, border: "border-base", fill: "surface-1", pin: { right: 12, bottom: 12 } }, [
      ui.row({ w: "full", px: 16, pt: 12, align: "center" }, [
        ui.text("Utilization", { grow: 1, weight: "semibold" }),
        ui.button({ key: "close", text: "Close", size: "small", onPress: () => expand(false) }),
      ]),
      details(),
    ])
  }

  ctx.AddSlot({ id: "footer", at: "sidebar.footer", render: footer })
  ctx.AddSlot({ id: "card", at: "window.overlay", render: card })
  ctx.AddSettingsPage({ id: "settings", title: "Utilization", description: "Usage of the machine the OpenCode server runs on", render: settings })
  ctx.AddCommand({ id: "details", title: "Utilization: show details", run: () => expand() })

  App.VisibilityChanged.Connect((state) => {
    visible = state !== false && state !== "hidden"
  })

  task.spawn(async () => {
    while (true) {
      if (visible) await refresh()
      await task.wait(data ? data.settings.interval : 5)
    }
  })
})
