import { expect, test } from "bun:test"
import { register } from "../src/register"

function fakeCtx(options: Record<string, unknown> = {}) {
  const tools: Array<Record<string, any>> = []
  const commands: Array<Record<string, any>> = []
  const prompts: Array<Record<string, unknown>> = []
  const posted: string[] = []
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
      },
      synthetic: async (input: { text: string }) => {
        posted.push(input.text)
      },
      create: async () => {
        throw new Error("no session should be created")
      },
    },
    permission: { assert: async () => {} },
    storage: {
      get: async () => undefined,
      set: async () => {},
      remove: async () => {},
    },
  }
  return { ctx: ctx as any, tools, commands, prompts, posted }
}

const context = { sessionID: "ses_parent", progress: () => {} }
const tool = (tools: Array<Record<string, any>>, name: string) => tools.find((entry) => entry.name === name)!

test("register adds the plan and run tools plus the command", async () => {
  const { ctx, tools, commands } = fakeCtx()
  await register(ctx)

  expect(tools.map((entry) => entry.name).sort()).toEqual(["workflow", "workflow_plan"])
  expect(tools.every((entry) => entry.options.codemode === true)).toBe(true)
  expect(tool(tools, "workflow_plan").input.required).toEqual(["plan"])
  expect(tool(tools, "workflow").input.required).toEqual(["token", "script"])
  expect(commands).toHaveLength(1)
  expect(commands[0].name).toBe("workflow")
})

test("workflow_plan refuses to run until the user's model and concurrency are given", async () => {
  const { ctx, tools } = fakeCtx()
  await register(ctx)
  await expect(tool(tools, "workflow_plan").execute({ plan: [{ id: "a" }] }, context)).rejects.toThrow(
    "needs the user's choice first",
  )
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

test("a plan that uses an undefined role is rejected", async () => {
  const { ctx, tools } = fakeCtx()
  await register(ctx)
  await expect(
    tool(tools, "workflow_plan").execute({ plan: [{ id: "a", role: "typo" }], ask: false }, context),
  ).rejects.toThrow('uses role "typo"')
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
  expect(prompts[0].text).toContain("audit the repo")
  expect(prompts[0].files).toEqual([])
})
