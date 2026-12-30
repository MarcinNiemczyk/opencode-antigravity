import { lstat, readdir, readlink, realpath, stat } from "node:fs/promises"
import path from "node:path"
import type { ToolCall } from "./acp.ts"
import { isSecret } from "./secrets.ts"
import { subcommands, type Argument } from "./shell.ts"

export type Action = "shell" | "edit" | "read" | "external_directory"

/** One OpenCode permission check, with the resources OpenCode's own tools would check for the same action. */
export interface Ask {
  readonly action: Action
  readonly resources: readonly string[]
}

/** Why a tool call is denied without asking OpenCode. */
export interface Refusal {
  readonly refusal: string
}

/** A deny rule or a rejection with feedback. Any other error from `Authorize` ends the run. */
export class Denied extends Error {}

/** Resolves when OpenCode allows the check; rejects with `Denied` when it doesn't. */
export type Authorize = (ask: Ask) => Promise<void>

export interface Scope {
  /** Real path of the directory OpenCode runs in; paths under it are checked relative to it, like OpenCode does. */
  readonly workspace: string
  readonly write: boolean
  readonly home: string
  /**
   * Files Gemini may not touch, like secret files and the repository's config. Each check compares their identities
   * as they are then, so any spelling matches on a case-insensitive disk, and a file replaced or created during the run
   * still counts.
   */
  readonly hidden: readonly string[]
  /** The hidden files agy's own settings deny, which it refuses to read by itself. */
  readonly denied: readonly string[]
}

/** A scope with the hidden files' identities taken for one check. */
interface Check extends Scope {
  readonly keys: ReadonlySet<string>
}

const checking = async (scope: Scope): Promise<Check> => ({ ...scope, keys: await identities(scope.hidden) })

export const identity = (info: { readonly dev: number; readonly ino: number }) => `${info.dev}:${info.ino}`

/** The `identity()` keys of the files that exist. */
export async function identities(files: readonly string[]) {
  const found = await Promise.all(files.map((file) => stat(file).then(identity, () => undefined)))
  return new Set(found.filter((key) => key !== undefined))
}

const MAX_LINKS = 40

interface Trace {
  count: number
  /** The names of the symlinks passed through, and of the files they point at. */
  readonly names: string[]
}

/**
 * The real path of `file`, relative to the real path `base`. Symlinks resolve one component at a time, in the order the
 * filesystem does (`link/..` is the link target's parent), including dangling ones and files that don't exist yet; the
 * part that exists comes back in its real spelling.
 */
export async function canonical(file: string, base: string, trace: Trace = { count: 0, names: [] }): Promise<string> {
  const absolute = path.isAbsolute(file) ? file : `${base}${path.sep}${file}`
  let current = path.parse(absolute).root
  for (const part of absolute.slice(current.length).split(path.sep)) {
    if (part === "" || part === ".") continue
    if (part === "..") {
      current = path.dirname(current)
      continue
    }
    const next = path.join(current, part)
    if (!(await lstat(next).catch(() => undefined))?.isSymbolicLink()) {
      current = next
      continue
    }
    if (++trace.count > MAX_LINKS) throw new Error(`${file} goes through too many symlinks`)
    current = await canonical(await readlink(next), current, trace)
    trace.names.push(part, path.basename(current))
  }
  return spelled(current)
}

// On a case-insensitive disk `WORK/SRC` exists as `Work/src`; containment checks need the real spelling.
async function spelled(file: string): Promise<string> {
  const real = await realpath(file).catch(() => undefined)
  if (real) return real
  const parent = path.dirname(file)
  return parent === file ? file : path.join(await spelled(parent), path.basename(file))
}

