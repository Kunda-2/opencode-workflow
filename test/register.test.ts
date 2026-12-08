import { expect, mock, test } from "bun:test"

// The host's plugin modules are not installed here, so replace them with inert
// stand-ins before register() loads its optional RPC contract.
mock.module("@opencode/plugin/rpc", () => ({ Rpc: { define: (definition: unknown) => definition } }))

const { register } = await import("../src/register")

function fakeCtx(options: Record<string, unknown> = {}) {
  const tools: Array<Record<string, any>> = []
  const commands: Array<Record<string, any>> = []
  const prompts: Array<Record<string, unknown>> = []
  const posted: string[] = []
  const rpc: Array<{
    state: (input: { sessionID: string }) => Promise<{ run: string }>
    stop: (input: { sessionID: string }) => Promise<{ stopped: boolean }>
  }> = []
  const emitted: Array<{ event: string; data: any }> = []
  const ctx = {
    options,
    location: { directory: "/tmp" },
    tool: {
      transform: async (fn: (editor: { add: (tool: Record<string, any>) => void }) => void) =>
        fn({ add: (tool) => tools.push(tool) }),
    },
    command: {
      transform: async (fn: (editor: { add: (command: Record<string, any>) => void }) => void) =>
        fn({ add: (command) => commands.push(command) }),
    },
    session: {
      prompt: async (input: Record<string, unknown>) => {
        prompts.push(input)
        return { id: "msg_1", sessionID: "ses_child", time: { created: 1 } }
      },
      synthetic: async (input: { text: string }) => {
        posted.push(input.text)
      },
      create: async () => {
        throw new Error("no session should be created")
      },
    },
    permission: { assert: async () => {} },
    rpc: {
      register: async (_definition: unknown, handlers: (typeof rpc)[number]) => {
        rpc.push(handlers)
        return {
          events: {
            emit: async (event: string, data: any) => {
              emitted.push({ event, data })
              return false
            },
          },
        }
      },
    },
    storage: {
      get: async () => undefined,
      set: async () => {},
      remove: async () => {},
    },
  }
  return { ctx: ctx as any, tools, commands, prompts, posted, rpc, emitted }
}

const context = { sessionID: "ses_parent", progress: () => {} }
const tool = (tools: Array<Record<string, any>>, name: string) => tools.find((entry) => entry.name === name)!

test("register adds the plan and run tools plus the command", async () => {
  const { ctx, tools, commands } = fakeCtx()
  await register(ctx)

  expect(tools.map((entry) => entry.name).sort()).toEqual(["workflow", "workflow_plan"])
  expect(tools.every((entry) => entry.options.codemode === true)).toBe(true)
  expect(tool(tools, "workflow_plan").input.required).toEqual(["plan"])
  expect(tool(tools, "workflow_plan").input.properties.plan.items.properties.actor.type).toBe("string")
  expect(tool(tools, "workflow").input.required).toEqual(["token", "script"])
  expect(commands.map((entry) => entry.name).sort()).toEqual(["workflow", "workflow-stop"])
})

test("the stop rpc reports when nothing is running", async () => {
  const { ctx, rpc } = fakeCtx()
  await register(ctx)
  expect(await rpc[0].stop({ sessionID: "ses_parent" })).toEqual({ stopped: false })
})

test("the stop command refuses when no workflow is running", async () => {
  const { ctx, commands } = fakeCtx()
  await register(ctx)
  const stop = commands.find((entry) => entry.name === "workflow-stop")!
  await expect(stop.execute({ sessionID: "ses_parent" })).rejects.toThrow("没有运行中的工作流")
})

