import { Schema } from "effect"
import { homedir } from "node:os"
import path from "node:path"

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const
export type Effort = (typeof EFFORTS)[number]
export const Effort = Schema.Literals(EFFORTS)

export interface Model {
  readonly family: string
  readonly efforts: readonly Effort[]
}

export const DEFAULT_MODEL = "gemini-4-neon"
export const DEFAULT_EFFORT: Effort = "high"

const effortOf = (slug: string) => EFFORTS.find((effort) => slug.endsWith(`-${effort}`))

// `agy models` prints one `slug<TAB>label` line per model, with the effort baked into the slug (gemini-4-neon-high).
export function parseModels(text: string): Model[] {
  const families = new Map<string, Set<Effort>>()
  for (const line of text.split("\n")) {
    const slug = line.split("\t")[0]?.trim().toLowerCase()
    if (!slug || !line.includes("\t")) continue
    const effort = effortOf(slug)
    const family = effort ? slug.slice(0, -effort.length - 1) : slug
    const efforts = families.get(family) ?? new Set<Effort>()
    if (effort) efforts.add(effort)
    families.set(family, efforts)
  }
  return [...families].map(([family, efforts]) => ({
    family,
    efforts: EFFORTS.filter((effort) => efforts.has(effort)),
  }))
}

const isGemini = (model: Model) => model.family.startsWith("gemini-")

export function describeModels(models: readonly Model[], allowOtherModels: boolean) {
  return models
    .filter((model) => allowOtherModels || isGemini(model))
    .map((model) => (model.efforts.length ? `${model.family} (${model.efforts.join(", ")})` : model.family))
    .join(", ")
}

/**
 * The `--model` slug for a model family and effort. A model named with an effort (gemini-4-neon-low) keeps it unless
 * `effort` is set; an effort the model lacks falls to the nearest one it has, preferring the lower.
 */
export function pickModel(
  models: readonly Model[],
  request: { readonly model: string; readonly effort?: Effort; readonly fallback: Effort; readonly allowOtherModels: boolean },
) {
  const name = request.model.trim().toLowerCase()
  const suffix = effortOf(name)
  const model =
    models.find((item) => item.family === name) ??
    (suffix ? models.find((item) => item.family === name.slice(0, -suffix.length - 1)) : undefined)
  if (!model || !(request.allowOtherModels || isGemini(model)))
    throw new Error(
      `Unknown Gemini model "${request.model}". Available: ${describeModels(models, request.allowOtherModels)}.`,
    )
  if (model.efforts.length === 0) return model.family
  const wanted = EFFORTS.indexOf(request.effort ?? (model.family === name ? undefined : suffix) ?? request.fallback)
  const distance = (effort: Effort) => Math.abs(EFFORTS.indexOf(effort) - wanted) * 2 + (EFFORTS.indexOf(effort) > wanted ? 1 : 0)
  const effort = [...model.efforts].sort((a, b) => distance(a) - distance(b))[0]
  return effort ? `${model.family}-${effort}` : model.family
}

// Characters agy's rules read as patterns or syntax, so a rule naming a path with them may not match that path.
const RULE_SYNTAX = /[()*?[\]{},\\\n\r]/

/**
 * The settings of one run, which agy reads from its own folder (`--cli_dir_name`) instead of the user's settings, so
 * the user's allow rules can't approve anything on their own. No allows: every command and edit asks, and the plugin
 * passes each ask to OpenCode. Pinning the default mode keeps `auto` from approving actions. `hidden` files are denied
 * by exact path, since agy's `read_file` ignores .gitignore and reads ordinary-named files without asking.
 * https://antigravity.google/docs/permissions
 */
export function runSettings(brief: Pick<Brief, "write">, hidden: readonly string[] = []) {
  const unsafe = hidden.find((file) => RULE_SYNTAX.test(file))
  if (unsafe)
    throw new Error(
      `Can't keep Gemini out of ${unsafe}: Antigravity's deny rules can't name a path with ( ) * ? [ ] { } , or \\ in it. Rename it, or start OpenCode in a folder without it.`,
    )
  const deny = [...(brief.write ? [] : ["write_file(*)"]), "mcp(*)", ...hidden.map((file) => `read_file(${file})`)]
  return { agentMode: "", permissions: { deny } }
}

