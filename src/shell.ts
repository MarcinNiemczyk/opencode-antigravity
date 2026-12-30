/**
 * Splits a command line Gemini wants to run into the simple commands OpenCode's shell permission checks. Only a plain
 * subset of shell is accepted, one that bash and zsh read the same way and that can't hide a command inside another:
 * plain command names, plain or quoted arguments, `&&` `||` `;` `|` and newlines, a few file redirects, and `cd` at the
 * start of an `&&` chain. Everything else is `opaque`, with a reason Gemini can act on.
 */
export interface Command {
  /** The command's own text, which is what OpenCode's shell permission checks. */
  readonly text: string
  readonly name: string
  readonly args: readonly Argument[]
  readonly redirects: readonly Redirect[]
  /** What follows it: a separator, or "" at the end of the line. */
  readonly next: Separator
}

export interface Argument {
  /** The argument with quotes removed. */
  readonly value: string
  /**
   * When it has an unquoted `*` or `?`, the glob the shell expands to the matching names in its folder: the value with
   * every quoted `*`, `?` and `\` escaped by a backslash.
   */
  readonly pattern?: string
}

export interface Redirect {
  readonly op: string
  /** The file it reads or writes, with quotes removed; none for `2>&1` and `>&2`. */
  readonly file?: string
}

export type Separator = "&&" | "||" | ";" | "|" | "\n" | ""

export type Split = { readonly commands: readonly Command[] } | { readonly opaque: string }

const ALLOWED_BUILTINS = new Set(["cd", "echo", "pwd", "true", "false"])
/**
 * Every bash and zsh builtin and reserved word: they can evaluate arguments as code (`let`, `printf %d 'a[$(…)]'`), set
 * variables (`read PATH`), keep a folder stack (`pushd`), or run other commands. The union of
 * `zsh -c 'print -l ${(k)builtins} ${(k)reswords}'` (zsh 5.9, autoloaded module builtins added) and
 * `bash -c 'compgen -b; compgen -k'` (bash 3.2, newer bash builtins added); a test checks the local shells against it.
 */
export const BUILTINS: ReadonlySet<string> = new Set(
  [
    "! - . : [ [[ ]] alias autoload bg bind bindkey break builtin bye caller cap case cd chdir clone command compadd",
    "comparguments compcall compctl compdescribe compfiles compgen compgroups complete compopt compquote compset comptags",
    "comptry compvalues continue coproc declare dirs disable disown do done echo echotc echoti elif else emulate enable",
    "end esac eval exec exit export false fc fg fi float for foreach function functions getcap getln getopts hash help",
    "history if in integer jobs kill let limit local log logout mapfile nocorrect noglob popd print printf private pushd",
    "pushln pwd r read readarray readonly rehash repeat return sched select set setcap setopt shift shopt source suspend",
    "syserror sysopen sysread sysseek syswrite test then time times trap true ttyctl type typeset ulimit umask unalias",
    "unfunction unhash unlimit unset unsetopt until vared wait whence where which while zcompile zcurses zformat zftp zle",
    "zmodload zparseopts zprof zpty zregexparse zselect zsocket zstat zstyle zsystem ztcp { }",
  ]
    .join(" ")
    .split(" "),
)
// Commands that run another command line, which would then go unchecked. Matched by lowercase base name, since a
// case-insensitive disk finds /usr/bin/env as `ENV` too; builtins only by their exact, slash-free name.
const WRAPPERS = new Set(
  [
    "env sudo doas su xargs nohup nice timeout command time caffeinate arch stdbuf setsid script sandbox-exec gtimeout genv",
    "gxargs gstdbuf gnice gnohup flock ionice taskset chrt unshare",
  ]
    .join(" ")
    .split(" "),
)
// PowerShell's cd, which OpenCode's scanner treats as cd in any shell.
const LOCATIONS = new Set(["set-location", "push-location"])
const NAME = /^[A-Za-z0-9_./][A-Za-z0-9_./+-]*$/
const PLAIN = /[A-Za-z0-9_./:@%+,=*?-]/
const TARGET = /^[A-Za-z0-9_./][A-Za-z0-9_./-]*$/
const REDIRECTS = ["2>&1", ">&2", "2>>", "2>", ">>", ">", "<"]
const STDOUT = new Set([">", ">>", ">&2"])
const descriptor = (op: string) => (op === "<" ? 0 : op.startsWith("2") ? 2 : 1)
// OpenCode's own scanner refuses lines this long, and any naming zsh's NULLCMD.
const LIMIT = 65_536