test("stop aborts a running workflow, interrupts the subagent and clears the run", async () => {
  const { ctx, tools, rpc, emitted } = fakeCtx({ agentTimeoutMs: 2000 })
  let markWaiting: () => void = () => {}
  // Resolve when the turn reaches wait, so the abort lands while it is running
  // rather than in the gap before the prompt.
  const waiting = new Promise<void>((resolve) => (markWaiting = resolve))
  let interrupted = 0
  ctx.session.create = async () => ({ id: "ses_child" })
  ctx.session.prompt = async () => ({ id: "msg_1", time: { created: 1 } })
  ctx.session.wait = () => {
    markWaiting()
    return new Promise<void>(() => {})
  }
  ctx.session.context = async () => []
  ctx.session.interrupt = async () => {
    interrupted += 1
  }
  await register(ctx)

  const planned = await tool(tools, "workflow_plan").execute({ plan: [{ id: "a" }], ask: false }, context)
  const token = /token: ([0-9a-f-]+)/.exec(planned.content)![1]
  const running = tool(tools, "workflow")
    .execute({ token, script: 'await stage("a", "x"); report(1)', confirmed: true }, context)
    .catch((error: Error) => error)

  await waiting
  expect(await rpc[0].stop({ sessionID: "ses_parent" })).toEqual({ stopped: true })
  const error = await running
  expect(error).toBeInstanceOf(Error)
  expect(error.message).toContain("stopped by the user")
  expect(interrupted).toBeGreaterThan(0)
  const last = emitted.filter((entry) => entry.event === "progress").at(-1)
  expect(JSON.parse(last!.data.run).status).toBe("stopped")
  // the run released the session, so a second stop finds nothing
  expect(await rpc[0].stop({ sessionID: "ses_parent" })).toEqual({ stopped: false })
})

test("aborting the tool call itself stops the run", async () => {
  const { ctx, tools } = fakeCtx({ agentTimeoutMs: 2000 })
  let markWaiting: () => void = () => {}
  const waiting = new Promise<void>((resolve) => (markWaiting = resolve))
  ctx.session.create = async () => ({ id: "ses_child" })
  ctx.session.prompt = async () => ({ id: "msg_1", time: { created: 1 } })
  ctx.session.wait = () => {
    markWaiting()
    return new Promise<void>(() => {})
  }
  ctx.session.context = async () => []
  await register(ctx)

  const planned = await tool(tools, "workflow_plan").execute({ plan: [{ id: "a" }], ask: false }, context)
  const token = /token: ([0-9a-f-]+)/.exec(planned.content)![1]
  const controller = new AbortController()
  const running = tool(tools, "workflow")
    .execute(
      { token, script: 'await stage("a", "x"); report(1)', confirmed: true },
      { ...context, signal: controller.signal },
    )
    .catch((error: Error) => error)

  await waiting
  controller.abort()
  const error = await running
  expect(error.message).toContain("stopped by the user")
})

test("a failing dispose still releases the run and removes the abort listener", async () => {
  const { ctx, tools } = fakeCtx({ keepSessions: false })
  let seq = 0
  const live: Array<Record<string, any>> = []
  ctx.session.create = async () => ({ id: "ses_1" })
  ctx.session.prompt = async ({ sessionID, text }: { sessionID: string; text: string }) => {
    const id = `msg_${++seq}`
    live.push({ id, type: "user", text, time: { created: seq } })
    live.push({
      type: "assistant",
      content: [{ type: "text", text: "done" }],
      time: { created: seq, completed: seq },
    })
    return { id, sessionID, time: { created: seq } }
  }
  ctx.session.wait = async () => {}
  ctx.session.context = async () => live
  let removals = 0
  ctx.session.remove = () => {
    removals += 1
    throw new Error("remove failed")
  }
  const events: string[] = []
  const signal = {
    aborted: false,
    addEventListener: (type: string) => events.push(`add:${type}`),
    removeEventListener: (type: string) => events.push(`remove:${type}`),
  }
  await register(ctx)

  const runOnce = async () => {
    const planned = await tool(tools, "workflow_plan").execute(
      { plan: [{ id: "a", actor: "x" }], ask: false, name: "unit" },
      context,
    )
    const token = /token: ([0-9a-f-]+)/.exec(planned.content)![1]
    return tool(tools, "workflow").execute(
      { token, script: 'await stage("a", "x"); report(1)', confirmed: true },
      { ...context, signal },
    )
  }

  const first = await runOnce()
  expect(first.content).toContain("unit: ok in")
  expect(removals).toBeGreaterThan(0)
  expect(events).toContain("remove:abort")

  // The dispose failure must not leave the session claimed as running.
  const second = await runOnce()
  expect(second.content).toContain("unit: ok in")
  expect(events.filter((event) => event === "add:abort")).toHaveLength(2)
})

test("workflow_plan refuses to run until the user's model and concurrency are given", async () => {
  const { ctx, tools } = fakeCtx()
  await register(ctx)
  await expect(tool(tools, "workflow_plan").execute({ plan: [{ id: "a" }] }, context)).rejects.toThrow(
    "needs the user's choice first",
  )
})