export const inside = (root: string, file: string) => file === root || file.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`)

function outside(dirs: readonly string[], scope: Scope): Ask[] {
  const resources = [...new Set(dirs.filter((dir) => !inside(scope.workspace, dir)).map((dir) => path.join(dir, "*")))]
  return resources.length ? [{ action: "external_directory", resources }] : []
}

// agy loads hooks and other customizations from these folders, so Gemini can't write there. Case-insensitive, since
// macOS and Windows disks usually are.
const CUSTOMIZATIONS = new Set([".agents", ".agent", "_agents", "_agent", ".gemini"])

export const customization = (file: string) => file.split(/[\\/]/).some((part) => CUSTOMIZATIONS.has(part.toLowerCase()))

// Streams every command may use, which aren't folders to ask about.
const DEVICES = new Set(["/dev/null", "/dev/stdout", "/dev/stderr"])

class Refused extends Error {}

interface Resolved {
  readonly real: string
  /** The path as named, the real path, and every symlink on the way. */
  readonly names: readonly string[]
  /** Its `identity()` key, when it exists. */
  readonly key?: string
}

async function resolve(file: string, base: string): Promise<Resolved> {
  const trace: Trace = { count: 0, names: [] }
  const real = await canonical(file, base, trace)
  const info = await stat(real).catch(() => undefined)
  return { real, names: [file, real, ...trace.names], ...(info ? { key: identity(info) } : {}) }
}

const secret = (resolved: Resolved, check: Check) =>
  resolved.names.some((name) => isSecret(path.basename(name))) || (resolved.key !== undefined && check.keys.has(resolved.key))

const exists = (file: string) => stat(file).then(() => true, () => false)
const flagged = (value: unknown) => value !== undefined && value !== false

/** The OpenCode checks for a tool call agy asks permission for, in order, or why it is refused outright. */
export async function classify(call: ToolCall, scope: Scope): Promise<Ask[] | Refusal> {
  const input = call.rawInput ?? {}
  if (flagged(input.BypassSandbox) && !scope.write) return { refusal: "commands outside the sandbox are off in read-only runs" }
  try {
    const check = await checking(scope)
    if (call.kind === "execute")
      return flagged(input.IsDaemon) ? { refusal: "daemon commands, which outlive the run, aren't allowed" } : await command(input, check)
    if (call.kind === "edit") return scope.write ? await files("edit", call, check) : { refusal: "file edits are off in read-only runs" }
    if (call.kind === "read") return await files("read", call, check)
  } catch (error) {
    return { refusal: error instanceof Error ? error.message : String(error) }
  }
  return { refusal: `OpenCode has no permission for ${call.kind ?? "unknown"} tools` }
}

async function command(input: Record<string, unknown>, scope: Check): Promise<Ask[] | Refusal> {
  const line = input.CommandLine
  if (typeof line !== "string" || !line.trim()) return { refusal: "no command line to check" }
  const split = subcommands(line)
  if ("opaque" in split)
    return { refusal: `use simple commands (plain words, single quotes, && || ; |, cd only at the start): ${split.opaque}` }
  let logical = scope.workspace
  let here = scope.workspace
  if (typeof input.Cwd === "string") {
    const start = await enter(logical, here, input.Cwd)
    if (!start) return { refusal: `the working folder ${input.Cwd} must exist, the same with or without following symlinks` }
    if (scope.write && customization(start)) return { refusal: `commands can't run in Antigravity's own config folders` }
    logical = path.resolve(logical, input.Cwd)
    here = start
  }
  const dirs = [here]
  const shell: string[] = []
  const budget: Budget = { entries: MAX_ENTRIES, matches: MAX_MATCHES }
  for (const step of split.commands) {
    if (step.name === "cd") {
      const target = step.args[0]?.value ?? ""
      const next = await enter(logical, here, target)
      if (!next) return { refusal: `\`${step.text}\` must name an existing folder, the same with or without following symlinks` }
      if (scope.write && customization(next)) return { refusal: `\`${step.text}\` goes into Antigravity's own config folders` }
      logical = path.resolve(logical, target)
      here = next
      dirs.push(here)
      continue
    }
    shell.push(step.text)
    for (const arg of step.args) await argument(arg, here, scope, budget, split.commands.length === 1)
    for (const { op, file } of step.redirects) {
      if (file === undefined || DEVICES.has(file)) continue
      const resolved = await resolve(file, here)
      if (resolved.key !== undefined && secret(resolved, scope)) throw new Refused(`${file} is a secret file`)
      if (op !== "<" && [file, resolved.real].some(customization))
        return { refusal: `\`${step.text}\` writes in Antigravity's own config folders` }
      if (!DEVICES.has(resolved.real)) dirs.push(path.dirname(resolved.real))
    }
  }
  const asks = outside(dirs, scope)
  // Every command gets at least one check: a line that only changes directory is checked whole.
  const commands = shell.length || asks.length ? shell : [line]
  const checks: Ask[] = commands.length ? [{ action: "shell", resources: commands }] : []
  return [...asks, ...checks]
}

/** Where `cd target` lands, when the shell's logical `..` and the filesystem's agree on an existing folder. */
async function enter(logical: string, here: string, target: string) {
  const [lexical, physical] = await Promise.all([
    realpath(path.resolve(logical, target)).catch(() => undefined),
    canonical(target, here).then((dir) => realpath(dir)).catch(() => undefined),
  ])
  const folder = physical && (await stat(physical).catch(() => undefined))?.isDirectory()
  return folder && lexical === physical ? physical : undefined
}

