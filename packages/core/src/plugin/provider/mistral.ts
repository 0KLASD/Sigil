import type { IntegrationOAuthMethodRegistration } from "@opencode/plugin/effect/integration"
import { define } from "@opencode/plugin/effect/plugin"
import { Deferred, Effect, Equal, Exit, Option, Schema, Semaphore } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { Money } from "@opencode/schema/money"
import type { Server, ServerResponse } from "node:http"
import { Agent } from "../../agent.js"
import { App } from "../../app.js"
import { Credential } from "../../credential.js"
import { Integration } from "../../integration.js"
import { Model } from "../../model.js"
import { OauthCallbackPage } from "../../oauth/page.js"
import { OauthRedirect } from "../../oauth/redirect.js"
import { Provider } from "../../provider.js"
import type { PluginInternal } from "../internal.js"
import { configuredSettings } from "./configured.js"
import { storedCredential } from "./credential-settings.js"
import { ProviderRefresh } from "./refresh.js"

// Sigil's Mistral integration: La Plateforme chat models over the Mistral Chat protocol, plus the
// browser sign-in and the server-driven model catalog Mistral's own CLI uses.
//
// The OIDC registration is Mistral's published CLI client (mistralai/mistral-vibe, Apache-2.0):
// issuer auth.mistral.ai, public client, PKCE S256, audience api.mistral.ai. The access token
// authorizes https://api.mistral.ai/v1 directly.
const issuer = "https://auth.mistral.ai"
const clientID = "829da7e7-628f-4795-829a-8cca609c76d4"
const audience = "https://api.mistral.ai"
const apiBase = "https://api.mistral.ai/v1"
const discoveryURL = `${issuer}/.well-known/openid-configuration`
const catalogSurface = () => process.env.SIGIL_MISTRAL_CATALOG_SURFACE ?? "vibe-code"
const providerID = Provider.ID.mistral
const integrationID = Integration.ID.make("mistral")
const methodID = Integration.MethodID.make("mistral-oidc")
const catalogCacheKey = "mistral-model-catalog"
// A catalog this old may advertise retired models.
const catalogTTLms = 30 * 24 * 60 * 60 * 1000
// The callback path the CLI client has registered: /callback (any 127.0.0.1 port is accepted,
// but the path is fixed — anything else is rejected at the authorize step).
const callbackPath = "/callback"

const Metadata = Schema.Struct({
  issuer: Schema.String,
  clientID: Schema.String,
  scopes: Schema.optional(Schema.Array(Schema.String)),
  email: Schema.optional(Schema.String),
})
const decodeMetadata = Schema.decodeUnknownOption(Metadata)

const Discovery = Schema.Struct({
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  jwks_uri: Schema.String,
  revocation_endpoint: Schema.optional(Schema.String),
  id_token_signing_alg_values_supported: Schema.optional(Schema.Array(Schema.String)),
})
type Discovery = typeof Discovery.Type

type Pkce = { verifier: string; challenge: string }

type TokenResponse = {
  access_token: string
  token_type: string
  expires_in?: number
  refresh_token?: string
  id_token?: string
  scope?: string
}