class Opaque extends Error {}

export function subcommands(line: string): Split {
  try {
    return { commands: check(scan(line)) }
  } catch (error) {
    if (error instanceof Opaque) return { opaque: error.message }
    throw error
  }
}

interface Cursor {
  readonly text: string
  at: number
}

function scan(text: string): Command[] {
  if (text.length > LIMIT) throw new Opaque(`the command is over ${LIMIT} characters`)
  if (text.includes("NULLCMD")) throw new Opaque("`NULLCMD` isn't allowed")
  const bad = /[^\x20-\x7e\n]/.exec(text)?.[0]
  if (bad !== undefined) throw new Opaque(`only printable ASCII, spaces and newlines are allowed, not ${JSON.stringify(bad)}`)
  const c: Cursor = { text, at: 0 }
  const commands: Command[] = []
  for (;;) {
    while (c.text[c.at] === " " || c.text[c.at] === "\n") c.at++
    if (c.at >= c.text.length) return commands
    const command = simple(c)
    commands.push(command)
    if (command.next === "") return commands
    if (command.next !== ";" && command.next !== "\n" && !/\S/.test(c.text.slice(c.at)))
      throw new Opaque(`nothing follows \`${command.next}\``)
  }
}

function simple(c: Cursor): Command {
  const start = c.at
  const name = word(c, false)
  if (!name.plain || !NAME.test(name.value)) throw new Opaque(`\`${name.raw}\` isn't a plain command name`)
  const base = name.value.toLowerCase().split("/").at(-1) ?? ""
  if (BUILTINS.has(name.value) && !ALLOWED_BUILTINS.has(name.value))
    throw new Opaque(`the shell builtin or keyword \`${name.value}\` isn't allowed`)
  if (WRAPPERS.has(base)) throw new Opaque(`\`${name.value}\` runs another command; run that command directly`)
  if (LOCATIONS.has(base)) throw new Opaque(`use \`cd\` instead of \`${name.value}\``)
  const args: Argument[] = []
  const redirects: Redirect[] = []
  let end = c.at
  for (;;) {
    while (c.text[c.at] === " ") c.at++
    const next = separator(c)
    if (next !== undefined) return { text: c.text.slice(start, end), name: name.value, args, redirects, next }
    const op = REDIRECTS.find((item) => c.text.startsWith(item, c.at))
    if (op) {
      c.at += op.length
      if (/^[<>&|(]/.test(c.text.slice(c.at))) throw new Opaque(`the redirect \`${op}${c.text[c.at]}\` isn't allowed`)
      if (redirects.some((item) => descriptor(item.op) === descriptor(op)))
        throw new Opaque(`redirect each stream once; \`${op}\` repeats one`)
      if (op === "2>&1" || op === ">&2") {
        if (!/^[ ;&|\n]?$/.test(c.text[c.at] ?? "")) throw new Opaque(`write a space after \`${op}\``)
        redirects.push({ op })
      } else {
        while (c.text[c.at] === " ") c.at++
        const target = word(c, true)
        if (target.glob) throw new Opaque(`the redirect target \`${target.raw}\` has a glob`)
        redirects.push({ op, file: target.value })
      }
    } else {
      const arg = word(c, true)
      args.push({ value: arg.value, ...(arg.glob ? { pattern: arg.pattern } : {}) })
    }
    end = c.at
  }
}

function separator(c: Cursor): Separator | undefined {
  const char = c.text[c.at]
  if (char === undefined) return ""
  const pairs: Separator[] = ["&&", "||"]
  for (const op of pairs)
    if (c.text.startsWith(op, c.at)) {
      c.at += op.length
      return op
    }
  if (char === "&") throw new Opaque("running a command in the background with `&` isn't allowed")
  if (c.text.startsWith("|&", c.at)) throw new Opaque("`|&` isn't allowed")
  if (char === ";" || char === "|" || char === "\n") {
    c.at++
    return char
  }
  return undefined
}

interface Word {
  readonly raw: string
  readonly value: string
  /** The value with quoted `*`, `?` and `\\` escaped, for globbing. */
  readonly pattern: string
  /** Unquoted throughout. */
  readonly plain: boolean
  readonly glob: boolean
}

function word(c: Cursor, argument: boolean): Word {
  const start = c.at
  let value = ""
  let pattern = ""
  let plain = true
  let glob = false
  const add = (text: string) => {
    value += text
    pattern += text.replace(/[*?\\]/g, "\\$&")
  }
  for (;;) {
    const char = c.text[c.at]
    if (char === undefined || char === " " || char === "\n" || ";&|".includes(char)) break
    if (char === "<" || char === ">") {
      if (c.at === start) throw new Opaque("a redirect must follow the command name")
      throw new Opaque(`write a space before the redirect in \`${c.text.slice(start, c.at + 1)}\``)
    }
    if (char === "'") {
      const close = c.text.indexOf("'", c.at + 1)
      const quoted = close < 0 ? undefined : c.text.slice(c.at + 1, close)
      if (quoted === undefined || quoted.includes("\n")) throw new Opaque("a single-quoted string must close on the same line")
      add(quoted)
      plain = false
      c.at = close + 1
    } else if (char === '"') {
      const close = c.text.indexOf('"', c.at + 1)
      const quoted = close < 0 ? undefined : c.text.slice(c.at + 1, close)
      if (quoted === undefined || /[$`\\!\n]/.test(quoted))
        throw new Opaque('a double-quoted string must close on the same line and hold no $ ` \\ or !; use single quotes')
      add(quoted)
      plain = false
      c.at = close + 1
    } else if (argument && (char === "~" || char === "^") && /[A-Za-z0-9@]/.test(c.text[c.at - 1] ?? "") && c.at > start) {
      value += char
      pattern += char
      c.at++
    } else if (PLAIN.test(char) && !(char === "=" && value === "") && (argument || !"*?".includes(char))) {
      if (char === "*" || char === "?") glob = true
      value += char
      pattern += char
      c.at++
    } else throw new Opaque(`\`${char}\` isn't allowed in \`${c.text.slice(start, c.at + 1)}\`; use plain words or single quotes`)
  }
  if (c.at === start) throw new Opaque(`a command is missing before \`${c.text[c.at] ?? "the end"}\``)
  const raw = c.text.slice(start, c.at)
  if (value.includes("NULLCMD")) throw new Opaque("`NULLCMD` isn't allowed")
  // Only a glob in the last path segment, so the check can list exactly what it matches; bash 3.2's `.*` also matches
  // `.` and `..`.
  if (glob && (value.includes("**") || /[*?]/.test(value.slice(0, value.lastIndexOf("/") + 1))))
    throw new Opaque(`\`${raw}\` can only have * or ? in its last path segment`)
  if (glob && value.slice(value.lastIndexOf("/") + 1).startsWith(".")) throw new Opaque(`\`${raw}\` globs names starting with a dot`)
  return { raw, value, pattern, plain, glob }
}

/**
 * cd must start an `&&` chain, so every command after it runs only in the folder it moved to. A redirect of a command's
 * output into a pipe, or of its input out of one, is refused: zsh would feed both (MULTIOS), bash only one.
 */
function check(commands: Command[]) {
  let moved = false
  for (const [index, command] of commands.entries()) {
    const before = commands[index - 1]?.next
    if (command.next === "|" && command.redirects.some((item) => STDOUT.has(item.op)))
      throw new Opaque(`\`${command.text}\` sends its output both to a file and into a pipe`)
    if (before === "|" && command.redirects.some((item) => item.op === "<"))
      throw new Opaque(`\`${command.text}\` reads both a file and a pipe`)
    if (moved && before !== undefined && before !== "&&" && before !== "|")
      throw new Opaque(`after cd, join commands with && only, so each runs in a known folder`)
    if (command.name !== "cd") continue
    moved = true
    if (before === "|" || before === "||" || command.next === "|")
      throw new Opaque(`\`${command.text}\` can't be piped or follow ||`)
    if (command.next !== "&&" && command.next !== "" && index !== commands.length - 1)
      throw new Opaque(`follow \`${command.text}\` with && so the next command runs only if it worked`)
    if (command.redirects.length) throw new Opaque(`\`${command.text}\` can't have redirects`)
    if (command.args.length !== 1 || !TARGET.test(command.text.slice(command.name.length).trim()))
      throw new Opaque(`\`${command.text}\` needs one plain folder name, like \`cd src\``)
  }
  return commands
}