test("the ask error carries the overview separately from the question", async () => {
  const { ctx, tools } = fakeCtx()
  await register(ctx)
  const error = await tool(tools, "workflow_plan")
    .execute(
      { plan: [{ id: "scope", summary: "定调研框架" }, { id: "review", deps: ["scope"] }] },
      context,
    )
    .catch((caught: Error) => caught)
  // the overview (chart + one line per stage) is shown outside the question, which only asks settings
  expect(error.message).toContain("┌")
  expect(error.message).toContain("▼")
  expect(error.message).toContain("│ scope")
  expect(error.message).toContain("定调研框架")
  expect(error.message).toContain("OUT of")
  expect(error.message).toContain("SHORT question")
  expect(error.message).not.toContain("copied verbatim")
  expect(error.message).toContain("never vzenith/vzenith/deepseek-flash")
})

test("planning posts the diagram and returns a token before anything runs", async () => {
  const { ctx, tools, posted } = fakeCtx()
  await register(ctx)
  const result = await tool(tools, "workflow_plan").execute(
    { plan: [{ id: "plan" }, { id: "review", deps: ["plan"] }], ask: false, name: "unit" },
    context,
  )

  expect(result.content).toContain("```mermaid")
  expect(result.content).toContain("n0 --> n1")
  const token = /token: ([0-9a-f-]+)/.exec(result.content)?.[1]
  expect(token).toBeTruthy()
  expect(posted).toHaveLength(1)
  expect(posted[0]).toContain("waiting for the user")
})

test("the run tool needs the user's confirmation and a known token", async () => {
  const { ctx, tools } = fakeCtx()
  await register(ctx)
  const planned = await tool(tools, "workflow_plan").execute({ plan: [{ id: "a" }], ask: false }, context)
  const token = /token: ([0-9a-f-]+)/.exec(planned.content)![1]

  await expect(tool(tools, "workflow").execute({ token: "nope", script: "report(1)" }, context)).rejects.toThrow(
    "unknown plan token",
  )
  await expect(tool(tools, "workflow").execute({ token, script: "report(1)" }, context)).rejects.toThrow(
    "has not confirmed",
  )
})

test("concurrency is capped to the 1-16 the schema and the prompt promise", async () => {
  const { ctx, tools } = fakeCtx()
  await register(ctx)
  const plan = tool(tools, "workflow_plan")
  const high = await plan.execute({ plan: [{ id: "a" }], ask: false, concurrency: 100 }, context)
  const fractional = await plan.execute({ plan: [{ id: "a" }], ask: false, concurrency: 2.5 }, context)
  expect(high.content).toContain("concurrency 16")
  expect(fractional.content).toContain("concurrency 2")
})

test("live run snapshots keep only the most recent sessions", async () => {
  const { ctx, tools, rpc } = fakeCtx()
  await register(ctx)
  const plan = tool(tools, "workflow_plan")
  for (let i = 0; i < 55; i += 1) {
    await plan.execute({ plan: [{ id: "a" }], ask: false, name: `w${i}` }, { sessionID: `ses_${i}` })
  }
  const state = rpc[0].state
  expect((await state({ sessionID: "ses_0" })).run).toBe("")
  expect(JSON.parse((await state({ sessionID: "ses_54" })).run).name).toBe("w54")
})

test("a declared role is dropped when the user gave no per-role models", async () => {
  const { ctx, tools } = fakeCtx()
  await register(ctx)
  const planned = await tool(tools, "workflow_plan").execute(
    { plan: [{ id: "a", role: "scope", summary: "定框架" }], ask: false },
    context,
  )
  expect(planned.content).toContain("a — 定框架")
  expect(planned.content).not.toContain("scope")
})

test("the plan shows which stages share an actor", async () => {
  const { ctx, tools } = fakeCtx()
  await register(ctx)
  const planned = await tool(tools, "workflow_plan").execute(
    { plan: [{ id: "a", actor: "reviewer" }, { id: "b", actor: "reviewer", deps: ["a"] }], ask: false },
    context,
  )
  expect(planned.content).toContain("@reviewer")

  const ask = await tool(tools, "workflow_plan")
    .execute({ plan: [{ id: "a", actor: "reviewer" }] }, context)
    .catch((caught: Error) => caught)
  expect(ask.message).toContain("(actor @reviewer)")
})

