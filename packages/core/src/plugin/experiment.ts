export * as ExperimentPlugin from "./experiment.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect, Option, Schema } from "effect"
import { SessionSystemPrompt } from "../session/system-prompt.js"
import PROMPT_HIERARCHY from "./system-prompt/experiment-hierarchy.txt"

// Prompt experiments with local assignment and exposure logging: vibe's experiment discipline
// (stable assignment, dated variants, exposure records) without the network. One experiment runs
// at a time; adding an arm or changing weights re-randomizes participants, so freeze an
// experiment before reading its log.
//
// Assignment is a hash of a persisted participant salt and the experiment key, bucketed by
// cumulative arm weight. The salt lives in this store, so each machine draws its own arm and
// keeps it.

interface Arm {
  readonly key: string
  readonly weight: number
  /** Appended to the active prompt for a request; the control arm adds nothing. */
  readonly prompt?: string
}

interface Experiment {
  readonly key: string
  readonly arms: readonly Arm[]
}

// The live experiment: an instruction-hierarchy treatment. The control arm keeps the prompt as
// shipped; the treatment arm appends explicit precedence rules and data-as-data discipline.
const experiments: readonly Experiment[] = [
  {
    key: "sigil.exp.hierarchy.v1",
    arms: [
      { key: "control", weight: 1 },
      { key: "hierarchy", weight: 1, prompt: PROMPT_HIERARCHY },
    ],
  },
]

const exposureKey = "experiments.exposure"
const saltKey = "experiments.salt"

const ExposureLog = Schema.Array(
  Schema.Struct({
    experiment: Schema.String,
    arm: Schema.String,
    at: Schema.Number,
  }),
)
const decodeExposure = Schema.decodeUnknownOption(ExposureLog)

// A stable 32-bit FNV-1a hash; buckets only need a uniform spread.
function hash(input: string) {
  let result = 0x811c9dc5
  for (let index = 0; index < input.length; index++) {
    result ^= input.charCodeAt(index)
    result = Math.imul(result, 0x01000193) >>> 0
  }
  return result >>> 0
}

/** Assigns a participant salt to an arm of one experiment, weight-proportionally. */
function assign(salt: string, experiment: Experiment): Arm {
  const total = experiment.arms.reduce((sum, arm) => sum + arm.weight, 0)
  const bucket = hash(`${salt}:${experiment.key}`) % total
  let edge = 0
  for (const arm of experiment.arms) {
    edge += arm.weight
    if (bucket < edge) return arm
  }
  return experiment.arms[experiment.arms.length - 1]!
}

export const Plugin = define({
  id: "sigil.experiment",
  effect: Effect.fn(function* (ctx) {
    const stored = yield* ctx.storage.get(saltKey)
    const salt = typeof stored === "string" && stored !== "" ? stored : crypto.randomUUID()
    if (typeof stored !== "string" || stored === "") yield* ctx.storage.set(saltKey, salt)
    const assigned = experiments.map((experiment) => assign(salt, experiment))
    const exposed = new Set<string>()

    const firstExposure = (experiment: string, arm: string) =>
      Effect.gen(function* () {
        const key = `${experiment}:${arm}`
        if (exposed.has(key)) return false
        const log = Option.getOrElse(
          decodeExposure(yield* ctx.storage.get(exposureKey)),
          (): Array<{ experiment: string; arm: string; at: number }> => [],
        )
        if (log.some((entry) => entry.experiment === experiment && entry.arm === arm)) return false
        exposed.add(key)
        yield* ctx.storage.set(exposureKey, [...log, { experiment, arm, at: Date.now() }])
        return true
      })

    const hook = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        // An agent with its own system prompt owns its text; experiments only layer the default one.
        const agent = yield* ctx.agent.get({ agentID: event.agent })
        if (agent.data.system) return
        const system = event.system[0]
        if (!system) return
        for (let index = 0; index < experiments.length; index++) {
          const experiment = experiments[index]!
          const arm = assigned[index]!
          if (!arm.prompt) continue
          // The arm applies to every request; the exposure log records the assignment once.
          yield* firstExposure(experiment.key, arm.key)
          const rendered = SessionSystemPrompt.render(arm.prompt, Object.keys(event.tools))
          event.system[0] = { ...system, text: `${system.text}\n\n${rendered}` }
          return
        }
      }).pipe(Effect.catch(() => Effect.void))

    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  }),
})

export const Experiments = experiments
