export * as WardRules from "./rules.js"

// The ward's judgment layer. One place decides what a request may do, and every decision is
// explainable: a denied request names the rule that denied it.
//
// Paths are normalized before matching — percent-decoded until stable, so `%2F` (or `%252F`)
// cannot smuggle a `/` past a rule. The same class of bypass cost Antigravity a 1.5.8 patch;
// a ward that can be encoded around is not a ward.

export type Effect = "allow" | "deny"

export interface Judgment {
  effect: Effect
  reason?: string
}

export interface Input {
  readonly host: string
  readonly port: number | string
  readonly method: string
  readonly path: string
}


/** A path with decoding applied until it stops changing, capped so a broken escape cannot loop. */
export function normalize(pathValue: string) {
  let value = pathValue
  for (let round = 0; round < 3; round++) {
    let next: string
    try {
      next = decodeURIComponent(value)
    } catch {
      break
    }
    if (next === value) break
    value = next
  }
  return value
}

// Credential shapes that must never appear in a URL. Not a lint, a tripwire: an agent moving
// secrets into a query string is exfiltrating, whatever the destination.
const CREDENTIAL_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /AKIA[0-9A-Z]{16}/, label: "AWS access key id" },
  { pattern: /ASIA[0-9A-Z]{16}/, label: "AWS temporary access key id" },
  { pattern: /\bsk-[A-Za-z0-9_-]{20,}/, label: "OpenAI-style API key" },
  { pattern: /\bghp_[A-Za-z0-9]{36,}/, label: "GitHub personal access token" },
  { pattern: /\bgho_[A-Za-z0-9]{36,}/, label: "GitHub OAuth token" },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/, label: "GitHub fine-grained token" },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/, label: "Slack token" },
  { pattern: /\bnpm_[A-Za-z0-9]{30,}/, label: "npm access token" },
  { pattern: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/, label: "private key material" },
  { pattern: /\bhf_[A-Za-z0-9]{30,}/, label: "Hugging Face token" },
  { pattern: /\bglpat-[A-Za-z0-9_-]{20,}/, label: "GitLab personal access token" },
  { pattern: /\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}/, label: "JWT" },
]

// Where cloud workloads keep their temporary credentials. Reading these is credential theft,
// not research: an agent that "discovers" them exfiltrates in the next step.
const METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "fd00:ec2::235",
])

// `SIGIL_WARD_ALLOW` / `SIGIL_WARD_DENY`: comma-separated host or host/path patterns with `*`
// wildcards, e.g. `api.mistral.ai/v1/*,registry.npmjs.org`. Paths are decoded before matching.
interface RuleLists {
  readonly allow: ReadonlyArray<{ host: string; path: string | undefined }>
  readonly deny: ReadonlyArray<{ host: string; path: string | undefined }>
}

function parseList(raw: string | undefined): ReadonlyArray<{ host: string; path: string | undefined }> {
  if (raw === undefined) return []
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((entry) => {
      const slash = entry.indexOf("/")
      if (slash === -1) return { host: entry, path: undefined }
      return { host: entry.slice(0, slash), path: normalize(entry.slice(slash)) }
    })
}

const lists = (): RuleLists => ({
  allow: parseList(process.env.SIGIL_WARD_ALLOW),
  deny: parseList(process.env.SIGIL_WARD_DENY),
})

// Wildcard match without a regex, so pattern metacharacters in hosts and paths stay literal.
export function matches(pattern: string, value: string) {
  const parts = pattern.split("*")
  let at = 0
  for (let index = 0; index < parts.length; index++) {
    const chunk = parts[index]!
    if (chunk === "") continue // leading/trailing/adjacent stars: match anything here
    const found = value.indexOf(chunk, at)
    if (found === -1) return false
    // A star must be able to skip content; without one between this chunk and the previous,
    // the chunks must be contiguous.
    if (index > 0 && parts[index - 1] !== "" && found !== at) return false
    at = found + chunk.length
  }
  const mustEnd = !pattern.endsWith("*")
  return !mustEnd || value.endsWith(parts[parts.length - 1]!)
}

function hostMatches(pattern: string, host: string) {
  return matches(pattern, host) || matches(pattern, host.toLowerCase())
}

type Rule = { host: string; path: string | undefined }

function ruleMatches(rules: ReadonlyArray<Rule>, input: Input): Rule | undefined {
  const host = input.host.toLowerCase()
  return rules.find((rule) => {
    if (!hostMatches(rule.host, host)) return false
    if (rule.path === undefined) return true
    const query = input.path.indexOf("?")
    const pathOnly = normalize(query === -1 ? input.path : input.path.slice(0, query))
    return matches(rule.path, pathOnly)
  })
}

/** The judgment for one outbound request, in evaluation order: hard blocks, allow, deny, allow. */
export function evaluate(input: Input): Judgment {
  if (METADATA_HOSTS.has(input.host.toLowerCase().replace(/^\[|\]$/g, ""))) {
    return { effect: "deny", reason: "cloud metadata endpoints are credential theft, not context" }
  }
  const decodedUrl = normalize(`${input.host}${input.path}`)
  for (const { pattern, label } of CREDENTIAL_PATTERNS) {
    if (pattern.test(decodedUrl)) {
      return { effect: "deny", reason: `credential-shaped material in the URL (${label})` }
    }
  }
  const config = lists()
  const allowed = ruleMatches(config.allow, input)
  if (allowed) return { effect: "allow", reason: `allow rule ${allowed.host}${allowed.path ?? ""}` }
  const denied = ruleMatches(config.deny, input)
  if (denied) return { effect: "deny", reason: `deny rule ${denied.host}${denied.path ?? ""}` }
  return { effect: "allow" }
}
