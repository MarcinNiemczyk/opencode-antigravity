import { execFile, spawn, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { accessSync, constants, statSync } from "node:fs"
import { lstat, mkdir, readFile, readdir, readlink, realpath, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import {
  CLOSED,
  Initialized,
  PermissionRequest,
  Prompted,
  RpcError,
  Session,
  connect,
  decoder,
  type Connection,
  type SessionUpdate,
  type ToolCall,
  type Usage,
} from "./acp.ts"
import {
  REPAIR,
  STOP_TOOLS,
  acpArgs,
  agyData,
  followUp,
  parseAnswer,
  parseModels,
  promptText,
  quota,
  runSettings,
  tidyError,
  type Brief,
} from "./agy.ts"
import { hookFile } from "./customizations.ts"
import { Ledger, decide, inside, secretRead, type Authorize, type Scope } from "./permission.ts"
import { secretFiles } from "./secrets.ts"

export type Status = "done" | "failed" | "stopped" | "quota"
export type Access = "read" | "edit" | "commands"

export interface Report {
  readonly status: Status
  readonly result: string
  readonly data?: unknown
  readonly conversation: string
  readonly model: string
  readonly access: readonly Access[]
  readonly changed: readonly string[]
  readonly denied: readonly string[]
  readonly usage: {
    readonly inputTokens: number
    readonly outputTokens: number
    readonly thinkingTokens: number
    readonly cachedTokens: number
    readonly seconds: number
  }
  readonly resetsAt?: string
}

export interface Progress {
  readonly state: "queued" | "running"
  readonly tool?: string
  readonly steps: number
}

export interface Run extends Brief {
  readonly agy: string
  readonly cwd: string
  /** Asks OpenCode about each action Gemini wants to take. */
  readonly authorize: Authorize
  /** agy's data folder, where the run's settings folder goes. */
  readonly data?: string
  readonly signal?: AbortSignal
  readonly progress?: (update: Progress) => void
}

const executable = (file: string) => {
  try {
    if (!statSync(file).isFile()) return false
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** The user's own agy: PATH first, then the installer's default, since GUI apps often start with a bare PATH. */
export function findAgy(env: NodeJS.ProcessEnv = process.env) {
  const names = process.platform === "win32" ? ["agy.exe", "agy"] : ["agy"]
  const dirs = [...(env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute), path.join(homedir(), ".local", "bin")]
  return dirs.flatMap((dir) => names.map((name) => path.join(dir, name))).find(executable)
}

async function exec(file: string, args: readonly string[], cwd?: string, timeout = 60_000) {
  const maxBuffer = 64 * 1024 * 1024
  // Bun's node:child_process can emit 'exit' and 'close' before execFile attaches its callback: https://github.com/oven-sh/bun/issues/45483
  if (typeof Bun !== "undefined") {
    const child = Bun.spawn([file, ...args], { cwd, stdout: "pipe", stderr: "pipe", maxBuffer, timeout })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).arrayBuffer(),
      new Response(child.stderr).arrayBuffer(),
    ])
    if (stdout.byteLength > maxBuffer || stderr.byteLength > maxBuffer) throw new Error(`${file} exceeded the output limit`)
    if (code !== 0) throw new Error(Buffer.from(stderr).toString("utf8").trim() || `${file} exited with ${child.signalCode ?? code}`)
    return Buffer.from(stdout).toString("utf8")
  }
  return new Promise<string>((resolve, reject) =>
    execFile(file, args, { cwd, maxBuffer, timeout }, (error, stdout, stderr) =>
      error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout),
    ),
  )
}

export async function listModels(agy: string) {
  const models = parseModels(await exec(agy, ["models"]))
  if (models.length === 0) throw new Error("agy listed no models. Run `agy` once to sign in.")
  return models
}

/** Runs at most `limit` at once, and never two holding the same key. Waiters that fit go first; nothing is retried. */
export class Gate {
  private running = 0
  private readonly held = new Set<string>()
  private readonly waiting: { keys: readonly string[]; admit: () => void }[] = []

  constructor(private readonly limit: number) {}

