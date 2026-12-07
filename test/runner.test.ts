import { expect, test } from "bun:test"
import { runWorkflow } from "../src/runner"

const agentReply = { sessionID: "ses_1", agent: "build", text: "hello", tokens: { input: 1, output: 2 }, cost: 0 }
const runResult = { code: 0, stdout: "ok", stderr: "" }

test("a worker run reports results, logs and events", async () => {
  const events: string[] = []
  const logs: string[] = []
  const result = await runWorkflow({
    script: `
      log("starting")
      const a = await stage("a", "go")
      const b = await stage("b", "go")
      const out = await run("echo ok")
      report({ a: a.text, b: b.text, out: out.stdout })`,
    concurrency: 2,
    plan: [{ id: "a" }, { id: "b", deps: ["a"] }],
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
    plan: [{ id: "a" }],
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
    plan: [{ id: "a" }],
    timeoutMs: 400,
    host: { agent: async () => agentReply, run: async () => runResult },
  })
  await expect(failure).rejects.toThrow("timed out")
  const error = await failure.catch((reason: Error) => reason)
  expect(String(error)).toContain("timed out")
  expect(Date.now() - started).toBeLessThan(3000)
})

test("aborting the run terminates the worker promptly", async () => {
  const controller = new AbortController()
  const started = Date.now()
  const failure = runWorkflow({
    script: `await sleep(10_000)`,
    concurrency: 1,
    roles: [],
    plan: [{ id: "a" }],
    timeoutMs: 20_000,
    signal: controller.signal,
    host: { agent: async () => agentReply, run: async () => runResult },
  })
  setTimeout(() => controller.abort(), 50)
  await expect(failure).rejects.toThrow("aborted")
  expect(Date.now() - started).toBeLessThan(3000)
})

test("an unknown host method is reported to the script", async () => {
  const failure = runWorkflow({
    script: `await run("echo hi")`,
    concurrency: 1,
    roles: [],
    plan: [{ id: "a" }],
    timeoutMs: 5000,
    host: { agent: async () => agentReply } as any,
  })
  await expect(failure).rejects.toThrow('unknown host method "run"')
})

test("the report is serialized for the main thread", async () => {
  const result = await runWorkflow({
    script: `report({ when: new Date(0), set: new Set([1]) })`,
    concurrency: 1,
    roles: [],
    plan: [{ id: "a" }],
    timeoutMs: 5000,
    host: { agent: async () => agentReply, run: async () => runResult },
  })
  expect((result.report as any).when).toBe("1970-01-01T00:00:00.000Z")
  expect((result.report as any).set).toEqual({})
})

test("a plan with an unknown role fails before any agent runs", async () => {
  let calls = 0
  const failure = runWorkflow({
    script: `await stage("a", "go")`,
    plan: [{ id: "a", role: "typo" }],
    concurrency: 1,
    roles: ["review"],
    timeoutMs: 5000,
    host: {
      agent: async () => {
        calls += 1
        return agentReply
      },
      run: async () => runResult,
    },
  })
  await expect(failure).rejects.toThrow('uses role "typo"')
  expect(calls).toBe(0)
})
