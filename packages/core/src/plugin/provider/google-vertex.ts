import { Deferred, Effect, Exit, Option, Schema, Stream } from "effect"
import path from "node:path"
import { define } from "@opencode/plugin/effect/plugin"
import type { Form } from "@opencode/schema/form"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Bus } from "../../bus.js"
import { Credential } from "../../credential.js"
import { Integration } from "../../integration.js"
import { OauthCallbackPage } from "../../oauth/page.js"
import { OauthRedirect } from "../../oauth/redirect.js"
import { Provider } from "../../provider.js"
import { configuredSettings } from "./configured.js"

const ADC_METHOD = "google-adc"
// Sign in with Google: the OAuth flow the CLI form of Google's own agent uses, on a client that
// works out of the box. The default is the Google Cloud SDK's public installed-app client (its
// credentials are public by design and documented across Google's SDKs); the credential
// authorizes Vertex AI with the cloud-platform scope and the access token is injected as the
// google-vertex package's accessToken. Set SIGIL_GOOGLE_CLIENT_ID/_SECRET to use an OAuth client
// of your own instead.
const OAUTH_METHOD = "google-oauth"
const OAUTH_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth"
const OAUTH_TOKEN = "https://oauth2.googleapis.com/token"
const OAUTH_REVOKE = "https://oauth2.googleapis.com/revoke"
// cloud-platform is the scope Vertex answers to; openid and userinfo.email are allowed on the
// gcloud client (userinfo.profile is not registered on it and is rejected).
const OAUTH_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
]
// The Google Cloud SDK's public installed-app client, published in the SDK's source and docs:
// a first-party Google client meant for exactly this loopback, user-consent flow.
const GCLOUD_CLIENT_ID = "32555940559.apps.googleusercontent.com"
const GCLOUD_CLIENT_SECRET = "ZmssLNjJy2998hD4CTg2ejr2"

const decodeADCFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ quota_project_id: Schema.optional(Schema.String) })),
)

type Pkce = { verifier: string; challenge: string }

type TokenResponse = {
  access_token: string
  expires_in?: number
  refresh_token?: string
  scope?: string
  id_token?: string
}

// The client of the sign-in: your own (SIGIL_GOOGLE_CLIENT_ID/_SECRET) or, by default, the
// Google Cloud SDK's public installed-app client — Google's own first-party client, published in
// the SDK's source, which is what makes "Sign in with Google" work with zero setup.
const oauthClientID = () => {
  const id = process.env.SIGIL_GOOGLE_CLIENT_ID
  if (typeof id === "string" && id.trim() !== "") return id.trim()
  return GCLOUD_CLIENT_ID
}

const oauthClientSecret = () => {
  const secret = process.env.SIGIL_GOOGLE_CLIENT_SECRET
  if (typeof secret === "string" && secret.trim() !== "") return secret.trim()
  return GCLOUD_CLIENT_SECRET
}

async function generatePKCE(): Promise<Pkce> {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
  const verifier = Array.from(crypto.getRandomValues(new Uint8Array(43)), (byte) => chars[byte % chars.length]).join("")
  const challenge = base64UrlEncode(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))
  return { verifier, challenge }
}

function base64UrlEncode(buffer: ArrayBuffer) {
  return Buffer.from(buffer).toString("base64url")
}

function randomValue() {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)).buffer)
}

function listen(server: import("node:http").Server) {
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

function googleRequest<A>(url: string, init: RequestInit) {
  return Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(url, { ...init, signal })
      if (response.ok) return response.json() as Promise<A>
      throw new Error(`Google OAuth request failed: ${response.status}`)
    },
    catch: (cause) => cause,
  })
}

function googleTokenURL() {
  return OAUTH_TOKEN
}

// The project/location pair the sign-in flow persists with the credential. The form's answers
// arrive as strings; anything else is treated as unset.
function answerProjectLocation(answer: Form.Answer) {
  const project = answer.project
  const location = answer.location
  return {
    ...(typeof project === "string" && project.trim() !== "" ? { project: project.trim() } : {}),
    ...(typeof location === "string" && location.trim() !== "" ? { location: location.trim() } : {}),
  }
}