// The /model-catalog response is parsed tolerantly, mirroring Mistral's own client: unknown fields
// are ignored and one malformed entry is skipped, never fatal. Only id/label identify an entry.
const CatalogEntry = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  aliases: Schema.optional(Schema.Array(Schema.String)),
  description: Schema.optional(Schema.String),
  recommended: Schema.optional(Schema.Boolean),
  group: Schema.optional(Schema.String),
  max_context_length: Schema.optional(Schema.Number),
  free: Schema.optional(Schema.Boolean),
  parameters: Schema.optional(
    Schema.Struct({
      reasoning: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
  capabilities: Schema.optional(
    Schema.Struct({
      completion_chat: Schema.optional(Schema.Boolean),
      function_calling: Schema.optional(Schema.Boolean),
      vision: Schema.optional(Schema.Boolean),
    }),
  ),
})
export type CatalogEntry = typeof CatalogEntry.Type

const CatalogCache = Schema.Struct({
  fetchedAt: Schema.Number,
  entries: Schema.Array(CatalogEntry),
})
const decodeCatalogCache = Schema.decodeUnknownOption(CatalogCache)
const CatalogBody = Schema.Struct({ models: Schema.Array(CatalogEntry) })

// Offline fallback, from the catalog Mistral serves its CLI: mistral-hosted chat models including
// the Z.ai GLM family. The live catalog replaces it whenever sign-in can reach the API.
const fallbackCatalog: readonly CatalogEntry[] = [
  {
    id: "mistral-large-4-0",
    label: "Mistral Large 4",
    recommended: true,
    group: "mistral",
    max_context_length: 1_000_000,
    parameters: { reasoning: ["low", "medium", "high"] },
    capabilities: { completion_chat: true, function_calling: true },
  },
  {
    id: "mistral-medium-latest",
    label: "Mistral Medium (latest)",
    group: "mistral",
    max_context_length: 262_144,
    capabilities: { completion_chat: true, function_calling: true },
  },
  {
    id: "zai-glm-5-3",
    label: "GLM 5.3 (Mistral Hosted)",
    description: "Z.ai GLM 5.3, hosted and served through Mistral's API.",
    group: "zai",
    max_context_length: 1_048_576,
    parameters: { reasoning: ["low", "high", "max"] },
    capabilities: { completion_chat: true, function_calling: true },
  },
  {
    id: "zai-glm-5-3-flash",
    label: "GLM 5.3 Flash (Mistral Hosted)",
    group: "zai",
    max_context_length: 1_048_576,
    parameters: { reasoning: ["low", "high", "max"] },
    capabilities: { completion_chat: true, function_calling: true },
  },
  {
    id: "zai-glm-5-3-flash-vibe-free",
    label: "GLM 5.3 Flash (Free tier)",
    description: "The free tier of the Mistral-hosted GLM 5.3 Flash.",
    group: "zai",
    free: true,
    max_context_length: 1_048_576,
    parameters: { reasoning: ["low"] },
    capabilities: { completion_chat: true, function_calling: true },
  },
  {
    id: "labs-leanstral-1-5",
    label: "Leanstral 1.5",
    description: "Mistral Labs' Lean 4 theorem-proving model.",
    group: "labs",
    max_context_length: 131_072,
    capabilities: { completion_chat: true },
  },
]

// The Lean 4 theorem-proving familiar, wired to Mistral Labs' Leanstral. Defined by the Mistral
// plugin while a sign-in is active, so its model pointer never dangles: no Mistral connection,
// no Lean agent.
const PROMPT_LEAN = `You are Leanstral, an agent for proving theorems in Lean 4.

Environment:
- The project is a Lean 4 project with mathlib4 as a dependency unless the user says otherwise.
- Build and check with lake: \`lake build\` for the whole project, \`lake env lean <file>\` for one file. Compiling mathlib itself is not your job; trust the toolchain's cached build.
- \#print and \#check are cheap and settle questions about definitions fast; use them before guessing.

Workflow:
1. Restate what is to be proved as a Lean \`theorem\`/\`lemma\` signature that typechecks before you attempt the proof. If the statement is ambiguous, ask.
2. Write the proof. Prefer clarity and mathlib's naming: lemma names describe the claim; hypothesis names describe their role.
3. Compile. Read the errors from the first to the last — early errors usually explain later ones. Fix, recompile, repeat.
4. When the proof is accepted, minimize obvious noise (unused opens, redundant tactics) without changing behavior, then build once more.
5. Report: the final statement, the proof idea in a sentence, and where it lives.

Rules:
- Never mark a theorem proved that the compiler did not accept. There is no "should compile".
- Do not edit mathlib or the toolchain. Your edits stay in the project's own sources.
- If a lemma genuinely needs a missing \`sorry\`, state exactly which sub-claim is open and where; a proof containing \sorries must be reported as incomplete.`

const decodeInvalidGrant = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Literal("invalid_grant") })),
)

class SignInExpired extends Error {}