// The paths an argument may name: itself, what follows each `=` or `@` (`--opt=value`, curl's `-d @.env`,
// `--data-urlencode a@.env`), and every tail of a bundle of short options (`sed -nf.git/config`, `tar -cf.env`), each
// also without a leading `@`. Best effort: any program can read any file it is given.
function named(value: string) {
  const parts = [value]
  for (let at = 0; at < value.length; at++) if (value[at] === "=" || value[at] === "@") parts.push(value.slice(at + 1))
  if (/^-[^-]/.test(value)) for (let at = 2; at <= value.length && /[A-Za-z]/.test(value[at - 1] ?? ""); at++) parts.push(value.slice(at))
  return [...new Set(parts.flatMap((part) => [part, part.replace(/^@/, "")]))].filter(Boolean)
}

const MAX_ENTRIES = 10_000
const MAX_MATCHES = 1_000

/** What one command line's globs may still list and match, shared by all of them. */
interface Budget {
  entries: number
  matches: number
}

/**
 * An argument that names an existing secret or hidden file (`cat .env`, `--file=.env`, `cat *.pem`) is refused like a
 * secret read; text that only looks like one (`grep -rn 'id_rsa' src`) passes. A missing file is refused when an
 * earlier command on the line could create it under that name: a secret or hidden name in a folder that doesn't exist
 * yet (`ln -s .git d && cat d/config`), or a secret name on a line of several commands. In a write run an argument
 * can't name Antigravity's config folders either (`cp a .agents/hooks.json`).
 */
async function argument(arg: Argument, here: string, scope: Check, budget: Budget, alone: boolean) {
  const files = arg.pattern === undefined ? named(arg.value) : await expand(arg.pattern, here, budget)
  const hidden = new Set(scope.hidden.map((file) => path.basename(file)))
  for (const file of files) {
    const resolved = await resolve(file, here)
    const name = path.basename(file)
    const orphan = !(await exists(path.dirname(resolved.real)))
    const unborn =
      resolved.key === undefined && ((isSecret(name) && (orphan || !alone)) || (hidden.has(name) && orphan))
    if ((resolved.key !== undefined && secret(resolved, scope)) || unborn) throw new Refused(`${arg.value} names a secret file`)
    if (scope.write && [file, resolved.real].some(customization))
      throw new Refused(`${arg.value} names Antigravity's own config folders`)
  }
}

/**
 * What a glob in the last path segment matches, as bash and zsh expand it by default: `*` and `?` unquoted (quoted ones
 * come backslash-escaped), case-sensitive, never a leading dot. A folder that can't be listed, a `?` among non-ASCII
 * names (one character to Unicode, several bytes in the C locale), or a line past its budget fails closed.
 */
async function expand(pattern: string, here: string, budget: Budget) {
  const cut = pattern.lastIndexOf("/")
  const dir = await canonical(pattern.slice(0, Math.max(cut, 0)).replace(/\\(.)/gsu, "$1") || (cut === 0 ? "/" : "."), here)
  const literal = (char: string) => char.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
  let source = ""
  let escaped = false
  let single = false
  for (const char of pattern.slice(cut + 1)) {
    if (escaped) source += literal(char)
    else if (char !== "\\") source += char === "*" ? ".*" : char === "?" ? "." : literal(char)
    single ||= !escaped && char === "?"
    escaped = !escaped && char === "\\"
  }
  const match = new RegExp(`^${source}$`, "su")
  const names = await readdir(dir).catch(() => {
    throw new Refused(`can't list ${dir} to check the glob ${pattern}`)
  })
  budget.entries -= names.length
  if (budget.entries < 0) throw new Refused(`the command's globs have too many files to check`)
  if (single && names.some((entry) => /[^\x00-\x7f]/.test(entry)))
    throw new Refused(`${pattern} has a ? in a folder with non-ASCII names, which shells match differently`)
  const matches = names.filter((entry) => match.test(entry) && !entry.startsWith("."))
  budget.matches -= matches.length
  if (budget.matches < 0) throw new Refused(`the command's globs match too many files to check`)
  return matches.map((entry) => path.join(dir, entry))
}

/** Every path a file tool call names, in its locations and its arguments. */
function paths(call: ToolCall) {
  const named = (call.locations ?? []).map((location) => location.path)
  for (const [key, value] of Object.entries(call.rawInput ?? {}))
    if (typeof value === "string" && /(?:path|file|directory)$/i.test(key)) named.push(value)
  return named
}

