import { expect, test } from "bun:test"
import { createHost } from "../src/host"

function makeCtx(messages?: Array<Record<string, unknown>>) {
  const created: Array<Record<string, unknown>> = []
  const ctx = {
    location: { directory: "/tmp" },
    permission: { assert: async () => {} },
    session: {
      create: async (input: Record<string, unknown>) => {
        created.push(input)
        return { id: `ses_${created.length}` }
      },
      prompt: async () => {},
      wait: async () => {},
      context: async () =>
        messages ?? [
          { type: "assistant", content: [{ type: "text", text: "done" }], tokens: { input: 3, output: 4 }, cost: 0.5, time: { completed: 1 } },
        ],
      remove: async () => {},
    },
  }
  return { ctx: ctx as any, created }
}

const config = {
  sessionID: "ses_parent",
  defaultAgent: "build",
  defaultModel: "p/fast",
  roles: { review: "p/reasoner" },
  keepSessions: false,
  shellTimeoutMs: 1000,
  maxAgents: 4,
  maxCommands: 4,
}

test("stages walk pending -> running -> done and use the declared role", async () => {
  const { ctx, created } = makeCtx()
  const events: string[] = []
  const host = createHost(ctx, {
    ...config,
    onEvent: (event) => events.push(event.stages.map((stage) => `${stage.id}:${stage.status}`).join(",")),
  })

  host.plan([
    { id: "plan" },
    { id: "review", role: "review", deps: ["plan"] },
  ])
  const result = await host.stage("plan", "go")
  await host.stage("review", "go")

  expect(result.text).toBe("done")
  expect(host.stages.map((stage) => stage.status)).toEqual(["done", "done"])
  expect(host.stages[1].tokens).toEqual({ input: 3, output: 4 })
  expect(created[1].model).toEqual({ providerID: "p", id: "reasoner" })
  expect(events[0]).toBe("plan:pending,review:pending")
  expect(events.at(-1)).toBe("plan:done,review:done")
})

test("a stage cannot start before its dependencies finish", async () => {
  const { ctx } = makeCtx()
  const host = createHost(ctx, { ...config, onEvent: () => {} })
  host.plan([{ id: "a" }, { id: "b", deps: ["a"] }])
  expect(host.stage("b", "go")).rejects.toThrow("before a finished")
})

test("an undeclared stage and an unknown role are rejected", async () => {
  const { ctx } = makeCtx()
  const host = createHost(ctx, { ...config, onEvent: () => {} })
  host.plan([{ id: "a" }])
  expect(host.stage("nope", "go")).rejects.toThrow("not in the plan")
  expect(host.stage("a", "go", { role: "typo" })).rejects.toThrow("unknown role")
})