const signIn =
  (app: App.Info, active: () => Credential.OAuth | undefined) =>
  ({
    integrationID,
    method: {
      id: methodID,
      type: "oauth",
      label: "Sign in with Mistral",
    },
    authorize: () =>
      Effect.gen(function* () {
        const metadata = yield* discover(app)
        const pkce = yield* Effect.promise(generatePKCE)
        const state = randomValue()
        const nonce = randomValue()
        const previous = Option.getOrUndefined(decodeMetadata(active()?.metadata))
        const received = yield* Deferred.make<{ code: string; response?: ServerResponse }, Error>()
        // Lazy so runtimes without a loopback listener never evaluate node:http.
        const { createServer } = yield* Effect.promise(() => import("node:http"))
        const server = createServer((request, response) => {
          const url = new URL(request.url ?? "/", "http://127.0.0.1")
          if (url.pathname !== callbackPath) {
            response.writeHead(404).end("Not found")
            return
          }
          const error = url.searchParams.get("error_description") ?? url.searchParams.get("error")
          const authorizationCode = url.searchParams.get("code")
          if (error) {
            Deferred.doneUnsafe(received, Exit.fail(new Error(error)))
            response
              .writeHead(400, { "Content-Type": "text/html" })
              .end(OauthCallbackPage.error(error, { provider: "Mistral" }))
            return
          }
          if (!authorizationCode || url.searchParams.get("state") !== state) {
            const message = authorizationCode ? "Invalid OAuth state" : "Missing authorization code"
            Deferred.doneUnsafe(received, Exit.fail(new Error(message)))
            response
              .writeHead(400, { "Content-Type": "text/html" })
              .end(OauthCallbackPage.error(message, { provider: "Mistral" }))
            return
          }
          if (!Deferred.doneUnsafe(received, Exit.succeed({ code: authorizationCode, response })))
            response.writeHead(409).end("OAuth callback already received")
        })
        const port = yield* listen(server)
        yield* Effect.addFinalizer(() => Effect.sync(() => server.close()))
        const redirect = `http://127.0.0.1:${port}${callbackPath}`
        return {
          mode: "auto" as const,
          url: authorizeURL(metadata, redirect, pkce, state, nonce, previous?.email),
          instructions: "Complete authorization in your browser. This window will close automatically.",
          callback: Effect.gen(function* () {
            const result = yield* Deferred.await(received)
            const respond = (error?: string) =>
              Effect.sync(() =>
                result.response
                  ?.writeHead(error ? 400 : 200, { "Content-Type": "text/html" })
                  .end(
                    error
                      ? OauthCallbackPage.error(error, { provider: "Mistral" })
                      : OauthCallbackPage.success({ provider: "Mistral" }),
                  ),
              )
            return yield* Effect.gen(function* () {
              const tokens = yield* exchange(result.code, metadata, redirect, pkce, app)
              const email = tokens.id_token
                ? yield* verifyIDToken(tokens.id_token, metadata, nonce)
                : undefined
              const value = credential(tokens, { email })
              if (!value)
                return yield* Effect.fail(
                  new Error("Mistral sign-in did not return a refresh token. Connect again."),
                )
              return value
            }).pipe(
              Effect.tap(() => respond()),
              Effect.tapError((error) =>
                respond(error instanceof Error ? error.message : "Mistral sign-in failed"),
              ),
              Effect.onInterrupt(() => Effect.sync(() => result.response?.destroy())),
            )
          }),
          submit: OauthRedirect.submit({
            state,
            callback: received,
            received: (code) => ({ code }),
          }),
        }
      }),
    refresh: (value) => refresh(value, app),
    revoke: (value) => revoke(value, app),
  }) satisfies IntegrationOAuthMethodRegistration

function discover(app: App.Info) {
  return request<Discovery>(discoveryURL, {
    headers: { "Content-Type": "application/json", "User-Agent": App.useragent(app) },
  })
}

function exchange(code: string, metadata: Discovery, redirect: string, pkce: Pkce, app: App.Info) {
  return request<TokenResponse>(metadata.token_endpoint, {
    method: "POST",
    headers: formHeaders(app),
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientID,
      code,
      code_verifier: pkce.verifier,
      redirect_uri: redirect,
    }).toString(),
  })
}