async function files(action: "edit" | "read", call: ToolCall, scope: Check): Promise<Ask[] | Refusal> {
  const named = paths(call)
  if (!named.length) return { refusal: "no file path to check" }
  const resolved = await Promise.all(named.map((file) => resolve(file, scope.workspace)))
  const targets = [...new Set(resolved.map((item) => item.real))]
  if (targets.length > 1) return { refusal: `the call names different files: ${targets.join(", ")}` }
  if (resolved.some((item) => secret(item, scope))) return { refusal: `${named[0]} is a secret file` }
  if (action === "edit" && [...named, ...targets].some(customization))
    return { refusal: "Antigravity's own config folders are off limits" }
  const resources = targets.map((file) => (inside(scope.workspace, file) ? path.relative(scope.workspace, file) || "." : file))
  return [...outside(targets.map((file) => path.dirname(file)), scope), { action, resources }]
}

/**
 * A secret or hidden file that a tool call agy runs without asking names, if any. `early`, before the call finished,
 * leaves out missing files and the exact paths agy's own settings deny, since agy refuses those reads by itself (its
 * rules match the literal path, not another spelling or a hard link).
 */
export async function secretRead(call: ToolCall, scope: Scope, early = false) {
  const check = await checking(scope)
  for (const file of paths(call)) {
    const resolved = await resolve(file, scope.workspace).catch(() => undefined)
    // Before it finishes, a file that isn't there yet has nothing to give away.
    if (early && resolved && (resolved.key === undefined || scope.denied.includes(path.resolve(scope.workspace, file)))) continue
    if (!resolved || secret(resolved, check)) return file
  }
  return undefined
}

// Tools agy may run without asking because they only read local files or track its own steps: the local read, list
// and list tools from agy 1.5.31's tool list (`agy -p … --output-format stream-json` init event), update_steps, and
// manage_task when it only looks at this session's background commands (it can also send them input). Not grep_search:
// it reads the contents of every file under the folder it is given, and agy doesn't offer it over ACP anyway.
const HARMLESS = new Set(["read_file", "view_file", "list_dir", "find_by_name", "update_steps", "manage_task"])
// Tools agy asks about before they act: commands and file edits. Any other tool trips as soon as it appears, including
// subagents, whose own unasked reads never reach this client (real-agy probe), timers and messages that prompt agy or
// other agents later, workflows, and tools a later agy adds.
const ASKING = new Set([
  "run_command",
  "write_file",
  "write_to_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "sed_file",
])

// A tool given a workspace of its own would act where this run's path checks don't apply.
const elsewhere = (value: unknown): boolean =>
  typeof value === "object" && value !== null && Object.entries(value).some(([key, item]) => /workspace/i.test(key) || elsewhere(item))

const printed = (call: ToolCall) => {
  const raw = call.rawOutput
  if (typeof raw === "string") return raw
  const text = typeof raw === "object" && raw !== null && "output" in raw ? raw.output : undefined
  return typeof text === "string" ? text : ""
}

const finished = (call: ToolCall) => call.status === "completed" || call.status === "failed"

/** What one run asked OpenCode, what was denied, and what agy did without asking. */
export class Ledger {
  readonly asked = new Set<string>()
  readonly approved = new Set<string>()
  readonly denied: string[] = []
  /** Whether OpenCode let a command run. */
  commands = false
  /** The same check was denied twice: Gemini is retrying instead of moving on. */
  stalled = false
  /** The ACP session, whose background commands agy may check on without asking. */
  session: string | undefined
  private fresh: string[] = []
  private readonly refused = new Map<string, string>()
  private readonly first = new Map<string, ToolCall>()
  private readonly calls = new Map<string, ToolCall>()

  deny(key: string, entry: string) {
    if (this.refused.has(key)) this.stalled = true
    else this.refused.set(key, entry)
    this.fresh.push(entry)
    if (!this.denied.includes(entry)) this.denied.push(entry)
  }

  refusal(key: string) {
    return this.refused.get(key)
  }

  /** The client denials since the last call. Each one ended Gemini's turn. */
  take() {
    const fresh = [...new Set(this.fresh)]
    this.fresh = []
    return fresh
  }

