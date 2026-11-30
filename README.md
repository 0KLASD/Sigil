# Sigil

**A coding agent shaped like a sigil: one mark that holds many powers.**

Sigil is [OpenCode v2](https://github.com/anomalyco/opencode) (MIT) hardened with the best
mechanics reverse-engineered from Google's Antigravity CLI (`agy`) and Mistral's `vibe`, plus
original systems that take their ideas further — on the full OpenCode base: the 152-route local
server, the TUI, plugins, MCP, automations, PTYs, skills, and the multi-machine mesh.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/0KLASD/Sigil/main/install.sh | sh
sigil
```

That downloads the compiled binary for your platform and puts `sigil` on your `PATH`. No
dependencies; the binary carries everything, including the TUI's native renderer.

To run from source instead (Bun ≥ 1.4):

```sh
git clone https://github.com/0KLASD/Sigil
cd Sigil && bun install
sh script/install-sigil.sh     # also handles Android/Termux: installs the glibc Bun the TUI needs
```

## What Sigil adds

| System | What it does |
|---|---|
| **Sign in with Mistral** | Browser OIDC at `auth.mistral.ai`, the server-driven model catalog with a 30-day cache, effort variants (`low/high/max`), the Mistral-hosted **Z.ai GLM 5.3** family (free tier priced at zero), and **Leanstral 1.5** |
| **Sign in with Google** | The agy-style PKCE browser flow on an OAuth client you own, driving Gemini via Vertex — project and location chosen on the sign-in form |
| **Run budgets** | `sigil run --max-price 0.50 --max-tokens 200k --max-turns 25 --time-limit 600 --output-dir out` — whole-tree accounting (subagents included), exit code 3 when a cap trips, `export.json` with cost/tokens/turns/stop reason |
| **The coven** | A swarm orchestrator plus five permission-scoped familiars — outliner, explorer, **blind reviewer**, **verifier that only accepts command output as proof**, synthesizer |
| **The network ward** | An egress MITM in front of every shell: cloud metadata always denies, credential-shaped material in any URL denies, `%2F`-proof path rules (`SIGIL_WARD_ALLOW`/`DENY`), every decision JSONL-logged |
| **Deterministic runs** | `SIGIL_SEED=42` pins sampling: every model request carries the seed and `temperature: 0` |
| **Prompt experiments** | Weighted arms assigned by stable hash, exposure logged locally, a live instruction-hierarchy treatment |
| **Leanstral** | A Lean 4 theorem-proving agent that compiles with `lake` and never claims a proof the toolchain did not accept |

Everything you know from OpenCode v2 keeps working: the background service + HTTP API + SSE, the
TUI with its embedded terminal, MCP with OAuth, ACP for editors, sessions with staged reverts,
Code Mode, cron/event automations, skills, plugins, LSP, LZ, the model mesh.

State lives under `~/.sigil` roots (`~/.local/share/sigil`, `~/.config/sigil`); existing
`opencode.json` project files are still read.

## Documentation

The full story — architecture, verification logs, env vars, and the honest platform notes —
lives in [`README_SIGIL.md`](README_SIGIL.md).

## Credits

Sigil is a fork of [anomalyco/opencode](https://github.com/anomalyco/opencode) (MIT, LICENSE
kept intact). The Mistral OIDC registration comes from Apache-2.0 `mistral-vibe` source.
Feature concepts from the agy/vibe/opencode reverse-engineering notes were implemented from
behavior, not copied code.
