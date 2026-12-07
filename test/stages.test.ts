import { expect, test } from "bun:test"
import { createStages } from "../src/stages"

const reply = (text: string) => ({ sessionID: "ses", agent: "build", text, tokens: { input: 1, output: 2 }, cost: 0.1 })

test("stages walk pending -> running -> done and keep the declared role", async () => {
  const calls: Array<Record<string, unknown>> = []
  const events: string[] = []
  const stages = createStages(
    async (_prompt, options) => {
      calls.push(options)
      return reply("ok")
    },
    (type, states) => events.push(`${type}:${states.map((stage) => `${stage.id}:${stage.status}`).join(",")}`),
    { knownRoles: ["review"] },
  )

  stages.plan([
    { id: "plan" },
    { id: "review", role: "review", deps: ["plan"] },
  ])
  await stages.stage("plan", "go")
  await stages.stage("review", "go")

  expect(stages.stages.map((stage) => stage.status)).toEqual(["done", "done"])
  expect(stages.stages[1].tokens).toEqual({ input: 1, output: 2 })
  expect(calls[1].role).toBe("review")
  expect(events[0]).toBe("plan:plan:pending,review:pending")
  expect(events.at(-1)).toBe("stage:plan:done,review:done")
})

test("a stage cannot start before its dependencies finish", async () => {
  const stages = createStages(async () => reply("ok"), () => {})
  stages.plan([{ id: "a" }, { id: "b", deps: ["a"] }])
  await expect(stages.stage("b", "go")).rejects.toThrow("before a finished")
})

test("a plan that uses an unknown role fails before any stage runs", () => {
  const stages = createStages(async () => reply("ok"), () => {})
  expect(() => stages.plan([{ id: "a", role: "typo" }])).toThrow("unknown role")
})

test("an undeclared stage is rejected and a failing stage is marked failed", async () => {
  const stages = createStages(async () => {
    throw new Error("boom")
  }, () => {})
  stages.plan([{ id: "a" }])
  await expect(stages.stage("nope", "go")).rejects.toThrow("not in the plan")
  await stages.stage("a", "go").catch(() => {})
  expect(stages.stages[0].status).toBe("failed")
  expect(stages.stages[0].error).toBe("boom")
})

test("a plan can only be declared once", () => {
  const stages = createStages(async () => reply("ok"), () => {})
  stages.plan([{ id: "a" }])
  expect(() => stages.plan([{ id: "b" }])).toThrow("only be declared once")
})

test("a cached stage is not run and is marked as cached", async () => {
  let calls = 0
  const stored = { sessionID: "ses_old", agent: "build", text: "from journal", tokens: { input: 7, output: 8 }, cost: 0.25 }
  const stages = createStages(
    async () => {
      calls += 1
      return reply("fresh")
    },
    () => {},
    { cached: { a: stored }, onResult: () => {} },
  )
  stages.plan([{ id: "a" }, { id: "b" }])
  const result = await stages.stage("a", "go")
  await stages.stage("b", "go")

  expect(result.text).toBe("from journal")
  expect(calls).toBe(1)
  expect(stages.stages[0]).toMatchObject({ status: "done", cached: true, tokens: { input: 7, output: 8 } })
  expect(stages.stages[1].cached).toBeUndefined()
})

test("finished stages are reported to the journal callback", async () => {
  const results: Array<[string, string]> = []
  const stages = createStages(async () => reply("done"), () => {}, { onResult: (id, result) => results.push([id, result.text]) })
  stages.plan([{ id: "a" }])
  await stages.stage("a", "go")
  expect(results).toEqual([["a", "done"]])
})
