import { expect, test } from "bun:test"
import { clearJournal, journalKey, loadJournal, saveJournal } from "../src/journal"

function store() {
  const data = new Map<string, unknown>()
  return {
    data,
    api: {
      get: async (key: string) => data.get(key),
      set: async (key: string, value: unknown) => {
        data.set(key, value)
      },
      remove: async (key: string) => {
        data.delete(key)
      },
    },
  }
}

const parts = {
  name: "review",
  plan: [{ id: "a" }],
  script: "plan([{ id: 'a' }])",
  model: "p/fast",
  concurrency: 2,
  roles: { review: "p/x" },
}

test("the run key is stable for the same script and settings", () => {
  expect(journalKey(parts)).toBe(journalKey({ ...parts }))
  expect(journalKey(parts)).not.toBe(journalKey({ ...parts, script: "plan([{ id: 'b' }])" }))
  expect(journalKey(parts)).not.toBe(journalKey({ ...parts, model: "p/slow" }))
})

test("a changed plan starts a fresh run", () => {
  expect(journalKey({ ...parts, plan: [{ id: "a" }, { id: "b" }] })).not.toBe(journalKey(parts))
})

test("a saved entry loads back and can be cleared", async () => {
  const { api } = store()
  const key = journalKey(parts)
  const entry = {
    key,
    created: Date.now(),
    name: parts.name,
    script: parts.script,
    status: "failed" as const,
    results: { a: { sessionID: "ses", agent: "build", text: "done", tokens: { input: 1, output: 2 }, cost: 0 } },
  }
  await saveJournal(api, entry)
  expect(await loadJournal(api, key)).toEqual(entry)

  await clearJournal(api, key)
  expect(await loadJournal(api, key)).toBeUndefined()
})

test("a mismatched or stale entry is ignored", async () => {
  const { api } = store()
  const key = journalKey(parts)
  await saveJournal(api, { key: "other", created: Date.now(), name: "x", script: "y", status: "running", results: {} })
  expect(await loadJournal(api, key)).toBeUndefined()

  await saveJournal(api, {
    key,
    created: Date.now() - 8 * 24 * 60 * 60 * 1000,
    name: parts.name,
    script: parts.script,
    status: "running",
    results: {},
  })
  expect(await loadJournal(api, key)).toBeUndefined()
})

test("storage errors never break the run", async () => {
  const broken = {
    get: async () => {
      throw new Error("nope")
    },
    set: async () => {
      throw new Error("nope")
    },
    remove: async () => {
      throw new Error("nope")
    },
  }
  const key = journalKey(parts)
  expect(await loadJournal(broken, key)).toBeUndefined()
  await expect(
    saveJournal(broken, { key, created: Date.now(), name: "x", script: "y", status: "running", results: {} }),
  ).resolves.toBeUndefined()
  await expect(clearJournal(broken, key)).resolves.toBeUndefined()
})
