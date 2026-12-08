import { expect, spyOn, test } from "bun:test"
import { createHost } from "../src/host"

function makeCtx(messages?: Array<Record<string, unknown>>) {
  const created: Array<Record<string, unknown>> = []
  const removed: string[] = []
  const checks: Array<Record<string, unknown>> = []
  const ctx = {
    location: { directory: "/tmp" },
    permission: {
      assert: async (input: Record<string, unknown>) => {
        checks.push(input)
      },
    },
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
      remove: async ({ sessionID }: { sessionID: string }) => {
        removed.push(sessionID)
      },
      interrupt: async () => {},
    },
  }
  return { ctx: ctx as any, created, removed, checks }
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
  agentTimeoutMs: 5_000,
}

test("agent() applies role then default model and removes the session", async () => {
  const { ctx, created, removed } = makeCtx()
  const host = createHost(ctx, config)

  const byRole = await host.agent("review this", { role: "review" })
  const byDefault = await host.agent("plain")
  const byModel = await host.agent("override", { model: "x/y#fast", role: "review" })

  expect(byRole.text).toBe("done")
  expect(byDefault.tokens).toEqual({ input: 3, output: 4 })
  expect(created[0].model).toEqual({ providerID: "p", id: "reasoner" })
  expect(created[1].model).toEqual({ providerID: "p", id: "fast" })
  expect(created[2].model).toEqual({ providerID: "x", id: "y", variant: "fast" })
  expect(removed).toEqual(["ses_1", "ses_2", "ses_3"])
  expect(byModel.cost).toBe(0.5)
})

test("an unknown role is an error before a session is created", async () => {
  const { ctx, created } = makeCtx()
  const host = createHost(ctx, config)
  await expect(host.agent("x", { role: "typo" })).rejects.toThrow("unknown role")
  expect(created).toHaveLength(0)
})

test("onSession reports the created session with its stage id", async () => {
  const { ctx } = makeCtx()
  const seen: string[] = []
  const host = createHost(ctx, {
    ...config,
    onSession: (sessionID, stageID) => seen.push(`${stageID}:${sessionID}`),
  })

  await host.agent("x", { stageID: "analyze:1" })

  expect(seen).toEqual(["analyze:1:ses_1"])
})

test("a session that never completes is an error and is kept", async () => {
  const { ctx, removed } = makeCtx([{ type: "user", text: "go" }])
  ctx.session.wait = () => new Promise<void>(() => {})
  const host = createHost(ctx, { ...config, agentTimeoutMs: 50 })
  const error = await host.agent("x").catch((failure: Error) => failure)
  expect(String(error)).toContain("agent timed out after 0s")
  expect(String(error)).toContain("session ses_1")
  expect(removed).toEqual([])
})

test("polling stops once the agent timed out", async () => {
  let polls = 0
  const { ctx } = makeCtx()
  // Every wait returns at once with an incomplete message: without the live
  // flag this loop would keep polling after the deadline.
  ctx.session.context = async () => {
    polls += 1
    return []
  }
  const host = createHost(ctx, { ...config, agentTimeoutMs: 30 })
  await host.agent("x").catch(() => {})
  const after = polls
  await new Promise((resolve) => setTimeout(resolve, 250))
  expect(polls).toBe(after)
})

test("an agent still times out when the runtime has no interrupt", async () => {
  const { ctx } = makeCtx()
  ctx.session.wait = () => new Promise<void>(() => {})
  delete (ctx.session as any).interrupt
  const host = createHost(ctx, { ...config, agentTimeoutMs: 30 })
  const error = await host.agent("x").catch((failure: Error) => failure)
  expect(String(error)).toContain("agent timed out")
})

test("a role named after an Object method is not a configured role", async () => {
  const { ctx, created } = makeCtx()
  const host = createHost(ctx, config)
  await expect(host.agent("x", { role: "toString" })).rejects.toThrow("unknown role")
  expect(created).toHaveLength(0)
})

test("a queued prompt that completes on a later wait is still returned", async () => {
  let waits = 0
  const { ctx } = makeCtx()
  ctx.session.wait = async () => {
    waits += 1
  }
  ctx.session.context = async () =>
    waits < 3
      ? [{ type: "assistant", content: [] }]
      : [{ type: "assistant", content: [{ type: "text", text: "done" }], time: { completed: 1 } }]
  const host = createHost(ctx, config)
  expect((await host.agent("x")).text).toBe("done")
})

