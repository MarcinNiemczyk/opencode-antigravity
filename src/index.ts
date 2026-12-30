import type { Plugin } from "@opencode/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { Schema } from "effect"
import { realpath, stat } from "node:fs/promises"
import path from "node:path"
import { DEFAULT_EFFORT, DEFAULT_MODEL, Effort, agyData, describeModels, pickModel, type Model } from "./agy.ts"
import { Denied, type Ask } from "./permission.ts"
import { findAgy, listModels, run, sweepSettings, type Report } from "./run.ts"

const Options = Schema.Struct({
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Effort),
  allowOtherModels: Schema.optionalKey(Schema.Boolean),
})

const Input = Schema.Struct({
  prompt: Schema.String.annotate({
    description:
      "The whole brief. Gemini sees nothing else from this conversation: give the goal, where to look, constraints, and what to return.",
  }),
  description: Schema.String.annotate({ description: "A short (3-5 word) label for the task" }),
  model: Schema.optionalKey(Schema.String).annotate({
    description: "A model from the list in this tool's description. Leave it out for the user's default.",
  }),
  effort: Schema.optionalKey(Effort).annotate({
    description: "How long Gemini thinks: low is fastest and uses the least plan quota, max is slowest and uses the most.",
  }),
  write: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Let Gemini edit files. Each edit and command is checked against the user's OpenCode edit and shell permissions. Off by default: no file edits; commands follow the user's OpenCode shell rules, in a read-only sandbox.",
  }),
  folders: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      "Absolute paths of other directories Gemini may read, such as a folder of screenshots or a diff outside the project.",
  }),
  schema: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)).annotate({
    description: "JSON Schema for a typed answer, returned as `data`.",
  }),
  conversation: Schema.optionalKey(Schema.String).annotate({
    description: "Continue an earlier run: pass its `conversation`.",
  }),
})

const Output = Schema.Struct({
  status: Schema.Literals(["done", "failed", "stopped", "quota"]).annotate({
    description: "`done` only means Gemini answered: check `denied` and `changed` for what it actually did.",
  }),
  result: Schema.String.annotate({ description: "Gemini's report, or why the run failed" }),
  data: Schema.optionalKey(Schema.Unknown).annotate({ description: "The answer matching `schema`, when one was given" }),
  conversation: Schema.String.annotate({ description: "Pass as `conversation` to continue this run" }),
  model: Schema.String,
  access: Schema.Array(Schema.Literals(["read", "edit", "commands"])).annotate({
    description: "What Gemini was allowed to do: read the project, edit files, run the commands OpenCode allowed",
  }),
  changed: Schema.Array(Schema.String).annotate({
    description: "Files that changed in the git repo during the run, by anyone, including commits",
  }),
  denied: Schema.Array(Schema.String).annotate({ description: "Actions Gemini was blocked from" }),
  usage: Schema.Struct({
    inputTokens: Schema.Number,
    outputTokens: Schema.Number,
    thinkingTokens: Schema.Number,
    cachedTokens: Schema.Number,
    seconds: Schema.Number,
  }).annotate({ description: "Tokens and wall-clock seconds for this run alone, not the whole conversation" }),
  resetsAt: Schema.optionalKey(Schema.String).annotate({ description: "When plan quota comes back, if it ran out" }),
})

export type Input = typeof Input.Type