export interface Brief {
  readonly prompt: string
  readonly model: string
  readonly write?: boolean
  readonly folders?: readonly string[]
  readonly schema?: unknown
  readonly conversation?: string
}

/** agy's data folder; each run's settings folder goes in it. */
export const agyData = (home = homedir()) => path.join(home, ".gemini", "antigravity-cli")

/**
 * `name` is the run's settings folder in agy's data folder. A resume without it runs with the user's own settings:
 * pass it every time. A read-only run's commands go in agy's sandbox, which can't write in the project.
 */
export function acpArgs(brief: Pick<Brief, "write">, name: string, dirs: readonly string[] = []) {
  return [
    "acp",
    "--cli_dir_name",
    name,
    ...(brief.write ? [] : ["--sandbox"]),
    ...dirs.flatMap((dir) => ["--add-dir", dir]),
  ]
}

// ACP has no --json-schema, so the schema goes in the prompt and the answer is parsed from Gemini's last message.
// The brief never comes first, so it can't start with one of agy's slash commands (/schedule, /swarm, /browser).
export function promptText(brief: Pick<Brief, "prompt" | "write" | "schema">) {
  return [
    `${
      brief.write
        ? "OpenCode checks each command and file edit against the user's permission rules."
        : "Commands run in a read-only sandbox. Do not request BypassSandbox. File edits are off."
    } Check on background commands with manage_task status, not schedule. Don't start subagents.`,
    "",
    brief.prompt,
    ...(brief.schema === undefined
      ? []
      : ["", `When you are done, reply with only a JSON value matching this JSON Schema, no other text:\n${JSON.stringify(brief.schema)}`]),
  ].join("\n")
}

export const followUp = (denials: readonly string[]) =>
  `OpenCode's permission rules blocked: ${denials.join("; ")}. Do not retry or work around them. Continue the rest of the task, then give your final report.`

export const STOP_TOOLS = "Stop using tools. Give your final report now."

export const REPAIR = "Your last reply was not valid JSON. Reply with only the JSON value matching the schema, no other text."

/** The JSON in Gemini's answer, with a Markdown code fence around it allowed. */
export function parseAnswer(text: string): { readonly data: unknown } | undefined {
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/.exec(text.trim())?.[1]
  try {
    return { data: JSON.parse(fenced ?? text) }
  } catch {
    return undefined
  }
}

/** agy's own error text, with its multi-line model list folded into one line. */
export function tidyError(error: string) {
  return error
    .replace(
      /\n\s*Available models:\s*\n([\s\S]*)$/,
      (_, list: string) =>
        ` Available models: ${list
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .join(", ")}.`,
    )
    .trim()
}

const QUOTA = /quota|rate.?limit|resource.?exhausted|\b429\b/i

/** Whether a failed run ran out of plan quota, and when it comes back if agy says so. */
export function quota(error: string, now = Date.now()): { readonly resetsAt?: string } | undefined {
  if (!QUOTA.test(error)) return undefined
  const stamp = error.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?/)?.[0]
  const relative = error.match(/resets?\s+in\s+((?:\d+\s*[hms]\s*)+)/i)?.[1]
  const seconds = [...(relative ?? "").matchAll(/(\d+)\s*([hms])/gi)].reduce((total, [, value, unit]) => {
    const scale = unit?.toLowerCase() === "h" ? 3600 : unit?.toLowerCase() === "m" ? 60 : 1
    return total + Number(value) * scale
  }, 0)
  const absolute = stamp ? Date.parse(stamp) : Number.NaN
  const at = new Date(!Number.isNaN(absolute) ? absolute : relative ? now + seconds * 1000 : Number.NaN)
  return Number.isNaN(at.getTime()) ? {} : { resetsAt: at.toISOString() }
}
