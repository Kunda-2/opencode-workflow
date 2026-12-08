import { expect, test } from "bun:test"
import { runWorkflowScript, type WorkflowHost } from "../src/sandbox"

function host(overrides: Partial<WorkflowHost> = {}): WorkflowHost & { lines: string[] } {
  const lines: string[] = []
  return {
    lines,
    agent: async (prompt) => ({ sessionID: "ses_test", agent: "build", text: `reply:${prompt}`, tokens: { input: 0, output: 0 }, cost: 0 }),
    run: async () => ({ code: 0, stdout: "", stderr: "" }),
    plan: () => {},
    stage: async (id) => ({ sessionID: `ses_${id}`, agent: "build", text: id, tokens: { input: 0, output: 0 }, cost: 0 }),
    log: (line) => lines.push(line),
    ...overrides,
  }
}

test("report() becomes the result and logs are captured", async () => {
  const fake = host()
  const result = await runWorkflowScript(
    `log("step", { n: 1 })
     console.log("from console")
     report({ ok: true })`,
    fake,
  )
  expect(result.report).toEqual({ ok: true })
  expect(result.logs).toEqual(['step {"n":1}', "from console"])
  expect(fake.lines).toHaveLength(2)
})

test("a returned value is the result when report() is not called", async () => {
  const result = await runWorkflowScript(`return 1 + 1`, host())
  expect(result.report).toBe(2)
})

test("parallel keeps input order and respects the concurrency cap", async () => {
  let running = 0
  let peak = 0
  const fake = host({
    agent: async (prompt) => {
      running += 1
      peak = Math.max(peak, running)
      await new Promise((resolve) => setTimeout(resolve, 10))
      running -= 1
      return { sessionID: prompt, agent: "build", text: prompt, tokens: { input: 0, output: 0 }, cost: 0 }
    },
  })
  const result = await runWorkflowScript(
    `const results = await parallel(["a", "b", "c", "d", "e"], (item) => agent(item), { concurrency: 2 })
     report(results.map((r) => r.text))`,
    fake,
  )
  expect(result.report).toEqual(["a", "b", "c", "d", "e"])
  expect(peak).toBe(2)
})

test("host failures surface to the caller", async () => {
  const fake = host({ agent: async () => { throw new Error("agent exploded") } })
  await expect(runWorkflowScript(`await agent("x")`, fake)).rejects.toThrow("agent exploded")
})

test("host globals are absent inside the script", async () => {
  const result = await runWorkflowScript(`report({ process: typeof process, require: typeof require })`, host())
  expect(result.report).toEqual({ process: "undefined", require: "undefined" })
})

test("a synchronous busy loop is cut off by the script timeout", async () => {
  await expect(runWorkflowScript(`while (true) {}`, host(), { timeoutMs: 100 })).rejects.toThrow()
})

test("parallel stops starting new items after a failure", async () => {
  let started = 0
  const fake = host({
    agent: async (prompt) => {
      started += 1
      if (prompt === "boom") throw new Error("item failed")
      return { sessionID: prompt, agent: "build", text: prompt, tokens: { input: 0, output: 0 }, cost: 0 }
    },
  })
  await expect(
    runWorkflowScript('await parallel(["boom", "b", "c"], (item) => agent(item), { concurrency: 1 })', fake),
  ).rejects.toThrow("item failed")
  expect(started).toBe(1)
})

test("parallel drains already-started items before surfacing a failure", async () => {
  const fake = host()
  const result = await runWorkflowScript(
    `try {
       await parallel(["a", "c"], async (id) => {
         if (id === "a") throw new Error("A failed")
         log("c start")
         await sleep(40)
         log("c end")
         return id
       })
     } catch (error) {
       log("caught " + error.message)
     }
     log("after")`,
    fake,
  )
  // c end must come before the failure surfaces, not after the script moved on.
  expect(result.logs).toEqual(["c start", "c end", "caught A failed", "after"])
})

test("pipeline runs items one at a time in order", async () => {
  const running: string[] = []
  const fake = host({
    agent: async (prompt) => {
      running.push(prompt)
      return { sessionID: prompt, agent: "build", text: prompt, tokens: { input: 0, output: 0 }, cost: 0 }
    },
  })
  const result = await runWorkflowScript(
    'report(await pipeline([1, 2, 3], async (n) => (await agent(String(n))).text))',
    fake,
  )
  expect(result.report).toEqual(["1", "2", "3"])
  expect(running).toEqual(["1", "2", "3"])
})

test("parallel rejects more items than the cap", async () => {
  const fake = host()
  await expect(
    runWorkflowScript("await parallel(Array.from({ length: 4097 }, (_, i) => i), async (n) => n)", fake),
  ).rejects.toThrow("4096")
})

test("parallel takes its default concurrency from the run settings", async () => {
  let running = 0
  let peak = 0
  const fake = host({
    agent: async (prompt) => {
      running += 1
      peak = Math.max(peak, running)
      await new Promise((resolve) => setTimeout(resolve, 10))
      running -= 1
      return { sessionID: prompt, agent: "build", text: prompt, tokens: { input: 0, output: 0 }, cost: 0 }
    },
  })
  await runWorkflowScript('await parallel(["a", "b", "c", "d"], (item) => agent(item))', fake, { concurrency: 1 })
  expect(peak).toBe(1)
})
