import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { BUILTINS, subcommands, type Command } from "../src/shell.ts"

interface Row {
  readonly command: string
  readonly resources?: readonly string[]
  readonly directories?: readonly string[]
  readonly opaque?: string
}

// What OpenCode 2.4.5's own shell scanner returned for each command (.acp-notes/probes2/scan-harness.ts): the golden
// table, and every case from the reviews and probes.
setDefaultTimeout(60_000)

const load = (name: string): Row[] => JSON.parse(readFileSync(path.join(import.meta.dir, "fixtures", name), "utf8"))
const rows = [...load("shell-split.json"), ...load("shell-parity.json")]
const home = "/home/me"
const cd = (command: Command) => command.name === "cd"
const values = (command: Command) => command.args.map((arg) => arg.value)
const accepted = (line: string) => {
  const split = subcommands(line)
  if ("opaque" in split) throw new Error(`refused ${JSON.stringify(line)}: ${split.opaque}`)
  return split.commands
}

describe("OpenCode's scanner", () => {
  // Stricter is fine: refusing a line OpenCode would split, or checking more than it does.
  test(`never checks less than it, over ${rows.length} lines`, () => {
    const weaker = rows.flatMap((row) => {
      const split = subcommands(row.command)
      if ("opaque" in split) return []
      if (row.opaque) return [row.command]
      const resources = split.commands.filter((command) => !cd(command)).map((command) => command.text)
      const directories = split.commands.filter(cd).map((command) => command.args[0]?.value ?? home)
      const covered =
        (row.resources ?? []).every((resource) => resources.includes(resource)) &&
        (row.directories ?? []).every((dir) => directories.includes(dir.replace("<home>", home)))
      return covered ? [] : [row.command]
    })
    expect(weaker).toEqual([])
  })
})

describe("accepted", () => {
  test("everyday read commands, with the text OpenCode checks", () => {
    const lines = [
      "git diff HEAD~1 --stat",
      "git log -1 --format='%h %s'",
      'git log --format="%h %s" -3',
      "git show HEAD^",
      "git stash show -p 'stash@{0}'",
      "git status --short",
      "git grep -n 'foo bar' -- src",
      "grep -rn needle src",
      "ls -la src",
      "cat README.md",
      "head -n 20 src/index.ts",
      "wc -l src/*.ts",
      "sed -n '1,20p' src/run.ts",
      "find src -type f -name '*.test.ts'",
      "npx tsc --noEmit",
    ]
    for (const line of lines) expect(accepted(line).map((command) => command.text)).toEqual([line])
  })

  test("chains, pipes and redirects split into commands with their arguments and files", () => {
    expect(accepted("cd src && bun test")).toMatchObject([
      { text: "cd src", name: "cd", args: [{ value: "src" }], next: "&&" },
      { text: "bun test", name: "bun", args: [{ value: "test" }], next: "" },
    ])
    expect(accepted("git status 2>&1 | head -5; git log -3 > /tmp/log.txt 2> /dev/null\nls *.ts")).toMatchObject([
      { text: "git status 2>&1", redirects: [{ op: "2>&1" }], next: "|" },
      { text: "head -5", next: ";" },
      { text: "git log -3 > /tmp/log.txt 2> /dev/null", redirects: [{ op: ">", file: "/tmp/log.txt" }, { op: "2>", file: "/dev/null" }] },
      { text: "ls *.ts", args: [{ value: "*.ts", pattern: "*.ts" }], next: "" },
    ])
    expect(accepted("git commit -m 'fix: a && b' -m \"x y\" '*'").map(values)).toEqual([["commit", "-m", "fix: a && b", "-m", "x y", "*"]])
    expect(accepted("git show @~1 @^ HEAD~2")).toHaveLength(1)
    // Builtins match only by their exact, slash-free name.
    for (const line of ["R --version", "./test", "bin/test", "script/test", "bin/kill -0 1", "/bin/Test -f x"]) expect(accepted(line)).toHaveLength(1)
    expect(accepted("cat 'a?'*.txt \"*\"x*")[0]?.args).toEqual([
      { value: "a?*.txt", pattern: "a\\?*.txt" },
      { value: "*x*", pattern: "\\*x*" },
    ])
  })
})

