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

The state lives under `~/.local/share/sigil`, config under `~/.config/sigil`. Existing
`opencode.json`/`opencode.jsonc` project files are still read, so projects don't need changes.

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

## Verification done on this device

- `bun check`: **0 type errors** across core (2,061 files) and cli (2,172 files)
- `sigil debug agents`: the coven registers — Coven (primary) + 5 familiars, permission-scoped
- `sigil models`: full live models.dev catalog
- `sigil service start` → `/api/integration`: **"Sign in with Mistral"** and **"Sign in with
  Google"** registered with their forms next to API-key/env/ADC
- Live OAuth attempt against `auth.mistral.ai`: discovery + PKCE authorize URL constructed with
  the correct client, audience, loopback redirect, and scopes
- `sigil run --help`: budget flags present; enforcement + export.json + exit code 3 wired

## What's next (designed, not yet built)

- Network egress wards for the shell (a path-aware MITM proxy like agy's, minus its %2F bug)
- Seeded/deterministic runs (vibe's `RustDeterminismContext`, generalized)
- A/B system prompts with local experiment assignment (GrowthBook-style)
- mTLS options for custom gateways (agy's `AGY_LLM_GATEWAY_*` analog)

## License

MIT — inherited from OpenCode; this fork keeps the LICENSE intact. The vibe-derived Mistral OIDC
client registration comes from Apache-2.0 source. Feature concepts from the agy/vibe/opencode
reverse-engineering notes were implemented from behavior, not copied code.
