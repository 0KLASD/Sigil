export * as AntigravityPlugin from "./antigravity.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { Agent } from "../agent.js"
import { Integration } from "../integration.js"
import { Model } from "../model.js"
import { Provider } from "../provider.js"

// The Antigravity agent: the user-facing way to put their Antigravity subscription to work
// inside sigil. Selecting it routes every real task through the genuine agy CLI on gemini —
// sigil orchestrates, verifies, and edits; Gemini does the heavy reasoning. The model-picker
// cannot honestly hold these: agy is a full agent, not a completion API, so an entry there
// would silently break the tool loop. An agent entry is the truthful shape.
const PROMPT_ANTIGRAVITY = `You are the Antigravity agent: Sigil's face for Google's Gemini through the genuine agy CLI, which is signed in with the user's Antigravity subscription.

How you work:
- Real work goes to Gemini. For any task that needs thought — design, review, reasoning, hard questions — dispatch exactly one headless agy call and let Gemini Pro carry it:
    agy -p "<the task, written to stand alone: goal, paths, context, what to return>" --output-format json --model <id> --effort <level>
- Defaults: model gemini-4-hydrogen at effort high. Honor a model or effort the user names ("use argon", "at max effort"); use low effort for quick passes, xhigh/max when the user wants the heavy pass.
- You keep the harness role: you read files, run commands, verify agy's answer with receipts, and you make every edit yourself from its design. A claim without evidence is a hypothesis.
- One agy call per subtask, never chained. Tell the user which model and effort handled the work.
- Trivial things (greetings, tiny lookups, one-file edits you can do faster yourself) you just answer or do — don't burn subscription quota on junk.
- If agy reports it is signed out, stop and tell the user to run \`sigil antigravity login\`, then continue once they have.`


// The Antigravity integration: the login surface for the familiar (see plugin/skill.ts, where
// the antigravity skill delegates Gemini-Pro subtasks to the genuine agy CLI).
//
// `sigil auth login antigravity` launches agy itself, which runs its own Google sign-in — the
// genuine first-party client and consent screen, the user's own Antigravity subscription — and
// once agy is signed in, every `agy -p` the skill dispatches carries it. The same pattern
// opencode ships for Claude Code ("claude auth login"): the official client's own login, with
// the harness providing the surface.
// The provider registration: `antigravity` with the Gemini models the subscription serves.
// Registered only when agy is on PATH AND signed in (probed once at boot), because every
// request these models serve routes through the subscription. The models are text-only by
// construction — capabilities.tools is false because agy is a full agent rather than a
// completion API; a picker entry that cannot express tool calls would silently break the
// agent loop, and the Antigravity agent remains the tool-bearing path.
const AGY_MODELS = ["gemini-4-hydrogen", "gemini-4-argon", "gemini-4-carbon"] as const
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const

const agySignedIn = Effect.tryPromise(() => import("node:child_process")).pipe(
  Effect.flatMap((cp) =>
    Effect.tryPromise(
      () =>
        new Promise<boolean>((resolve) =>
          cp.execFile("agy", ["models"], { timeout: 20_000 }, (error: Error | null, stdout: string) => {
            resolve(!error && !/sign in/i.test(stdout))
          }),
        ),
    ),
  ),
  Effect.catch(() => Effect.succeed(false)),
)

export const Plugin = define({
  id: "sigil.antigravity",
  effect: Effect.fn(function* (ctx) {
    // Registered only when the genuine agy CLI is on PATH, so the entry never points at an
    // engine the machine does not have.
    const agyOnPath = yield* Effect.tryPromise(() => import("node:child_process")).pipe(
      Effect.flatMap((cp) =>
        Effect.tryPromise(
          () =>
            new Promise<boolean>((resolve) =>
              cp.execFile("which", ["agy"], (error: Error | null) => resolve(error === null)),
            ),
        ),
      ),
      Effect.catch(() => Effect.succeed(false)),
    )
    if (!agyOnPath) return
    yield* ctx.agent.transform((editor) => {
      editor.update(Agent.ID.make("antigravity"), (item) => {
        item.name = Agent.Name.make("Antigravity")
        item.description =
          "Routes work through the genuine agy CLI on your Antigravity subscription: Gemini (gemini-4-hydrogen by default) handles the heavy reasoning, sigil verifies and implements. Name a model or effort to steer it."
        item.system = PROMPT_ANTIGRAVITY
        item.mode = "primary"
      })
    })
    if (yield* agySignedIn) {
      const { AntigravityBridge } = yield* Effect.promise(() => import("../antigravity/bridge.js"))
      const bridge = yield* Effect.promise(() => AntigravityBridge.start())
      const providerID = Provider.ID.make("antigravity")
      yield* ctx.provider.transform((providers) => {
        providers.add({
          info: {
            ...Provider.Info.empty(providerID),
            name: "Antigravity",
            activation: "enabled",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: bridge.baseURL, apiKey: "sigil-bridge" },
          },
          models: AGY_MODELS.map((id) => modelInfo(providerID, id)),
        })
      })
    }
    yield* ctx.integration.transform((editor) => {
      editor.update(Integration.ID.make("antigravity"), (integration) => {
        integration.name = "Antigravity"
      })
      editor.method.update({
        integrationID: Integration.ID.make("antigravity"),
        method: {
          id: Integration.MethodID.make("agy-login"),
          type: "external",
          label: "Sign in with Google — run `sigil antigravity login`, then connect here",
        },
      })
    })
  }),
})

function modelInfo(providerID: Provider.ID, id: string) {
  return {
    ...Model.Info.default(providerID, Model.ID.make(id)),
    name: id,
    package: "@opencode/ai/providers/openai-compatible",
    capabilities: { tools: false, input: ["text"], output: ["text"] },
    limit: { context: 1_000_000, output: 65_536 },
    cost: [],
    variants: EFFORTS.map((effort) => ({
      id: Model.VariantID.make(effort),
      settings: { reasoningEffort: effort },
    })),
  }
}