test("a reused actor session is indexed once and mapped to the running stage", async () => {
  const { ctx, tools, emitted } = fakeCtx()
  const store = new Map<string, unknown>()
  ctx.storage = {
    get: async (key: string) => store.get(key),
    set: async (key: string, value: unknown) => {
      store.set(key, value)
    },
    remove: async (key: string) => {
      store.delete(key)
    },
  }
  let seq = 0
  const live: Array<Record<string, any>> = []
  ctx.session.create = async () => ({ id: "ses_shared" })
  ctx.session.prompt = async ({ sessionID, text }: { sessionID: string; text: string }) => {
    const id = `msg_${++seq}`
    live.push({ id, type: "user", text, time: { created: seq } })
    live.push({
      type: "assistant",
      content: [{ type: "text", text: `ok:${text}` }],
      time: { created: seq, completed: seq },
    })
    return { id, sessionID, time: { created: seq } }
  }
  ctx.session.wait = async () => {}
  ctx.session.context = async () => live
  ctx.session.remove = async () => {}
  await register(ctx)

  const planned = await tool(tools, "workflow_plan").execute(
    { plan: [{ id: "a", actor: "x" }, { id: "b", actor: "x", deps: ["a"] }], ask: false, name: "unit" },
    context,
  )
  const token = /token: ([0-9a-f-]+)/.exec(planned.content)![1]
  await tool(tools, "workflow").execute(
    { token, script: 'await stage("a", "one"); await stage("b", "two"); report(1)', confirmed: true },
    context,
  )

  // The second stage is reused, but its running snapshot must still point at
  // the shared session so the panel can open it.
  const running = emitted
    .filter((entry) => entry.event === "progress")
    .map((entry) => JSON.parse(entry.data.run))
    .filter((run) => run.stages.find((stage: any) => stage.id === "b")?.status === "running")
  expect(
    running.some((run) => run.stages.find((stage: any) => stage.id === "b")?.sessionID === "ses_shared"),
  ).toBe(true)

  await new Promise((resolve) => setTimeout(resolve, 10))
  const index = (await ctx.storage.get("sessions/index")) as Array<{ sessionID: string }>
  expect(index.filter((entry) => entry.sessionID === "ses_shared")).toHaveLength(1)
})

test("a role named after an Object method is not treated as configured", async () => {
  const { ctx, tools } = fakeCtx()
  await register(ctx)
  const planned = await tool(tools, "workflow_plan").execute(
    { plan: [{ id: "a", role: "toString" }], ask: false },
    context,
  )
  expect(planned.content).not.toContain("toString")
})

test("an undefined role is rejected once the user configured roles", async () => {
  const { ctx, tools } = fakeCtx({ roles: { review: "p/r" } })
  await register(ctx)
  await expect(
    tool(tools, "workflow_plan").execute({ plan: [{ id: "a", role: "typo" }], ask: false }, context),
  ).rejects.toThrow("is not one of: review")
})

test("a provider repeated in the model id is collapsed to one slash", async () => {
  const { ctx, tools } = fakeCtx()
  await register(ctx)
  const planned = await tool(tools, "workflow_plan").execute(
    { plan: [{ id: "a" }], ask: false, model: "vzenith/vzenith/deepseek-flash" },
    context,
  )
  expect(planned.content).toContain("model vzenith/deepseek-flash ·")
})

test("a confirmed plan runs end to end with ask:false and cannot run twice", async () => {
  const { ctx, tools } = fakeCtx()
  await register(ctx)
  const planned = await tool(tools, "workflow_plan").execute({ plan: [{ id: "a" }], ask: false, name: "unit" }, context)
  const token = /token: ([0-9a-f-]+)/.exec(planned.content)![1]

  const result = await tool(tools, "workflow").execute({ token, script: "report({ ok: true })", confirmed: true }, context)
  expect(result.content).toContain("unit: ok in")
  expect(result.content).toContain('"ok": true')

  await expect(
    tool(tools, "workflow").execute({ token, script: "report(1)", confirmed: true }, context),
  ).rejects.toThrow("unknown plan token")
})

test("the command spells out the ask, plan, confirm, run sequence", async () => {
  const { ctx, commands, prompts } = fakeCtx()
  await register(ctx)
  await commands[0].execute({ sessionID: "ses_parent", prompt: { text: "audit the repo", files: [] }, delivery: "steer" })

  expect(prompts).toHaveLength(1)
  expect(prompts[0].text).toContain("workflow_plan")
  expect(prompts[0].text).toContain("user's language")
  expect(prompts[0].text).toContain("SHORT question")
  expect(prompts[0].text).not.toContain("copied verbatim")
  expect(prompts[0].text).toContain("audit the repo")
  expect(prompts[0].files).toEqual([])
})
