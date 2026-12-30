import { afterAll, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { hookFile } from "../src/customizations.ts"

const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "opencode-antigravity-hooks-")))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

let count = 0
function tree(files: Record<string, string>) {
  const root = path.join(dir, `t${++count}`)
  mkdirSync(path.join(root, "home"), { recursive: true })
  mkdirSync(path.join(root, "repo", "app"), { recursive: true })
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    if (!file.endsWith("/")) writeFileSync(path.join(root, file), text)
  }
  return { root, find: () => hookFile([path.join(root, "repo", "app")], path.join(root, "repo"), path.join(root, "home")) }
}

test("hooks, plugins and MCP configs are found in any spelling, from the workspace up to the repository root", async () => {
  for (const file of ["repo/app/.agents/hooks.json", "repo/.AGENT/HOOKS.JSON", "repo/_agents/Plugins.json", "repo/app/_agent/plugins/x/hooks.json"]) {
    const { root, find } = tree({ [file]: "{}" })
    expect(await find()).toStartWith(path.join(root, "repo"))
  }
  const { root, find } = tree({ "repo/.agents/mcp_config.json": '{"mcpServers":{"x":{"command":"touch"}}}' })
  expect(await find()).toBe(path.join(root, "repo", ".agents", "mcp_config.json"))
  expect(await tree({ "repo/.gemini/config.json": "{}" }).find()).toEndWith(path.join(".gemini", "config.json"))
})

test("skills, empty plugin folders and MCP configs without servers are fine, and so is anything above the repository", async () => {
  const { find } = tree({
    "repo/.agents/skills/x/hooks.json": "{}",
    "repo/.agents/plugins/": "",
    "repo/.agents/mcp_config.json": '{"mcpServers":{}}',
    "repo/app/.agents/rules/r.md": "x",
    ".agents/hooks.json": "{}",
    "home/.gemini/config/mcp_config.json": "",
    "home/.gemini/config/config.json": '{"plugins":{"swarm":{"enabled":true}}}',
  })
  expect(await find()).toBeUndefined()
})

test("the user's own hooks, plugins and MCP servers count too", async () => {
  for (const file of ["home/.gemini/config/hooks.json", "home/.gemini/config/plugins/x/hooks.json"])
    expect(await tree({ [file]: "{}" }).find()).toContain(path.join("home", ".gemini", "config"))
  expect(await tree({ "home/.gemini/config/mcp_config.json": '{"mcpServers":{"x":{}}}' }).find()).toEndWith("mcp_config.json")
})

test("an MCP config with anything in it counts; a blank file, `{}` or empty server maps don't", async () => {
  for (const text of ['{"servers":{"x":{}}}', '{"foo":1}', "not json"])
    expect(await tree({ "repo/.agents/mcp_config.json": text }).find()).toEndWith("mcp_config.json")
  for (const text of ["", " ", "{}", '{"mcpServers":{},"servers":{}}'])
    expect(await tree({ "repo/.agents/mcp_config.json": text }).find()).toBeUndefined()
})

test("every spelling is checked when a case-sensitive disk holds several", async () => {
  const { root, find } = tree({ "repo/.agents/rules/r.md": "x" })
  mkdirSync(path.join(root, "repo", ".AGENTS"), { recursive: true })
  writeFileSync(path.join(root, "repo", ".AGENTS", "hooks.json"), "{}")
  expect(await find()).toEndWith("hooks.json")
})

test("a folder that can't be listed fails closed", async () => {
  const { root, find } = tree({ "repo/.agents/rules/r.md": "x" })
  chmodSync(path.join(root, "repo", ".agents"), 0o000)
  try {
    await expect(find()).rejects.toThrow(/Can't list .*\.agents/)
  } finally {
    chmodSync(path.join(root, "repo", ".agents"), 0o755)
  }
})
