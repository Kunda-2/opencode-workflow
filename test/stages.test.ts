import { expect, test } from "bun:test"
import { createStages } from "../src/stages"

const reply = (text: string) => ({ sessionID: "ses", agent: "build", text, tokens: { input: 1, output: 2 }, cost: 0.1 })

const PLAN = [{ id: "plan" }, { id: "review", role: "review", deps: ["plan"] }]

test("stages come from the confirmed plan and walk pending -> running -> done", async () => {
  const calls: Array<Record<string, unknown>> = []
  const events: string[] = []
  const stages = createStages(
    async (_prompt, options) => {
      calls.push(options)
      return reply("ok")
    },
    (type, states) => events.push(`${type}:${states.map((stage) => `${stage.id}:${stage.status}`).join(",")}`),
    { initialPlan: PLAN, knownRoles: ["review"] },
  )

  expect(events[0]).toBe("plan:plan:pending,review:pending")
  await stages.stage("plan", "go")
  await stages.stage("review", "go")

  expect(stages.stages.map((stage) => stage.status)).toEqual(["done", "done"])
  expect(stages.stages[1].tokens).toEqual({ input: 1, output: 2 })
  expect(calls[1].role).toBe("review")
  expect(events.at(-1)).toBe("stage:plan:done,review:done")
})

test("a stage cannot start before its dependencies finish", async () => {
  const stages = createStages(async () => reply("ok"), () => {}, { initialPlan: [{ id: "a" }, { id: "b", deps: ["a"] }] })
  await expect(stages.stage("b", "go")).rejects.toThrow("before a finished")
})

test("an undeclared stage is rejected and a failing stage is marked failed", async () => {
  const stages = createStages(
    async () => {
      throw new Error("boom")
    },
    () => {},
    { initialPlan: [{ id: "a" }] },
  )
  await expect(stages.stage("nope", "go")).rejects.toThrow("not in the plan")
  await stages.stage("a", "go").catch(() => {})
  expect(stages.stages[0].status).toBe("failed")
  expect(stages.stages[0].error).toBe("boom")
})

test("a plan that uses an unknown role is rejected before the run starts", () => {
  expect(() => createStages(async () => reply("ok"), () => {}, { initialPlan: [{ id: "a", role: "typo" }] })).toThrow(
    'uses role "typo"',
  )
})

test("a script that still calls plan() gets a clear error", () => {
  const stages = createStages(async () => reply("ok"), () => {}, { initialPlan: [{ id: "a" }] })
  expect(() => stages.plan([{ id: "b" }])).toThrow("remove plan() from the script")
})

test("the plan's actor is forwarded and the turn boundary is kept on the stage", async () => {
  const calls: Array<Record<string, unknown>> = []
  const stages = createStages(
    async (_prompt, options) => {
      calls.push(options)
      return { ...reply("ok"), boundary: "msg_9" }
    },
    () => {},
    { initialPlan: [{ id: "a", actor: "reviewer" }] },
  )

  const result = await stages.stage("a", "go")
  expect(calls[0].actor).toBe("reviewer")
  expect(result.boundary).toBe("msg_9")
  expect(stages.stages[0].boundary).toBe("msg_9")
})

test("a cached stage is not run and is marked as cached", async () => {
  let calls = 0
  const stored = {
    sessionID: "ses_old",
    boundary: "msg_old",
    agent: "build",
    text: "from journal",
    tokens: { input: 7, output: 8 },
    cost: 0.25,
  }
  const stages = createStages(
    async () => {
      calls += 1
      return reply("fresh")
    },
    () => {},
    { initialPlan: [{ id: "a" }, { id: "b" }], cached: { a: stored } },
  )
  const result = await stages.stage("a", "go")
  await stages.stage("b", "go")

  expect(result.text).toBe("from journal")
  expect(calls).toBe(1)
  expect(stages.stages[0]).toMatchObject({
    status: "done",
    cached: true,
    sessionID: "ses_old",
    boundary: "msg_old",
    tokens: { input: 7, output: 8 },
  })
  expect(stages.stages[1].cached).toBeUndefined()
})

test("finished stages are reported to the journal callback", async () => {
  const results: Array<[string, string]> = []
  const stages = createStages(async () => reply("done"), () => {}, {
    initialPlan: [{ id: "a" }],
    onResult: (id, result) => results.push([id, result.text]),
  })
  await stages.stage("a", "go")
  expect(results).toEqual([["a", "done"]])
})

test("a stage appends its deliverables, stop condition and plan budget", async () => {
  const calls: Array<{ prompt: string; options: Record<string, unknown> }> = []
  const stages = createStages(
    async (prompt, options) => {
      calls.push({ prompt, options })
      return reply("ok")
    },
    () => {},
    { initialPlan: [{ id: "a", deliverable: "a diff with tests", stop: "the suite passes", budgetMs: 30_000 }] },
  )

  await stages.stage("a", "do the work", { budgetMs: 999_999 })
  expect(calls[0].prompt).toContain("do the work")
  expect(calls[0].prompt).toContain("Deliverable: a diff with tests")
  expect(calls[0].prompt).toContain("Stop when: the suite passes")
  expect(calls[0].prompt).toContain("Time budget: 30s")
  // the plan owns the budget: the script's larger value is ignored
  expect(calls[0].options.budgetMs).toBe(30_000)
})

