import { expect, test } from "bun:test"
import { runWorkflow } from "../src/runner"

const agentReply = { sessionID: "ses_1", agent: "build", text: "hello", tokens: { input: 1, output: 2 }, cost: 0 }
const runResult = { code: 0, stdout: "ok", stderr: "" }

test("a worker run reports results, logs and events", async () => {
  const events: string[] = []
  const logs: string[] = []
  const result = await runWorkflow({
    script: `
      plan([{ id: "a" }, { id: "b", deps: ["a"] }])
      log("starting")
      const a = await stage("a", "go")
      const b = await stage("b", "go")
      const out = await run("echo ok")
      report({ a: a.text, b: b.text, out: out.stdout })`,
    concurrency: 2,
    timeoutMs: 5000,
    host: { agent: async () => agentReply, run: async () => runResult },
    onEvent: (type) => events.push(type),
    onLog: (line) => logs.push(line),
  })

  expect(result.report).toEqual({ a: "hello", b: "hello", out: "ok" })
  expect(logs).toEqual(["starting"])
  expect(events).toEqual(["plan", "stage", "stage", "stage", "stage"])
})

test("host errors surface to the script and the caller", async () => {
  const failure = runWorkflow({
    script: `await agent("x")`,
    concurrency: 1,
    timeoutMs: 5000,
    host: {
      agent: async () => {
        throw new Error("provider is down")
      },
      run: async () => runResult,
    },
  })
  await expect(failure).rejects.toThrow("provider is down")
})

test("a runaway script is killed by the worker timeout", async () => {
  const started = Date.now()
  const failure = runWorkflow({
    script: `await sleep(10); while (true) {}`,
    concurrency: 1,
    timeoutMs: 400,
    host: { agent: async () => agentReply, run: async () => runResult },
  })
  await expect(failure).rejects.toThrow("timed out")
  const error = await failure.catch((reason: Error) => reason)
  expect(String(error)).toContain("timed out")
  expect(Date.now() - started).toBeLessThan(3000)
})
