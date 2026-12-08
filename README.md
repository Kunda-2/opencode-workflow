# opencode-workflow

Scriptable multi-agent workflows for [OpenCode](https://opencode.ai) V2 — the closest thing OpenCode has
to a workflow engine: two tools, one JavaScript script, real subagent sessions behind it.

The model (or you, via `/workflow`) declares a plan with `workflow_plan`, shows it to you as a flow
diagram, and only after you confirm runs it with `workflow`, whose script fans work out to agents, gates
on commands, and reports a result. The plugin asks you for models and concurrency first, and posts
progress into the session while it runs.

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

Config reloads live; no restart needed. Verify with any session: the model should see `workflow_plan` and
`workflow` tools.

## What happens on a run

1. **Declare the plan.** `workflow_plan({ plan: [{ id, summary?, deliverable?, stop?, budgetMs?, deps? }...] })`
   validates every stage up front, opens the workflow panel with the full flow, and returns the plan
   overview: a box-and-arrow chart plus one line per stage. `summary` is one line in your language
   saying what that stage does; it is what the panel and the overview show, so write it for every
   stage. `deliverable` is the concrete output and `stop` is when the step may stop; both are
   appended to that step's prompt. `budgetMs` is an optional per-step time budget. Called without a
   model and concurrency it fails with that overview and asks for your choice.
2. **Ask once, separately.** The overview is shown in a normal message (it scrolls, so a long plan is
   fine); the question dialog only asks for the default subagent model, the max concurrency (1–16) and
   optional per-role models, with start / adjust / cancel. Model IDs are exactly `provider/model` with
   one slash, as the models list shows them. `ask:false` skips the question.
3. **Confirm.** The model calls `workflow_plan` again with your model and concurrency, then runs it when
   you said start. `workflow` refuses to run without your confirmation.
4. **Run the script.** `workflow({ token, script })` executes the script body. The script calls
   `stage(id, prompt)` for declared stages, `parallel()`/`pipeline()` to fan out, and `run()` to gate on
   commands. Every stage transition updates the panel and posts a status table (`✓ done / ▶ running /
   · pending`, duration, output tokens, errors) when `progressMessages` allows it.
5. **Report.** The tool returns the final status table and `report(value)` to the model.

**Stop.** `/workflow-stop`, or focus the panel and press `x`, aborts the run in that session: the
worker is terminated, in-flight subagent sessions are interrupted and running shells are killed. The
panel shows `已停止`.

## Script API

Declare the stages with `workflow_plan`; the script body is an async function that only runs them.
Everything below is available inside it:

| Call | Returns | Notes |
| --- | --- | --- |
| `await stage(id, prompt, { agent?, model?, role?, actor?, title?, keep? })` | `{ sessionID, boundary, agent, text, tokens, cost }` | Runs one declared stage: creates a real session (or reuses its actor's), sends the prompt, waits for idle, returns the last assistant text. Dependencies must be finished first. Each planned stage may be called once per run: a duplicate while it is running or after it finished is rejected (a resumed run's cached result is still read by the first call). `boundary` is the user message that opened this turn. |
| `actor?` in a stage | — | Stages naming the same actor reuse one session within the run and run serially. Different actors, or no actor, get separate sessions. The actor's agent and resolved model must stay the same (a role still selects the model), and a timed-out or interrupted turn is not reused. |
| `deliverable?` / `stop?` / `budgetMs?` in a stage | — | Appended to the step's prompt as a stage contract. `budgetMs` is the plan's per-step budget; the script cannot extend it. A plan without `budgetMs` keeps `agentTimeoutMs`. |
| `await agent(prompt, {...})` | same | Ad-hoc session not in the plan (no diagram entry, no progress row). |
| `await parallel(items, fn, { concurrency })` | results in input order | Capped fan-out, default from the user's answer. A failure stops new items from starting. |
| `await pipeline(items, fn)` | results in input order | One item at a time. |
| `await run(command, { cwd, timeoutMs, allowFailure })` | `{ code, stdout, stderr }` | Runs through the user's `shell` permission rules. Throws on non-zero exit unless `allowFailure`. |
| `report(value)` / `return value` | workflow result | Printed as JSON back to the caller. |
| `log(...)` / `console.log(...)` | — | Streamed as tool progress, last 15 lines echoed in the result. |
| `sleep(ms)` | — | |

Model resolution per call: explicit `model` → `role` (from the user's form answer) → the user's default
model → the agent's own default. The default agent is `build` unless the plugin option says otherwise.

### Example: plan, fan out, report

Declare the plan first (the model does this, then waits for your confirmation):

```jsonc
workflow_plan({
  name: "review",
  plan: [
    { id: "plan", agent: "build", summary: "把改动拆成两组审查范围" },
    { id: "review:a", role: "review", deps: ["plan"], summary: "审查第一组文件" },
    { id: "review:b", role: "review", deps: ["plan"], summary: "审查第二组文件" },
    { id: "tests", deps: ["plan"], summary: "跑测试套件", deliverable: "测试命令与结果", stop: "测试跑完或首次失败", budgetMs: 600000 },
    { id: "synth", agent: "build", deps: ["review:a", "review:b", "tests"], summary: "汇总发现与测试结果" },
  ],
})
```

After you confirm, `workflow` runs the script against that plan:

```js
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
        "agent": "build",             // default agent
        "ask": true,                  // false skips the model/concurrency form
        "progressMessages": "milestones", // "all" posts every stage, "milestones" only progress lines, "off" nothing
        "keepSessions": true,         // keep completed sessions for the panel; pruned lazily (see below)
        "shellTimeoutMs": 120000,
        "agentTimeoutMs": 600000,     // per-agent limit; the session is interrupted and kept
        "runTimeoutMs": 1800000,      // whole workflow limit
        "maxAgents": 32,              // hard cap per workflow run
        "maxCommands": 200,
        "roles": { "review": "provider/model" } // pre-seeded role defaults
      }
    }
  ]
}
```

## Behaviour

- Each stage/agent call is a **root session** at the caller's directory, not a child session: no
  `<background-result>` wakeups, the workflow collects the result itself. A stage that declares an
  `actor` shares that session with the other stages naming the same actor for this run only (no
  cross-run continuation); results and usage are read from that turn's messages only.
- Successful stage sessions are kept so the panel can open them. On each `workflow_plan`, the plugin
  prunes only the sessions it created: entries older than 3 days and outside the last 5 runs are
  removed. The allowlist lives in the plugin's `sessions/index`; user sessions and other plugins'
  sessions are never recorded, so they are never removed. A failed call keeps its session and includes
  the session ID in the error.
- Agent and shell calls go through `permission.assert` with the `subagent` and `shell` actions, so your
  permission rules and approvals apply.
- A stage that runs past its `budgetMs` is marked **incomplete**, not passed and not failed to retry:
  its session is kept, dependencies do not start, and stages already running independently finish and
  keep their results. The run is not a pass even if the script catches the error and reports; a
  resumed run reruns the incomplete stage. The budget clock starts when that step's turn starts
  running (after its session is created, its prompt queued, and any same-actor queue wait), so queue
  time is not charged to the step. Without `budgetMs` the configured `agentTimeoutMs` applies.
- A failed run is resumable by default (`resume: false` disables it): stage results are journaled under
  the plan, script, model and concurrency, and a later attempt with the same plan and script skips the
  stages that already finished (`↺ cached`). A finished run clears its journal. Sessions never carry
  across runs, so a resumed stage that shares an `actor` with a cached stage starts a fresh session
  without the cached stage's conversation.
- The tool blocks until the workflow finishes. Long workflows hold the calling turn; progress is visible
  in the session while it runs.

## Limits

- The vm context keeps `process`, `require` and `import` out, but `node:vm` is **not a security boundary**.
  Treat scripts as trusted code (they are written by the agent you are already trusting).
- No shell-free file access; use `run()`.
- Retries and typed results are the script's job, not the plugin's.
- No graph/JSON definition format — the plan plus the script *are* the workflow definition.
- `tsc --noEmit` needs `bun-types` installed locally; the repo does not ship a typecheck script or the
  package.

## Test

```sh
bun test
```

`bun test test/e2e` also runs real `opencode run --standalone` sessions against a mock OpenAI-compatible
endpoint (skipped when the `opencode` binary is not on `PATH`).

Covers the sandbox (report/return, ordered parallel with a concurrency cap, error propagation, absent host
globals, script timeout), the plan/flow/Mermaid renderers, the stage state machine against a fake context,
plan validation and resume, and the ask-form parsing.
