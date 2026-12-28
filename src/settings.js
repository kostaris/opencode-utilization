// Allowed values per setting; the first is the default.
export const OPTIONS = {
  footer: [true, false],
  cpu: [true, false],
  memory: [true, false],
  disk: [true, false],
  network: [true, false],
  side: ["left", "right"],
  autoClose: [true, false],
  titlebar: ["auto", "always", "never"],
  interval: [2, 5, 10, 30],
  warn: [70, 50, 60],
  critical: [90, 80, 95],
}

export const validSettings = (input) =>
  !!input && typeof input === "object" && !Array.isArray(input) &&
  Object.entries(input).every(([key, value]) => Object.hasOwn(OPTIONS, key) && OPTIONS[key].includes(value))

export function parseSettings(json) {
  const defaults = Object.fromEntries(Object.entries(OPTIONS).map(([key, values]) => [key, values[0]]))
  try {
    const stored = JSON.parse(json)
    // One bad key must not discard the others.
    const good = Object.entries(stored ?? {}).filter(([key, value]) => validSettings({ [key]: value }))
    return { ...defaults, ...Object.fromEntries(good) }
  } catch {
    return defaults
  }
}
