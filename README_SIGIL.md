# Sigil

**A coding agent shaped like a sigil: one mark that holds many powers.** Sigil is a fork of
[OpenCode v2](https://github.com/anomalyco/opencode) (MIT) — the full 152-route local server, the
TUI, plugins, MCP, automations, PTYs, multi-machine mesh — extended with the best mechanics
reverse-engineered from Google's `agy` (Antigravity CLI) and Mistral's `vibe`, plus original
systems that take their ideas further.

Sigil runs entirely from this source tree on Bun:

```sh
bun install
bun run --cwd packages/cli src/index.ts          # the TUI/CLI, as `sigil`
```

Or install the `sigil` command (also wires the right Bun on Android/Termux — see below):

```sh
sh script/install-sigil.sh
```

**Android/Termux note:** the packaged Bun there is bionic and cannot load OpenTUI's glibc native
render library. `script/install-sigil.sh` installs the official glibc Bun build (the proot glibc
loader runs it) and points the `sigil` launcher at it; under that runtime the TUI renders fully.

The state lives under `~/.local/share/sigil`, config under `~/.config/sigil`. Existing
`opencode.json`/`opencode.jsonc` project files are still read, so projects don't need changes;
copying your old `~/.config/opencode/opencode.json` to `~/.config/sigil/sigil.json` carries your
providers over.

---

## What Sigil adds on top of OpenCode

### 1. Sign in with Mistral — the vibe login flow, plus its model catalog

`packages/core/src/plugin/provider/mistral.ts`

- **OIDC browser sign-in** against `auth.mistral.ai` using Mistral's public CLI client (from the
  Apache-2.0 mistral-vibe source): PKCE S256, public client, audience `api.mistral.ai`,
  ID-token verification against the issuer's JWKS (issuer + audience + nonce, RS256+).
- **The server-driven model catalog**: `GET {api_base}/model-catalog?surface=…` under the signed-in
  account, cached with a 30-day TTL, refreshed after every sign-in. Model entries arrive as data
  — context windows, reasoning levels, capabilities — and become native models with
  **effort variants** (`low` / `high` / `max` …) that map to request-level `reasoningEffort`.
- **Hosted competitor models are first-class**: the Mistral-hosted **Z.ai GLM 5.3** family
  (including the free tier, priced at zero) and **Leanstral 1.5** ship as the offline fallback
  catalog, replaced by live entries on sign-in.
- Offline fallback + API-key and env (`MISTRAL_API_KEY`) methods coexist under one integration:

```sh
sigil auth login mistral            # browser OAuth
sigil models | grep glm             # zai-glm-5-3, zai-glm-5-3-flash, … with effort variants
sigil run "…" -m mistral/zai-glm-5-3#high
```

### 2. Sign in with Google — the agy login flow on a client you own

`packages/core/src/plugin/provider/google-vertex.ts`

- **OAuth 2.0 + PKCE browser flow** (`accounts.google.com` → `oauth2.googleapis.com`), offline
  access with refresh + revoke, against **your own** "Desktop app" OAuth client:

```sh
export SIGIL_GOOGLE_CLIENT_ID=…      # Google Cloud console → OAuth client (Desktop app)
# optional: SIGIL_GOOGLE_CLIENT_SECRET for a confidential client
sigil auth login google-vertex      # "Sign in with Google", with project + location form
```

- The signed-in access token is injected as the vertex package's `accessToken` (Bearer), the
  project/location pair chosen at login rides on the credential, and the existing ADC and
  Express-key paths keep working alongside it.

### 3. Run budgets — CI economics denominated like vibe's

`sigil run` flags; enforcement in `packages/cli/src/run/noninteractive.ts`

```sh
sigil run "fix the failing tests" \
  --max-price 0.50 \        # dollars, accumulated across the whole run tree
  --max-tokens 200000 \     # all token categories, subagents included
  --max-turns 25 \
  --time-limit 600 \        # seconds; a trip is the SIGTERM equivalent
  --output-dir ./artifacts  # writes export.json
```

- Every `session.step.ended` in the run tree (familiars/subagents included) accumulates cost,
  tokens, and turns; the first rule that trips interrupts the session and its jobs.
- Exit codes: `0` completed · `1` failed · `3` budget tripped or interrupted (CI-distinguishable).
- `export.json`: `{version, session, stop, durationSeconds, usage:{cost, turns, tokens{…}}}`.

