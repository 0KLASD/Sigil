export * as WardPlugin from "./ward.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"

// The network ward: an egress filter in front of every shell the agent runs, with path-aware
// rules and credential tripwires (see ../ward/rules.ts). Opt in with SIGIL_WARD=on; the ward
// starts once per process and stamps every shell's proxy and CA trust environment.
//
//   SIGIL_WARD=on                     enable the ward
//   SIGIL_WARD_ALLOW=a.com/v1/*,b.io  allow rules, host or host/path globs
//   SIGIL_WARD_DENY=evil.com/*       deny rules, same grammar
//   SIGIL_WARD_LOG=off               stop writing ~/.local/share/sigil/ward/log.jsonl
//
// Hard blocks nothing else: cloud metadata endpoints always deny (credential theft), and any URL
// carrying credential-shaped material denies with the pattern that tripped it.
export const enabled = () => ["1", "true", "on"].includes((process.env.SIGIL_WARD ?? "").toLowerCase())

export const Plugin = define({
  id: "sigil.ward",
  effect: Effect.fn(function* () {
    if (!enabled()) return
    const { WardProxy } = yield* Effect.promise(() => import("../ward/proxy.js"))
    const ward = yield* Effect.promise(() => WardProxy.start())
    if (ward.transport === "verified") {
      yield* Effect.logInfo("sigil ward armed", { proxy: ward.proxy, ca: ward.caPath })
      return
    }
    yield* Effect.logWarning(
      "sigil ward armed, but this runtime's HTTP stack does not deliver proxy-form requests (absolute-form HTTP and CONNECT): shell tools bypass the ward here. The rules and tripwires still apply on runtimes with full node:http proxy support, such as desktop Bun or Node.",
      { proxy: ward.proxy, ca: ward.caPath },
    )
  }),
})

/** Stamps a shell invocation with the ward's proxy and trust environment, forcibly when armed. */
export const inject = (invocation: { readonly env: Record<string, string | undefined> }) =>
  Effect.gen(function* () {
    if (!enabled()) return
    const { WardProxy } = yield* Effect.promise(() => import("../ward/proxy.js"))
    const ward = yield* Effect.promise(() => WardProxy.start())
    // Forced, not defaulted: an inherited or pre-set proxy value would route around the ward.
    for (const [name, value] of Object.entries(ward.environment)) {
      invocation.env[name] = value
    }
  })