describe("refused", () => {
  test.each([
    ["printf %d 'path[$(touch m)]'", "builtin"],
    ["let x=1", "builtin"],
    ["read PATH", "builtin"],
    ["echo x | read PATH", "builtin"],
    ["=touch m", "`=`"],
    ["- touch m", "plain command name"],
    ["/usr/bin/t?uch m", "`?`"],
    ["'rm' -rf x", "plain command name"],
    ["\\rm x", "`\\`"],
    ["CDPATH=/ cd tmp && ls", "plain command name"],
    ["export CDPATH=/; cd tmp && ls", "builtin"],
    ["echo x | cd /tmp", "piped"],
    ["cd src | ls", "piped"],
    ["cd src; rm x", "&&"],
    ["cd src || ls", "&&"],
    ["ls && cd src; rm x", "&&"],
    ["cd src && ls || rm x", "after cd"],
    ["cd -P src && ls", "plain folder name"],
    ["cd 'src' && ls", "plain folder name"],
    ["cd ~ && ls", "`~`"],
    ["cd src >x && ls", "redirects"],
    ["pushd", "builtin"],
    ["pushd src && ls", "builtin"],
    ["popd", "builtin"],
    ["pushd .agents && pushd /tmp && pushd 2>&1 && echo '{}' > hooks.json", "builtin"],
    ["cd", "plain folder name"],
    ["cd && ls", "plain folder name"],
    ["cd src 2>&1 && ls", "redirects"],
    ["cd src >&2 && ls", "redirects"],
    ["''=ls", "`=`"],
    ['""=ls x', "`=`"],
    ["echo ''=x", "`=`"],
    ["echo first > one | cat", "both to a file and into a pipe"],
    ["echo first >&2 | cat", "both to a file and into a pipe"],
    ["ls | cat < x", "both a file and a pipe"],
    ["ls > a > b", "repeats"],
    ["ls 2> a 2>&1", "repeats"],
    ["/usr/bin/env ls", "runs another command"],
    ["ENV ls", "runs another command"],
    ["NoHup ls", "runs another command"],
    ["/opt/bin/Timeout 5 ls", "runs another command"],
    ["Set-Location /etc", "cd"],
    ['echo "NULLCMD"', "NULLCMD"],
    ["echo 'NULL''CMD'", "NULLCMD"],
    [`echo ${"a".repeat(70_000)}`, "characters"],
    ["ls **/x", "last path segment"],
    ["cat src/*/x.ts", "last path segment"],
    ["compadd x", "builtin"],
    ["compset -P x", "builtin"],
    ["/usr/bin/time ls", "runs another command"],
    ["Command ls", "runs another command"],
    ...["sandbox-exec", "gtimeout", "genv", "gxargs", "gstdbuf", "gnice", "gnohup", "flock", "ionice", "taskset", "chrt", "unshare", "su"].map(
      (name): [string, string] => [`${name} x ls`, "runs another command"],
    ),
    ["caffeinate ls", "runs another command"],
    ["arch -x86_64 ls", "runs another command"],
    ["stdbuf -o0 ls", "runs another command"],
    ["setsid ls", "runs another command"],
    ["/usr/bin/Script -q /dev/null ls", "runs another command"],
    ["ls .*", "starting with a dot"],
    ["ls src/.e?v", "starting with a dot"],
    ["env ls", "runs another command"],
    ["sudo ls", "runs another command"],
    ["xargs rm", "runs another command"],
    ["timeout 5 ls", "runs another command"],
    ["command ls", "builtin"],
    ["exec ls", "builtin"],
    ["time ls", "builtin"],
    ["source x.sh", "builtin"],
    [". x.sh", "builtin"],
    ["set-location /etc", "cd"],
    ["echo a & echo b", "background"],
    ["echo a |& cat", "|&"],
    ["ls &> x", "background"],
    ["ls 3> x", "space before the redirect"],
    ["ls >| x", "redirect"],
    ["cat <<EOF\nhi\nEOF", "redirect"],
    ["echo hi >&2x", "space after"],
    ["echo a>b", "space before the redirect"],
    ["> f ls", "redirect must follow"],
    ["echo $HOME", "`$`"],
    ['echo "$HOME"', "double-quoted"],
    ["echo `id`", "``"],
    ["echo ${x:-'}'}", "`$`"],
    ["x=$((git stash drop); true)", "`$`"],
    ["echo ~", "`~`"],
    ["echo ~root", "`~`"],
    ["echo -~", "`~`"],
    ["echo {a,b}", "`{`"],
    ["echo [ab]", "`[`"],
    ["ls # note", "`#`"],
    ["echo =x", "`=`"],
    ["ls\tsrc", "printable ASCII"],
    ["echo é", "printable ASCII"],
    ["ls &&", "nothing follows"],
    ["; ls", "missing"],
    ["echo 'a\nb'", "same line"],
    ["if [ a ] { rm x }", "builtin"],
    ["while (true) { rm x; break }", "builtin"],
    ["f() { ls; }", "`(`"],
  ])("%p", (line, reason) => {
    const split = subcommands(line)
    expect(split).toHaveProperty("opaque")
    if ("opaque" in split) expect(split.opaque).toContain(reason)
  })
})