function resolveProject(options: Record<string, unknown>) {
  // models.dev advertises GOOGLE_VERTEX_PROJECT for Vertex, while Google SDKs
  // and ADC examples commonly use the broader Google Cloud project aliases.
  const project =
    options.project ??
    process.env.GOOGLE_VERTEX_PROJECT ??
    process.env.GOOGLE_CLOUD_PROJECT ??
    process.env.GCP_PROJECT ??
    process.env.GCLOUD_PROJECT
  return typeof project === "string" ? project : undefined
}

function resolveLocation(options: Record<string, unknown>) {
  const location =
    options.location ??
    process.env.GOOGLE_VERTEX_LOCATION ??
    process.env.GOOGLE_CLOUD_LOCATION ??
    process.env.VERTEX_LOCATION
  return typeof location === "string" ? location : undefined
}

function vertexEndpoint(location: string) {
  if (location === "global") return "aiplatform.googleapis.com"
  // Jurisdictional multi-regions use Regional Endpoint Platform domains.
  if (location === "eu" || location === "us") return `aiplatform.${location}.rep.googleapis.com`
  return `${location}-aiplatform.googleapis.com`
}

function replaceVertexVars(value: string, project: string | undefined, location: string) {
  // Vertex OpenAI-compatible endpoints are stored as templates in the catalog;
  // expand them after provider config/env project and location have been resolved.
  return value
    .replaceAll("${GOOGLE_VERTEX_PROJECT}", project ?? "${GOOGLE_VERTEX_PROJECT}")
    .replaceAll("${GOOGLE_VERTEX_LOCATION}", location)
    .replaceAll("${GOOGLE_VERTEX_ENDPOINT}", vertexEndpoint(location))
}