  acquire(keys: readonly string[], signal?: AbortSignal) {
    return new Promise<() => void>((resolve, reject) => {
      const waiter = {
        keys,
        admit: () => {
          signal?.removeEventListener("abort", abort)
          this.running++
          for (const key of keys) this.held.add(key)
          let released = false
          resolve(() => {
            if (released) return
            released = true
            this.running--
            for (const key of keys) this.held.delete(key)
            this.drain()
          })
        },
      }
      const abort = () => {
        this.waiting.splice(this.waiting.indexOf(waiter), 1)
        reject(signal?.reason)
      }
      if (signal?.aborted) return reject(signal.reason)
      signal?.addEventListener("abort", abort, { once: true })
      this.waiting.push(waiter)
      this.drain()
    })
  }

  private drain() {
    for (const waiter of [...this.waiting]) {
      if (this.running >= this.limit) return
      if (waiter.keys.some((key) => this.held.has(key))) continue
      this.waiting.splice(this.waiting.indexOf(waiter), 1)
      waiter.admit()
    }
  }
}

interface Shared {
  readonly gate: Pick<Gate, "acquire">
  readonly live: Set<ChildProcess>
}

const SHARED = Symbol.for("opencode-antigravity")

// OpenCode can load the plugin more than once in one process (a module per location), so the run limit, the write
// locks and the processes to kill on exit live on the process, not the module.
function shared(): Shared {
  const holder: Record<symbol, Shared | undefined> = globalThis
  const existing = holder[SHARED]
  if (existing) return existing
  const created: Shared = { gate: new Gate(2), live: new Set() }
  holder[SHARED] = created
  process.once("exit", () => created.live.forEach((child) => kill(child, "SIGKILL")))
  return created
}

function kill(child: ChildProcess, name: NodeJS.Signals) {
  if (!child.pid) return
  if (process.platform === "win32") return void execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], () => {})
  try {
    process.kill(-child.pid, name)
  } catch {}
}

async function gitRoot(cwd: string) {
  return exec("git", ["rev-parse", "--show-toplevel"], cwd).then(
    (out) => out.replace(/\n$/, ""),
    () => undefined,
  )
}

const GIT = ["--no-optional-locks", "-c", "core.fsmonitor=false"]

interface Snapshot {
  readonly head?: string
  readonly files: Map<string, string>
}

async function identity(file: string) {
  const info = await lstat(file).catch(() => undefined)
  if (!info) return "gone"
  if (info.isSymbolicLink()) return `link:${await readlink(file).catch(() => "")}`
  return `${info.size}:${info.mtimeMs}`
}

const names = (out: string) => out.split("\0").filter(Boolean)

// HEAD plus every tracked and untracked file's identity, from git commands that never run repo-configured helpers:
// `git status` can run clean filters, and Gemini may edit .git/config. Undefined when git can't say.
async function snapshot(root: string | undefined): Promise<Snapshot | undefined> {
  if (!root) return undefined
  const [head, tracked, untracked] = await Promise.all([
    exec("git", [...GIT, "rev-parse", "--verify", "--quiet", "HEAD"], root).then(
      (sha) => sha.trim(),
      () => undefined,
    ),
    exec("git", [...GIT, "ls-files", "-z"], root).catch(() => undefined),
    exec("git", [...GIT, "ls-files", "-z", "--others", "--exclude-standard"], root).catch(() => undefined),
  ])
  if (tracked === undefined || untracked === undefined) return undefined
  const files = [...new Set([...names(tracked), ...names(untracked)])]
  const states = await Promise.all(files.map(async (file) => [file, await identity(path.join(root, file))] as const))
  return { ...(head ? { head } : {}), files: new Map(states) }
}

async function changes(root: string | undefined, before: Snapshot | undefined) {
  const after = await snapshot(root)
  if (!root || !before || !after) return []
  const { files } = before
  const dirty = [...new Set([...files.keys(), ...after.files.keys()])].filter((file) => files.get(file) !== after.files.get(file))
  const committed =
    after.head && after.head !== before.head
      ? await exec(
          "git",
          before.head
            ? [...GIT, "diff", "--name-only", "-z", "--no-renames", before.head, after.head]
            : [...GIT, "ls-tree", "-r", "--name-only", "-z", after.head],
          root,
        ).then(names, () => [])
      : []
  return [...new Set([...dirty, ...committed])].sort()
}