describe("builtins", () => {
  const report = (shell: string, script: string) => {
    const out = spawnSync(shell, ["-c", script], { encoding: "utf8" })
    return out.status === 0 ? out.stdout.split(/\s+/).filter(Boolean) : []
  }
  test.skipIf(!existsSync("/bin/zsh") || !existsSync("/bin/bash"))("cover every builtin and reserved word the local shells report", () => {
    const local = [
      ...report("/bin/zsh", "print -l ${(k)builtins} ${(k)reswords}"),
      ...report("/bin/bash", "compgen -b; compgen -k"),
    ]
    expect(local.length).toBeGreaterThan(100)
    expect(local.filter((name) => !BUILTINS.has(name))).toEqual([])
  })
})

// Runs accepted lines in the real shells with every program swapped for a stub that logs what it was given: a line
// must run exactly the commands, arguments and files the split found, in bash and zsh alike.
describe("real shells", () => {
  const shells = ["/bin/bash", "/bin/zsh"].filter((shell) => existsSync(shell))
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "opencode-antigravity-shell-")))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const lines = [...new Set(rows.map((row) => row.command))].flatMap((line) => {
    const split = subcommands(line)
    if ("opaque" in split) return []
    const commands = split.commands
    const local = commands.every(
      (command) =>
        !command.name.includes("/") &&
        command.args.every((arg) => arg.pattern === undefined) &&
        command.redirects.every(({ file }) => file === undefined || (!file.startsWith("/") && !file.includes(".."))),
    )
    return local && !commands.some(cd) ? [{ line, commands }] : []
  })

  test.skipIf(shells.length === 0)(`${lines.length} lines run only what was checked`, () => {
    const bin = path.join(dir, "bin")
    mkdirSync(bin)
    const log = path.join(dir, "log")
    const builtins = new Set(["echo", "pwd", "true", "false"])
    for (const name of new Set(lines.flatMap(({ commands }) => commands.map((command) => command.name))))
      if (!builtins.has(name)) {
        // One write per stub, so commands in a pipeline can't interleave their entries.
        writeFileSync(
          path.join(bin, name),
          `#!/bin/sh\nu=$(printf '\\037'); r="\${0##*/}"; for a in "$@"; do r="$r$u$a"; done; printf '%s\\036' "$r" >> "${log}"\n`,
        )
        chmodSync(path.join(bin, name), 0o755)
      }
    const wrong: string[] = []
    for (const shell of shells)
      for (const { line, commands } of lines) {
        const work = mkdtempSync(path.join(dir, "work-"))
        writeFileSync(log, "")
        spawnSync(shell, ["-c", line], { cwd: work, env: { PATH: bin, HOME: work }, stdio: "ignore", timeout: 5_000 })
        const ran = readFileSync(log, "utf8").split("\x1e").filter(Boolean)
        const expected = commands.filter((command) => !builtins.has(command.name)).map((command) => [command.name, ...values(command)].join("\x1f"))
        const files = readdirSync(work)
        const written = commands.flatMap((command) => command.redirects.flatMap(({ file }) => (file === undefined ? [] : [file])))
        if (ran.some((entry) => !expected.includes(entry)) || files.some((file) => !written.includes(file)))
          wrong.push(`${shell}: ${JSON.stringify(line)} ran ${JSON.stringify(ran)} wrote ${JSON.stringify(files)}`)
        rmSync(work, { recursive: true, force: true })
      }
    expect(wrong).toEqual([])
  })
})
