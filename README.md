# opencode-workflow

Scriptable multi-agent workflows for [OpenCode](https://opencode.ai) V2 — the closest thing OpenCode has
to a workflow engine: one tool, one JavaScript script, real subagent sessions behind it.

The model (or you, via `/workflow`) writes a script that declares a plan, fans work out to agents, gates
on commands, and reports a result. The plugin asks you for models and concurrency first, shows the plan
as a flow diagram, and posts progress into the session while it runs.

## Install

```sh
git clone git@github.com:Kunda-2/opencode-workflow.git ~/.config/opencode/plugins/opencode-workflow
```

Then add the directory to `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "plugins": [
    "/home/you/.config/opencode/plugins/opencode-workflow"
  ]
}
```

Config reloads live; no restart needed. Verify with any session: the model should see a `workflow` tool.

## What happens on a run

1. **Ask first.** The assistant asks you — through the native question prompt, not a plugin form — for the
   default subagent model (a few enabled `provider/model` IDs to pick from), the max concurrency (1–16)
   and optional per-role models. The tool refuses to run without `model` and `concurrency`, so the choice
   is always explicit. `ask:false` uses the configured defaults instead.
2. **Show the plan.** `plan([...])` in the script is rendered as an indented flow and a Mermaid
   `flowchart TD`, posted to the session as a synthetic message.
3. **Publish progress.** The plan is posted once, every stage transition updates the tool progress line,
   and a final status table (`✓ done / ▶ running / · pending`, duration, output tokens, errors) is posted
   when the run ends. `progressMessages: "all"` posts every transition too — but those messages land in
   the caller's context as user messages, so the default keeps it to two.
4. **Report.** The tool returns the plan, the final status table and `report(value)` to the model.
5. **Resume.** A failed run keeps a journal of finished stages; running the same script again skips
   them (`↺ cached`) and only re-runs what did not finish.

## TUI panel

The plugin also ships a TUI part: a bordered workflow panel styled with the native theme tokens
(`text.base`, `text.muted`, `text.faint`, `text.action`, `text.done`, `text.removed`, `border.base`).
It opens automatically in the session that started the run and keeps the last snapshot.

- `↑`/`↓` select a stage, `Enter` opens that stage's child session, `Esc` closes the panel.
- A one-line status strip above the composer shows the running workflow while it runs.
- `/workflow-panel` reopens the panel for the current session.

TUI parts are loaded by the TUI process; after changing `tui.tsx` run `/reload` (or restart the TUI).

## Script API

The script body is an async function. Everything below is available inside it.
The tool asks the user for model and concurrency *before* the script runs; nothing is asked mid-run.

| Call | Returns | Notes |
| --- | --- | --- |
| `plan([{ id, agent?, role?, model?, deps? }])` | — | Declares every stage up front; required before `stage()`. `deps` order the flow. |
| `await stage(id, prompt, { agent?, model?, role?, title?, keep? })` | `{ sessionID, agent, text, tokens, cost }` | Runs one declared stage: creates a real session, sends the prompt, waits for idle, returns the last assistant text. Dependencies must be finished first. |
| `await agent(prompt, {...})` | same | Ad-hoc session not in the plan (no diagram entry, no progress row). |
| `await parallel(items, fn, { concurrency })` | results in input order | Capped fan-out, default from the user's answer. A failure stops new items from starting. Up to 4096 items. |
| `await pipeline(items, fn)` | results in input order | Sequential per item; the first failure stops the run. |
| `await run(command, { cwd, timeoutMs, allowFailure })` | `{ code, stdout, stderr }` | Runs through the user's `shell` permission rules. Throws on non-zero exit unless `allowFailure`. |
| `report(value)` / `return value` | workflow result | Printed as JSON back to the caller. |
| `log(...)` / `console.log(...)` | — | Streamed as tool progress, last 15 lines echoed in the result. |
| `sleep(ms)` | — | |

Model resolution per call: explicit `model` → `role` (from the user's answer) → the user's default model →
the agent's own default. The default agent is `build` unless the plugin option says otherwise.

### Example: plan, fan out, report

```js
plan([
  { id: "plan", agent: "build" },
  { id: "review:a", role: "review", deps: ["plan"] },
  { id: "review:b", role: "review", deps: ["plan"] },
  { id: "tests", deps: ["plan"] },
  { id: "synth", agent: "build", deps: ["review:a", "review:b", "tests"] },
])

const planOut = await stage("plan", "List the files changed on this branch and split them into two review groups. Reply as JSON.")
const groups = JSON.parse(planOut.text.match(/\[[\s\S]*\]/)[0]).slice(0, 2)

const reviews = await parallel(["review:a", "review:b"], (id, i) =>
  stage(id, `Review these files for bugs: ${groups[i].files.join(", ")}`),
)
const tests = await run("bun test", { allowFailure: true })

report({
  tests: tests.code === 0 ? "pass" : "fail",
  findings: reviews.map((review) => review.text),
})
```

## Options

```jsonc
{
  "plugins": [
    {
      "package": "/home/you/.config/opencode/plugins/opencode-workflow",
      "options": {
        "agent": "build",         // default agent
        "ask": true,              // false allows runs without model/concurrency (configured defaults)
        "progressMessages": "milestones", // "all" | "milestones" | false
        "keepSessions": false,    // keep subagent sessions after a successful run
        "shellTimeoutMs": 120000,  // per run() command
        "agentTimeoutMs": 600000,  // per agent()/stage() call; the session is interrupted
        "runTimeoutMs": 1800000,   // whole workflow; the worker is terminated
        "maxAgents": 32,          // hard cap per workflow run
        "maxCommands": 200,
        "roles": { "review": "provider/model" } // pre-seeded role defaults
      }
    }
  ]
}
```

## Behaviour

- Each stage/agent call is a **root session** at the caller's directory, not a child session: no
  `<background-result>` wakeups, the workflow collects the result itself.
- Successful sessions are removed unless `keep: true` (per call) or `keepSessions`. A failed call keeps
  its session and includes the session ID in the error, so the run can be inspected.
- Agent and shell calls go through `permission.assert` with the `subagent` and `shell` actions, so your
  permission rules and approvals apply.
- The tool blocks until the workflow finishes. Long workflows hold the calling turn; progress is visible
  in the session while it runs.

## Resume

Each run is keyed by `sha256(name + script + model + concurrency + roles)`. Finished stages are written to the
plugin's durable storage after every stage, so:

- the same script with the same settings resumes: finished stages are reused, their prompts are not sent again;
- a changed script, model or concurrency starts from scratch;
- a successful run clears its entry; a failed or interrupted run keeps it for seven days;
- `resume: false` forces a fresh run without touching the journal.

Resume assumes a stage's result depends only on its prompt. That holds for review/analysis stages, not for
stages that write files or read moving state — set `resume: false` for those.

## Limits

- The script runs in a worker thread (so a runaway loop cannot freeze the server) inside a `node:vm`
  context that keeps `process`, `require` and `import` out — but that is **not a security boundary**.
  Treat scripts as trusted code (they are written by the agent you are already trusting).
- The worker is terminated on `runTimeoutMs` (default 30 min) or when the tool call is interrupted.
- Resume replays only stages that finished. A killed run also needs the caller to issue the same script
  again; there is no background runner that restarts itself. Progress lives in the session timeline and in
  the tool progress line; there is no status file to poll from another process.
- No shell-free file access; use `run()`.
- Retries and typed results are the script's job, not the plugin's.
- No graph/JSON definition format — the script *is* the workflow definition.

## Test

```sh
bun test
```

Unit and contract tests cover the sandbox (report/return, ordered parallel with a concurrency cap, error
propagation, absent host globals, script timeout), the plan/flow/Mermaid renderers, the stage state machine,
the worker runner (including the timeout that kills a runaway loop), role parsing, and registration against a
fake plugin context.

`test/e2e/` runs the real `opencode run --standalone` against a deterministic OpenAI-compatible mock
(`test/e2e/mock-llm.ts`) with a private config and data dir. It asserts:

- a sequential workflow and a `parallel` fan-out both finish with the report in the parent session;
- each stage session sees only its own task — not the parent prompt, not the sibling result;
- the parent learns about the stages only through the tool result, and synthetic progress stays within
  two messages so it cannot flood the caller's context.

Run it with `bun test test/e2e` (needs the `opencode` binary on PATH; it is skipped otherwise).