function deadline<T>(promise: Promise<T>, ms: number) {
  return Promise.race([promise, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ms).unref())])
}

/** Resolves `ms` after `signal` aborts, and never if it doesn't. */
function afterStop(signal: AbortSignal | undefined, ms: number) {
  return new Promise<undefined>((resolve) => {
    const start = () => setTimeout(() => resolve(undefined), ms).unref()
    if (signal?.aborted) start()
    else signal?.addEventListener("abort", start, { once: true })
  })
}

function tail(text: string, lines = 20) {
  return text.trim().split("\n").slice(-lines).join("\n")
}

// agy gets SIGTERM and stops the commands it started (each in a process group of its own), which took it about 3.5s
// live; whatever is still in its group after this gets SIGKILL.
const GRACE_MS = 10_000
// OpenCode interrupts a stopped call about 5s after Stop, so a stopped report is out by then, finished or not.
const STOP_BUDGET_MS = 4_000

export async function run(input: Run): Promise<Report> {
  if (input.signal?.aborted) return report(input, { status: "stopped", result: "Stopped before Gemini started." })
  const root = await gitRoot(input.cwd)
  const repo = await realpath(root ?? input.cwd).catch(() => input.cwd)
  const keys = [...(input.write ? [`write:${repo}`] : []), ...(input.conversation ? [`conversation:${input.conversation}`] : [])]
  input.progress?.({ state: "queued", steps: 0 })
  const release = await shared()
    .gate.acquire(keys, input.signal)
    .catch(() => undefined)
  if (!release) return report(input, { status: "stopped", result: "Stopped before Gemini started." })
  let worker: Promise<unknown> = Promise.resolve()
  try {
    return await execute(input, root, repo, (exited) => (worker = exited))
  } finally {
    // A stopped report can return before agy exits; the slot and the repo stay held until it does.
    void worker.then(release)
  }
}

const SETTINGS = "opencode-"
const OWNER = "opencode-owner.json"

/** Writes the run's agy settings to a private folder of their own in agy's data folder, marked with this process. */
async function settingsFolder(data: string, settings: unknown) {
  const name = `${SETTINGS}${randomUUID()}`
  const dir = path.join(data, name)
  const remove = () => rm(dir, { recursive: true, force: true })
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(path.join(dir, OWNER), JSON.stringify({ pid: process.pid }), { mode: 0o600 })
    await writeFile(path.join(dir, "settings.json"), JSON.stringify(settings), { mode: 0o600 })
    return { name, remove }
  } catch (error) {
    await remove()
    throw error
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM"
  }
}

const owner = (text: string) => {
  const pid: unknown = JSON.parse(text).pid
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : undefined
}

/** Removes the settings folders this plugin made for runs whose OpenCode process is gone, say because it was killed. */
export async function sweepSettings(data = agyData()) {
  const entries = await readdir(data, { withFileTypes: true }).catch(() => [])
  await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(SETTINGS))
      .map(async (entry) => {
        const dir = path.join(data, entry.name)
        const pid = await readFile(path.join(dir, OWNER), "utf8")
          .then(owner)
          .catch(() => undefined)
        if (pid !== undefined && !alive(pid)) await rm(dir, { recursive: true, force: true })
      }),
  )
}

/** The repository's real git folder, which a worktree shares with the main checkout. */
function commonDir(cwd: string) {
  return exec("git", [...GIT, "rev-parse", "--git-common-dir"], cwd)
    .then((out) => realpath(path.resolve(cwd, out.trim())))
    .catch(() => undefined)
}

