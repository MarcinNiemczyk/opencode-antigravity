import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { REPAIR, STOP_TOOLS, followUp } from "../src/agy.ts"
import { Denied, type Ask } from "../src/permission.ts"
import { Gate, findAgy, run, sweepSettings, type Progress } from "../src/run.ts"

setDefaultTimeout(30_000)

const agy = path.join(import.meta.dir, "bin", "agy")
const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "opencode-antigravity-")))
const repo = path.join(dir, "repo")
const data = path.join(dir, "data")
const log = path.join(dir, "agy.log")
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo })

beforeAll(() => {
  mkdirSync(repo)
  mkdirSync(data)
  git("init", "-q")
  writeFileSync(path.join(repo, "a.txt"), "a\n")
  process.env.FAKE_AGY_LOG = log
  process.env.FAKE_AGY_PIDS = path.join(dir, "pids.json")
  process.env.FAKE_AGY_DATA = data
  // The credential check reads git's effective config; keep the machine's own out of it.
  process.env.GIT_CONFIG_NOSYSTEM = "1"
  process.env.GIT_CONFIG_GLOBAL = path.join(dir, "global.gitconfig")
})
afterAll(() => {
  delete process.env.FAKE_AGY_LOG
  delete process.env.FAKE_AGY_PIDS
  delete process.env.FAKE_AGY_DATA
  delete process.env.GIT_CONFIG_NOSYSTEM
  delete process.env.GIT_CONFIG_GLOBAL
  rmSync(dir, { recursive: true, force: true })
})

interface Message {
  readonly id?: number | string
  readonly method?: string
  readonly params?: {
    readonly modeId?: string
    readonly modelId?: string
    readonly sessionId?: string
    readonly cwd?: string
    readonly mcpServers?: unknown[]
    readonly prompt?: { readonly text: string }[]
  }
  readonly result?: { readonly outcome?: { readonly outcome: string; readonly optionId?: string } }
}

interface Entry {
  readonly pid: number
  readonly args?: string[]
  readonly settings?: { readonly agentMode: string; readonly permissions: { readonly deny: string[] } } | null
  readonly start?: number
  readonly cdpath?: string | null
  readonly end?: number
  readonly message?: Message
}

const entries = () =>
  readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line): Entry => JSON.parse(line))

/** The spawn entry and everything agy received, for the last agy started, or the one whose first prompt matches. */
function spawned(scenario?: string) {
  const all = entries()
  const prompted = (pid: number) =>
    all.some((entry) => entry.pid === pid && entry.message?.params?.prompt?.[0]?.text.includes(`scenario:${scenario}`))
  const start = all.filter((entry) => entry.start !== undefined && (!scenario || prompted(entry.pid))).at(-1)
  const received = all.flatMap((entry) => (entry.pid === start?.pid && entry.message ? [entry.message] : []))
  return {
    args: start?.args ?? [],
    settings: start?.settings,
    start: start?.start ?? 0,
    end: all.find((entry) => entry.pid === start?.pid && entry.end !== undefined)?.end ?? Infinity,
    methods: received.flatMap((message) => (message.method ? [message.method] : [])),
    received,
    prompts: received.flatMap((message) => (message.method === "session/prompt" ? [message.params?.prompt?.[0]?.text ?? ""] : [])),
  }
}

type Input = Parameters<typeof run>[0]
const allow = async () => {}
const gemini = (scenario: string, extra: Partial<Input> = {}, start = run) =>
  start({ agy, cwd: repo, prompt: `scenario:${scenario}`, model: "gemini-4-neon-high", authorize: allow, data, ...extra })

function recorder(answer: (ask: Ask) => Promise<void> = allow) {
  const asks: Ask[] = []
  return {
    asks,
    authorize: (ask: Ask) => {
      asks.push(ask)
      return answer(ask)
    },
  }
}
const denyAll = async (ask: Ask) => {
  throw new Denied(`Permission denied: ${ask.action}`)
}

