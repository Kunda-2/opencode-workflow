import { expect, test } from "bun:test"
import { register } from "../src/register"

function fakeCtx(options: Record<string, unknown> = {}) {
  const tools: Array<Record<string, any>> = []
  const commands: Array<Record<string, any>> = []
  const prompts: Array<Record<string, unknown>> = []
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
      synthetic: async () => {},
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
  return { ctx: ctx as any, tools, commands, prompts }
}

const context = { sessionID: "ses_parent", progress: () => {} }

test("register adds exactly one tool and one command", async () => {
  const { ctx, tools, commands } = fakeCtx()
  await register(ctx)

  expect(tools).toHaveLength(1)
  expect(tools[0].name).toBe("workflow")
  expect(tools[0].options).toEqual({ codemode: true })
  expect(tools[0].input.required).toEqual(["script"])
  expect(commands).toHaveLength(1)
  expect(commands[0].name).toBe("workflow")
})

test("the tool refuses to run until the user's model and concurrency are given", async () => {
  const { ctx, tools } = fakeCtx()
  await register(ctx)
  const error = await tools[0].execute({ script: "report(1)" }, context).catch((failure: Error) => failure)
  expect(String(error)).toContain("needs the user's choice first")
  expect(String(error)).toContain("same language")
})

test("a report-only script runs end to end with ask:false", async () => {
  const { ctx, tools } = fakeCtx()
  await register(ctx)
  const result = await tools[0].execute({ script: 'report({ ok: true })', ask: false, name: "unit" }, context)
  expect(result.content).toContain("unit: ok in")
  expect(result.content).toContain('"ok": true')
})

test("the command turns the request into a workflow instruction", async () => {
  const { ctx, commands, prompts } = fakeCtx()
  await register(ctx)
  await commands[0].execute({
    sessionID: "ses_parent",
    prompt: { text: "audit the repo", files: [] },
    delivery: "steer",
  })
  expect(prompts).toHaveLength(1)
  expect(prompts[0].text).toContain("question tool")
  expect(prompts[0].text).toContain("same language")
  expect(prompts[0].text).toContain("audit the repo")
  expect(prompts[0].files).toEqual([])
})