function description(models: readonly Model[] | undefined, model: string, effort: Effort, allowOtherModels: boolean) {
  return [
    "Hand a whole task to Gemini, Google's coding agent, running in the user's Antigravity CLI on their Google plan. It works in this project with its own tools and returns a report.",
    "Worth it for bounded tasks with a clear finish, big reads across many files, reviews and second opinions, and parallel typed fan-out from Code Mode with `schema`.",
    "Not worth it for tiny edits, quick lookups, or anything that needs your own tools, MCP servers or this conversation.",
    "Runs take minutes, so brief it like a colleague who has never seen this chat.",
    "Read-only unless `write` is true. Every command and edit goes through the user's OpenCode permissions, and secret files like .env and keys are blocked. Check `denied` for what it was blocked from and `changed` for files that changed in the repo during the run.",
    "Called directly, it shows live progress and returns a `stopped` report when the user stops it; inside Code Mode the host shows only nested call rows, so call it directly for one long task and use Code Mode for fan-out.",
    `Default model: ${model}, effort ${effort}.`,
    ...(models ? [`Models: ${describeModels(models, allowOtherModels)}.`] : []),
  ].join(" ")
}

const tokens = (count: number) => count.toLocaleString("en-US")

function render(report: Report) {
  const { usage } = report
  const could = [
    "read the project",
    ...(report.access.includes("edit") ? ["edit files where OpenCode allowed it"] : []),
    ...(report.access.includes("commands") ? ["run the commands OpenCode allowed"] : []),
  ]
  const access = `Gemini could ${could.slice(0, -1).join(", ")}${could.length > 1 ? " and " : ""}${could.at(-1)}.`
  return [
    `Gemini (${report.model}) ${report.status} after ${Math.round(usage.seconds)}s, ${tokens(usage.inputTokens)} input and ${tokens(usage.outputTokens)} output tokens (${tokens(usage.thinkingTokens)} thinking, ${tokens(usage.cachedTokens)} cached). ${access}`,
    report.result,
    ...(report.data === undefined ? [] : [`data: ${JSON.stringify(report.data)}`]),
    ...(report.changed.length ? [`Changed: ${report.changed.join(", ")}`] : []),
    ...(report.denied.length ? [`Denied:\n${report.denied.map((item) => `- ${item}`).join("\n")}`] : []),
    ...(report.resetsAt ? [`Quota resets at ${report.resetsAt}.`] : []),
    ...(report.conversation
      ? [`Conversation ${report.conversation}: pass it as \`conversation\` to continue, or open it with \`agy -r ${report.conversation}\`.`]
      : []),
  ].join("\n\n")
}

const brief = (task: string) =>
  [
    "Hand this task to Gemini with the gemini tool. Use my words below as its prompt, adding only context it can't find in the repo, such as what we decided in this chat. Set `write: true` only if I asked for changes.",
    "When the report comes back, tell me what Gemini found or did, including anything it was denied or changed.",
    "",
    "<task>",
    task,
    "</task>",
  ].join("\n")

export interface Host {
  readonly options: Plugin.Context["options"]
  readonly location: { readonly directory: string }
  readonly tool: Pick<Plugin.Context["tool"], "transform" | "reload">
  readonly command: Pick<Plugin.Context["command"], "transform">
  readonly session: {
    prompt(input: Parameters<Plugin.Context["session"]["prompt"]>[0]): Promise<unknown>
  }
  readonly permission: Pick<Plugin.Context["permission"], "assert">
}

export type CallContext = Pick<ToolContext, "signal" | "progress" | "sessionID" | "agent" | "messageID" | "id">

// Context this big is better read from a file than carried in the brief.
const BRIEF_LIMIT_KB = 100

const CONVERSATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function folder(dir: string) {
  if (!path.isAbsolute(dir)) throw new Error(`Folder "${dir}" is not an absolute path.`)
  if (!(await stat(dir).catch(() => undefined))?.isDirectory()) throw new Error(`Folder "${dir}" is not a directory.`)
  return realpath(dir)
}

