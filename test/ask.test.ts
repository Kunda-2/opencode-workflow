import { expect, test } from "bun:test"
import { askRunConfig, loadDefaults, parseRoles } from "../src/ask"

type Event = Record<string, any>

function makeCtx(events: Event[], options: { stored?: unknown; createFails?: boolean } = {}) {
  const state = { created: undefined as any, stored: undefined as unknown }
  const ctx = {
    model: {
      list: async () => [
        { providerID: "p", modelID: "fast", name: "Fast", enabled: true },
        { providerID: "p", modelID: "old", name: "Old", enabled: false },
      ],
    },
    session: {
      form: {
        create: async (input: Record<string, unknown>) => {
          if (options.createFails) throw new Error("no forms here")
          state.created = input
          return { id: "form_1" }
        },
        get: async () => ({ state: { status: "pending" } }),
      },
    },
    event: {
      subscribe: () => ({
        [Symbol.asyncIterator]() {
          let index = 0
          return {
            next: async () => (index < events.length ? { done: false, value: events[index++] } : { done: true, value: undefined }),
          }
        },
      }),
    },
    storage: {
      get: async () => options.stored,
      set: async (_key: string, value: unknown) => {
        state.stored = value
      },
    },
  }
  return { ctx: ctx as any, state }
}

const replied = (answer: Record<string, unknown>): Event => ({
  type: "form.replied",
  data: { id: "form_1", sessionID: "ses_1", answer },
})

test("parseRoles reads pairs and rejects malformed entries", () => {
  expect(parseRoles("review=p/reasoner, plan=p/planner\n")).toEqual({ review: "p/reasoner", plan: "p/planner" })
  expect(() => parseRoles("review")).toThrow()
  expect(() => parseRoles("review=nope")).toThrow()
})

test("the form offers enabled models and returns the answer", async () => {
  const { ctx, state } = makeCtx([replied({ model: "p/fast", concurrency: 3, roles: "review=p/fast" })])
  const result = await askRunConfig(ctx, {
    sessionID: "ses_1",
    name: "review",
    defaults: { model: undefined, concurrency: 4, roles: {} },
  })

  expect(result).toEqual({ model: "p/fast", concurrency: 3, roles: { review: "p/fast" } })
  expect(state.created.title).toBe("workflow: review")
  expect(state.created.fields[0].options).toEqual([{ value: "p/fast", label: "Fast" }])
  expect(state.stored).toEqual(result)
})

test("a cancelled form stops the run", async () => {
  const { ctx } = makeCtx([{ type: "form.cancelled", data: { id: "form_1", sessionID: "ses_1" } }])
  expect(
    askRunConfig(ctx, { sessionID: "ses_1", name: "x", defaults: { model: undefined, concurrency: 4, roles: {} } }),
  ).rejects.toThrow("cancelled")
})

test("stored defaults win over the built-in fallback", async () => {
  const { ctx } = makeCtx([], { stored: { model: "p/fast", concurrency: 2, roles: { plan: "p/fast" } } })
  const result = await loadDefaults(ctx, { roles: {} })
  expect(result).toEqual({ model: "p/fast", concurrency: 2, roles: { plan: "p/fast" } })
})

test("the form's concurrency is clamped to 1..16", async () => {
  const { ctx } = makeCtx([replied({ model: "p/fast", concurrency: 99 })])
  const result = await askRunConfig(ctx, {
    sessionID: "ses_1",
    name: "x",
    defaults: { model: undefined, concurrency: 4, roles: {} },
  })
  expect(result.concurrency).toBe(16)
})
