export * as AntigravityBridge from "./bridge.js"

import http from "node:http"
import { execFile } from "node:child_process"

// The Antigravity bridge: a loopback OpenAI-compatible endpoint that turns each model request
// into one headless run of the genuine agy CLI. The antigravity plugin registers the provider
// pointing here, so the Gemini models the subscription serves appear in the picker and the agent
// loop calls them like any model. agy is a full agent, not a completion API, so this surface is
// text-only by construction: no tool round-trips, one dispatch per request, the real client
// doing every OAuth byte. For tool-bearing work, the Antigravity agent remains the path.

const AGY_TIMEOUT_MS = 10 * 60 * 1000

export interface Bridge {
  readonly port: number
  readonly baseURL: string
}

let started: Promise<Bridge> | undefined

export const start = () => (started ??= begin())

const begin = async (): Promise<Bridge> =>
  new Promise((resolve, reject) => {
    const server = http.createServer((request, response) => {
      if (request.method !== "POST" || !(request.url ?? "").startsWith("/v1/chat/completions")) {
        response.writeHead(404).end()
        return
      }
      const chunks: Buffer[] = []
      request.on("data", (chunk: Buffer) => chunks.push(chunk))
      request.on("end", () => {
        void handle(Buffer.concat(chunks).toString("utf8")).then(
          (result) => {
            response.writeHead(result.status, { "content-type": "application/json" })
            response.end(result.body)
          },
          (error: Error) => {
            response.writeHead(502, { "content-type": "application/json" })
            response.end(JSON.stringify({ error: { message: error.message } }))
          },
        )
      })
    })
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (!address || typeof address === "string") return reject(new Error("bridge could not pick a port"))
      resolve({ port: address.port, baseURL: `http://127.0.0.1:${address.port}/v1` })
    })
  })

type ChatMessage = { role?: string; content?: unknown }
type ChatBody = { model?: string; messages?: ChatMessage[]; reasoning_effort?: string; effort?: string; stream?: boolean }

async function handle(raw: string): Promise<{ status: number; body: string }> {
  let body: ChatBody
  try {
    body = JSON.parse(raw) as ChatBody
  } catch {
    return { status: 400, body: JSON.stringify({ error: { message: "invalid JSON body" } }) }
  }
  const messages = Array.isArray(body.messages) ? body.messages : []
  if (messages.length === 0) {
    return { status: 400, body: JSON.stringify({ error: { message: "messages required" } }) }
  }
  const model = typeof body.model === "string" && body.model !== "" ? body.model : "gemini-4-hydrogen"
  const effort = pickEffort(body)
  const prompt = flatten(messages)
  const text = await runAgy(prompt, model, effort)
  const completion = {
    id: `chatcmpl-agy-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }
  return { status: 200, body: JSON.stringify(completion) }
}

function pickEffort(body: ChatBody): string | undefined {
  const direct = body.reasoning_effort ?? body.effort
  if (typeof direct === "string" && direct !== "") return direct
  return undefined
}

function flatten(messages: ChatMessage[]): string {
  return messages
    .map((message) => {
      const role = message.role ?? "user"
      const text = messageText(message.content)
      return `${role.toUpperCase()}:\n${text}`
    })
    .join("\n\n")
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (part && typeof part === "object" && "text" in part && typeof (part as { text?: unknown }).text === "string") {
          return (part as { text: string }).text
        }
        return ""
      })
      .filter((text) => text !== "")
      .join("\n")
  }
  return ""
}

// One headless run of the genuine client. With --output-format json agy emits its events on
// stdout and ends with a result event carrying the response text; the parse scans from the end
// so any event stream shape resolves to the final answer.
async function runAgy(prompt: string, model: string, effort: string | undefined): Promise<string> {
  const args = ["-p", prompt, "--output-format", "json", "--model", model]
  if (effort !== undefined) args.push("--effort", effort)
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile("agy", args, { timeout: AGY_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 }, (error, output) => {
      if (error) reject(new Error(agyError(error, output)))
      else resolve(output)
    })
  })
  const text = parseResult(stdout)
  if (text === undefined) throw new Error("agy returned no result event")
  return text
}

function agyError(error: Error, output: string): string {
  if (/sign in|authen/i.test(output)) {
    return "agy is signed out. Run `sigil antigravity login`, then retry this request."
  }
  const killed = /TIMEDOUT|timed out/i.test(error.message)
  const detail = output.trim().split("\n").filter((line) => line !== "").slice(-3).join(" ")
  return killed ? `agy timed out after 10 minutes: ${detail}` : `agy failed: ${detail || error.message}`
}

function parseResult(stdout: string): string | undefined {
  const lines = stdout.split("\n").filter((line) => line.trim().startsWith("{"))
  for (let index = lines.length - 1; index >= 0; index--) {
    try {
      const parsed = JSON.parse(lines[index]!) as {
        result?: { response?: unknown; status?: unknown }
        response?: unknown
      }
      const result = parsed.result
      if (result && typeof result === "object" && typeof result.response === "string") return result.response
      if (typeof parsed.response === "string") return parsed.response
    } catch {
      // Not the result line; keep scanning backwards.
    }
  }
  return undefined
}