// Credentials in git's config would reach Gemini through any git command it runs: a password or token in a URL's
// userinfo (in a value, or in a key's subsection like url.<base>.insteadOf or http.<url>.sslVerify), or a credential key.
const TOKEN = /^(?:ghp_|github_pat_|gho_|glpat-|xox)/
const URL_AUTHORITY = /[a-z][a-z0-9+.-]*:\/\/([^/?#\s]*)/gi

function leaks(text: string) {
  for (const [, authority = ""] of text.matchAll(URL_AUTHORITY)) {
    const at = authority.lastIndexOf("@")
    if (at < 0) continue
    const userinfo = authority.slice(0, at)
    if (userinfo.includes(":") || userinfo.length >= 20 || TOKEN.test(userinfo)) return true
  }
  return false
}

function credential(key: string) {
  const name = key.toLowerCase()
  const last = name.split(".").at(-1)
  return last === "extraheader" || last === "password" || last === "token" || (last === "smtppass" && name.startsWith("sendemail."))
}

/** Why git's effective config, as seen from `cwd` with includes and worktree config, can't go near Gemini, if it can't. */
async function credentials(cwd: string) {
  const out = await exec("git", [...GIT, "config", "--list", "--includes", "-z"], cwd).catch((error: unknown) =>
    // Without git, no git command can read the config either.
    error instanceof Error && "code" in error && error.code === "ENOENT" ? "" : undefined,
  )
  if (out === undefined)
    return `Couldn't read git's config in ${cwd} to check it for credentials. Fix the config (\`git config --list\`), or run Gemini somewhere else.`
  for (const entry of out.split("\0").filter(Boolean)) {
    const split = entry.indexOf("\n")
    const key = split < 0 ? entry : entry.slice(0, split)
    const value = split < 0 ? "" : entry.slice(split + 1)
    if (credential(key) || leaks(key) || leaks(value))
      // Only the section and field: a subsection can hold the credential itself (`[http "https://x/?token=…"]`).
      return `git's config in ${cwd} has credentials in \`${key.split(".")[0]}.${key.split(".").at(-1)}\`, which Gemini's git commands could read. Move them to a credential helper, or run Gemini somewhere else.`
  }
  return undefined
}

const hooked = (hook: string) =>
  `Antigravity would run what ${hook} sets up (hooks, plugins or MCP servers) without asking OpenCode. Remove it, or run Gemini somewhere else.`

const failure = (error: unknown) => (error instanceof Error ? error : new Error(String(error)))

// Without CDPATH, a relative `cd` goes where the permission check resolved it.
function agyEnv(cwd: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PWD: cwd }
  delete env.CDPATH
  return env
}

async function execute(
  input: Run,
  root: string | undefined,
  repo: string,
  hold: (exited: Promise<unknown>) => void,
): Promise<Report> {
  const workspace = await realpath(input.cwd).catch(() => input.cwd)
  const [before, secrets, git] = await Promise.all([
    snapshot(root),
    secretFiles([repo, ...(input.folders ?? [])]).catch(failure),
    commonDir(workspace),
  ])
  if (secrets instanceof Error) return report(input, { status: "failed", result: secrets.message })
  // A worktree's repository lives outside it, and agy's sandbox can't read it unless it's added: git fails with 128.
  const dirs = git && !input.write && !inside(workspace, git) ? [git] : []
  const places = [...new Set([workspace, ...(input.folders ?? []), ...dirs])]
  const guard = () => hookFile(places, root ? repo : undefined).then((hook) => hook && hooked(hook), (error: unknown) => failure(error).message)
  let hook = await guard()
  for (const dir of [workspace, ...(input.folders ?? [])]) hook ??= await credentials(dir)
  if (hook) return report(input, { status: "failed", result: hook })
  // A repository's config can hold credentials in remote URLs. agy's sandbox applies its read_file denies to commands
  // too, and git can't run without its config, so the config is kept from Gemini's own tools and arguments only.
  const hidden = [...secrets, ...(git ? [path.join(git, "config")] : [])]
  let rules: ReturnType<typeof runSettings>
  try {
    rules = runSettings(input, secrets)
  } catch (error) {
    return report(input, { status: "failed", result: failure(error).message })
  }
  const settings = await settingsFolder(input.data ?? agyData(), rules).catch(failure)
  if (settings instanceof Error)
    return report(input, { status: "failed", result: `Could not write agy's settings: ${settings.message}` })
  if (input.signal?.aborted) {
    await settings.remove()
    return report(input, { status: "stopped", result: "Stopped before Gemini started." })
  }
  const { live } = shared()
  const started = Date.now()
  let child: ChildProcess
  try {
    child = spawn(input.agy, acpArgs(input, settings.name, [...(input.folders ?? []), ...dirs]), {
      cwd: input.cwd,
      env: agyEnv(input.cwd),
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    })
  } catch (error) {
    await settings.remove()
    return report(input, { status: "failed", result: `Could not start agy: ${failure(error).message}` })
  }
  live.add(child)

  let ended: number | undefined
  let escalate: ReturnType<typeof setTimeout> | undefined
  // The leader was just reaped, so its group ID can't have been reused while anything is left in the group.
  const end = () => {
    if (ended !== undefined) return
    ended = Date.now()
    clearTimeout(escalate)
    if (live.delete(child) && process.platform !== "win32") kill(child, "SIGKILL")
  }
  const exited = new Promise<{ code: number | null; error?: Error }>((resolve) => {
    child.once("error", (error) => {
      end()
      resolve({ code: null, error })
    })
    child.once("exit", (code) => {
      end()
      resolve({ code })
    })
    if (child.exitCode !== null || child.signalCode !== null) {
      end()
      resolve({ code: child.exitCode })
    }
  })
  hold(exited)
  const removed = exited.then(settings.remove).catch(() => {})
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()))
  const gaveUp = afterStop(input.signal, STOP_BUDGET_MS)

  // agy stays up between turns, so the run ends it, along with what it left running in its group.
  const terminate = () => {
    if (ended !== undefined || escalate) return
    child.stdin?.end()
    kill(child, "SIGTERM")
    escalate = setTimeout(() => ended === undefined && kill(child, "SIGKILL"), GRACE_MS)
    escalate.unref()
  }

  let stderr = ""
  child.stderr?.setEncoding("utf8")
  child.stderr?.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-64 * 1024)
  })
  const scope: Scope = { workspace, write: input.write ?? false, home: homedir(), hidden, denied: secrets }
  const conversation = new Conversation(connect(child), input, scope, terminate, () => stderr, guard)
  const stop = () => conversation.halt()
  if (input.signal?.aborted) stop()
  else input.signal?.addEventListener("abort", stop, { once: true })
  input.progress?.({ state: "running", steps: 0 })

  const outcome = await Promise.race([conversation.run(), gaveUp])
  input.signal?.removeEventListener("abort", stop)
  terminate()
  const exit = await Promise.race([exited, gaveUp])
  const canSnapshot = exit && (await Promise.race([Promise.all([deadline(closed, 2_000), removed]), gaveUp]))
  child.stdout?.destroy()
  child.stderr?.destroy()
  const changed = canSnapshot ? ((await Promise.race([changes(root, before), gaveUp])) ?? []) : []
  if (conversation.fatal !== undefined) throw conversation.fatal
  const { ledger } = conversation
  const base = {
    conversation: conversation.session ?? input.conversation ?? "",
    changed,
    denied: ledger.denied,
    commands: ledger.commands,
    usage: { ...conversation.usage(), seconds: ((ended ?? Date.now()) - started) / 1000 },
  }
  if (outcome?.status === "done") return report(input, { ...base, ...outcome })
  if (input.signal?.aborted) return report(input, { ...base, status: "stopped", result: "Stopped by the user before Gemini finished." })
  if (exit?.error)
    return report(input, { ...base, status: "failed", result: `Could not start agy (${input.agy}): ${exit.error.message}` })
  return report(input, { ...base, ...(outcome ?? { status: "failed", result: "agy stopped answering." }) })
}