  /** Remembers how a tool call first looked, and merges what later updates add, since an update may omit or change it. */
  see(update: ToolCall) {
    const id = update.toolCallId
    const known = this.calls.get(id)
    if (!this.first.has(id)) this.first.set(id, update)
    const merged: ToolCall = known
      ? {
          ...known,
          ...update,
          name: known.name ?? update.name,
          kind: known.kind ?? update.kind,
          rawInput: { ...known.rawInput, ...update.rawInput },
          locations: [...(known.locations ?? []), ...(update.locations ?? [])],
        }
      : update
    this.calls.set(id, merged)
    return merged
  }

  /**
   * Looks at a tool call agy reports, on every update. A call agy denied by its own rules goes to `denied`. A call that
   * is acting without OpenCode's approval is returned: a never-allowed tool as soon as it appears, a no-ask tool as soon
   * as its arguments go beyond looking, and any other unasked call once it has run. Unasked no-ask calls' files are the
   * caller's to check with `secretRead`.
   */
  observe(update: ToolCall) {
    const call = this.see(update)
    const id = call.toolCallId
    const title = call.title ?? call.name ?? id
    if (this.approved.has(id)) return undefined
    if (this.unknown(update)) return title
    const output = typeof update.rawOutput === "string" ? update.rawOutput.split("\n")[0]?.trim() : undefined
    if (update.status === "failed" && output?.startsWith("permission check failed")) {
      if (!this.asked.has(id) && !this.denied.includes(output)) this.denied.push(output)
      return undefined
    }
    if (this.asked.has(id)) return update.status === "completed" ? title : undefined
    if (HARMLESS.has(call.name ?? "")) return this.harmless(call) ? undefined : title
    // agy reports a call it will ask about before the request, so only one that ran counts. It fails the calls it
    // cancels, like the ones Gemini made alongside a denied one, with no output.
    if (update.status === "completed") return title
    return update.status === "failed" && printed(update).trim() ? title : undefined
  }

  /** Whether a tool call, merged with what came before, is a tool outside the known set or one renamed since. */
  unknown(update: ToolCall) {
    const name = this.calls.get(update.toolCallId)?.name ?? update.name ?? ""
    const renamed = update.name !== undefined && update.name !== null && update.name !== this.first.get(update.toolCallId)?.name
    return renamed || (!ASKING.has(name) && !HARMLESS.has(name))
  }

  /** The tool call as seen so far, merged across its updates. */
  call(id: string) {
    return this.calls.get(id)
  }

  /** An unasked call that needed asking and was still open when the turn ended, if any. */
  open() {
    for (const [id, call] of this.calls)
      if (!this.asked.has(id) && !this.approved.has(id) && !finished(call) && !HARMLESS.has(call.name ?? ""))
        return call.title ?? call.name ?? id
    return undefined
  }

  private harmless(call: ToolCall) {
    const input = call.rawInput ?? {}
    if (elsewhere(input)) return false
    if (call.name !== "manage_task") return true
    const { Action: action, TaskId: task, ...rest } = input
    const watching = typeof action === "string" && ["status", "list"].includes(action.toLowerCase())
    const ours = task === undefined || (typeof task === "string" && this.session !== undefined && task.startsWith(`${this.session}/`) && /^task-\d+$/.test(task.slice(this.session.length + 1)))
    return watching && ours && Object.keys(rest).every((key) => key === "toolSummary")
  }
}

/** Asks OpenCode about a tool call, check by check; true allows it. Throws what must end the run. */
export async function decide(request: ToolCall, scope: Scope, ledger: Ledger, authorize: Authorize) {
  // The request is judged with every path and argument earlier updates of the same call named.
  const call = ledger.see(request)
  ledger.asked.add(call.toolCallId)
  const title = call.title ?? call.name ?? "tool call"
  if (ledger.unknown(request)) {
    ledger.deny(`${call.name}\0${title}`, `${call.name ?? "unknown"}: ${title} (OpenCode doesn't know this tool)`)
    return false
  }
  const asks = await classify(call, scope)
  if ("refusal" in asks) {
    ledger.deny(`${call.kind}\0${title}`, `${call.kind ?? "unknown"}: ${title} (${asks.refusal})`)
    return false
  }
  for (const ask of asks) {
    const key = [ask.action, ...ask.resources].join("\0")
    const known = ledger.refusal(key)
    if (known) {
      ledger.deny(key, known)
      return false
    }
    try {
      await authorize(ask)
    } catch (error) {
      if (!(error instanceof Denied)) throw error
      ledger.deny(key, `${ask.action}: ${title} (${error.message})`)
      return false
    }
  }
  if (call.kind === "execute") ledger.commands = true
  ledger.approved.add(call.toolCallId)
  return true
}