export const GoogleVertexPlugin = define({
  id: "opencode.provider.google.vertex",
  effect: Effect.fn(function* (ctx) {
    const fs = yield* FSUtil.Service
    const credentials = yield* Credential.Service
    const bus = yield* Bus.Service
    const read = (file: string) => fs.readFileStringSafe(file).pipe(Effect.orElseSucceed(() => undefined))
    // Same lookup as gcloud itself. Only project IDs are read; nothing here contacts Google.
    const gcloud =
      (process.env.CLOUDSDK_CONFIG
        ? process.env.CLOUDSDK_CONFIG === "~"
          ? Global.Path.home
          : process.env.CLOUDSDK_CONFIG.startsWith("~/")
            ? path.join(Global.Path.home, process.env.CLOUDSDK_CONFIG.slice(2))
            : process.env.CLOUDSDK_CONFIG
        : undefined) ??
      (process.platform === "win32" && process.env.APPDATA
        ? path.join(process.env.APPDATA, "gcloud")
        : path.join(Global.Path.home, ".config", "gcloud"))
    const active = `config_${(yield* read(path.join(gcloud, "active_config")))?.trim() || "default"}`
    const configs = (yield* fs
      .readDirectory(path.join(gcloud, "configurations"))
      .pipe(Effect.orElseSucceed((): string[] => [])))
      .filter((name) => name.startsWith("config_"))
      .toSorted((a, b) => Number(b === active) - Number(a === active) || a.localeCompare(b))
    const contents = yield* Effect.forEach(configs, (name) => read(path.join(gcloud, "configurations", name)))
    const adcFile = yield* read(path.join(gcloud, "application_default_credentials.json"))
    const configured = (yield* configuredSettings(Provider.ID.googleVertex)) ?? {}
    const projects = Array.from(
      new Set(
        [
          resolveProject(configured),
          ...contents.map((content) => content?.match(/^project\s*=\s*(\S+)/m)?.[1]),
          Option.getOrUndefined(decodeADCFile(adcFile ?? ""))?.quota_project_id,
        ].filter((project): project is string => Boolean(project)),
      ),
    )
    // Credentials work in every location; locations differ in which models they serve. `global` serves the most.
    const locations = Array.from(
      new Set([
        resolveLocation(configured) ?? "global",
        "global",
        "us",
        "eu",
        ...contents.flatMap((content) =>
          Array.from((content ?? "").matchAll(/^region\s*=\s*(\S+)/gm), (match) => match[1]),
        ),
      ]),
    )

    const load = Effect.fn("GoogleVertexPlugin.load")(function* () {
      const connection = yield* ctx.integration.connection.active(Provider.ID.googleVertex)
      // Reads the stored value rather than resolving the connection, so startup never refreshes anything.
      const stored =
        connection?.type === "credential" ? yield* credentials.get(Credential.ID.make(connection.id)) : undefined
      const value = stored?.value
      if (!value) return {}
      // ADC (external) and Sign in with Google (oauth) both carry the project/location pair that
      // makes the provider usable, one chosen from gcloud's configuration, one from the sign-in form.
      const carriesSettings =
        (value.type === "external" && value.methodID === ADC_METHOD) ||
        (value.type === "oauth" && value.methodID === OAUTH_METHOD)
      if (!carriesSettings) return {}
      return { project: value.metadata?.project, location: value.metadata?.location }
    })
    const selected = { settings: yield* load() }
    const settingsFor = (provider: { id: string; integrationID?: string; settings?: Record<string, unknown> }) => ({
      ...provider.settings,
      ...((provider.integrationID ?? provider.id) === Provider.ID.googleVertex ? selected.settings : {}),
    })

    // The credential the Sign in with Google method stores. The refresh token is required: the
    // access token only lives an hour, and every request after sign-in must come from a refresh.
    const googleCredential = (tokens: TokenResponse, form: ReturnType<typeof answerProjectLocation>) => {
      if (!tokens.refresh_token) return undefined
      return Credential.OAuth.make({
        type: "oauth",
        methodID: Integration.MethodID.make(OAUTH_METHOD),
        refresh: tokens.refresh_token,
        access: tokens.access_token,
        expires: Date.now() + (tokens.expires_in ?? 3600) * 1000,
        metadata: {
          clientID: oauthClientID(),
          scopes: tokens.scope?.split(" ").filter(Boolean) ?? OAUTH_SCOPES,
          ...form,
        },
      })
    }

    const googleRefresh = (value: Credential.OAuth) =>
      Effect.gen(function* () {
        const clientID = typeof value.metadata?.clientID === "string" ? value.metadata.clientID : oauthClientID()
        const tokens = yield* googleRequest<TokenResponse>(googleTokenURL(), {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            client_id: clientID,
            ...(oauthClientSecret() ? { client_secret: oauthClientSecret()! } : {}),
            refresh_token: value.refresh,
          }).toString(),
        })
        const next = googleCredential(
          { ...tokens, refresh_token: tokens.refresh_token ?? value.refresh },
          {
            ...(typeof value.metadata?.project === "string" ? { project: value.metadata.project } : {}),
            ...(typeof value.metadata?.location === "string" ? { location: value.metadata.location } : {}),
          },
        )
        if (!next) return yield* Effect.fail(new Error("Google sign-in could not be refreshed. Connect again."))
        return next
      })

    // Revokes the refresh token; already-invalid tokens also answer 200. Logout waits on this, so
    // give up quickly — an unrevoked token just expires unused.
    const googleRevoke = (value: Credential.OAuth) =>
      Effect.tryPromise({
        try: async (signal) => {
          const clientID = typeof value.metadata?.clientID === "string" ? value.metadata.clientID : oauthClientID()
          const response = await fetch(OAUTH_REVOKE, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              token: value.refresh,
              token_type_hint: "refresh_token",
              ...(clientID ? { client_id: clientID, ...(oauthClientSecret() ? { client_secret: oauthClientSecret()! } : {}) } : {}),
            }).toString(),
            signal,
          })
          if (!response.ok) throw new Error(`Revocation failed: ${response.status}`)
        },
        catch: (cause) => cause,
      }).pipe(Effect.timeout("5 seconds"))

    const oauthSignIn = Effect.fn("GoogleVertexPlugin.oauthSignIn")(function* (answer: Form.Answer) {
      // The client always exists: your own when configured, the Google Cloud SDK's public
      // installed-app client otherwise.
      const clientID = oauthClientID()
      const form = answerProjectLocation(answer)
      const pkce = yield* Effect.promise(generatePKCE)
      const state = randomValue()
      const received = yield* Deferred.make<{ code: string; response?: import("node:http").ServerResponse }, Error>()
      // Lazy so runtimes without a loopback listener never evaluate node:http.
      const { createServer } = yield* Effect.promise(() => import("node:http"))
      const server = createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1")
        if (url.pathname !== "/auth/callback") {
          response.writeHead(404).end("Not found")
          return
        }
        const error = url.searchParams.get("error_description") ?? url.searchParams.get("error")
        const authorizationCode = url.searchParams.get("code")
        if (error) {
          Deferred.doneUnsafe(received, Exit.fail(new Error(error)))
          response
            .writeHead(400, { "Content-Type": "text/html" })
            .end(OauthCallbackPage.error(error, { provider: "Google" }))
          return
        }
        if (!authorizationCode || url.searchParams.get("state") !== state) {
          const message = authorizationCode ? "Invalid OAuth state" : "Missing authorization code"
          Deferred.doneUnsafe(received, Exit.fail(new Error(message)))
          response
            .writeHead(400, { "Content-Type": "text/html" })
            .end(OauthCallbackPage.error(message, { provider: "Google" }))
          return
        }
        if (!Deferred.doneUnsafe(received, Exit.succeed({ code: authorizationCode, response })))
          response.writeHead(409).end("OAuth callback already received")
      })
      const port = yield* listen(server)
      yield* Effect.addFinalizer(() => Effect.sync(() => server.close()))
      const redirect = `http://127.0.0.1:${port}/callback`
      return {
        mode: "auto" as const,
        url: `${OAUTH_AUTHORIZE}?${new URLSearchParams({
          client_id: clientID,
          response_type: "code",
          redirect_uri: redirect,
          scope: OAUTH_SCOPES.join(" "),
          // offline + consent always return a refresh token, even on repeat sign-ins.
          access_type: "offline",
          prompt: "consent",
          state,
          code_challenge_method: "S256",
          code_challenge: pkce.challenge,
        })}`,
        instructions: "Complete authorization in your browser. This window will close automatically.",
        callback: Effect.gen(function* () {
          const result = yield* Deferred.await(received)
          const respond = (error?: string) =>
            Effect.sync(() =>
              result.response
                ?.writeHead(error ? 400 : 200, { "Content-Type": "text/html" })
                .end(
                  error
                    ? OauthCallbackPage.error(error, { provider: "Google" })
                    : OauthCallbackPage.success({ provider: "Google" }),
                ),
            )
          return yield* Effect.gen(function* () {
            const tokens = yield* googleRequest<TokenResponse>(googleTokenURL(), {
              method: "POST",
              headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({
                grant_type: "authorization_code",
                client_id: clientID,
                ...(oauthClientSecret() ? { client_secret: oauthClientSecret()! } : {}),
                code: result.code,
                code_verifier: pkce.verifier,
                redirect_uri: redirect,
              }).toString(),
            })
            const value = googleCredential(tokens, form)
            if (!value)
              return yield* Effect.fail(
                new Error("Google sign-in finished without a refresh token. Revoke the app in your Google account and connect again."),
              )
            return value
          }).pipe(
            Effect.tap(() => respond()),
            Effect.tapError((error) =>
              respond(error instanceof Error ? error.message : "Google sign-in failed"),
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
    })

    yield* ctx.integration.transform((editor) => {
      // Distinguish from the AI Studio 'Google' integration (the API-key one): the login picker
      // resolves names, so two 'Google' entries would make `sigil auth login google` ambiguous.
      // The rename is last and guarded: the models.dev catalog creates the integration, and when
      // it has not loaded yet, an unguarded update would throw and take the method registrations
      // below down with it, hiding the sign-in from exactly the locations that need it.
      const found = editor.get(Provider.ID.googleVertex)
      if (found) {
        editor.update(Provider.ID.googleVertex, (integration) => {
          integration.name = "Google Cloud"
        })
      }
      // models.dev lists project, location, and the ADC file path, which configure Google auth rather than
      // carrying a key. The Express Mode key is the only env credential.
      editor.method.update({
        integrationID: Provider.ID.googleVertex,
        method: { type: "env", names: ["GOOGLE_VERTEX_API_KEY"] },
      })
      const projectField = {
        key: "project",
        type: "string",
        title: "Google Cloud project",
        description: projects.length
          ? `Found ${projects.length} project${projects.length === 1 ? "" : "s"} in your gcloud configuration.`
          : "No projects found in your gcloud configuration.",
        required: true,
        minLength: 1,
        pattern: "\\S",
        placeholder: "Project ID",
        custom: true,
        default: projects[0],
        options: projects.map((project) => ({ value: project, label: project })),
      } as const
      const locationField = {
        key: "location",
        type: "string",
        title: "Location",
        description:
          "global serves the most models. Use us, eu, or a single region for data residency or regional quota.",
        required: true,
        minLength: 1,
        pattern: "\\S",
        placeholder: "Location",
        custom: true,
        default: locations[0],
        options: locations.map((location) => ({ value: location, label: location })),
      } as const
      editor.method.update({
        integrationID: Provider.ID.googleVertex,
        method: {
          id: ADC_METHOD,
          type: "external",
          label: "Google Cloud credentials (gcloud auth or environment)",
          form: [projectField, locationField],
        },
      })
      editor.method.update({
        integrationID: Provider.ID.googleVertex,
        method: {
          id: OAUTH_METHOD,
          type: "oauth",
          label: "Sign in with Google",
          form: [projectField, locationField],
        },
        authorize: (answer) => oauthSignIn(answer),
        refresh: googleRefresh,
        revoke: googleRevoke,
      })
    })
    yield* ctx.provider.transform((evt) => {
      for (const item of evt.list()) {
        if (
          !item.provider.package.startsWith("@opencode/ai/providers/google-vertex") &&
          !(
            item.provider.id === Provider.ID.googleVertex &&
            item.provider.package === "@opencode/ai/providers/openai-compatible"
          )
        )
          continue
        const settings = settingsFor(item.provider)
        const project = resolveProject(settings)
        const location = resolveLocation(settings) ?? "global"
        evt.update(item.provider.id, (provider) => {
          // Vertex authenticates through ADC rather than a key credential, so a
          // resolvable project is what makes the provider usable.
          if (project && provider.activation === "auto") provider.activation = "enabled"
          provider.settings = {
            ...settingsFor(provider),
            ...(project ? { project } : {}),
            location,
            ...(typeof provider.settings?.baseURL === "string"
              ? { baseURL: replaceVertexVars(provider.settings.baseURL, project, location) }
              : {}),
          }
        })
      }
    })
    yield* ctx.model.transform((models) => {
      for (const item of models.provider.list()) {
        if (
          !item.provider.package.startsWith("@opencode/ai/providers/google-vertex") &&
          !(
            item.provider.id === Provider.ID.googleVertex &&
            item.provider.package === "@opencode/ai/providers/openai-compatible"
          )
        )
          continue
        const settings = settingsFor(item.provider)
        const project = resolveProject(settings)
        const location = resolveLocation(settings) ?? "global"
        for (const model of models.list(item.provider.id)) {
          if (typeof model.settings?.baseURL !== "string") continue
          const baseURL = replaceVertexVars(model.settings.baseURL, project, location)
          models.update(item.provider.id, model.id, (draft) => {
            draft.settings = {
              ...draft.settings,
              baseURL,
            }
          })
        }
      }
    })
    yield* bus.subscribe([Credential.Event.Updated, Credential.Event.Switched]).pipe(
      Stream.runForEach(() =>
        Effect.gen(function* () {
          const next = yield* load()
          if (JSON.stringify(next) === JSON.stringify(selected.settings)) return
          selected.settings = next
          yield* ctx.provider.reload()
          yield* ctx.model.reload()
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
  }),
})
