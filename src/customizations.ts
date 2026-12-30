import { readFile, readdir } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

// agy loads customizations from a `.agents` folder (or `.agent`, `_agents`, `_agent`) in the workspace and each folder
// above it up to the repository root, from a repository's `.gemini/config.json`, which can point at more, and from the
// user's `~/.gemini/config`. https://antigravity.google/docs/customization-discovery
const FOLDERS = new Set([".agents", ".agent", "_agents", "_agent"])
// Hooks run commands on the host without asking anyone, sandbox or not (probed with agy 1.5.31 and a settings folder
// of its own); plugins can bundle hooks; MCP servers start as commands too.
const RUNNERS = new Set(["hooks.json", "plugins", "plugins.json", "mcp_config.json"])

/**
 * The entries of a folder as [lowercase name, path] pairs; a case-sensitive disk can hold `.agents` and `.AGENTS` side by
 * side. Any error but a missing folder fails closed.
 */
async function entries(dir: string): Promise<[string, string][]> {
  const names = await readdir(dir).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return []
    throw new Error(`Can't list ${dir} to check it for Antigravity hooks. Make it readable.`)
  })
  return names.map((name) => [name.toLowerCase(), path.join(dir, name)])
}

const empty = (value: unknown) => typeof value === "object" && value !== null && Object.keys(value).length === 0

// An empty MCP config (blank, `{}`, or only empty server maps) starts nothing, and neither does an empty plugins folder.
async function runs(file: string, name: string) {
  if (name === "plugins") return (await entries(file)).length > 0
  if (name !== "mcp_config.json") return true
  const text = await readFile(file, "utf8").catch(() => undefined)
  if (text === undefined) return true
  if (!text.trim()) return false
  try {
    const config: unknown = JSON.parse(text)
    return !(typeof config === "object" && config !== null && Object.values(config).every(empty))
  } catch {
    return true
  }
}

async function runner(folder: string) {
  for (const [name, file] of await entries(folder)) if (RUNNERS.has(name) && (await runs(file, name))) return file
  return undefined
}

/**
 * The first Antigravity hook, plugin or MCP config a run would load: in each of `dirs` and the folders above it up to
 * `root` (the repository root, when it holds that dir), and in the user's own `~/.gemini/config`. Throws when a folder
 * can't be read.
 */
export async function hookFile(dirs: readonly string[], root?: string, home = homedir()) {
  const places = new Set<string>()
  for (const dir of dirs)
    for (let at = dir; ; at = path.dirname(at)) {
      places.add(at)
      if (!root || at === root || !at.startsWith(`${root}${path.sep}`) || path.dirname(at) === at) break
    }
  for (const place of places) {
    for (const [name, file] of await entries(place)) {
      const found = FOLDERS.has(name) ? await runner(file) : undefined
      if (found) return found
      if (name !== ".gemini") continue
      const config = (await entries(file)).find(([entry]) => entry === "config.json")
      if (config) return config[1]
    }
  }
  return runner(path.join(home, ".gemini", "config"))
}