type Outcome = Pick<Report, "status" | "result" | "data" | "resetsAt">

const readAlone = (file: string) => `agy read ${file} on its own, which OpenCode keeps from Gemini, so the run was stopped.`

const MAX_FOLLOW_UPS = 5
const CANCELLED = { outcome: { outcome: "cancelled" } }

const decodeInitialized = decoder(Initialized)
const decodeSession = decoder(Session)
const decodePrompted = decoder(Prompted)
const decodePermission = decoder(PermissionRequest)

/** One run's ACP session with agy: the turns, OpenCode's answers to agy's permission requests, and the report. */
class Conversation {
  readonly ledger = new Ledger()
  session: string | undefined
  /** A plain rejection from OpenCode, which must end the step: the run throws it once agy is gone. */
  fatal: unknown
  private failure: string | undefined
  private halted = false
  private readonly halting = Promise.withResolvers<void>()
  private readonly messages = new Map<string, string>()
  private readonly tools = new Set<string>()
  private tool: string | undefined
  private readonly totals: Totals = { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cachedTokens: 0 }
  private current: Usage | undefined
  private turns = 0
  private readonly checks = new Set<Promise<void>>()
  /** What came after each update of a tool call, in order, recorded as it arrived. */
  private readonly history = new Map<string, ("pending" | "request" | "other")[]>()
  /** Secret files unasked calls named before they finished, by call: a request or a `pending` update clears one. */
  private readonly held = new Map<string, string>()