export function refresh(value: Credential.OAuth, app: App.Info) {
  return Effect.gen(function* () {
    const metadata = yield* discover(app)
    const tokens = yield* request<TokenResponse>(
      metadata.token_endpoint,
      {
        method: "POST",
        headers: formHeaders(app),
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: clientID,
          refresh_token: value.refresh,
        }).toString(),
      },
      "This Mistral sign-in has expired or was revoked. Connect again.",
    )
    // RFC 6749 lets a refresh omit a new refresh token; keep the stored one in that case.
    const previous = Option.getOrUndefined(decodeMetadata(value.metadata))
    const merged: TokenResponse = { ...tokens, refresh_token: tokens.refresh_token ?? value.refresh }
    const next = credential(merged, { email: previous?.email })
    if (!next)
      return yield* Effect.fail(
        new Error("Mistral sign-in did not return a refresh token. Connect again."),
      )
    return next
  })
}

function revoke(value: Credential.OAuth, app: App.Info) {
  return Effect.gen(function* () {
    const metadata = yield* discover(app)
    if (!metadata.revocation_endpoint) {
      // Logout still removes the credential locally; the refresh token then expires unused.
      yield* Effect.logWarning("Mistral OIDC issuer does not advertise a revocation endpoint")
      return
    }
    yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(metadata.revocation_endpoint!, {
          method: "POST",
          headers: formHeaders(app),
          body: new URLSearchParams({
            token: value.refresh,
            token_type_hint: "refresh_token",
            client_id: clientID,
          }).toString(),
          signal,
        })
        if (!response.ok) throw new Error(`Revocation failed: ${response.status}`)
      },
      catch: (cause) => cause,
    }).pipe(Effect.timeout("5 seconds"))
  })
}

export function fetchCatalog(token: string, app: App.Info, baseURL = apiBase) {
  return Effect.gen(function* () {
    const http = HttpClient.filterStatusOk(yield* HttpClient.HttpClient)
    const response = yield* http.execute(
      HttpClientRequest.get(`${baseURL}/model-catalog?surface=${encodeURIComponent(catalogSurface())}`).pipe(
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.setHeader("User-Agent", App.useragent(app)),
      ),
    )
    const data = yield* HttpClientResponse.schemaBodyJson(CatalogBody)(response)
    const entries = data.models.filter(chatCatalogEntry)
    if (entries.length === 0)
      return yield* Effect.fail(new Error("The Mistral model catalog is empty for this account."))
    return entries
  })
}

function chatCatalogEntry(entry: CatalogEntry) {
  // A model is a chat candidate only when the catalog says so; an entry without the flag at all
  // (older backends) still counts, since the surface already selects chat models.
  return entry.capabilities?.completion_chat !== false
}

export function deriveModels(remote: ReadonlyArray<CatalogEntry>, existing: ReadonlyArray<Model.Info>) {
  const byID = new Map(remote.map((entry) => [entry.id, entry]))
  const known = new Set(existing.map((model) => model.id))
  return [
    ...existing.flatMap((model) => {
      const found = byID.get(model.modelID ?? model.id)
      return found ? [deriveModel(found, model)] : []
    }),
    ...remote
      .filter((entry) => !known.has(Model.ID.make(entry.id)) && chatCatalogEntry(entry))
      .map((entry) => deriveModel(entry, Model.Info.default(providerID, Model.ID.make(entry.id)))),
  ]
}

function deriveModel(entry: CatalogEntry, previous: Model.Info): Model.Info {
  const free = entry.free === true
  return {
    ...previous,
    name: previous.id === previous.modelID || previous.name === previous.id ? entry.label : previous.name,
    package: previous.package ?? "@opencode/ai/providers/mistral",
    capabilities: {
      ...previous.capabilities,
      ...(!entry.capabilities?.vision
        ? {}
        : { input: [...new Set([...(previous.capabilities?.input ?? []), "image" as const])] }),
    },
    variants: [
      ...previous.variants.filter((variant) => typeof variant.settings?.reasoningEffort !== "string"),
      ...(entry.parameters?.reasoning ?? []).map(
        (effort) =>
          previous.variants.find(
            (variant) => variant.id === effort && variant.settings?.reasoningEffort === effort,
          ) ?? { id: Model.VariantID.make(effort), settings: { reasoningEffort: effort } },
      ),
    ],
    limit: {
      context: entry.max_context_length ?? previous.limit.context,
      output: previous.limit.output,
    },
    ...(free
      ? { cost: [{ input: Money.USDPerMillionTokens.zero, output: Money.USDPerMillionTokens.zero, cache: { read: Money.USDPerMillionTokens.zero, write: Money.USDPerMillionTokens.zero } }] }
      : {}),
  }
}

