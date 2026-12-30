import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { acpArgs, parseAnswer, parseModels, pickModel, promptText, quota, runSettings } from "../src/agy.ts"

const models = parseModels(readFileSync(path.join(import.meta.dir, "fixtures", "models.txt"), "utf8"))
const pick = (model: string, effort?: "low" | "max", allowOtherModels = false) =>
  pickModel(models, { model, ...(effort ? { effort } : {}), fallback: "high", allowOtherModels })

describe("models", () => {
  test("agy models groups effort-suffixed slugs into families", () => {
    expect(models.find((model) => model.family === "gemini-4-neon")?.efforts).toEqual(["low", "medium", "high", "xhigh"])
    expect(models.find((model) => model.family === "gemini-pro-orchestrator")?.efforts).toEqual([])
  })

  test("a family gets the default effort, an explicit effort, or the nearest one it has", () => {
    expect(pick("gemini-4-neon")).toBe("gemini-4-neon-high")
    expect(pick("gemini-4-neon", "low")).toBe("gemini-4-neon-low")
    expect(pick("gemini-4-neon", "max")).toBe("gemini-4-neon-xhigh")
    expect(pick("gemini-4-neon-medium")).toBe("gemini-4-neon-medium")
    expect(pick("gemini-pro-orchestrator", "low")).toBe("gemini-pro-orchestrator")
  })

  test("an unknown or non-Gemini model fails with the Gemini models on offer", () => {
    expect(() => pick("gemini-9")).toThrow(/Unknown Gemini model "gemini-9"\. Available: gemini-4-neon \(low, medium, high, xhigh\)/)
    expect(() => pick("claude-opus-5-5")).toThrow(/Available: (?!.*claude)/)
    expect(pick("claude-opus-5-5", undefined, true)).toBe("claude-opus-5-5-high")
  })
})

describe("settings", () => {
  test("a run denies MCP tools, file writes unless it may edit, and each hidden file by exact path, and allows nothing", () => {
    expect(runSettings({})).toEqual({ agentMode: "", permissions: { deny: ["write_file(*)", "mcp(*)"] } })
    expect(runSettings({ write: true }, ["/repo/.env", "/repo/sub/.env.local"]).permissions.deny).toEqual([
      "mcp(*)",
      "read_file(/repo/.env)",
      "read_file(/repo/sub/.env.local)",
    ])
  })

  test("a path agy's rules would read as a pattern fails the run instead of going unprotected", () => {
    for (const file of ["/repo/a).env", "/repo/[id]/.env", "/repo/*.pem", "/repo/a,b/.env", "/repo/x\\y.key"])
      expect(() => runSettings({}, [file])).toThrow(/Can't keep Gemini out of/)
  })

  test("agy reads the run's settings folder, read-only runs go in its sandbox, and folders join the workspace", () => {
    expect(acpArgs({}, "opencode-1", ["/shots", "/repo/.git"])).toEqual([
      "acp",
      "--cli_dir_name",
      "opencode-1",
      "--sandbox",
      "--add-dir",
      "/shots",
      "--add-dir",
      "/repo/.git",
    ])
    expect(acpArgs({ write: true }, "opencode-1")).toEqual(["acp", "--cli_dir_name", "opencode-1"])
  })

  test("the prompt tells read-only runs about the sandbox and carries the schema", () => {
    expect(promptText({ prompt: "/schedule fix it", write: true })).toBe(
      "OpenCode checks each command and file edit against the user's permission rules. Check on background commands with manage_task status, not schedule. Don't start subagents.\n\n/schedule fix it",
    )
    expect(promptText({ prompt: "look", schema: { type: "object" } })).toBe(
      `Commands run in a read-only sandbox. Do not request BypassSandbox. File edits are off. Check on background commands with manage_task status, not schedule. Don't start subagents.\n\nlook\n\nWhen you are done, reply with only a JSON value matching this JSON Schema, no other text:\n{"type":"object"}`,
    )
  })
})

describe("answers", () => {
  test("JSON parses with or without a code fence, and prose doesn't", () => {
    expect(parseAnswer('{"a":1}')).toEqual({ data: { a: 1 } })
    expect(parseAnswer('```json\n{"a":1}\n```\n')).toEqual({ data: { a: 1 } })
    expect(parseAnswer("```\nnull\n```")).toEqual({ data: null })
    expect(parseAnswer("Here it is: {}")).toBeUndefined()
  })

  test("quota errors carry the reset time when agy gives a valid one, in any case, and never throw", () => {
    const now = Date.parse("2026-12-01T00:00:00Z")
    expect(quota("RESOURCE_EXHAUSTED: resets at 2026-12-02T03:00:00Z", now)).toEqual({ resetsAt: "2026-12-02T03:00:00.000Z" })
    expect(quota("Quota exceeded. Resets in 2H 30M", now)).toEqual({ resetsAt: "2026-12-01T02:30:00.000Z" })
    expect(quota("Quota exceeded. Resets in 99999999999h", now)).toEqual({})
    expect(quota("model overloaded", now)).toBeUndefined()
  })
})
