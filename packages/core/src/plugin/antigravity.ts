export * as AntigravityPlugin from "./antigravity.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { Integration } from "../integration.js"

// The Antigravity integration: the login surface for the familiar (see plugin/skill.ts, where
// the antigravity skill delegates Gemini-Pro subtasks to the genuine agy CLI).
//
// `sigil auth login antigravity` launches agy itself, which runs its own Google sign-in — the
// genuine first-party client and consent screen, the user's own Antigravity subscription — and
// once agy is signed in, every `agy -p` the skill dispatches carries it. The same pattern
// opencode ships for Claude Code ("claude auth login"): the official client's own login, with
// the harness providing the surface.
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
    yield* ctx.integration.transform((editor) => {
      editor.update(Integration.ID.make("antigravity"), (integration) => {
        integration.name = "Antigravity"
      })
      editor.method.update({
        integrationID: Integration.ID.make("antigravity"),
        method: {
          id: Integration.MethodID.make("agy-login"),
          type: "external",
          label: "Sign in with Google — run agy in its own terminal, complete its sign-in, then connect here",
        },
      })
    })
  }),
})