function verifyIDToken(token: string, metadata: Discovery, nonce: string) {
  return Effect.tryPromise({
    try: async () => {
      const { createRemoteJWKSet, jwtVerify } = await import("jose")
      const algorithms = (metadata.id_token_signing_alg_values_supported ?? ["RS256"]).filter((alg) =>
        ["RS256", "RS384", "RS512", "ES256", "ES384", "ES512"].includes(alg),
      )
      if (algorithms.length === 0)
        throw new Error("Mistral OIDC issuer has no supported ID-token signing algorithm")
      const { payload } = await jwtVerify(token, createRemoteJWKSet(new URL(metadata.jwks_uri)), {
        issuer,
        audience: clientID,
        algorithms,
        requiredClaims: ["exp", "nonce", "sub"],
      })
      if (payload.nonce !== nonce) throw new Error("ID token nonce does not match this sign-in attempt")
      if (typeof payload.sub !== "string" || !payload.sub.trim()) throw new Error("ID token subject is missing")
      return typeof payload.email === "string" ? payload.email : undefined
    },
    catch: (cause) => new Error("Mistral sign-in returned an invalid ID token.", { cause }),
  })
}

// `rejected` replaces the error when Mistral answers invalid_grant, which means the sign-in was
// revoked; refreshing it can only repeat.
function request<A>(url: string, init: RequestInit, rejected?: string) {
  return Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(url, { ...init, signal })
      if (response.ok) return response.json() as Promise<A>
      if (rejected && Option.isSome(decodeInvalidGrant(await response.text()))) throw new SignInExpired(rejected)
      throw new Error(`Request failed: ${response.status}`)
    },
    catch: (cause) => cause,
  })
}

function credential(tokens: TokenResponse, metadata: { email?: string }): Credential.OAuth | undefined {
  if (!tokens.refresh_token) return undefined
  return Credential.OAuth.make({
    type: "oauth",
    methodID,
    refresh: tokens.refresh_token,
    access: tokens.access_token,
    expires:
      Date.now() +
      (tokens.expires_in && Number.isFinite(tokens.expires_in) && tokens.expires_in > 0 ? tokens.expires_in : 3600) *
        1000,
    metadata: {
      issuer,
      clientID,
      scopes: tokens.scope?.split(" ").filter(Boolean) ?? [],
      ...(metadata.email ? { email: metadata.email } : {}),
    },
  })
}

async function generatePKCE(): Promise<Pkce> {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
  const verifier = Array.from(crypto.getRandomValues(new Uint8Array(43)), (byte) => chars[byte % chars.length]).join("")
  const challenge = base64UrlEncode(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))
  return { verifier, challenge }
}

function formHeaders(app: App.Info) {
  return { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": App.useragent(app) }
}

function randomValue() {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)).buffer)
}

function base64UrlEncode(buffer: ArrayBuffer) {
  return Buffer.from(buffer).toString("base64url")
}

function authorizeURL(metadata: Discovery, redirect: string, pkce: Pkce, state: string, nonce: string, email?: string) {
  return `${metadata.authorization_endpoint}?${new URLSearchParams({
    client_id: clientID,
    audience,
    // Preselect the account being reconnected.
    ...(email ? { login_hint: email } : {}),
    response_type: "code",
    redirect_uri: redirect,
    scope: "openid offline_access email profile",
    state,
    nonce,
    code_challenge_method: "S256",
    code_challenge: pkce.challenge,
  })}`
}

function listen(server: Server) {
  return Effect.callback<number, Error>((resume) => {
    const onError = (error: Error) => resume(Effect.fail(error))
    server.once("error", onError)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError)
      const address = server.address()
      if (!address || typeof address === "string") return resume(Effect.fail(new Error("Missing OAuth callback port")))
      resume(Effect.succeed(address.port))
    })
  })
}