### 4. The coven — swarm orchestration with named familiars

`packages/core/src/plugin/coven.ts`

One orchestrator agent and five specialist subagents, each a separately-prompted role with
deny-by-default permissions trimmed to exactly its tools:

| Familiar | Role | Swords allowed |
|---|---|---|
| `coven` (Coven) | Orchestrator: decompose → fan out → work → verify → review → synthesize | primary agent, all tools |
| `coven-outline` (Outliner) | Plans the smallest set of independent subproblems + acceptance commands | read/grep/glob |
| `coven-explore` (Explorer) | Fast read-only investigator, evidence with paths and quotes | read/grep/glob/web |
| `coven-review` (Reviewer) | **Blind reviewer**: sees only the change + objective, never the conversation | read/grep/glob |
| `coven-verify` (Verifier) | Turns claims into receipts: PASS/FAIL with verbatim command output | read/grep/glob/**shell** |
| `coven-synthesis` (Synthesizer) | Merges familiars' findings, resolves conflicts by evidence | read/grep/glob |

The encode-of-the-pipeline: verification and review are separate agents that cannot inherit the
implementer's assumptions, and a claim only closes with receipts. Switch with the agent picker or
start sessions as the Coven directly; the familiars are dispatched internally with the `subagent`
tool.

### 5. The Leanstral familiar — Lean 4 theorem proving

`packages/core/src/plugin/provider/mistral.ts`

While a Mistral sign-in is active, a `Leanstral` agent appears, wired to Mistral Labs'
`labs-leanstral-1-5`: states the claim as a typechecking signature first, proves, compiles with
`lake`, reads errors first-to-last, and never claims a proof the toolchain did not accept. It
appears and disappears with the connection — its model pointer never dangles.

### 6. Deterministic runs — pinned sampling, seeded requests

`packages/core/src/plugin/determinism.ts`

```sh
SIGIL_SEED=42 sigil --standalone run "…"   # every model request gets body.seed and temperature 0
SIGIL_DETERMINISM=off                      # opt back out without clearing the seed
```

The plugin rewrites each model request's JSON body (`seed`, `temperature: 0`) at the `http.request`
hook. Providers that ignore either field keep their own behavior; nothing fails a request. Best on
private runs and CI where one process owns the service.

### 7. Prompt experiments, assigned locally and logged

`packages/core/src/plugin/experiment.ts`

vibe's experiment discipline without the network: arms are weighted, assignment is a stable hash
of a persisted participant salt plus the experiment key, exposure is logged once per arm to the
plugin store (`experiments.exposure`), and the treatment text is layered onto the default prompt
only for agents that don't define their own. The live experiment, `sigil.exp.hierarchy.v1`, tests
an instruction-precedence and data-as-data treatment (`system-prompt/experiment-hierarchy.txt`).
Freeze an experiment before reading its log — changing arms or weights re-randomizes.

### 8. The network ward — an egress tripwire in front of every shell

`packages/core/src/ward/*`, `packages/core/src/plugin/ward.ts`

agy's signature feature, minus its %2F bug: when armed, shells route through a local MITM proxy
that terminates TLS with per-host leaves signed by a local CA, and every request — plain or
tunneled — passes one judgment with named reasons:

- **Cloud metadata always denies** (169.254.169.254 and friends): credential theft, not context.
- **Credential-shaped material in any URL denies** (AWS keys, `sk-`, GitHub/Slack/npm/HF/GitLab
  tokens, JWTs, private keys), with paths percent-decoded until stable so `%2F`/`%252F` cannot
  smuggle content past a rule — the exact bypass that cost Antigravity a 1.5.8 patch.
- **Configured rules** next: `SIGIL_WARD_ALLOW` / `SIGIL_WARD_DENY` comma-separated host or
  host/path globs; allow wins over deny; default allow.
- **Every decision logged** to `~/.local/share/sigil/ward/log.jsonl` (off with `SIGIL_WARD_LOG=off`).

```sh
SIGIL_WARD=on sigil …            # arm; CA minted once, proxy started, shells stamped
SIGIL_WARD_DENY="*.internal/*"   # rule grammar: host or host/path, * wildcards
```

The ward stamps shell environments forcibly (proxy + CA trust for curl/wget/git/node/python), and
verifies its own transport at arm time: proxy-form requests (absolute-form HTTP and CONNECT) that
a runtime's HTTP stack does not deliver are reported in the log — the ward stays honest about
what actually reaches it. Upstream TLS is verified with the system's own trust roots; the ward
reads traffic, it never weakens where certificates are checked. A client that bypasses proxies
entirely is out of its reach — it is a tripwire and filter for well-behaved tools, not a prison;
use the OS sandbox for the rest.

**Verified live** (this machine, real traffic): plain HTTP proxied, HTTPS fully MITM'd
(`CONNECT` → minted leaf → judgment → forward), metadata denied, credential URLs denied, encoded
credential URLs denied; 11 judgment-layer unit tests pin normalization (%2F, %252F), precedence,
and glob semantics (`packages/core/test/ward-rules.test.ts`).

### 5. Fully rebranded, self-contained fork

- Identity prompts rewritten ("You are Sigil…"), CLI root `sigil`, branded OAuth callback pages,
  TUI title "Sigil".
- Own XDG roots (`~/.local/share/sigil`, `~/.config/sigil`, `/etc/sigil` …) — opencode's state is
  untouched; copy your old config to `~/.config/sigil/sigil.json` or keep using per-project
  `opencode.json` files (both names are read).
- **Self-upgrade is disabled on purpose** (it would replace the fork with an upstream release);
  opt back in with `SIGIL_UPDATE_API` pointing at an opencode-style update endpoint.

## Everything inherited alive

All of OpenCode v2 keeps working: the background service + HTTP API + SSE event bus with
OpenAPI, sessions (event-sourced, inbox, forks, staged reverts), the web/app/remote-machine
clients, PTYs and embedded terminal, MCP with OAuth, plugins, skills, Code Mode, automations
(cron/timer/MCP-event triggers), LZ, LSP, artifacts, snapshots; hundreds of provider integrations
via models.dev with model variants, aliases, and pricing for budget math.

## Environment variables added by Sigil

| Variable | Purpose |
|---|---|
| `SIGIL_GOOGLE_CLIENT_ID` / `SIGIL_GOOGLE_CLIENT_SECRET` | Required for "Sign in with Google" (your Desktop-app OAuth client) |
| `SIGIL_MISTRAL_CATALOG_SURFACE` | Model-catalog surface requested from Mistral (default `vibe-code`) |
| `SIGIL_UPDATE_API` | Opt-in self-upgrade endpoint (opencode-style update API) |
| `SIGIL_SEED` / `SIGIL_DETERMINISM` | Pin sampling: seeds every model request, forces temperature 0 |
| `SIGIL_WARD` / `SIGIL_WARD_ALLOW` / `SIGIL_WARD_DENY` / `SIGIL_WARD_LOG` | Arm the network ward and configure its rules and logging |

## Verification done on this device

- `bun check`: **0 type errors** across core (2,061 files) and cli (2,172 files)
- `sigil debug agents`: the coven registers — Coven (primary) + 5 familiars, permission-scoped
- `sigil models`: full live models.dev catalog
- `sigil service start` → `/api/integration`: **"Sign in with Mistral"** and **"Sign in with
  Google"** registered with their forms next to API-key/env/ADC
- Live OAuth attempt against `auth.mistral.ai`: discovery + PKCE authorize URL constructed with
  the correct client, audience, loopback redirect, and scopes
- `sigil run --help`: budget flags present; enforcement + export.json + exit code 3 wired
- Ward, live on this machine: plain + MITM HTTPS proxied; metadata, credential-in-URL, and
  encoded-credential requests all denied with named reasons; 11 judgment tests pass
- **TUI renders under a pty**: alt-screen, welcome wordmark, input box, agent·model line,
  keybind bar (needs the glibc Bun on Android — see the install note)
- **A real end-to-end run**: `sigil run -m altare/glm-5.3` through a live provider answered
  under budget guards, with usage accounting in export.json (cost, turns, tokens, cache-read);
  the `#high` effort variant resolved and completed too

## What's next (designed, not yet built)

- mTLS options for custom gateways (agy's `AGY_LLM_GATEWAY_*` analog)
- Remote mic streaming (`mic-serve`-style voice input from another machine)
- Battle-mode eval harness (agy-style parallel arms) feeding a local trajectory store

## License

MIT — inherited from OpenCode; this fork keeps the LICENSE intact. The vibe-derived Mistral OIDC
client registration comes from Apache-2.0 source. Feature concepts from the agy/vibe/opencode
reverse-engineering notes were implemented from behavior, not copied code.
