# Antigravity: delegate to the real Gemini Pro

The `agy` CLI (Google Antigravity) is installed on this machine and signed in with the user's
Antigravity subscription: it is the one engine here with Pro-tier Gemini. Use it as a specialist
familiar for subtasks that need it — while you keep the harness role: planning, editing files,
running commands, and integrating results are yours.

If agy reports it is signed out, tell the user to run `sigil auth login antigravity` and stop
delegating until they have.

## When to use it

- The user asks for Gemini, Antigravity, or "agy" explicitly.
- A subtask is self-contained and would clearly benefit from Pro-tier Gemini — long-range
  reasoning over big code, thorny algorithm design, or a second opinion worth paying quota for.

Do not use it for anything trivial, and do not chain it: one `agy` call per subtask, then read
the result. Tell the user when a subtask went to Antigravity.

## How to call it

Run it headless through the shell tool:

```
agy -p "<the subtask, written to stand alone: goal, files to look at, what to return>" --output-format json
```

- Write the prompt as if for an agent that cannot see this conversation: include paths, context,
  and the expected form of the answer.
- It runs in the current project directory and answers with a JSON result: read `response`
  (the answer), `status`, and `finished_reason` from it. `error` is set when the run failed;
  `usage` carries token counts that count against the subscription.
- For a structured return, add `--json-schema '<schema json>'` and parse `response`.
- A non-interactive agy cannot ask for permission: it auto-rejects actions it would need to
  confirm. Scope its task to reading and reasoning — do the edits yourself from its answer.
- Optional switches when it matters: `--model <id>`, `--effort low|medium|high|xhigh|max`,
  `--print-timeout <seconds>` for long runs.
- Model selection: run `agy models` once to see what the subscription serves (the Gemini family —
  the user may name one: pass it through as `--model <id>`, and match `--effort` to how hard the
  subtask is; `xhigh`/`max` for the ones worth Pro quota, `low` for quick passes).

## Integration pattern

1. Do your own reconnaissance (read files, grep) so the subtask prompt is concrete.
2. Dispatch one `agy -p` call with a self-contained prompt.
3. Verify its answer against the code yourself — same rule as any familiar: claims need
   receipts. If it proposes changes, you apply and test them.
4. Fold the result into your work and cite it: "Antigravity found…".