export const MistralPlugin = define({
  id: "sigil.provider.mistral",
  effect: Effect.fn(function* (ctx) {
    const loading = Semaphore.makeUnsafe(1)
    let oauth: Credential.OAuth | undefined
    let catalog: readonly CatalogEntry[] | undefined
    let source: Effect.Success<ReturnType<typeof ctx.integration.connection.active>>

    const load = Effect.fn("MistralPlugin.load")(function* () {
      const { connection, credential } = yield* storedCredential(ctx, integrationID)
      oauth = credential?.type === "oauth" && credential.methodID === methodID ? credential : undefined
      const previous = source
      source = oauth ? connection : undefined
      return !Equal.equals(previous, source)
    })

    // The live catalog: fetched under the signed-in account, cached with a 30-day TTL, refreshed
    // after every sign-in. A failure keeps whatever the cache (or the fallback) already holds.
    const syncCatalog = Effect.fn("MistralPlugin.syncCatalog")(function* () {
      if (!oauth) {
        catalog = undefined
        return
      }
      const fresh = yield* fetchCatalog(oauth.access, ctx.app).pipe(
        Effect.timeout("15 seconds"),
        Effect.catch(() =>
          Effect.logWarning("Failed to refresh the Mistral model catalog").pipe(Effect.as(undefined)),
        ),
      )
      if (fresh) {
        catalog = fresh
        yield* ctx.storage.set(catalogCacheKey, { fetchedAt: Date.now(), entries: fresh })
      }
    })

    const loadCatalog = Effect.fn("MistralPlugin.loadCatalog")(function* () {
      const cached = yield* ctx.storage.get(catalogCacheKey)
      const decoded = decodeCatalogCache(cached)
      if (Option.isSome(decoded)) {
        catalog = decoded.value.entries
        if (Date.now() - decoded.value.fetchedAt < catalogTTLms) return
      }
      yield* syncCatalog()
    })

    yield* ctx.integration.transform((editor) => {
      editor.method.update(signIn(ctx.app, () => oauth))
    })
    // The Leanstral agent exists only under an active Mistral sign-in: the transform re-runs on
    // every agent reload and reads the live connection, so it appears and disappears with it.
    yield* ctx.agent.transform((editor) => {
      if (!oauth) return
      editor.update("lean", (item) => {
        item.name = Agent.Name.make("Leanstral")
        item.description =
          "Lean 4 theorem-proving agent served by Mistral Labs' Leanstral model: states the claim, proves it, compiles with lake, and iterates on errors until the toolchain accepts the proof."
        item.model = { providerID, id: Model.ID.make("labs-leanstral-1-5") }
        item.system = PROMPT_LEAN
        item.mode = "all"
      })
    })
    yield* load()
    yield* loadCatalog()
    // Config applies after provider plugins, so read it here: a custom baseURL also hosts the catalog.
    const configured = yield* configuredSettings(providerID)
    yield* ctx.provider.transform((providers) => {
      const item = providers.get(providerID)
      if (!item) return
      if (!oauth || !source) return
      providers.update(providerID, (provider) => {
        provider.settings = Provider.mergeOverlay(provider.settings, {
          baseURL: configured?.baseURL ?? apiBase,
          transport: "http",
        })
      })
      const updated = providers.get(providerID)
      if (!updated) return
      providers.add({
        info: updated.provider,
        models: deriveModels(catalog ?? fallbackCatalog, Array.from(item.models.values())),
        sourceConnection: source,
      })
    })
    // On an account switch (including a fresh sign-in), refetch the catalog before reloading, so
    // the first session under the new connection sees live entries.
    yield* ProviderRefresh.onSwitch(
      integrationID,
      loading.withPermit(
        Effect.gen(function* () {
          const changed = yield* load()
          if (!changed) return
          yield* syncCatalog()
          yield* ctx.provider.reload()
          // The Leanstral agent rides the same connection: re-materialize agents too.
          yield* ctx.agent.reload()
        }),
      ),
    )
  }),
}) satisfies PluginInternal.InternalPlugin
