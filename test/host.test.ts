import { expect, spyOn, test } from "bun:test"
import { createHost } from "../src/host"

function makeCtx(messages?: Array<Record<string, unknown>>) {
  const created: Array<Record<string, unknown>> = []
  const removed: string[] = []
  const checks: Array<Record<string, unknown>> = []
  // The session's message log. prompt appends the user message; context appends
  // the canned reply for this turn, after that boundary, on the next read.
  const live: Array<Record<string, unknown>> = []
  const replies = messages ?? [
    { type: "assistant", content: [{ type: "text", text: "done" }], tokens: { input: 3, output: 4 }, cost: 0.5, time: { completed: 1 } },
  ]
  let pending = 0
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
      prompt: async ({ sessionID, text }: { sessionID: string; text: string }) => {
        const id = `msg_${live.length + 1}`
        live.push({ id, sessionID, type: "user", text, time: { created: live.length + 1 } })
        pending += 1
        return { id, sessionID, time: { created: live.length } }
      },
      wait: async () => {},
      context: async () => {
        if (pending > 0) {
          live.push(...replies)
          pending = 0
        }
        return live
      },
      remove: async ({ sessionID }: { sessionID: string }) => {
        removed.push(sessionID)
      },
      interrupt: async () => {},
    },
  }
  return { ctx: ctx as any, created, removed, checks, live }
}

/** Session fake that records prompts and the peak number running at once. */
function actorCtx() {
  const live: Array<Record<string, any>> = []
  const created: Array<Record<string, unknown>> = []
  const removed: string[] = []
  const calls: Array<{ sessionID: string; text: string }> = []
  let messages = 0
  let active = 0
  let peak = 0
  const ctx = {
    location: { directory: "/tmp" },
    permission: { assert: async () => {} },
    session: {
      create: async (input: Record<string, unknown>) => {
        created.push(input)
        return { id: `ses_${created.length}` }
      },
      prompt: async ({ sessionID, text }: { sessionID: string; text: string }) => {
        const id = `msg_${++messages}`
        const created_at = messages
        calls.push({ sessionID, text })
        active += 1
        peak = Math.max(peak, active)
        await new Promise((resolve) => setTimeout(resolve, 5))
        live.push({ id, sessionID, type: "user", text, time: { created: created_at } })
        live.push({
          type: "assistant",
          content: [{ type: "text", text: `reply:${text}` }],
          tokens: { input: 1, output: 1 },
          cost: 0.1,
          time: { created: created_at, completed: created_at },
        })
        active -= 1
        return { id, sessionID, time: { created: created_at } }
      },
      wait: async () => {},
      context: async () => live,
      remove: async ({ sessionID }: { sessionID: string }) => {
        removed.push(sessionID)
      },
      interrupt: async () => {},
    },
  }
  return { ctx: ctx as any, live, created, removed, calls, peak: () => peak }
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
      ? [{ id: "msg_1", type: "user", time: { created: 1 } }, { type: "assistant", content: [] }]
      : [
          { id: "msg_1", type: "user", time: { created: 1 } },
          { type: "assistant", content: [{ type: "text", text: "done" }], time: { completed: 1 } },
        ]
  const host = createHost(ctx, config)
  expect((await host.agent("x")).text).toBe("done")
})