test("a stage without a plan budget cannot add one from the script", async () => {
  const calls: Array<Record<string, unknown>> = []
  const stages = createStages(
    async (_prompt, options) => {
      calls.push(options)
      return reply("ok")
    },
    () => {},
    { initialPlan: [{ id: "a" }] },
  )

  await stages.stage("a", "go", { budgetMs: 999_999 })
  expect(calls[0].budgetMs).toBeUndefined()
})

test("a budget overrun marks the stage incomplete, is not cached, and blocks dependents", async () => {
  const results: string[] = []
  const stages = createStages(
    async () => {
      throw new Error("stage budget exceeded after 1s (session ses_1)")
    },
    () => {},
    {
      initialPlan: [{ id: "a", budgetMs: 1000 }, { id: "b", deps: ["a"] }],
      onResult: (id) => results.push(id),
    },
  )

  await expect(stages.stage("a", "go")).rejects.toThrow("stage budget exceeded")
  expect(stages.stages[0].status).toBe("incomplete")
  expect(results).toEqual([])

  await expect(stages.stage("b", "go")).rejects.toThrow("before a finished")
  expect(stages.stages[1].status).toBe("pending")
})

test("drain waits for a stage the script started but did not await", async () => {
  let releaseC: () => void = () => {}
  const gate = new Promise<void>((resolve) => (releaseC = resolve))
  const stages = createStages(
    async (prompt) => {
      if (prompt === "A") throw new Error("A failed")
      await gate
      return reply("C")
    },
    () => {},
    { initialPlan: [{ id: "a" }, { id: "c" }] },
  )

  const a = stages.stage("a", "A").catch(() => {})
  const c = stages.stage("c", "C")
  let drained = false
  const drain = stages.drain().then(() => (drained = true))
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(drained).toBe(false)

  releaseC()
  await a
  await c
  await drain
  expect(drained).toBe(true)
  expect(stages.stages[1].status).toBe("done")
})

test("an incomplete stage cannot be re-called in the same run", async () => {
  let calls = 0
  const stages = createStages(
    async () => {
      calls += 1
      throw new Error("stage budget exceeded after 1s (session ses_1)")
    },
    () => {},
    { initialPlan: [{ id: "a", budgetMs: 1000 }] },
  )

  await expect(stages.stage("a", "first")).rejects.toThrow("stage budget exceeded")
  expect(stages.stages[0].status).toBe("incomplete")

  await expect(stages.stage("a", "second")).rejects.toThrow("cannot be retried in this run")
  expect(calls).toBe(1)
  expect(stages.stages[0].status).toBe("incomplete")
})

test("a planned stage may be called once: running and finished duplicates are rejected", async () => {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => (release = resolve))
  let calls = 0
  const stages = createStages(
    async () => {
      calls += 1
      await gate
      return reply("ok")
    },
    () => {},
    { initialPlan: [{ id: "a" }] },
  )

  const first = stages.stage("a", "first")
  // The first call is already running before it yields at runAgent.
  await expect(stages.stage("a", "second")).rejects.toThrow("already running")

  release()
  await first
  await expect(stages.stage("a", "third")).rejects.toThrow("already done")
  expect(calls).toBe(1)
  expect(stages.stages[0].status).toBe("done")
})

test("a duplicate call cannot overwrite a budget-incomplete stage or release its dependent", async () => {
  let rejectA: (error: Error) => void = () => {}
  const stages = createStages(
    async () => new Promise((_, reject) => (rejectA = reject)),
    () => {},
    { initialPlan: [{ id: "a", budgetMs: 1000 }, { id: "b", deps: ["a"] }] },
  )

  const first = stages.stage("a", "first")
  await expect(stages.stage("a", "second")).rejects.toThrow("already running")
  rejectA(new Error("stage budget exceeded after 1s (session ses_1)"))
  await expect(first).rejects.toThrow("stage budget exceeded")
  expect(stages.stages[0].status).toBe("incomplete")

  await expect(stages.stage("a", "again")).rejects.toThrow("cannot be retried in this run")
  await expect(stages.stage("b", "dependent")).rejects.toThrow("before a finished")
  expect(stages.stages[0].status).toBe("incomplete")
  expect(stages.stages[1].status).toBe("pending")
})

test("an independent stage that already started keeps its result next to an incomplete sibling", async () => {
  const results: string[] = []
  const stages = createStages(
    async (prompt) => {
      if (prompt.startsWith("A")) throw new Error("stage budget exceeded after 1s (session ses_a)")
      return reply("C result")
    },
    () => {},
    {
      initialPlan: [{ id: "a", budgetMs: 1000 }, { id: "c" }],
      onResult: (id, result) => results.push(`${id}:${result.text}`),
    },
  )

  const a = stages.stage("a", "A").catch((error: Error) => error.message)
  const c = await stages.stage("c", "C")
  expect(c.text).toBe("C result")
  expect(await a).toContain("stage budget exceeded")
  expect(stages.stages.map((stage) => stage.status)).toEqual(["incomplete", "done"])
  expect(results).toEqual(["c:C result"])
})
