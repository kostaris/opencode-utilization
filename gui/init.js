const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

const RPC = "utilization"
const HISTORY = 60
const ICON = 14
const INDENT = ICON + 6

const bytes = (n) => {
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"]
  let i = 0
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return `${n.toFixed(i && n < 100 ? 1 : 0)} ${units[i]}`
}
// "512", "5.0K", "12M": short enough for a fixed slot in the sidebar.
const compact = (n) => {
  if (n === null) return "…"
  if (n < 999.5) return `${Math.round(n)}`
  const units = "KMGT"
  let i = -1
  do {
    n /= 1024
    i++
  } while (n >= 999.5 && i < units.length - 1)
  return `${n.toFixed(n < 9.95 ? 1 : 0)}${units[i]}`
}
const percent = (n) => `${n.toFixed(n < 9.95 ? 1 : 0)}%`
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
  let expanded = false
  let sticky = false
  let fromTitlebar = false
  // ponytail: no API reports the tab layout, so "the sidebar stopped drawing us" stands in for it.
  // It lags up to two refreshes after a switch; the "titlebar" setting overrides it.
  let tick = 0
  let sidebarSeen = 0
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
    tick++
    changed.Fire()
  }

  async function configure(change) {
    const out = await call("configure", change)
    if (!out || !out.ok) return Toast.Error("Utilization: could not save the setting")
    saves++
    if (data) data = { ...data, settings: out.settings }
    changed.Fire()
  }

  const expand = (value = !expanded, titlebar = false) => {
    expanded = value
    fromTitlebar = titlebar
    changed.Fire()
  }

  // Muted until a resource runs hot.
  const hot = (value) => value !== null && value >= data.settings.warn
  const tone = (value) => (value >= data.settings.critical ? "danger" : hot(value) ? "warning" : "neutral")
  const color = (value, normal = "text-strong") => (hot(value) ? `status-${tone(value)}` : normal)
  const severity = (value) => hot(value) ? `, ${tone(value) === "danger" ? "critical" : "warning"}` : ""
  const shown = (value) => (value === null ? "…" : percent(value))
  const speed = (value) => (value === null ? "…" : `${bytes(value)}/s`)

  const icon = (name) => ui.icon(name, { size: ICON, color: "icon-weak" })
  const value = (text, props) => ui.text(text, { size: 12, tabular: true, color: "text-strong", noWrap: true, ...props })
  const label = (text, props) => ui.text(text, { size: 12, color: "text-weak", ...props })
  const caption = (text) => ui.text(text, { size: 11, color: "text-weak", wrap: true })
  const meter = (name, v, height) => ui.progressBar({ grow: 1, minW: 0, height, value: v || 0, max: 100, tone: tone(v), label: name })

  // All disks that report usage, added together.
  const combined = () => {
    const known = data.disks.filter((d) => d.used !== null)
    const sum = (key) => known.reduce((a, d) => a + d[key], 0)
    const used = sum("used")
    const free = sum("free")
    return { used, total: used + free, percent: known.length ? diskPercent(used, free) : null }
  }

  // Compact form for the top bar: ( icon % | icon % | icon % ).
  function pill() {
    if (!data || data.settings.titlebar === "never") return null
    if (data.settings.titlebar === "auto" && tick - sidebarSeen < 2) return null
    const s = data.settings
    const disk = combined().percent
    const items = [
      s.cpu ? ["util-cpu", "CPU", data.cpu] : null,
      s.memory ? ["util-memory", "Memory", memoryPercent()] : null,
      s.disk && disk !== null ? ["util-disk", "Disk", disk] : null,
    ].filter(Boolean)
    if (!items.length) return null
    const cells = items.flatMap(([name, , v], i) => [
      i ? label("|", { color: "text-weaker" }) : null,
      ui.row({ gap: 4, align: "center" }, [icon(name), value(shown(v), { color: color(v) })]),
    ]).filter(Boolean)
    const spoken = items.map(([, title, v]) => `${title} ${shown(v)}${severity(v)}`)
    return ui.row(
      { key: "utilization-pill", h: 26, px: 10, gap: 6, align: "center", radius: 13, border: "border-base", hover: "surface-hover", press: "surface-press", focusable: true, role: "button", cursor: "pointer", label: ["Utilization", ...spoken, expanded ? "hide details" : "show details"].join(", "), onPress: () => expand(!expanded, true) },
      cells,
    )
  }

  function footer() {
    sidebarSeen = tick
    if (data && !data.settings.footer) return null
    const spoken = []
    // Icon, meter and value stay together; the fixed value slot keeps digits from moving the meter.
    const item = (name, title, v) => {
      spoken.push(`${title} ${shown(v)}${severity(v)}`)
      // If an icon-sized meter cannot fit, wrap it onto a clipped second line.
      return ui.row({ grow: 1, minW: ICON + 34 + 4, h: ICON, gap: 4, wrap: true, clip: true, align: "center" }, [
        icon(name),
        value(shown(v), { w: 34, color: color(v) }),
        ui.row({ grow: 1, minW: ICON, h: ICON, align: "center" }, [meter(title, v, 6)]),
      ])
    }
    const network = () => {
      spoken.push(`download ${speed(data.rx)}, upload ${speed(data.tx)}`)
      return ui.row({ grow: 1, minW: 120, maxW: 160, gap: 4, align: "center" }, [
        icon("util-down"),
        value(compact(data.rx), { w: 40 }),
        icon("util-up"),
        value(compact(data.tx), { w: 40 }),
      ])
    }
    // The meters and the network are two groups: side by side when both minimum widths fit, else stacked.
    const line = (cells) => (cells.some(Boolean) ? ui.row({ grow: 1, minW: 200, maxW: 340, gap: 8, align: "center" }, cells.filter(Boolean)) : null)
    const s = data && data.settings
    const disk = data && combined().percent
    const lines = !data
      ? [label(error || "Utilization…")]
      : [
          line([
            s.cpu ? item("util-cpu", "CPU", data.cpu) : null,
            s.memory ? item("util-memory", "Memory", memoryPercent()) : null,
            s.disk && disk !== null ? item("util-disk", "Disk", disk) : null,
          ]),
          s.network ? network() : null,
        ].filter(Boolean)
    // "stale" shares the last row, pushed to its right edge.
    if (data && error) {
      const last = lines.pop()
      lines.push(ui.row({ grow: 1, minW: 200, gap: 4, align: "center" }, [
        last,
        ui.box({ grow: 1 }),
        ui.text("stale", { size: 11, color: "status-warning", noWrap: true, help: error }),
      ].filter(Boolean)))
    }
    return ui.row(
      { key: "utilization", w: "full", minW: 0, px: 8, py: 6, gap: 12, wrap: true, align: "center", radius: 6, hover: "surface-hover", press: "surface-press", focusable: true, role: "button", cursor: "pointer", label: ["Utilization", ...spoken, expanded ? "hide details" : "show details"].join(", "), onPress: () => expand() },
      lines.length ? lines : [label("Utilization")],
    )
  }

  const header = (name, title, text, v = null) =>
    ui.row({ w: "full", minW: 0, gap: 6, align: "center" }, [icon(name), label(title, { grow: 1, minW: 0, truncate: true }), value(text, { color: color(v), label: `${text}${severity(v)}` })])

  // One thin bar per sample, newest on the right. Missing and zero samples keep a 1pt baseline.
  function graph(values, peak, barColor) {
    const padded = Array(HISTORY - values.length).fill(null).concat(values)
    return ui.row({ w: "full", h: 22, gap: 1, align: "end" }, padded.map((v) =>
      ui.box({ grow: 1, h: Math.max(1, (Math.min(v ?? 0, peak) / peak) * 22), fill: barColor }),
    ))
  }

  const section = (name, title, text, v, values, peak = 100) =>
    ui.col({ w: "full", gap: 4 }, [header(name, title, text, v), graph(values, peak, color(v, "icon-weak"))])

  function disk(d) {
    const v = d.used === null ? null : diskPercent(d.used, d.free)
    // PATH and percentage, then the meter (or why there is none), then device and amounts.
    return ui.col({ key: `${d.kind ?? "disk"}:${d.name}`, w: "full", gap: 3 }, [
      ui.row({ w: "full", minW: 0, gap: 6, align: "center" }, [
        ui.text(d.mount || "not mounted", { grow: 1, minW: 0, size: 11, weight: "semibold", color: d.mount ? "text-strong" : "text-weak", truncate: true, help: d.mount }),
        value(v === null ? "?" : percent(v), { size: 11, color: color(v) }),
      ]),
      v === null
        // An empty meter with a red outline; the reason is in the tooltip.
        ? ui.box({ w: "full", h: 4, radius: 2, border: "status-danger", help: "usage not visible", label: `${d.name}: usage not visible` })
        : ui.row({ w: "full" }, [meter(`${d.name} ${percent(v)} used`, v, 4)]),
      // Space between: the name takes what the amounts leave, and truncates.
      ui.row({ w: "full", minW: 0, gap: 6 }, [
        ui.text(d.name, { grow: 1, minW: 0, size: 11, color: "text-weak", truncate: true, help: d.name }),
        label(v === null ? `? of ${bytes(d.size)} used` : `${bytes(d.used)} of ${bytes(d.used + d.free)} used`, { size: 11, noWrap: true }),
      ]),
    ])
  }

  function disks() {
    const all = combined()
    return ui.col({ w: "full", gap: 6 }, [
      header("util-disk", "Disks", `${bytes(all.used)} / ${bytes(all.total)}`),
      // A line's worth of space between disks.
      ui.col({ w: "full", pl: INDENT, gap: 14 }, data.disks.map(disk)),
    ])
  }

  function details(maxH) {
    if (!data) return ui.col({ w: "full", pad: 12 }, [label(error || "Waiting for the server…")])
    const s = data.settings
    const peak = (values) => Math.max(1, ...values)
    return ui.col({ w: "full", pad: 12, gap: 12, maxH, scrollY: true }, [
      ui.col({ w: "full", gap: 2 }, [
        ui.text(data.host, { size: 13, weight: "semibold", color: "text-strong" }),
        caption(`up ${duration(data.uptime)} · load ${data.load.map((n) => n.toFixed(2)).join(" ")}`),
      ]),
      s.cpu ? section("util-cpu", "CPU", shown(data.cpu), data.cpu, history.cpu) : null,
      s.memory ? section("util-memory", `RAM · ${bytes(data.memory.used)} / ${bytes(data.memory.total)}`, percent(memoryPercent()), memoryPercent(), history.memory) : null,
      s.network ? section("util-down", "Download", speed(data.rx), null, history.rx, peak(history.rx)) : null,
      s.network ? section("util-up", "Upload", speed(data.tx), null, history.tx, peak(history.tx)) : null,
      s.disk ? disks() : null,
    ].filter(Boolean))
  }

  const row = (id, title, control) => ui.settingsRow({ id, title }, control)
  const toggle = (key, title) => row(key, title, ui.switch({ key, label: title, checked: data.settings[key], onChange: (e) => configure({ [key]: e.checked }) }))
  const choice = (key, title, values, suffix) => row(key, title, ui.select({
    key,
    label: title,
    value: String(data.settings[key]),
    options: values.map((v) => ({ value: String(v), label: `${v}${suffix}` })),
    onChange: (e) => configure({ [key]: Number(e.value) }),
  }))

  function settings() {
    if (!data) return ui.col({ w: "full" }, [label(error || "Waiting for the server…")])
    return ui.col({ w: "full", gap: 20 }, [
      ui.settingsList({ title: "Sidebar" }, [
        toggle("footer", "Show in sidebar"),
        toggle("cpu", "CPU"),
        toggle("memory", "Memory"),
        toggle("disk", "Disks"),
        toggle("network", "Network"),
        toggle("autoClose", "Close details on outside click"),
        row("side", "Details card side", ui.select({
          key: "side",
          label: "Details card side",
          value: data.settings.side,
          options: [{ value: "left", label: "Left" }, { value: "right", label: "Right" }],
          onChange: (e) => configure({ side: e.value }),
        })),
        row("titlebar", "Show in top bar", ui.select({
          key: "titlebar",
          label: "Show in top bar",
          value: data.settings.titlebar,
          options: [{ value: "auto", label: "Without sidebar" }, { value: "always", label: "Always" }, { value: "never", label: "Never" }],
          onChange: (e) => configure({ titlebar: e.value }),
        })),
      ]),
      ui.settingsList({ title: "Sampling and colors" }, [
        choice("interval", "Refresh every", [2, 5, 10, 30], " s"),
        choice("warn", "Warning from", [50, 60, 70], "%"),
        choice("critical", "Critical from", [80, 90, 95], "%"),
      ]),
    ])
  }

  // A floating card at the side: the app stays usable while it shows.
  function card(_, props) {
    if (!expanded) return null
    // On the left it sits above the sidebar button, so that stays reachable.
    const pin = fromTitlebar ? { right: 12, top: 48 } : data && data.settings.side === "right" ? { right: 12, bottom: 12 } : { left: 12, bottom: 78 }
    const panel = ui.col({ key: "details-panel", w: 300, radius: 10, border: "border-base", fill: "surface-1", pin }, [
      ui.row({ w: "full", px: 12, pt: 10, gap: 6, align: "center" }, [
        label("Utilization", { grow: 1 }),
        ui.iconButton({ key: "pin-details", icon: "util-pin", size: "small", pressed: sticky, color: sticky ? "accent" : "icon-weak", label: sticky ? "Unpin details" : "Pin details", onPress: () => { sticky = !sticky; changed.Fire() } }),
        ui.button({ key: "close", text: "Close", size: "small", onPress: () => expand(false) }),
      ]),
      // Fits short windows too: leave room for the pinned offset and the card's header.
      details(Math.max(120, Math.min(520, (props?.height || Infinity) - (pin.top ?? pin.bottom) - 52))),
    ])
    // Keep the card under the same parent when pinning; only the backdrop changes.
    const dismiss = !sticky && data?.settings.autoClose !== false
    return ui.box({ key: "details-overlay", w: "full", h: "full" }, [
      dismiss ? ui.box({ key: "details-backdrop", pin: { top: 0, right: 0, bottom: 0, left: 0 }, onPress: () => expand(false) }) : null,
      panel,
    ].filter(Boolean))
  }

  ctx.AddSlot({ id: "footer", at: "sidebar.footer", render: footer })
  ctx.AddSlot({ id: "pill", at: "titlebar.end", render: pill })
  ctx.AddSlot({ id: "card", at: "window.overlay", render: card })
  ctx.AddSettingsPage({ id: "settings", title: "Utilization", description: "Usage of the machine the OpenCode server runs on", render: settings })
  ctx.AddCommand({ id: "details", title: "Utilization: show details", run: () => expand() })

  App.VisibilityChanged.Connect((state) => {
    visible = state !== false
  })

  task.spawn(async () => {
    while (true) {
      // One bad answer must not end the updates for good.
      try {
        if (visible) await refresh()
      } catch (e) {
        error = `Utilization: ${e}`
      }
      await task.wait(data ? data.settings.interval : 5)
    }
  })
})