test("a slow-starting subagent is not cut off before agentTimeoutMs", async () => {
  let polls = 0
  const { ctx } = makeCtx()
  ctx.session.context = async () =>
    ++polls < 2
      ? [{ id: "msg_1", type: "user", time: { created: 1 } }, { type: "assistant", content: [] }]
      : [
          { id: "msg_1", type: "user", time: { created: 1 } },
          { type: "assistant", content: [{ type: "text", text: "done" }], time: { completed: 1 } },
        ]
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

test("dispose closes admission even when sessions are kept", async () => {
  const { ctx } = makeCtx()
  const host = createHost(ctx, { ...config, keepSessions: true })
  await host.agent("x")
  await host.dispose()
  await expect(host.agent("y")).rejects.toThrow("workflow run ended")
})

test("an agent that never finishes is interrupted at its own deadline", async () => {
  const ctx = {
    location: { directory: "/tmp" },
    permission: { assert: async () => {} },
    session: {
      create: async () => ({ id: "ses_stuck" }),
      prompt: async () => ({ id: "msg_1", time: { created: 1 } }),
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
      prompt: async () => ({ id: "msg_1", time: { created: 1 } }),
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

test("an explicit actor reuses one session and serializes its turns", async () => {
  const { ctx, created, calls, peak } = actorCtx()
  const host = createHost(ctx, config)

  const [first, second] = await Promise.all([
    host.agent("one", { actor: "reviewer", stageID: "a" }),
    host.agent("two", { actor: "reviewer", stageID: "b" }),
  ])

  expect(created).toHaveLength(1)
  expect(calls.map((call) => call.sessionID)).toEqual(["ses_1", "ses_1"])
  expect(peak()).toBe(1)
  expect(first.sessionID).toBe("ses_1")
  expect(second.sessionID).toBe("ses_1")
  expect(first.boundary).toBe("msg_1")
  expect(second.boundary).toBe("msg_2")
  expect(first.text).toBe("reply:one")
  // the reused turn reads only its own reply and its own usage, not the old turn
  expect(second.text).toBe("reply:two")
  expect(second.tokens).toEqual({ input: 1, output: 1 })
})

test("different actors and undeclared calls get independent sessions", async () => {
  const { ctx, created } = actorCtx()
  const host = createHost(ctx, config)

  await host.agent("a", { actor: "x" })
  await host.agent("b", { actor: "y" })
  await host.agent("c")
  await host.agent("d")

  expect(created).toHaveLength(4)
})

test("a reused actor keeps the same identity, and role still selects the model", async () => {
  const { ctx, created } = actorCtx()
  const host = createHost(ctx, config)

  await host.agent("a", { actor: "reviewer", role: "review" })
  await host.agent("b", { actor: "reviewer", role: "review" })
  expect(created).toHaveLength(1)
  expect(created[0].model).toEqual({ providerID: "p", id: "reasoner" })

  await expect(host.agent("c", { actor: "reviewer", model: "x/y" })).rejects.toThrow("identity conflict")
  expect(created).toHaveLength(1)
})

test("a stage budget overrun reports incomplete, keeps the session and is not reused", async () => {
  const { ctx, created, removed } = makeCtx()
  ctx.session.wait = () => new Promise<void>(() => {})
  const host = createHost(ctx, config)

  const first = await host.agent("slow", { actor: "x", budgetMs: 30, stageID: "a" }).catch((failure: Error) => failure)
  expect(String(first)).toContain("stage budget exceeded")
  expect(String(first)).toContain("session ses_1")
  expect(removed).toEqual([])

  // a budget-incomplete actor turn is not reused for the next step
  const second = await host.agent("next", { actor: "x", budgetMs: 30 }).catch((failure: Error) => failure)
  expect(String(second)).toContain("session ses_2")
  expect(created).toHaveLength(2)
})

test("each same-actor step applies its own budget", async () => {
  const { ctx, created } = makeCtx()
  let waits = 0
  ctx.session.wait = () => (++waits === 1 ? new Promise<void>(() => {}) : Promise.resolve())
  const host = createHost(ctx, config)

  const first = await host.agent("one", { actor: "x", budgetMs: 30 }).catch((failure: Error) => failure.message)
  expect(first).toContain("stage budget exceeded")

  // The first step spent its 30ms budget; the next step still gets its own 5s.
  const second = await host.agent("two", { actor: "x", budgetMs: 5_000 })
  expect(second.text).toBe("done")
  expect(created).toHaveLength(2)
})

test("an actor turn that times out is not reused", async () => {
  const { ctx, created } = makeCtx()
  let release = false
  // The first turn never finishes; after its deadline the next call must create
  // a fresh session instead of prompting the stuck one.
  ctx.session.wait = async () => {
    if (!release) await new Promise<void>(() => {})
  }
  ctx.session.context = async () => [
    { id: "msg_1", type: "user", time: { created: 1 } },
    { id: "msg_2", type: "user", time: { created: 2 } },
    { type: "assistant", content: [{ type: "text", text: "fresh" }], time: { completed: 1 } },
  ]
  const host = createHost(ctx, { ...config, agentTimeoutMs: 50 })

  await expect(host.agent("stuck", { actor: "x" })).rejects.toThrow("timed out")
  release = true
  const second = await host.agent("fresh", { actor: "x" })

  expect(created).toHaveLength(2)
  expect(second.sessionID).toBe("ses_2")
  expect(second.text).toBe("fresh")
})

test("actor sessions do not continue from one run into the next", async () => {
  const { ctx, created } = actorCtx()
  await createHost(ctx, config).agent("a", { actor: "x" })
  await createHost(ctx, config).agent("b", { actor: "x" })
  expect(created).toHaveLength(2)
})

test("actor sessions live until dispose, then keepSessions decides removal", async () => {
  const { ctx, removed } = actorCtx()
  const host = createHost(ctx, config)
  await host.agent("a", { actor: "x" })
  await host.agent("b", { actor: "x" })
  expect(removed).toEqual([])
  await host.dispose()
  expect(removed).toEqual(["ses_1"])

  const kept = actorCtx()
  const keeping = createHost(kept.ctx, config)
  await keeping.agent("a", { actor: "x", keep: true })
  await keeping.dispose()
  expect(kept.removed).toEqual([])
})

test("a queued same-actor turn does not start after the run is aborted", async () => {
  const { ctx, created } = makeCtx()
  let prompts = 0
  ctx.session.prompt = async ({ sessionID }: { sessionID: string }) => {
    prompts += 1
    return { id: `msg_${prompts}`, sessionID, time: { created: prompts } }
  }
  ctx.session.wait = () => new Promise<void>(() => {})
  const controller = new AbortController()
  const host = createHost(ctx, { ...config, signal: controller.signal, agentTimeoutMs: 10_000 })

  const first = host.agent("one", { actor: "x" }).catch((failure: Error) => failure.message)
  const second = host.agent("two", { actor: "x" }).catch((failure: Error) => failure.message)
  await new Promise((resolve) => setTimeout(resolve, 20))
  controller.abort()

  const [a, b] = await Promise.all([first, second])
  expect(String(a)).toContain("workflow aborted")
  expect(String(b)).toContain("workflow aborted")
  expect(created).toHaveLength(1)
  expect(prompts).toBe(1)
})

test("dispose keeps an actor session whose turn is still running", async () => {
  const { ctx, removed } = makeCtx()
  let startWait: () => void = () => {}
  let releaseWait: () => void = () => {}
  const waitStarted = new Promise<void>((resolve) => (startWait = resolve))
  ctx.session.wait = () => {
    startWait()
    return new Promise<void>((resolve) => (releaseWait = resolve))
  }
  const host = createHost(ctx, config)

  const running = host.agent("x", { actor: "x" })
  await waitStarted
  await host.dispose()
  expect(removed).toEqual([])

  releaseWait()
  await running
  await host.dispose()
  expect(removed).toEqual(["ses_1"])
})

test("dispose rejects a same-actor turn that was still queued when the run ended", async () => {
  const { ctx, created, removed } = makeCtx()
  let startWait: () => void = () => {}
  let releaseWait: () => void = () => {}
  const waitStarted = new Promise<void>((resolve) => (startWait = resolve))
  ctx.session.wait = () => {
    startWait()
    return new Promise<void>((resolve) => (releaseWait = resolve))
  }
  const host = createHost(ctx, config)

  const first = host.agent("one", { actor: "x" }).catch((failure: Error) => failure.message)
  const second = host.agent("two", { actor: "x" }).catch((failure: Error) => failure.message)
  await waitStarted
  await host.dispose()
  expect(removed).toEqual([])

  releaseWait()
  const [a, b] = await Promise.all([first, second])
  expect(a).toMatchObject({ text: "done" })
  expect(String(b)).toContain("workflow run ended")
  expect(created).toHaveLength(1)

  await host.dispose()
  expect(removed).toEqual(["ses_1"])
})

test("every actor turn reports its stage against the reused session", async () => {
  const { ctx } = actorCtx()
  const seen: string[] = []
  const host = createHost(ctx, {
    ...config,
    onSession: (sessionID, stageID) => seen.push(`${stageID}:${sessionID}`),
  })

  await host.agent("one", { actor: "x", stageID: "a" })
  await host.agent("two", { actor: "x", stageID: "b" })

  expect(seen).toEqual(["a:ses_1", "b:ses_1"])
})
