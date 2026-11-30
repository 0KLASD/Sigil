export * as DeterminismPlugin from "./determinism.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"

// Deterministic runs: pin the sampling controls and stamp every model request with a seed, the
// requirements list vibe's determinism context distilled to what a TS harness can enforce:
//
//   SIGIL_SEED=42          seeds body.seed and forces temperature 0 on every model request
//   SIGIL_DETERMINISM=off  opts back out while SIGIL_SEED is still set
//
// The seed applies server-wide, so it shines on private runs (`sigil --standalone run …`) and CI
// where one process owns the service. Providers that ignore `seed` or `temperature` keep
// their own behavior; nothing here fails a request.
const seedOf = () => {
  const raw = process.env.SIGIL_SEED
  if (raw === undefined || raw.trim() === "") return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? Math.trunc(value) : undefined
}

const enabled = () => {
  if (seedOf() === undefined) return false
  return !["0", "false", "off"].includes((process.env.SIGIL_DETERMINISM ?? "").toLowerCase())
}

export const Plugin = define({
  id: "sigil.determinism",
  effect: Effect.fn(function* (ctx) {
    yield* ctx.session.hook("http.request", (event) =>
      Effect.gen(function* () {
        if (!enabled()) return
        const request = event.request
        if (request.method !== "POST") return
        const contentType = request.headers.get("content-type") ?? ""
        if (!contentType.includes("application/json")) return
        const text = yield* Effect.promise(() => request.text())
        if (text === "") return
        let body: Record<string, unknown>
        try {
          const parsed: unknown = JSON.parse(text)
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return
          body = parsed as Record<string, unknown>
        } catch {
          return
        }
        // Only the standard sampling controls; protocol adapters map or drop unknown keys.
        body.seed = seedOf()
        body.temperature = 0
        event.request = new Request(request, {
          body: JSON.stringify(body),
          headers: request.headers,
        })
      }),
    )
  }),
})
