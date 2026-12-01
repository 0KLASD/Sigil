import { Effect } from "effect"
import { intro, log, outro } from "@clack/prompts"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { handlePromptErrors } from "../../../ui/prompt"

// `sigil antigravity status` — is the genuine agy CLI installed and signed in?

export default Runtime.handler(
  Commands.commands.antigravity.commands.status,
  Effect.fn("cli.antigravity.status")(() =>
    Effect.gen(function* () {
      intro("Antigravity status")
      const agy = yield* findAgy()
      if (!agy) {
        log.error("agy CLI: not found on PATH")
        process.exitCode = 1
        return
      }
      log.message(`agy CLI: ${agy}`)
      if (yield* signedIn(agy)) {
        outro("agy is signed in — the antigravity familiar can dispatch to Gemini Pro.")
        return
      }
      log.warning("agy is signed out. Run `sigil antigravity login` to sign in.")
      process.exitCode = 1
    }).pipe(handlePromptErrors),
  ),
)

function findAgy() {
  return Effect.tryPromise(() => import("node:child_process")).pipe(
    Effect.flatMap((cp) =>
      Effect.tryPromise(
        () =>
          new Promise<string | undefined>((resolve) =>
            cp.execFile("which", ["agy"], (error: Error | null, stdout: string) =>
              resolve(error ? undefined : stdout.trim()),
            ),
          ),
      ),
    ),
    Effect.catch(() => Effect.succeed(undefined)),
  )
}

function signedIn(agy: string) {
  return Effect.tryPromise(() => import("node:child_process")).pipe(
    Effect.flatMap((cp) =>
      Effect.tryPromise(
        () =>
          new Promise<boolean>((resolve) =>
            cp.execFile(agy, ["models"], { timeout: 30_000 }, (error: Error | null, stdout: string) =>
              resolve(!error && !/sign in/i.test(stdout)),
            ),
          ),
      ),
    ),
    Effect.catch(() => Effect.succeed(false)),
  )
}