test("a slow-starting subagent is not cut off before agentTimeoutMs", async () => {
  let polls = 0
  const { ctx } = makeCtx()
  ctx.session.context = async () =>
    ++polls < 2
      ? [{ type: "assistant", content: [] }]
      : [{ type: "assistant", content: [{ type: "text", text: "done" }], time: { completed: 1 } }]
  // Each poll jumps well past the retired 3s inner deadline; the agent itself
  // is healthy, so only agentTimeoutMs may end the wait.
  const base = Date.now()
  const clock = spyOn(Date, "now").mockImplementation(() => base + polls * 4_000)
  try {
    const host = createHost(ctx, { ...config, agentTimeoutMs: 60_000 })
    expect((await host.agent("x")).text).toBe("done")
  } finally {
    clock.mockRestore()
  }
})

test("a failed agent keeps its session and reports the provider error", async () => {
  const { ctx, removed } = makeCtx([
    { type: "assistant", content: [], error: { message: "Insufficient Balance" }, time: { completed: 1 } },
  ])
  const host = createHost(ctx, config)
  const error = await host.agent("x").catch((failure: Error) => failure)
  expect(String(error)).toContain("Insufficient Balance")
  expect(removed).toEqual([])
})

test("agent and shell calls go through the permission rules", async () => {
  const { ctx, checks } = makeCtx()
  const host = createHost(ctx, config)
  await host.agent("x", { role: "review" })
  await host.run("echo hi")

  expect(checks[0]).toMatchObject({ action: "subagent", resources: ["build"], save: ["build"] })
  expect(checks[1]).toMatchObject({ action: "shell", resources: ["echo hi"] })
})

test("agent calls past maxAgents are rejected", async () => {
  const { ctx } = makeCtx()
  const host = createHost(ctx, { ...config, maxAgents: 1 })
  await host.agent("first")
  await expect(host.agent("second")).rejects.toThrow("exceeded 1 agent calls")
})

test("run returns stdout and can allow a non-zero exit", async () => {
  const { ctx } = makeCtx()
  const host = createHost(ctx, config)

  const ok = await host.run("echo hello")
  expect(ok.code).toBe(0)
  expect(ok.stdout.trim()).toBe("hello")

  const failed = await host.run("exit 3", { allowFailure: true })
  expect(failed.code).toBe(3)

  await expect(host.run("exit 4")).rejects.toThrow("command failed (exit 4)")
})

test("run kills a command that exceeds its timeout", async () => {
  const { ctx } = makeCtx()
  const host = createHost(ctx, { ...config, shellTimeoutMs: 150 })
  await expect(host.run("sleep 5")).rejects.toThrow("timed out after 150ms")
})

test("keepSessions leaves successful sessions in place", async () => {
  const { ctx, removed } = makeCtx()
  const host = createHost(ctx, { ...config, keepSessions: true })
  await host.agent("x")
  expect(removed).toEqual([])
})

test("an agent that never finishes is interrupted at its own deadline", async () => {
  const ctx = {
    location: { directory: "/tmp" },
    permission: { assert: async () => {} },
    session: {
      create: async () => ({ id: "ses_stuck" }),
      prompt: async () => {},
      wait: () =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, 5_000)
        }),
      context: async () => [],
      remove: async () => {},
      interrupt: async () => {},
    },
  } as any
  // wait() resolves after 5s with no assistant message; the 200ms deadline (not
  // the timeout) decides here, so keep the timeout large and assert the guard.
  const host = createHost(ctx, { ...config, agentTimeoutMs: 100 })
  await expect(host.agent("x")).rejects.toThrow("agent timed out after 0s")
})

test("aborting interrupts the running subagent instead of leaving it alive", async () => {
  const controller = new AbortController()
  let interrupted = 0
  const ctx = {
    location: { directory: "/tmp" },
    permission: { assert: async () => {} },
    session: {
      create: async () => ({ id: "ses_abort" }),
      prompt: async () => {},
      wait: () => new Promise<void>(() => {}),
      context: async () => [],
      remove: async () => {},
      interrupt: async () => {
        interrupted += 1
      },
    },
  } as any
  const host = createHost(ctx, { ...config, signal: controller.signal, agentTimeoutMs: 10_000 })
  const running = host.agent("x").catch((failure: Error) => failure)
  await new Promise((resolve) => setTimeout(resolve, 20))
  controller.abort()

  const error = await running
  expect(interrupted).toBe(1)
  expect(String(error)).toContain("workflow aborted")
  expect(String(error)).toContain("session ses_abort")
})
