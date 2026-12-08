import { createHash } from "node:crypto"
import type { AgentResult } from "./sandbox"

export interface JournalEntry {
  key: string
  created: number
  name: string
  script: string
  status: "running" | "done" | "failed"
  results: Record<string, AgentResult>
}

export interface JournalStore {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
}

const PREFIX = "runs/"
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/** A run is identified by the script, the plan and the settings that shape its
 * prompts, so a rerun resumes the same plan and a changed script or plan starts
 * fresh (a cached stage is reused by id, so a changed stage must not hit it). */
export function journalKey(parts: {
  name: string
  plan: unknown[]
  script: string
  model?: string
  concurrency: number
  roles: Record<string, string>
}): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32)
}

export async function loadJournal(store: JournalStore, key: string): Promise<JournalEntry | undefined> {
  const entry = (await store.get(PREFIX + key).catch(() => undefined)) as JournalEntry | undefined
  if (!entry || entry.key !== key) return undefined
  if (Date.now() - entry.created > MAX_AGE_MS) {
    await store.remove(PREFIX + key).catch(() => {})
    return undefined
  }
  return entry
}

export async function saveJournal(store: JournalStore, entry: JournalEntry): Promise<void> {
  await store.set(PREFIX + entry.key, entry).catch(() => {})
}

export async function clearJournal(store: JournalStore, key: string): Promise<void> {
  await store.remove(PREFIX + key).catch(() => {})
}