export async function gemini(host: Host, agy = findAgy(), data = agyData()) {
  if (!agy) {
    console.warn("opencode-antigravity: agy not found on PATH or in ~/.local/bin. Install Antigravity CLI to use Gemini.")
    return
  }
  void sweepSettings(data).catch(() => {})
  const options = Schema.decodeUnknownSync(Options)(host.options)
  const allowOtherModels = options.allowOtherModels ?? false
  const defaultModel = options.model ?? DEFAULT_MODEL
  const defaultEffort = options.effort ?? DEFAULT_EFFORT
  let known: readonly Model[] | undefined
  const load = () =>
    listModels(agy).then((models) => {
      known = models
      return models
    })
  let models = load()
  models.then(() => host.tool.reload()).catch(() => {})

  const call = async (input: Input, context: CallContext) => {
    if (input.prompt.includes("\0")) throw new Error("The prompt contains a NUL character.")
    const size = Buffer.byteLength(input.prompt)
    if (size > BRIEF_LIMIT_KB * 1024)
      throw new Error(
        `The brief is ${Math.ceil(size / 1024)} KB, over the ${BRIEF_LIMIT_KB} KB limit. Put the large context in a file in the workspace and name that file in the brief.`,
      )
    if (input.conversation !== undefined && !CONVERSATION.test(input.conversation))
      throw new Error(`"${input.conversation}" is not a Gemini conversation ID. Pass the \`conversation\` from an earlier report.`)
    const folders = await Promise.all((input.folders ?? []).map(folder))
    const catalog = await models.catch(() => (models = load()))
    const model = pickModel(catalog, {
      model: input.model ?? defaultModel,
      ...(input.effort ? { effort: input.effort } : {}),
      fallback: defaultEffort,
      allowOtherModels,
    })
    const ask = (action: string, resources: readonly string[]) =>
      host.permission.assert({
        sessionID: context.sessionID,
        agent: context.agent,
        action,
        resources,
        metadata: { tool: "gemini", description: input.description },
        source: { type: "tool", messageID: context.messageID, id: context.id },
      })
    // A deny rule or a rejection with feedback fails with a Tool.Error and Gemini goes on without it; a plain
    // rejection must end the step.
    const authorize = (check: Ask) =>
      ask(check.action, check.resources).catch((error: unknown) => {
        if (error instanceof Error && "_tag" in error && error._tag === "Tool.Error") throw new Denied(error.message)
        throw error
      })
    // agy's terminal sandbox mounts the workspace by the path it starts in ($PWD) and can't write through a symlink in it.
    const directory = await realpath(host.location.directory)
    const outside = folders.filter((dir) => dir !== directory && !dir.startsWith(`${directory}${path.sep}`))
    if (outside.length) await ask("external_directory", outside.map((dir) => path.join(dir, "*")))
    const report = await run({
      agy,
      cwd: directory,
      prompt: input.prompt,
      model,
      authorize,
      data,
      ...(input.write ? { write: true } : {}),
      ...(folders.length ? { folders } : {}),
      ...(input.schema ? { schema: input.schema } : {}),
      ...(input.conversation ? { conversation: input.conversation.toLowerCase() } : {}),
      signal: context.signal,
      progress: (update) => void context.progress({ model, ...update }).catch(() => {}),
    })
    return {
      output: report,
      content: render(report),
      metadata: { model, status: report.status, conversation: report.conversation },
    }
  }

  await host.tool.transform((editor) =>
    editor.add({
      name: "gemini",
      description: description(known, defaultModel, defaultEffort, allowOtherModels),
      input: Input,
      output: Output,
      options: { codemode: { pinned: true } },
      execute: call,
    }),
  )
  await host.command.transform((editor) =>
    editor.add({
      name: "gemini",
      description: "hand a task to Gemini",
      execute: async (invocation) => {
        if (!invocation.prompt.text.trim()) throw new Error("Usage: /gemini <task>")
        await host.session.prompt({
          ...invocation.prompt,
          sessionID: invocation.sessionID,
          text: brief(invocation.prompt.text),
          delivery: invocation.delivery,
        })
      },
    }),
  )
  return call
}

export default {
  id: "opencode-antigravity",
  setup: async (ctx: Plugin.Context) => {
    await gemini(ctx)
  },
} satisfies Plugin.Plugin
