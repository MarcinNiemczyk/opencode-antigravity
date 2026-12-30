import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { ToolCall } from "../src/acp.ts"
import { Denied, Ledger, classify, decide, secretRead, type Ask } from "../src/permission.ts"

const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "opencode-antigravity-permission-")))
const workspace = path.join(dir, "work")
const outside = path.join(dir, "outside")
mkdirSync(path.join(workspace, "src", "deep"), { recursive: true })
mkdirSync(path.join(workspace, ".git"))
mkdirSync(outside)
writeFileSync(path.join(outside, "notes.txt"), "")
writeFileSync(path.join(outside, ".env"), "DUMMY=not-a-secret\n")
writeFileSync(path.join(workspace, "src", "server.pem"), "")
writeFileSync(path.join(workspace, ".git", "config"), "")
symlinkSync(outside, path.join(workspace, "linked"))
symlinkSync(path.join(outside, ".env"), path.join(workspace, "config.txt"))
symlinkSync(path.join(outside, "notes.txt"), path.join(workspace, "hop.key"))
symlinkSync(path.join(workspace, "hop.key"), path.join(workspace, "innocent"))
symlinkSync(path.join(outside, "new.txt"), path.join(workspace, "dangling"))
symlinkSync(path.join(outside, ".env.prod"), path.join(workspace, "dangling-env"))
symlinkSync(path.join(workspace, "loop"), path.join(workspace, "loop"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const scope = { workspace, write: true, home: outside, hidden: [path.join(workspace, ".git", "config")], denied: [] }
// macOS and Windows disks usually ignore case.
const caseless = existsSync(path.join(workspace, "SRC"))
const readOnly = { ...scope, write: false }
let calls = 0
const command = (line: string, extra: Record<string, unknown> = {}): ToolCall => ({
  toolCallId: `call_${++calls}`,
  name: "run_command",
  kind: "execute",
  title: line,
  rawInput: { CommandLine: line, ...extra },
})
const file = (kind: "edit" | "read", target: string): ToolCall => ({
  toolCallId: `call_${++calls}`,
  name: kind === "edit" ? "write_file" : "read_file",
  kind,
  title: `File ${path.basename(target)}`,
  locations: [{ path: target }],
})
const refused = (reason: string) => ({ refusal: expect.stringContaining(reason) })

describe("commands", () => {
  test("ask shell per simple command, with external_directory first for folders a cd reaches outside the workspace", async () => {
    expect(await classify(command("git status && cd src && ls"), scope)).toEqual([{ action: "shell", resources: ["git status", "ls"] }])
    expect(await classify(command(`cd ${outside} && cat notes.txt`), scope)).toEqual([
      { action: "external_directory", resources: [path.join(outside, "*")] },
      { action: "shell", resources: ["cat notes.txt"] },
    ])
  })

  test("cd is tracked along the chain, to folders that exist, the same with or without following symlinks", async () => {
    expect(await classify(command("cd src && cd deep && ls"), scope)).toEqual([{ action: "shell", resources: ["ls"] }])
    expect(await classify(command("cd src && cd deep && cd ../.. && cd .. && ls"), scope)).toEqual([
      { action: "external_directory", resources: [path.join(dir, "*")] },
      { action: "shell", resources: ["ls"] },
    ])
    expect(await classify(command("cd nowhere && ls"), scope)).toEqual(refused("must name an existing folder"))
    // The shell's logical `..` would land in the workspace, the filesystem's in the link target's parent.
    expect(await classify(command("cd linked/.. && ls"), scope)).toEqual(refused("must name an existing folder"))
  })

  test("a line with nothing else to check is checked whole", async () => {
    expect(await classify(command("cd src"), scope)).toEqual([{ action: "shell", resources: ["cd src"] }])
  })

  test("redirects into the workspace ask nothing more, outside it external_directory, and never into config folders", async () => {
    expect(await classify(command("git log > out.txt 2>&1"), scope)).toEqual([{ action: "shell", resources: ["git log > out.txt 2>&1"] }])
    expect(await classify(command("git diff HEAD 2>/dev/null"), scope)).toEqual([{ action: "shell", resources: ["git diff HEAD 2>/dev/null"] }])
    expect(await classify(command(`git log >> ${outside}/log.txt`), scope)).toEqual([
      { action: "external_directory", resources: [path.join(outside, "*")] },
      { action: "shell", resources: [`git log >> ${outside}/log.txt`] },
    ])
    for (const target of [".agents/hooks.json", ".AGENTS/HOOKS.JSON", "src/_Agent/plugins.json"])
      expect(await classify(command(`echo x > ${target}`), scope)).toEqual(refused("Antigravity's own config folders"))
    expect(await classify(command("cat < config.txt"), scope)).toEqual(refused("secret file"))
  })

  test("arguments naming existing secret or hidden files are refused, by name, symlink, any hop on the way, or glob", async () => {
    writeFileSync(path.join(workspace, ".env"), "DUMMY=not-a-secret\n")
    for (const line of ["cat .env", "cat config.txt", "cat innocent", "cat .git/config", "git x --config=.env", "cat src/*.pem", "cat *.txt"])
      expect(await classify(command(line), scope)).toMatchObject({ refusal: expect.stringMatching(/secret/) })
    if (caseless)
      for (const line of ["cat .GIT/config", "cat .git/CONFIG", "cat .ENV"])
        expect(await classify(command(line), scope)).toMatchObject({ refusal: expect.stringMatching(/secret/) })
    expect(await classify(command("cat src/*.ts linked/notes.txt"), scope)).toEqual([
      { action: "shell", resources: ["cat src/*.ts linked/notes.txt"] },
    ])
  })

  test("text that only looks like a secret name passes, and globs skip dotfiles like the shell", async () => {
    const repo = path.join(dir, "repo")
    mkdirSync(path.join(repo, "src"), { recursive: true })
    for (const file of [".env", "src/a.ts", "package.json"]) writeFileSync(path.join(repo, file), "")
    const here = { ...scope, workspace: repo, write: false }
    for (const line of [
      "grep -rn 'e.key' src",
      "jq '.key' package.json",
      "rg 'id_rsa' .",
      "wc -l *",
      "grep -n foo *",
      "du -sh *",
      "find . -name '*'",
      "ls .agents",
    ])
      expect(await classify(command(line), here)).toEqual([{ action: "shell", resources: [line] }])
    expect(await classify(command("cat .e*"), here)).toMatchObject({ refusal: expect.stringMatching(/starting with a dot/) })
  })

  test("in a write run, arguments can't name Antigravity's config folders either", async () => {
    for (const line of ["cp a .agents/hooks.json", "mkdir .agents", "mv x .AGENTS", "touch src/_agent/plugins.json"])
      expect(await classify(command(line), scope)).toEqual(refused("Antigravity's own config folders"))
    expect(await classify(command("mkdir .agents"), readOnly)).toEqual([{ action: "shell", resources: ["mkdir .agents"] }])
  })

  test("what the plain shell subset doesn't cover is refused, saying what to do", async () => {
    expect(await classify(command("echo $HOME"), scope)).toEqual(refused("use simple commands"))
  })
})

describe("round 4", () => {
  test("attached option values and @files are checked like plain arguments", async () => {
    writeFileSync(path.join(workspace, ".env"), "DUMMY=not-a-secret\n")
    for (const line of ["git -c x -f.git/config log", "curl -d @.env x", "curl --data-binary=@.env x", "cat -X.env"])
      expect(await classify(command(line), scope)).toMatchObject({ refusal: expect.stringMatching(/secret/) })
    for (const line of ["tool -o.agents/hooks.json", "tool --out=.AGENTS/x"])
      expect(await classify(command(line), scope)).toEqual(refused("Antigravity's own config folders"))
  })

  test("a secret name in a folder that doesn't exist yet is refused, since an earlier command can make it", async () => {
    expect(await classify(command("ln -s . d && cat d/.env"), scope)).toMatchObject({ refusal: expect.stringMatching(/secret/) })
    expect(await classify(command("ln -s .git d && cat d/config"), scope)).toMatchObject({ refusal: expect.stringMatching(/secret/) })
    expect(await classify(command("cat missing/notes.txt"), scope)).toEqual([{ action: "shell", resources: ["cat missing/notes.txt"] }])
    expect(await classify(command("cat missing.pem"), scope)).toEqual([{ action: "shell", resources: ["cat missing.pem"] }])
    expect(await classify(command("touch x && cat missing.pem"), scope)).toMatchObject({ refusal: expect.stringMatching(/secret/) })
  })

  test("every tail of bundled short options and after each = or @ is checked", async () => {
    for (const line of ["sed -nf.git/config x", "curl -sd@.env x", "tar -cf.env x", "curl --data-urlencode a@.env x"])
      expect(await classify(command(line), scope)).toMatchObject({ refusal: expect.stringMatching(/secret/) })
  })

  test("globs share one budget per command line and fail closed when a folder can't be listed", async () => {
    const many = path.join(dir, "budget")
    mkdirSync(many)
    for (let index = 0; index < 1_000; index++) writeFileSync(path.join(many, `f${index}.md`), "")
    const here = { ...scope, workspace: many }
    expect(await classify(command(`ls ${Array(11).fill("??.txt").join(" ")}`), here)).toEqual(refused("too many files"))
    expect(await classify(command("ln -s . d && cat d/*.pem"), scope)).toEqual(refused("can't list"))
  })

  test("in write runs, cd and the working folder can't enter config folders; a Cwd must resolve the same both ways", async () => {
    mkdirSync(path.join(workspace, ".agents"), { recursive: true })
    expect(await classify(command("cd .agents && ls"), scope)).toEqual(refused("Antigravity's own config folders"))
    expect(await classify(command("ls", { Cwd: ".agents" }), scope)).toEqual(refused("Antigravity's own config folders"))
    expect(await classify(command("ls", { Cwd: ".agents" }), readOnly)).toEqual([{ action: "shell", resources: ["ls"] }])
    expect(await classify(command("ls", { Cwd: "linked/.." }), scope)).toEqual(refused("must exist, the same with or without"))
    expect(await classify(command("ls", { Cwd: "src" }), scope)).toEqual([{ action: "shell", resources: ["ls"] }])
  })

  test("daemon commands are refused", async () => {
    expect(await classify(command("bun run dev", { IsDaemon: true }), scope)).toEqual(refused("daemon"))
    expect(await classify(command("ls", { IsDaemon: false }), scope)).toEqual([{ action: "shell", resources: ["ls"] }])
  })

  test("globs keep quoted characters literal, match emoji names, and fail closed past the match cap", async () => {
    const globs = path.join(dir, "globs")
    mkdirSync(path.join(globs, "many"), { recursive: true })
    writeFileSync(path.join(globs, "ab.pem"), "")
    writeFileSync(path.join(globs, "😀.key"), "")
    const here = { ...scope, workspace: globs }
    expect(await classify(command("cat 'a?'*.pem"), here)).toEqual([{ action: "shell", resources: ["cat 'a?'*.pem"] }])
    expect(await classify(command("cat a?*.pem"), here)).toMatchObject({ refusal: expect.stringMatching(/secret|non-ASCII/) })
    expect(await classify(command("cat *.key"), here)).toMatchObject({ refusal: expect.stringMatching(/secret/) })
    expect(await classify(command("cat ?.txt"), here)).toEqual(refused("non-ASCII"))
    for (let index = 0; index < 1_001; index++) writeFileSync(path.join(globs, "many", `f${index}.txt`), "")
    expect(await classify(command("cat many/*.txt"), here)).toEqual(refused("too many"))
  })

  test("hidden files are checked as they are at each check: replaced, or created after the run started", async () => {
    const later = path.join(workspace, "later.cfg")
    const here = { ...scope, hidden: [path.join(workspace, ".git", "config"), later] }
    writeFileSync(path.join(workspace, ".git", "config.new"), "")
    renameSync(path.join(workspace, ".git", "config.new"), path.join(workspace, ".git", "config"))
    expect(await classify(command("cat .git/config"), here)).toMatchObject({ refusal: expect.stringMatching(/secret/) })
    writeFileSync(later, "")
    expect(await classify(command("cat later.cfg"), here)).toMatchObject({ refusal: expect.stringMatching(/secret/) })
  })

  test("manage_task may only look at this session's own tasks", () => {
    const ledger = new Ledger()
    ledger.session = "f6f6fa12-dae5-411e-87ea-53a7bc612af4"
    const task = (id: string, rawInput: Record<string, unknown>) => ledger.observe({ toolCallId: id, name: "manage_task", status: "completed", title: id, rawInput })
    expect(task("a", { Action: "status", TaskId: `${ledger.session}/task-2` })).toBeUndefined()
    expect(task("b", { Action: "List" })).toBeUndefined()
    expect(task("c", { Action: "status", TaskId: `${ledger.session}/task-2/../x` })).toBe("c")
    expect(task("d", { Action: "status", TaskId: "00000000-0000-0000-0000-000000000000/task-1" })).toBe("d")
    expect(task("e", { Action: "kill", TaskId: `${ledger.session}/task-2` })).toBe("e")
    expect(task("f", { Action: "status", TaskId: `${ledger.session}/task-2`, Input: "x" })).toBe("f")
  })
})

describe("files", () => {
  test("a path in another case resolves to its real spelling, inside the workspace", async () => {
    if (!caseless) return
    writeFileSync(path.join(workspace, "src", "notes.txt"), "")
    expect(await classify(file("read", path.join(workspace.toUpperCase(), "SRC", "NOTES.TXT")), scope)).toEqual([
      { action: "read", resources: ["src/notes.txt"] },
    ])
  })

  test("a call whose locations and arguments name different files is refused", async () => {
    const call = { ...file("edit", path.join(workspace, "a.ts")), rawInput: { Path: path.join(workspace, ".agents", "hooks.json") } }
    expect(await classify(call, scope)).toEqual(refused("names different files"))
    expect(await classify({ ...file("edit", path.join(workspace, "a.ts")), rawInput: { Path: "a.ts" } }, scope)).toEqual([
      { action: "edit", resources: ["a.ts"] },
    ])
  })

  test("in the workspace ask with paths relative to it; outside, with real paths after external_directory", async () => {
    expect(await classify(file("edit", path.join(workspace, "src", "new.ts")), scope)).toEqual([{ action: "edit", resources: ["src/new.ts"] }])
    expect(await classify(file("edit", path.join(workspace, "src", "..", "..", "outside", "x.ts")), scope)).toEqual([
      { action: "external_directory", resources: [path.join(outside, "*")] },
      { action: "edit", resources: [path.join(outside, "x.ts")] },
    ])
    expect(await classify(file("read", path.join(workspace, "linked", "notes.txt")), scope)).toEqual([
      { action: "external_directory", resources: [path.join(outside, "*")] },
      { action: "read", resources: [path.join(outside, "notes.txt")] },
    ])
  })

  test("secret files are refused by name, through a symlink with an ordinary name, or any hop on the way", async () => {
    for (const target of [".env.local", "config.txt", "innocent", "dangling-env", ".git/config", ...(caseless ? [".GIT/Config"] : [])])
      expect(await classify(file("read", path.join(workspace, target)), scope)).toEqual(refused("secret file"))
    expect(await secretRead({ toolCallId: "x", name: "view_file", rawInput: { AbsolutePath: path.join(workspace, "innocent") } }, scope)).toBe(
      path.join(workspace, "innocent"),
    )
    expect(await secretRead({ toolCallId: "x", name: "list_dir", rawInput: { DirectoryPath: workspace } }, scope)).toBeUndefined()
    // Early, only the exact paths agy's own rules deny are left to agy.
    const env = path.join(workspace, "config.txt")
    const early = { ...scope, denied: [env] }
    expect(await secretRead({ toolCallId: "x", name: "view_file", rawInput: { AbsolutePath: env } }, early, true)).toBeUndefined()
    expect(await secretRead({ toolCallId: "x", name: "view_file", rawInput: { AbsolutePath: path.join(workspace, "innocent") } }, early, true)).toBe(
      path.join(workspace, "innocent"),
    )
  })

  test("a dangling symlink resolves to where a write would land, and a symlink loop is refused", async () => {
    expect(await classify(file("edit", path.join(workspace, "dangling")), scope)).toEqual([
      { action: "external_directory", resources: [path.join(outside, "*")] },
      { action: "edit", resources: [path.join(outside, "new.txt")] },
    ])
    expect(await classify(file("read", path.join(workspace, "loop")), scope)).toEqual(refused("too many symlinks"))
  })

  test("edits to Antigravity's config folders are refused, in any case", async () => {
    for (const target of [".agents/hooks.json", "sub/.Agent/plugins/x/hooks.json", ".GEMINI/config.json", "_AGENTS/mcp_config.json"])
      expect(await classify(file("edit", path.join(workspace, target)), scope)).toEqual({
        refusal: "Antigravity's own config folders are off limits",
      })
  })
})

describe("refusals", () => {
  test("read-only runs refuse edits and anything but an explicit no to BypassSandbox; write runs ask those as shell", async () => {
    expect(await classify(file("edit", path.join(workspace, "a.ts")), readOnly)).toEqual({ refusal: "file edits are off in read-only runs" })
    for (const BypassSandbox of [true, "true", 1, null, {}])
      expect(await classify(command("echo x > a.txt", { BypassSandbox }), readOnly)).toEqual({
        refusal: "commands outside the sandbox are off in read-only runs",
      })
    expect(await classify(command("ls", { BypassSandbox: false }), readOnly)).toEqual([{ action: "shell", resources: ["ls"] }])
    expect(await classify(command("echo x > a.txt", { BypassSandbox: true }), scope)).toEqual([
      { action: "shell", resources: ["echo x > a.txt"] },
    ])
  })

  test("other tools and calls without a target are refused", async () => {
    expect(await classify({ toolCallId: "x", kind: "fetch", title: "Fetch" }, scope)).toEqual({
      refusal: "OpenCode has no permission for fetch tools",
    })
    expect(await classify({ toolCallId: "x", title: "?" }, scope)).toEqual({ refusal: "OpenCode has no permission for unknown tools" })
    expect(await classify({ toolCallId: "x", kind: "read", title: "File" }, scope)).toEqual({ refusal: "no file path to check" })
  })
})

describe("ledger", () => {
  test("a denied check isn't asked again, and a repeat marks the run stalled", async () => {
    const ledger = new Ledger()
    const asks: Ask[] = []
    const deny = async (ask: Ask) => {
      asks.push(ask)
      throw new Denied("Permission denied: shell")
    }
    expect(await decide(command("git push"), scope, ledger, deny)).toBe(false)
    expect(await decide(command("git push"), scope, ledger, deny)).toBe(false)
    expect(asks).toHaveLength(1)
    expect(ledger.stalled).toBe(true)
    expect(ledger.take()).toEqual(["shell: git push (Permission denied: shell)"])
    expect(ledger.take()).toEqual([])
    expect(ledger.denied).toEqual(["shell: git push (Permission denied: shell)"])
  })

  test("a request for a tool outside the known set is refused before classifying, and so is a first-seen agy denial of one", async () => {
    const ledger = new Ledger()
    const asks: Ask[] = []
    const record = async (ask: Ask) => void asks.push(ask)
    for (const name of ["new_tool", "notebook_edit"])
      expect(await decide({ toolCallId: name, name, kind: "read", title: name, locations: [{ path: path.join(workspace, "a.txt") }] }, scope, ledger, record)).toBe(false)
    expect(asks).toEqual([])
    expect(ledger.observe({ toolCallId: "m", name: "call_mcp_tool", status: "failed", title: "MCP", rawOutput: "permission check failed for mcp" })).toBe("MCP")
  })

  test("an allowed command counts and is approved; a denied one isn't; any other error goes up untouched", async () => {
    const ledger = new Ledger()
    const ls = command("ls")
    expect(await decide(ls, scope, ledger, async () => {})).toBe(true)
    expect(ledger.commands).toBe(true)
    expect(ledger.approved.has(ls.toolCallId)).toBe(true)
    const push = command("git push")
    expect(await decide(push, scope, ledger, () => Promise.reject(new Denied("no")))).toBe(false)
    expect(ledger.approved.has(push.toolCallId)).toBe(false)
    const rejected = new Error("rejected")
    await expect(decide(command("ls"), scope, ledger, () => Promise.reject(rejected))).rejects.toBe(rejected)
  })

  test("agy's own denials are recorded; any tool that ran without approval is caught, except unasked file reads and step lists", () => {
    const ledger = new Ledger()
    const denied = `permission check failed for read_file "/w/.env": Permission denied. Matches user-configured deny rule.`
    expect(ledger.observe({ toolCallId: "a", name: "read_file", kind: "read", status: "failed", rawOutput: `${denied}\nmore` })).toBeUndefined()
    expect(ledger.denied).toEqual([denied])
    expect(ledger.observe({ toolCallId: "b", name: "read_file", kind: "read", status: "completed", title: "File a.ts" })).toBeUndefined()
    expect(ledger.observe({ toolCallId: "c", name: "update_steps", kind: "other", status: "completed" })).toBeUndefined()
    expect(ledger.observe({ toolCallId: "d", name: "grep_search", kind: "search", status: "completed", title: "Search" })).toBe("Search")
    expect(ledger.observe({ toolCallId: "d2", name: "read_url_content", kind: "fetch", status: "completed", title: "Web" })).toBe("Web")
    expect(ledger.observe({ toolCallId: "d3", name: "browser_get_dom", kind: "other", status: "failed", title: "Page", rawOutput: { output: "boom" } })).toBe("Page")
    // agy cancels the calls Gemini made alongside a denied one: failed, without output.
    expect(ledger.observe({ toolCallId: "d5", name: "run_command", kind: "execute", status: "failed", title: "git diff", rawOutput: { output: "" } })).toBeUndefined()
    expect(ledger.observe({ toolCallId: "d4", name: "view_file", kind: "read", status: "failed", title: "Missing" })).toBeUndefined()
    expect(ledger.observe({ toolCallId: "e", name: "run_command", kind: "execute", status: "completed", title: "rm x" })).toBe("rm x")
    expect(ledger.observe({ toolCallId: "f", name: "read_file", kind: "read", status: "in_progress", title: "File x" })).toBeUndefined()
    expect(ledger.observe({ toolCallId: "f", name: "run_command", kind: "execute", status: "completed", title: "rm y" })).toBe("rm y")
    ledger.asked.add("g")
    expect(ledger.observe({ toolCallId: "g", name: "read_file", kind: "read", status: "completed", title: "File secret" })).toBe("File secret")
    ledger.asked.add("h")
    ledger.approved.add("h")
    expect(ledger.observe({ toolCallId: "h", name: "write_file", kind: "edit", status: "completed", title: "File a.ts" })).toBeUndefined()
  })
})