  constructor(
    private readonly connection: Connection,
    private readonly input: Run,
    private readonly scope: Scope,
    private readonly end: () => void,
    private readonly stderr: () => string,
    /** Why the run can't go on, like hooks that appeared since it started. */
    private readonly guard: () => Promise<string | undefined>,
  ) {
    connection.onRequest((method, params) => (method === "session/request_permission" ? this.permit(params) : undefined))
    connection.onUpdate((update) => this.update(update))
  }

  /** Ends the conversation: cancels the turn, answers open permission requests cancelled, then ends agy. */
  halt() {
    if (this.halted) return
    this.halted = true
    if (this.session) this.connection.notify("session/cancel", { sessionId: this.session })
    this.halting.resolve()
    setImmediate(this.end)
  }

  usage() {
    const usage = { ...this.totals }
    add(usage, this.current)
    return usage
  }

  async run(): Promise<Outcome> {
    try {
      return await this.talk()
    } catch (error) {
      if (this.halted) return this.ended()
      return failed(error, this.stderr())
    }
  }

  private async talk(): Promise<Outcome> {
    const initialized = decodeInitialized(
      await this.connection.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }),
    )
    const version = initialized?.agentInfo?.version ?? "unknown"
    if (initialized?.protocolVersion !== 1)
      return { status: "failed", result: `agy ${version} doesn't speak ACP version 1, the version this plugin knows.` }
    const { conversation, cwd } = this.input
    const opened = decodeSession(
      await this.connection.request(conversation ? "session/resume" : "session/new", {
        ...(conversation ? { sessionId: conversation } : {}),
        cwd,
        mcpServers: [],
      }),
    )
    this.session = opened?.sessionId ?? conversation
    this.ledger.session = this.session
    if (!this.session) return { status: "failed", result: `agy ${version} opened a session without an ID.` }
    if (opened?.modes?.currentModeId !== "default") await this.defaultMode()
    // A resumed session comes back on the user's default model.
    await this.connection.request("session/set_model", { sessionId: this.session, modelId: this.input.model })
    let text = promptText(this.input)
    let stop = await this.turn(text)
    for (let count = 0; count < MAX_FOLLOW_UPS && text !== STOP_TOOLS && stop !== "cancelled" && !this.halted; count++) {
      const denials = this.ledger.take()
      if (!denials.length) break
      const hook = await this.guard()
      if (hook) this.fail(hook)
      if (this.halted) break
      text = this.ledger.stalled ? STOP_TOOLS : followUp(denials)
      stop = await this.turn(text)
    }
    if (this.halted || stop === "cancelled") return this.ended()
    const answer = this.answer()
    if (!answer) return { status: "failed", result: "Gemini ended without a final answer." }
    if (this.input.schema === undefined) return { status: "done", result: answer }
    const parsed = parseAnswer(answer) ?? (await this.repair())
    if (this.halted) return this.ended()
    if (!parsed) return { status: "failed", result: `Gemini's answer isn't the JSON the schema asks for:\n${this.answer()}` }
    return { status: "done", result: this.answer() ?? answer, data: parsed.data }
  }

  private async repair() {
    const hook = await this.guard()
    if (hook) this.fail(hook)
    if (this.halted) return undefined
    const stop = await this.turn(REPAIR)
    const answer = this.answer()
    return stop === "cancelled" || this.halted || !answer ? undefined : parseAnswer(answer)
  }

  private ended(): Outcome {
    return { status: this.failure ? "failed" : "stopped", result: this.failure ?? "Gemini was interrupted before it finished." }
  }

  private async turn(text: string) {
    this.turns++
    const prompted = decodePrompted(
      await this.connection.request("session/prompt", { sessionId: this.session, prompt: [{ type: "text", text }] }),
    )
    add(this.totals, prompted?.usage ?? this.current)
    this.current = undefined
    await this.settle()
    const open = this.ledger.open()
    if (open && !this.halted) this.fail(`agy left \`${open}\` running without asking OpenCode, so the run was stopped.`)
    const [held] = this.held.values()
    if (held && !this.halted) this.fail(readAlone(held))
    const hook = this.halted ? undefined : await this.guard()
    if (hook) this.fail(hook)
    return prompted?.stopReason
  }

  /** Gemini's last message with any text in it. */
  private answer() {
    return [...this.messages.values()]
      .map((message) => message.trim())
      .filter(Boolean)
      .at(-1)
  }

  private fail(reason: string) {
    this.failure ??= reason
    this.halt()
  }

  // agy's other modes approve edits and commands without asking.
  private async defaultMode() {
    await this.connection
      .request("session/set_mode", { sessionId: this.session, modeId: "default" })
      .catch(() => this.fail("agy left its default mode, where it asks before acting, and wouldn't go back."))
  }

  private update(update: SessionUpdate) {
    if (update.sessionUpdate === "agent_message_chunk") {
      const id = update.messageId ?? `turn-${this.turns}`
      this.messages.set(id, (this.messages.get(id) ?? "") + (update.content.text ?? ""))
    } else if (update.sessionUpdate === "usage_update") {
      this.current = update._meta?.antigravity?.turnUsage ?? this.current
    } else if (update.sessionUpdate === "current_mode_update") {
      // Before the first prompt it can still be put back; during a turn it may already have acted.
      if (update.currentModeId === "default") return
      if (this.turns === 0) void this.defaultMode()
      else this.fail(`agy switched to its ${update.currentModeId} mode, where it acts without asking, so the run was stopped.`)
    } else {
      this.progress(update.toolCallId, update.name ?? undefined)
      const ran = this.ledger.observe(update)
      if (ran) return this.fail(`agy approved \`${ran}\` on its own, without asking OpenCode, so the run was stopped.`)
      const id = update.toolCallId
      this.step(id, update.status === "pending" ? "pending" : "other")
      const held = this.held.get(id)
      this.held.delete(id)
      if (held && update.status !== "pending") return this.fail(readAlone(held))
      const call = this.ledger.call(id) ?? update
      const check = this.inspect(call, update.status ?? undefined)
      this.checks.add(check)
      void check.finally(() => this.checks.delete(check))
    }
  }

  /** Records, as it arrives, what happened next to a tool call: a `pending` update, a permission request, or other. */
  private step(id: string, kind: "pending" | "request" | "other") {
    this.history.set(id, [...(this.history.get(id) ?? []), kind])
  }

  // A read agy didn't ask about can reach a secret file by another name: checked as soon as the call appears and again
  // when it completes, with every path its updates named. A finished command can have created hooks.
  private async inspect(call: ToolCall, status: string | undefined) {
    const id = call.toolCallId
    const seen = this.history.get(id)?.length ?? 0
    const read = this.ledger.asked.has(id) ? undefined : await secretRead(call, this.scope, status !== "completed")
    if (read && status === "completed") return this.fail(readAlone(read))
    // agy reports a call it will ask about (`in_progress`, `pending`, then the request) before asking, so a hit before
    // the call finished is judged by what came next for that call: only `pending` or a request clears it. Nothing yet
    // holds it until the next update or the turn's end.
    const next = this.history.get(id)?.[seen]
    if (read && next === "other") return this.fail(readAlone(read))
    if (read && next === undefined) this.held.set(id, read)
    if (status !== "completed" && status !== "failed") return
    const hook = await this.guard()
    if (hook) this.fail(hook)
  }

  /** Waits for the checks of every tool call seen so far, including those that start while waiting. */
  private async settle() {
    while (this.checks.size) await Promise.all(this.checks)
  }

  private progress(id: string, name: string | undefined) {
    const seen = this.tools.size
    const last = this.tool
    this.tools.add(id)
    this.tool = name ?? this.tool
    if (this.tools.size !== seen || this.tool !== last)
      this.input.progress?.({ state: "running", steps: this.tools.size, ...(this.tool ? { tool: this.tool } : {}) })
  }

  private async permit(params: unknown) {
    const request = decodePermission(params)
    if (!request || this.halted) return CANCELLED
    const choose = (kind: string) => {
      const option = request.options.find((item) => item.kind === kind)
      return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : CANCELLED
    }
    if (!this.session || request.sessionId !== this.session) return choose("reject_once")
    this.step(request.toolCall.toolCallId, "request")
    this.held.delete(request.toolCall.toolCallId)
    const allowed = await Promise.race([
      decide(request.toolCall, this.scope, this.ledger, this.input.authorize).catch((error: unknown) => {
        // After a stop, OpenCode's answer no longer matters.
        if (!this.halted) this.fatal = error
        return false
      }),
      this.halting.promise.then(() => undefined),
    ])
    // Hooks that appeared since the run started would run unasked from now on, and checks still running may stop it.
    if (allowed === true) await this.settle()
    const hook = allowed === true && !this.halted ? await this.guard() : undefined
    if (hook) this.fail(hook)
    const halted = this.halted
    // A plain rejection is answered deny too, after the halt has cancelled the turn.
    if (this.fatal !== undefined) this.halt()
    if (allowed === undefined || halted) {
      this.ledger.approved.delete(request.toolCall.toolCallId)
      return CANCELLED
    }
    return choose(allowed ? "allow_once" : "reject_once")
  }
}

