import { Effect } from "effect"
import { intro, log, outro } from "@clack/prompts"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { handlePromptErrors } from "../../../ui/prompt"

// `sigil antigravity login` — the Antigravity sign-in, with the terminal bridged straight to the
// genuine agy CLI. agy prints Google's own consent URL (the first-party Antigravity client); the
// user opens it in a browser, signs in, and pastes the authorization code back into this same
// terminal, which goes directly into agy's stdin. Every OAuth byte is spoken by the real client;
// sigil only rents it a terminal. After sign-in, the antigravity familiar's `agy -p` dispatches
// carry the user's Antigravity subscription.

const CHECK_PROMPT = "Reply with the word OK"

export default Runtime.handler(
  Commands.commands.antigravity.commands.login,
  Effect.fn("cli.antigravity.login")(() =>
    Effect.gen(function* () {
      intro("Antigravity sign-in")
      const agy = yield* findAgy()
      if (!agy) {
        log.error("The genuine agy CLI was not found on PATH. Install Antigravity first, then try again.")
        process.exitCode = 1
        return
      }
      if (yield* signedIn(agy)) {
        outro("agy is already signed in — the antigravity familiar is live.")
        return
      }
      log.message(
        "Handing the terminal to agy: open the URL it prints, sign in with Google, and paste the authorization code back here when it asks.",
      )
      log.message("(agy waits 60 seconds for the code, so have your browser ready.)")
      const code = yield* Effect.promise(() =>
        Bun.spawn([agy, "-p", CHECK_PROMPT], { stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited,
      )
      if (code === 0) {
        outro("Signed in. The antigravity familiar is live — ask sigil to delegate a Gemini-Pro subtask any time.")
        return
      }
      log.error(`agy exited with code ${code}. If it timed out, run this again and paste the code within 60 seconds.`)
      process.exitCode = code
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