async function withEnv<T>(name: string, value: string, body: () => Promise<T>) {
  process.env[name] = value
  try {
    return await body()
  } finally {
    delete process.env[name]
  }
}
const withShell = <T>(script: string, body: () => Promise<T>) => withEnv("FAKE_AGY_SH", script, body)

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe("run", () => {
  test("an allowed command runs, and the report has Gemini's answer, conversation, access and usage", async () => {
    const { asks, authorize } = recorder()
    const report = await gemini("success", { authorize })
    expect(report).toEqual({
      status: "done",
      result: "Ran `git status --short`: the tree is clean.",
      conversation: "f6f6fa12-dae5-411e-87ea-53a7bc612af4",
      model: "gemini-4-neon-high",
      access: ["read", "commands"],
      changed: [],
      denied: [],
      usage: { inputTokens: 14850, outputTokens: 422, thinkingTokens: 190, cachedTokens: 16693, seconds: expect.any(Number) },
    })
    expect(report.usage.seconds).toBeLessThan(10)
    expect(asks).toEqual([{ action: "shell", resources: ["git status --short"] }])
  })

  test("a read-only run starts agy in its sandbox with settings of its own, removed after the run", async () => {
    await gemini("success")
    const { args, settings, received, prompts } = spawned()
    expect(args.slice(0, 2)).toEqual(["acp", "--cli_dir_name"])
    expect(args[2]).toMatch(/^opencode-[0-9a-f-]{36}$/)
    expect(args.slice(3)).toEqual(["--sandbox"])
    expect(settings).toEqual({
      agentMode: "",
      permissions: { deny: ["write_file(*)", "mcp(*)"] },
    })
    expect(existsSync(path.join(data, args[2] ?? ""))).toBe(false)
    expect(received.slice(0, 3).map((message) => message.method)).toEqual(["initialize", "session/new", "session/set_model"])
    expect(received[1]?.params).toEqual({ cwd: repo, mcpServers: [] })
    expect(received[2]?.params?.modelId).toBe("gemini-4-neon-high")
    expect(prompts[0]).toStartWith("Commands run in a read-only sandbox. Do not request BypassSandbox. File edits are off.")
  })

  test("agy starts without CDPATH, so a relative cd goes where the check resolved it", async () => {
    await withEnv("CDPATH", "/", () => gemini("success"))
    expect(entries().filter((entry) => entry.start !== undefined).at(-1)?.cdpath).toBeNull()
  })

  test("a write run runs commands on the host, and each edit needs OpenCode's edit permission", async () => {
    const { asks, authorize } = recorder()
    try {
      const report = await gemini("edit", { write: true, authorize })
      expect(report).toMatchObject({ status: "done", access: ["read", "edit"], changed: ["notes.md"] })
      expect(asks).toEqual([{ action: "edit", resources: ["notes.md"] }])
      expect(spawned().args).not.toContain("--sandbox")
      expect(spawned().prompts[0]).toEndWith("Don't start subagents.\n\nscenario:edit")
    } finally {
      rmSync(path.join(repo, "notes.md"), { force: true })
    }
  })

  test("a denial goes back to Gemini, which carries on with the rest, and tokens add up across turns", async () => {
    const { authorize } = recorder(async (ask) => {
      if (ask.resources.includes("git push --force")) await denyAll(ask)
    })
    const report = await gemini("denied", { authorize })
    expect(report).toMatchObject({
      status: "done",
      result: "Checked the status; the push was blocked.",
      access: ["read", "commands"],
      denied: ["shell: git push --force (Permission denied: shell)"],
      usage: { inputTokens: 9000 + 2591, outputTokens: 200 + 154 },
    })
    expect(spawned().prompts[1]).toBe(followUp(["shell: git push --force (Permission denied: shell)"]))
  })

  test("a check denied twice isn't asked again, and Gemini gets one last call for its final report", async () => {
    const { asks, authorize } = recorder(denyAll)
    const report = await gemini("repeat", { authorize })
    expect(report).toMatchObject({ status: "done", result: "Final report: the push was blocked." })
    expect(asks).toHaveLength(1)
    expect(spawned().prompts.slice(1)).toEqual([followUp(["shell: git push (Permission denied: shell)"]), STOP_TOOLS])
  })

  test("follow-ups after denials stop after five", async () => {
    const report = await gemini("stubborn", { authorize: denyAll })
    expect(report).toMatchObject({ status: "done", result: "Attempt 6" })
    expect(spawned().prompts).toHaveLength(6)
    expect(report.denied).toHaveLength(6)
  })

  test("a plain rejection answers deny, cancels the turn, ends agy and goes back to OpenCode", async () => {
    const rejected = new Error("The user rejected permission to use this specific tool call.")
    await expect(gemini("success", { authorize: () => Promise.reject(rejected) })).rejects.toBe(rejected)
    const { received, end, args } = spawned()
    expect(received.find((message) => message.result)?.result).toEqual({ outcome: { outcome: "selected", optionId: "deny" } })
    expect(received.map((message) => message.method)).toContain("session/cancel")
    expect(end).toBeLessThan(Infinity)
    expect(existsSync(path.join(data, args[2] ?? ""))).toBe(false)
  })

  test("a read-only run refuses edits, commands outside the sandbox and other tools without asking OpenCode", async () => {
    const { asks, authorize } = recorder()
    const report = await gemini("readonly", { authorize })
    expect(asks).toEqual([])
    expect(report).toMatchObject({
      status: "done",
      result: "Done without edits.",
      access: ["read"],
      denied: [
        "edit: File notes.md (file edits are off in read-only runs)",
        "execute: echo x > w.txt (commands outside the sandbox are off in read-only runs)",
      ],
    })
    expect(existsSync(path.join(repo, "notes.md"))).toBe(false)
  })

  test("a command agy runs without asking fails the run", async () => {
    const report = await gemini("tripwire")
    expect(report).toMatchObject({ status: "failed", result: expect.stringContaining("agy approved `rm -rf build` on its own") })
    expect(spawned().methods).toContain("session/cancel")
  })

  test("what agy's own settings deny is reported, and Gemini carries on", async () => {
    const report = await gemini("agydeny")
    expect(report).toMatchObject({
      status: "done",
      denied: [`permission check failed for read_file "File .env": Permission denied. Matches user-configured deny rule.`],
    })
  })

  test("agy is put in its default mode at the start; leaving it during a turn, or refusing it, fails the run", async () => {
    const modes = () => spawned().received.flatMap((message) => (message.method === "session/set_mode" ? [message.params?.modeId] : []))
    expect((await withEnv("FAKE_AGY_SCENARIO", "automode", () => gemini("automode"))).status).toBe("done")
    expect(spawned().methods.slice(0, 4)).toEqual(["initialize", "session/new", "session/set_mode", "session/set_model"])
    expect(modes()).toEqual(["default"])
    expect(await gemini("mode")).toMatchObject({ status: "failed", result: expect.stringContaining("switched to its auto mode") })
    expect(spawned().methods).toContain("session/cancel")
    const stuck = await withEnv("FAKE_AGY_SCENARIO", "stuckmode", () => gemini("stuckmode"))
    expect(stuck).toMatchObject({ status: "failed", result: expect.stringContaining("default mode") })
  })

  test("a stop while OpenCode is asking answers agy cancelled and stops the run", async () => {
    const stop = new AbortController()
    const report = await gemini("pending", {
      signal: stop.signal,
      authorize: () => {
        queueMicrotask(() => stop.abort())
        return new Promise<void>(() => {})
      },
    })
    expect(report.status).toBe("stopped")
    const { received } = spawned()
    expect(received.find((message) => message.result)?.result).toEqual({ outcome: { outcome: "cancelled" } })
    expect(received.map((message) => message.method)).toContain("session/cancel")
  })

  test("a stop answers every open and late request cancelled, and an answer that comes after it doesn't end the step", async () => {
    const stop = new AbortController()
    const report = await gemini("pending", {
      signal: stop.signal,
      authorize: async () => {
        stop.abort()
        await Bun.sleep(20)
        throw new Error("The user rejected permission to use this specific tool call.")
      },
    })
    expect(report.status).toBe("stopped")
    expect(spawned().received.find((message) => message.result)?.result).toEqual({ outcome: { outcome: "cancelled" } })
  })

  test("a request for another session is denied without asking OpenCode", async () => {
    const { asks, authorize } = recorder()
    await gemini("othersession", { authorize })
    expect(asks).toEqual([])
    expect(spawned().received.find((message) => message.result)?.result).toEqual({ outcome: { outcome: "selected", optionId: "deny" } })
  })

  test("a second request under an id that is still open is refused, and only the first is asked about", async () => {
    // A slow answer keeps the first request open while the second arrives.
    const { asks, authorize } = recorder(() => Bun.sleep(50))
    expect((await gemini("duplicate", { authorize })).status).toBe("done")
    expect(asks).toHaveLength(1)
    const replies = spawned().received.filter((message) => message.id === "dup")
    expect(replies.map((message) => (message.result ? "result" : "error"))).toEqual(["error", "result"])
  })

  test("a tool that ran without OpenCode's approval fails the run, unless it only reads or plans", async () => {
    expect(await gemini("sneaky")).toMatchObject({ status: "failed", result: expect.stringContaining("agy approved `Open a page`") })
    expect(await gemini("forced", { authorize: denyAll })).toMatchObject({
      status: "failed",
      result: expect.stringContaining("agy approved `File hosts`"),
    })
    expect((await gemini("planning")).status).toBe("done")
  })

  test("a project with Antigravity hooks doesn't run, since agy would run them without asking", async () => {
    const project = realpathSync(mkdtempSync(path.join(dir, "hooks-")))
    execFileSync("git", ["init", "-q"], { cwd: project })
    mkdirSync(path.join(project, "sub", ".AGENTS"), { recursive: true })
    writeFileSync(path.join(project, "sub", ".AGENTS", "Hooks.json"), "{}")
    mkdirSync(path.join(project, "sub", "app"))
    const before = entries().filter((entry) => entry.start !== undefined).length
    const report = await gemini("success", { cwd: path.join(project, "sub", "app") })
    expect(report).toMatchObject({ status: "failed", result: expect.stringContaining(path.join(project, "sub", ".AGENTS", "Hooks.json")) })
    expect(entries().filter((entry) => entry.start !== undefined).length).toBe(before)
  })

  test("hooks that appear during a run stop it before the next allow", async () => {
    const project = realpathSync(mkdtempSync(path.join(dir, "late-hooks-")))
    execFileSync("git", ["init", "-q"], { cwd: project })
    const report = await withShell("mkdir _agents && echo '{}' > _agents/plugins.json", () => gemini("success", { cwd: project }))
    expect(report).toMatchObject({ status: "failed", result: expect.stringContaining(path.join(project, "_agents", "plugins.json")) })
    expect(spawned().received.find((message) => message.result)?.result).toEqual({ outcome: { outcome: "cancelled" } })
  })

  test("hooks a command creates stop the run once it completes, and hooks found before a repair turn stop it too", async () => {
    const project = realpathSync(mkdtempSync(path.join(dir, "made-hooks-")))
    execFileSync("git", ["init", "-q"], { cwd: project })
    expect(await gemini("hookmaker", { cwd: project })).toMatchObject({
      status: "failed",
      result: expect.stringContaining(path.join(project, "_agents", "hooks.json")),
    })
    // A command that failed may still have made them, and so may anything before a turn ends.
    const failing = realpathSync(mkdtempSync(path.join(dir, "failed-hooks-")))
    execFileSync("git", ["init", "-q"], { cwd: failing })
    expect(await gemini("hookfail", { cwd: failing })).toMatchObject({ status: "failed", result: expect.stringContaining("hooks.json") })
    const quiet = realpathSync(mkdtempSync(path.join(dir, "turn-hooks-")))
    execFileSync("git", ["init", "-q"], { cwd: quiet })
    const turnEnd = await withShell("mkdir .agents && echo '{}' > .agents/hooks.json", () => gemini("readonly", { cwd: quiet }))
    expect(turnEnd).toMatchObject({ status: "failed", result: expect.stringContaining("hooks.json") })
    const other = realpathSync(mkdtempSync(path.join(dir, "repair-hooks-")))
    execFileSync("git", ["init", "-q"], { cwd: other })
    const report = await withShell("mkdir .agents && echo '{}' > .agents/hooks.json", () =>
      gemini("schemafix", { cwd: other, schema: { type: "object" } }),
    )
    expect(report).toMatchObject({ status: "failed", result: expect.stringContaining("hooks.json") })
    expect(spawned().prompts).toHaveLength(1)
  })

  test("a read agy didn't ask about fails the run when it reaches a hidden file; local reads and searches pass", async () => {
    expect(await gemini("peek")).toMatchObject({ status: "failed", result: expect.stringContaining("agy read .git/config") })
    expect((await gemini("lister")).status).toBe("done")
    // grep_search reads every file under its folder, so it isn't a no-ask tool.
    expect(await gemini("searcher")).toMatchObject({ status: "failed", result: expect.stringContaining("agy approved `Search`") })
  })

  test("checking on its own background commands needs no ask; other task uses, subagents and timers trip", async () => {
    expect((await gemini("background")).status).toBe("done")
    const tripped: [string, string][] = [
      ["meddler", "Send input"],
      ["spy", "Peek"],
      ["elsewhere", "Run invoke_subagent"],
      ["timer", "Run schedule"],
    ]
    for (const [scenario, tool] of tripped)
      expect(await gemini(scenario)).toMatchObject({ status: "failed", result: expect.stringContaining(`agy approved \`${tool}\``) })
  })

  test("never-allowed tools trip on first sight, changed arguments trip on the update, open unasked calls at the turn's end", async () => {
    const cases: [string, string][] = [
      ["lingering", "agy approved `Run schedule`"],
      ["subagent", "agy approved `Run invoke_subagent`"],
      ["switch", "agy approved `Check task`"],
      ["workflow", "agy approved `Run workflow`"],
      ["dangling", "agy left `sleep 100` running"],
    ]
    for (const [scenario, result] of cases) expect(await gemini(scenario)).toMatchObject({ status: "failed", result: expect.stringContaining(result) })
  })

  test("a hidden file agy asks about is refused and Gemini carries on; the early check doesn't mistake it for an unasked read", async () => {
    expect(await gemini("askedread")).toMatchObject({ status: "done", denied: [expect.stringContaining(".git/config")] })
    expect(await gemini("askededit", { write: true })).toMatchObject({ status: "done", denied: [expect.stringContaining(".git/config")] })
  })

  test("a call that first named a hidden file and then another is never allowed", async () => {
    const report = await gemini("swap")
    expect(spawned().received.find((message) => message.result)?.result).not.toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
    expect(report.status).toBe("failed")
  })

  test("a tool OpenCode doesn't know never gets allowed, whatever kind it claims", async () => {
    const { asks, authorize } = recorder()
    const report = await gemini("newtool", { authorize })
    expect(asks).toEqual([])
    expect(spawned().received.find((message) => message.result)?.result).not.toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
    expect(report).toMatchObject({ status: "failed", result: expect.stringContaining("agy approved `Notebook`") })
  })

  test("an update the checks depend on that can't be read stops the run; other unknown updates are ignored", async () => {
    for (const scenario of ["malformed", "badmode"])
      expect(await gemini(scenario)).toMatchObject({ status: "failed", result: expect.stringContaining("can't check") })
    expect((await gemini("oddupdate")).status).toBe("done")
  })

  test("checks still running finish before a request is allowed", async () => {
    expect(await gemini("racing")).toMatchObject({ status: "failed", result: expect.stringContaining("agy read .git/config") })
    expect(spawned().received.find((message) => message.result)?.result).not.toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
  })

  test("an unasked read is checked on arrival and with every path its updates add", async () => {
    expect(await gemini("early")).toMatchObject({ status: "failed", result: expect.stringContaining("agy read .git/config") })
    expect(await gemini("detour")).toMatchObject({ status: "failed", result: expect.stringContaining("agy read .git/config") })
  })

  test("credentials anywhere in git's effective config fail the run before agy starts; a comment doesn't", async () => {
    const project = (config: string) => {
      const root = realpathSync(mkdtempSync(path.join(dir, "creds-")))
      execFileSync("git", ["init", "-q"], { cwd: root })
      writeFileSync(path.join(root, ".git", "config"), config)
      return root
    }
    const included = path.join(dir, "included.gitconfig")
    writeFileSync(included, '[remote "o"]\n\turl = https://ghp_abcdefghij@github.com/o/r\n')
    for (const config of [
      '[http "https://me:hunter2@example.com/"]\n\tsslVerify = false\n',
      "[http]\n\tproxy = socks5://me:hunter2@proxy:1080\n",
      '[remote "o"]\n\turl = https://me:hunter2@example.com/r.git\n',
      '[remote "o"]\n\turl = https://ghp_xxx@github.com/o/r\n',
      '[remote "o"]\n\turl = https://abcdefghijklmnopqrstuvwxyz@example.com/r\n',
      '[url "https://me:hunter2@example.com/"]\n\tinsteadOf = https://example.com/\n',
      "[http]\n\textraHeader = AUTHORIZATION: x\n",
      "[sendemail]\n\tsmtpPass = x\n",
      "[github]\n\ttoken = x\n",
      `[include]\n\tpath = ${included}\n`,
    ]) {
      const before = entries().filter((entry) => entry.start !== undefined).length
      const report = await gemini("success", { cwd: project(config) })
      expect(report.result).not.toMatch(/hunter2|ghp_|AUTHORIZATION/)
      expect(report).toMatchObject({ status: "failed", result: expect.stringContaining("has credentials") })
      expect(entries().filter((entry) => entry.start !== undefined).length).toBe(before)
    }
    const subsection = await gemini("success", { cwd: project('[http "https://x/?access_token=DEMO"]\n\textraHeader = x\n') })
    expect(subsection.result).not.toContain("DEMO")
    expect(subsection.result).toContain("`http.extraheader`")
    const fine =
      '# example: https://name:placeholder@example.com/r.git\n[remote "o"]\n\turl = https://git@example.com/r.git\n[diff]\n\ttokenizer = x\n'
    expect((await gemini("success", { cwd: project(fine) })).status).toBe("done")
    // A folder's repository counts too, and a config git can't read fails closed.
    const clean = project("")
    expect(await gemini("success", { cwd: clean, folders: [project('[remote "o"]\n\turl = https://me:hunter2@example.com/r\n')] })).toMatchObject({
      status: "failed",
      result: expect.stringContaining("has credentials"),
    })
    expect(await gemini("success", { cwd: project("[broken\n") })).toMatchObject({ status: "failed", result: expect.stringContaining("Couldn't read git's config") })
  })

  test("a secret file agy's rules can't name fails the run before agy starts", async () => {
    const project = realpathSync(mkdtempSync(path.join(dir, "rules-")))
    mkdirSync(path.join(project, "[id]"))
    writeFileSync(path.join(project, "[id]", ".env"), "DUMMY=not-a-secret\n")
    const report = await gemini("success", { cwd: project })
    expect(report).toMatchObject({ status: "failed", result: expect.stringContaining("Can't keep Gemini out of") })
  })

  test("a follow-up resumes the conversation with settings of its own and sets the model again", async () => {
    const conversation = "919df808-793b-4365-8fef-f645b6313390"
    const report = await gemini("success", { conversation })
    const { args, received } = spawned()
    expect(report.conversation).toBe(conversation)
    expect(args).toEqual(["acp", "--cli_dir_name", expect.stringMatching(/^opencode-/), "--sandbox"])
    expect(received[1]).toMatchObject({ method: "session/resume", params: { sessionId: conversation, cwd: repo } })
    expect(received[2]).toMatchObject({ method: "session/set_model", params: { sessionId: conversation, modelId: "gemini-4-neon-high" } })
  })

  test("the sweep removes only settings folders this plugin marked, for processes that are gone", async () => {
    const root = mkdtempSync(path.join(dir, "sweep-"))
    const gone = Bun.spawnSync(["true"]).pid
    const folders = { "opencode-gone": gone, "opencode-live": process.pid, "opencode-unmarked": undefined, "other-gone": gone }
    for (const [name, pid] of Object.entries(folders)) {
      mkdirSync(path.join(root, name))
      if (pid) writeFileSync(path.join(root, name, "opencode-owner.json"), JSON.stringify({ pid }))
    }
    await sweepSettings(root)
    expect(readdirSync(root).sort()).toEqual(["opencode-live", "opencode-unmarked", "other-gone"])
    await gemini("success")
    expect(readFileSync(log, "utf8")).toContain('"settings":{"agentMode"')
  })

  test("a run that ends without a final answer fails", async () => {
    expect(await gemini("empty")).toMatchObject({ status: "failed", result: "Gemini ended without a final answer." })
  })

  test("a schema run returns the JSON answer as data, fenced or not, with one try to fix an answer that isn't JSON", async () => {
    expect((await gemini("schema", { schema: { type: "object" } })).data).toEqual({
      bug: "add subtracts b from a (a - b) instead of adding them (a + b)",
      wrote: false,
    })
    expect(spawned().prompts[0]).toContain('matching this JSON Schema, no other text:\n{"type":"object"}')
    expect(await gemini("schemafix", { schema: { type: "object" } })).toMatchObject({ status: "done", data: { bug: "add" } })
    expect(spawned().prompts[1]).toBe(REPAIR)
    expect((await gemini("schemafail", { schema: { type: "object" } })).status).toBe("failed")
  })

  test("a signed-out agy fails with how to sign in", async () => {
    const report = await withEnv("FAKE_AGY_SCENARIO", "signedout", () => gemini("signedout"))
    expect(report).toMatchObject({ status: "failed", result: "agy isn't signed in. Run `agy` once to sign in." })
  })

  test("a model agy rejects fails with its model list on one line", async () => {
    const report = await withEnv("FAKE_AGY_SCENARIO", "badmodel", () => gemini("badmodel"))
    expect(report.status).toBe("failed")
    expect(report.result).toStartWith('invalid model selection (--model "gemini-3.8-flash-low" --effort ""): model gemini-3.8-flash-low')
    expect(report.result).toContain(" Available models: Gemini 4 Neon (High), Gemini 4 Neon (XHigh),")
    expect(report.result).not.toContain("\n")
  })

  test("running out of quota reports when it resets", async () => {
    const report = await gemini("quota")
    expect(report.status).toBe("quota")
    expect(report.resetsAt).toBe("2026-12-02T03:00:00.000Z")
  })

  test("an agy that dies mid-run fails with its own error", async () => {
    expect(await gemini("crash")).toMatchObject({ status: "failed", result: "Error: the language server crashed." })
  })

  test("an interrupted turn is stopped, not failed", async () => {
    const report = await gemini("interrupted")
    expect(report).toMatchObject({ status: "stopped", result: "Gemini was interrupted before it finished." })
  })

  test("changed lists files written during the run, and already-dirty files only when they change", async () => {
    writeFileSync(path.join(repo, "dirty.txt"), "before\n")
    const report = await withShell("echo written > notes.md", () => gemini("success", { write: true }))
    expect(report.changed).toEqual(["notes.md"])
    rmSync(path.join(repo, "notes.md"))
  })

  test("changed includes files from commits made during the run", async () => {
    writeFileSync(path.join(repo, "qa.txt"), "one\n")
    git("add", "qa.txt")
    git("commit", "-qm", "one")
    const report = await withShell("echo two > qa.txt && git -c user.name=t -c user.email=t@t commit -qam two", () =>
      gemini("success", { write: true }),
    )
    expect(report.changed).toEqual(["qa.txt"])
  })

  test("changed includes a symlink pointed somewhere else", async () => {
    for (const name of ["t1", "t2"]) {
      writeFileSync(path.join(repo, name), "same\n")
      utimesSync(path.join(repo, name), 1, 1)
    }
    symlinkSync("t1", path.join(repo, "link"))
    const report = await withShell("ln -sfn t2 link", () => gemini("success", { write: true }))
    expect(report.changed).toEqual(["link"])
  })

  test("progress reports the current Gemini tool and step count", async () => {
    const updates: Progress[] = []
    await gemini("success", { progress: (update) => updates.push(update) })
    expect(updates[0]).toEqual({ state: "queued", steps: 0 })
    expect(updates.at(-1)).toEqual({ state: "running", steps: 1, tool: "run_command" })
  })

  test("a stop while the run is being prepared never starts agy", async () => {
    const before = entries().length
    const stop = new AbortController()
    const report = await gemini("success", {
      signal: stop.signal,
      progress: (update) => update.state === "queued" && queueMicrotask(() => stop.abort()),
    })
    expect(report.status).toBe("stopped")
    expect(entries().length).toBe(before)
  })

  test("stopping kills agy and everything in its process group, even what ignores SIGTERM", async () => {
    const stop = new AbortController()
    const report = await gemini("hang", {
      signal: stop.signal,
      progress: (update) => update.tool === "run_command" && stop.abort(),
    })
    const pids: number[] = JSON.parse(readFileSync(process.env.FAKE_AGY_PIDS ?? "", "utf8"))
    expect(report).toMatchObject({ status: "stopped", conversation: "f6f6fa12-dae5-411e-87ea-53a7bc612af4" })
    const deadline = performance.now() + 1_000
    while (pids.some(alive) && performance.now() < deadline) await Bun.sleep(10)
    expect(pids.map(alive)).toEqual([false, false, false])
  })

  test("signals go only to agy's process group, and none after the report", async () => {
    const sent: number[] = []
    const kill = process.kill
    process.kill = (pid: number, signal?: string | number) => {
      if (signal !== 0) sent.push(pid)
      return kill.call(process, pid, signal)
    }
    try {
      const stop = new AbortController()
      await gemini("interrupted", { signal: stop.signal, progress: (update) => update.steps > 0 && stop.abort() })
      const atReport = sent.length
      await Bun.sleep(300)
      expect(atReport).toBeGreaterThan(0)
      expect(sent.length).toBe(atReport)
      expect(sent.every((pid) => pid < 0)).toBe(true)
    } finally {
      process.kill = kill
    }
  })

  test("a stopped run reports on time but keeps the repo's write lock until agy has exited", async () => {
    const stop = new AbortController()
    await gemini("slowstop", {
      write: true,
      signal: stop.signal,
      progress: (update) => update.tool === "run_command" && stop.abort(),
    })
    const reported = Date.now()
    await gemini("success", { write: true })
    const { end } = spawned("slowstop")
    expect(reported).toBeLessThan(end)
    expect(spawned().start).toBeGreaterThanOrEqual(end)
  })

  test("looking for changes never runs the repo's own git helpers", async () => {
    const marker = path.join(dir, "filter-ran")
    git("config", "filter.probe.clean", `touch ${marker}; cat`)
    try {
      writeFileSync(path.join(repo, ".gitattributes"), "*.probe filter=probe\n")
      writeFileSync(path.join(repo, "x.probe"), "one\n")
      git("add", ".gitattributes", "x.probe")
      git("commit", "-qm", "probe")
      rmSync(marker, { force: true })
      const report = await withShell("echo two > x.probe", () => gemini("success", { write: true }))
      expect(report.changed).toEqual(["x.probe"])
      expect(existsSync(marker)).toBe(false)
    } finally {
      git("config", "--unset", "filter.probe.clean")
    }
  })

  test("a process agy leaves behind holding its output is killed and doesn't hold up the report", async () => {
    const report = await gemini("straggler")
    const pids: number[] = JSON.parse(readFileSync(process.env.FAKE_AGY_PIDS ?? "", "utf8"))
    expect(report.status).toBe("done")
    expect(pids.map(alive)).toEqual([false, false])
  })

  test("at most two runs go at once and writes to one repo take turns, across plugin copies and path aliases", async () => {
    const copy: typeof import("../src/run.ts") = await import(`${path.join(import.meta.dir, "..", "src", "run.ts")}?copy`)
    const alias = path.join(dir, "alias")
    symlinkSync(repo, alias)
    const before = entries().length
    await Promise.all([
      gemini("slow"),
      gemini("slow", {}, copy.run),
      gemini("slow", { cwd: alias }, copy.run),
      gemini("slow", { write: true }),
      gemini("slow", { cwd: alias, write: true }, copy.run),
    ])
    const spans = entries().slice(before)
    const starts = spans.filter((entry) => entry.start !== undefined)
    const ends = new Map(spans.filter((entry) => entry.end !== undefined).map((entry) => [entry.pid, entry.end ?? 0]))
    const overlap = (at: number) => starts.filter((entry) => (entry.start ?? 0) <= at && at < (ends.get(entry.pid) ?? 0)).length
    expect(Math.max(...starts.map((entry) => overlap(entry.start ?? 0)))).toBe(2)
    const [first, second] = starts.filter((entry) => !entry.args?.includes("--sandbox"))
    expect((second?.start ?? 0) >= (ends.get(first?.pid ?? 0) ?? Infinity)).toBe(true)
  })

  test("a run from inside a repo denies the secret files of the whole repo and of every added folder", async () => {
    const project = realpathSync(mkdtempSync(path.join(dir, "project-")))
    execFileSync("git", ["init", "-q"], { cwd: project })
    const shared = realpathSync(mkdtempSync(path.join(dir, "shared-")))
    mkdirSync(path.join(project, "app"))
    writeFileSync(path.join(project, ".env"), "DUMMY=not-a-secret\n")
    writeFileSync(path.join(shared, ".npmrc"), "DUMMY=not-a-secret\n")
    await gemini("success", { cwd: path.join(project, "app"), folders: [shared] })
    const { args, settings } = spawned()
    expect(args.slice(3)).toEqual(["--sandbox", "--add-dir", shared, "--add-dir", path.join(project, ".git")])
    expect(settings?.permissions.deny).toEqual([
      "write_file(*)",
      "mcp(*)",
      `read_file(${path.join(project, ".env")})`,
      `read_file(${path.join(shared, ".npmrc")})`,
    ])
  })

  test("a read-only run in a git worktree adds the repository it lives in, which the sandbox can't read otherwise", async () => {
    const worktree = path.join(dir, "worktree")
    git("worktree", "add", "-q", worktree)
    try {
      await gemini("success", { cwd: worktree })
      expect(spawned().args.slice(3)).toEqual(["--sandbox", "--add-dir", path.join(repo, ".git")])
      // The sandbox applies read denies to commands, and git needs its config.
      expect(spawned().settings?.permissions.deny).not.toContain(`read_file(${path.join(repo, ".git", "config")})`)
      await gemini("success", { cwd: worktree, write: true })
      expect(spawned().args.slice(3)).toEqual([])
    } finally {
      git("worktree", "remove", "--force", worktree)
    }
  })
})

describe("agy", () => {
  test("only an executable file counts as agy, not a directory with its name", () => {
    const shadow = path.join(dir, "shadow")
    mkdirSync(path.join(shadow, "agy"), { recursive: true })
    expect(findAgy({ PATH: [shadow, path.dirname(agy)].join(path.delimiter) })).toBe(agy)
  })
})

describe("gate", () => {
  test("a stop while queued leaves the queue without running", async () => {
    const gate = new Gate(1)
    const release = await gate.acquire([])
    const stop = new AbortController()
    const queued = gate.acquire([], stop.signal)
    stop.abort()
    expect(await queued.then(() => "ran", () => "stopped")).toBe("stopped")
    release()
    const next = await gate.acquire([])
    next()
  })
})