interface Totals {
  inputTokens: number
  outputTokens: number
  thinkingTokens: number
  cachedTokens: number
}

function add(usage: Totals, turn?: Usage) {
  usage.inputTokens += turn?.inputTokens ?? 0
  usage.outputTokens += turn?.outputTokens ?? 0
  usage.thinkingTokens += turn?.thoughtTokens ?? 0
  usage.cachedTokens += turn?.cachedReadTokens ?? 0
}

function failed(error: unknown, stderr: string): Outcome {
  if (error instanceof RpcError && error.code === -32000 && /auth/i.test(error.message))
    return { status: "failed", result: "agy isn't signed in. Run `agy` once to sign in." }
  const message = tidyError(
    error instanceof RpcError && error.code === CLOSED
      ? tail(stderr) || "agy exited before Gemini finished."
      : error instanceof Error
        ? error.message
        : String(error),
  )
  const limited = quota(message)
  return limited ? { status: "quota", result: message, ...limited } : { status: "failed", result: message }
}

function access(input: Run, commands: boolean): Access[] {
  const access: Access[] = ["read"]
  if (input.write) access.push("edit")
  if (commands) access.push("commands")
  return access
}

function report(
  input: Run,
  outcome: Pick<Report, "status" | "result" | "data" | "resetsAt"> &
    Partial<Pick<Report, "conversation" | "changed" | "denied" | "usage">> & { readonly commands?: boolean },
): Report {
  return {
    status: outcome.status,
    result: outcome.result,
    ...(outcome.data === undefined ? {} : { data: outcome.data }),
    conversation: outcome.conversation ?? input.conversation ?? "",
    model: input.model,
    access: access(input, outcome.commands ?? false),
    changed: outcome.changed ?? [],
    denied: outcome.denied ?? [],
    usage: outcome.usage ?? { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cachedTokens: 0, seconds: 0 },
    ...(outcome.resetsAt === undefined ? {} : { resetsAt: outcome.resetsAt }),
  }
}
