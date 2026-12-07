# opencode-workflow

Scriptable multi-agent workflows for [OpenCode](https://opencode.ai) V2 — the closest thing OpenCode has
to a workflow engine: one tool, one JavaScript script, real subagent sessions behind it.

The model (or you, via `/workflow`) writes a script that fans work out to agents, gates on commands,
and reports a result. The plugin runs the script and returns the report to the calling session.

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

## Use

Ask for a workflow, or run `/workflow <request>`. The agent then calls:

```js
workflow({ name: "review", script: `...` })
```

### Script API

The script body is an async function. Everything below is available inside it:

| Call | Returns | Notes |
| --- | --- | --- |
| `await agent(prompt, { agent, model, title, keep })` | `{ sessionID, agent, text, tokens, cost }` | Creates a real session, sends the prompt, waits for idle, returns the last assistant text. `agent` defaults to the plugin `agent` option (`build`); `model` is `"provider/model"` with optional `#variant`. |
| `await parallel(items, fn, { concurrency })` | results in input order | Capped fan-out, default 4. A failure stops new items from starting. |
| `await run(command, { cwd, timeoutMs, allowFailure })` | `{ code, stdout, stderr }` | Runs through the user's `shell` permission rules. Throws on non-zero exit unless `allowFailure`. |
| `report(value)` / `return value` | workflow result | Printed as JSON back to the caller. |
| `log(...)` / `console.log(...)` | — | Streamed as tool progress, last 15 lines echoed in the result. |
| `sleep(ms)` | — | |

### Example: plan, fan out, gate, report

```js
const plan = await agent(
  "List the source files changed on this branch and split them into review groups. Reply with a JSON array of {group, files}.",
)
const groups = JSON.parse(plan.text.match(/\[[\s\S]*\]/)[0]).slice(0, 4)

const reviews = await parallel(
  groups,
  (group) => agent(`Review these files for bugs: ${group.files.join(", ")}. Report findings with file:line.`),
  { concurrency: 2 },
)

const test = await run("bun test", { allowFailure: true })

report({
  groups: groups.length,
  tests: test.code === 0 ? "pass" : "fail",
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
        "agent": "build",        // default agent for agent()
        "keepSessions": false,   // keep subagent sessions after a successful run
        "shellTimeoutMs": 120000,
        "maxAgents": 32,         // hard cap per workflow run
        "maxCommands": 200
      }
    }
  ]
}
```

## Behaviour

- Each `agent()` call is a **root session** at the caller's directory, not a child session: no
  `<background-result>` wakeups, the workflow collects the result itself.
- Successful sub-sessions are removed unless `keep: true` (per call) or `keepSessions` (plugin option).
  A failed call keeps its session and includes the session ID in the error, so the run can be inspected.
- Agent and shell calls go through `permission.assert` with the `subagent` and `shell` actions, so your
  permission rules and approvals apply.
- The tool blocks until the workflow finishes. Long workflows hold the calling turn.

## Limits

- The vm context keeps `process`, `require` and `import` out, but `node:vm` is **not a security boundary**.
  Treat scripts as trusted code (they are written by the agent you are already trusting).
- No persistence or resume: a killed session kills the run. No background runs.
- No shell-free file access; use `run()`.
- Retries, typed results and planner-reviewer loops are the script's job, not the plugin's.
- No native graph/JSON format — the script *is* the workflow definition.

## Test

```sh
bun test
```

Covers the sandbox alone (report/return, ordered parallel with a concurrency cap, error propagation,
absent host globals, script timeout). The OpenCode session machinery is exercised by a first real run.
