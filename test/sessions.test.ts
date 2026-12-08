import { describe, expect, test } from "bun:test"
import { pruneSessions, recordSession, type SessionStore } from "../src/sessions"

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

function memoryStore(): SessionStore & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>()
  return {
    data,
    get: async (key) => data.get(key),
    set: async (key, value) => {
      data.set(key, value)
    },
    remove: async (key) => {
      data.delete(key)
    },
  }
}

describe("workflow session allowlist", () => {
  test("records a session once", async () => {
    const store = memoryStore()
    await recordSession(store, { sessionID: "ses_a", runAt: 1, runKey: "run1" })
    await recordSession(store, { sessionID: "ses_a", runAt: 2, runKey: "run1" })
    const list = (await store.get("sessions/index")) as Array<{ sessionID: string }>
    expect(list).toHaveLength(1)
    expect(list[0]!.sessionID).toBe("ses_a")
  })

  test("removes old sessions outside the kept runs, never the caller", async () => {
    const store = memoryStore()
    const now = Date.now()
    const removed: string[] = []
    await recordSession(store, { sessionID: "ses_old", runAt: now - 10 * DAY, runKey: "run-old" })
    await recordSession(store, { sessionID: "ses_recent", runAt: now - 1 * HOUR, runKey: "run-recent" })
    await recordSession(store, { sessionID: "ses_caller", runAt: now - 30 * DAY, runKey: "run-caller" })

    const result = await pruneSessions(store, async (input) => void removed.push(input.sessionID), {
      maxAgeMs: 3 * DAY,
      keepRuns: 0,
      currentSessionID: "ses_caller",
    })

    expect(removed).toEqual(["ses_old"])
    expect(result.pruned).toBe(1)
    const kept = (await store.get("sessions/index")) as Array<{ sessionID: string }>
    expect(kept.map((entry) => entry.sessionID).sort()).toEqual(["ses_caller", "ses_recent"])
  })

  test("keeps the newest run regardless of age", async () => {
    const store = memoryStore()
    const now = Date.now()
    await recordSession(store, { sessionID: "ses_newest", runAt: now - 10 * DAY, runKey: "run1" })
    await recordSession(store, { sessionID: "ses_older", runAt: now - 20 * DAY, runKey: "run0" })
    const removed: string[] = []
    await pruneSessions(store, async (input) => void removed.push(input.sessionID), {
      maxAgeMs: 3 * DAY,
      keepRuns: 1,
    })
    expect(removed).toEqual(["ses_older"])
  })

  test("drops invalid entries without deleting them", async () => {
    const store = memoryStore()
    await store.set("sessions/index", [
      { sessionID: "not-a-session", runAt: Date.now() - 10 * DAY, runKey: "x" },
      { sessionID: "ses_ok", runAt: Date.now() - 10 * DAY, runKey: "y" },
    ])
    const removed: string[] = []
    await pruneSessions(store, async (input) => void removed.push(input.sessionID), {
      maxAgeMs: 3 * DAY,
      keepRuns: 0,
    })
    expect(removed).toEqual(["ses_ok"])
  })

  test("keeps an entry when remove fails so the next plan retries", async () => {
    const store = memoryStore()
    await recordSession(store, { sessionID: "ses_busy", runAt: Date.now() - 10 * DAY, runKey: "r" })
    const result = await pruneSessions(
      store,
      async () => {
        throw new Error("busy")
      },
      { maxAgeMs: 3 * DAY, keepRuns: 0 },
    )
    expect(result.pruned).toBe(0)
    const kept = (await store.get("sessions/index")) as Array<{ sessionID: string }>
    expect(kept.map((entry) => entry.sessionID)).toEqual(["ses_busy"])
  })
})
