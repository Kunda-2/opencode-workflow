/** Allowlist of sessions created by workflows. Cleanup only ever touches ids in
 * this index, so user sessions and sessions from other plugins are never
 * removed. A lost or corrupt index means nothing is deleted (leak, not damage). */
export interface WorkflowSession {
  sessionID: string
  runAt: number
  runKey: string
  stageID?: string
}

export interface SessionStore {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
}

const KEY = "sessions/index"

/** Serialize read-modify-write so concurrent stages cannot clobber the index. */
let chain: Promise<unknown> = Promise.resolve()

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const next = chain.then(task, task)
  chain = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

function valid(entry: unknown): entry is WorkflowSession {
  if (!entry || typeof entry !== "object") return false
  const candidate = entry as Record<string, unknown>
  return (
    typeof candidate.sessionID === "string" &&
    candidate.sessionID.startsWith("ses_") &&
    typeof candidate.runKey === "string" &&
    typeof candidate.runAt === "number" &&
    Number.isFinite(candidate.runAt)
  )
}

async function read(store: SessionStore): Promise<WorkflowSession[]> {
  const raw = await store.get(KEY).catch(() => undefined)
  return Array.isArray(raw) ? raw.filter(valid) : []
}

async function write(store: SessionStore, list: WorkflowSession[]): Promise<void> {
  await store.set(KEY, list).catch(() => {})
}

/** Record a workflow-created session. Fire-and-forget: a lost write only leaves
 * a session unpruned (a leak), never deletes the wrong one. */
export function recordSession(store: SessionStore, entry: WorkflowSession): Promise<void> {
  return enqueue(async () => {
    const list = await read(store)
    if (!list.some((item) => item.sessionID === entry.sessionID)) {
      list.push(entry)
      await write(store, list)
    }
  }).then(
    () => undefined,
    () => undefined,
  )
}

export interface PruneOptions {
  /** Remove sessions older than this unless they belong to a kept run. */
  maxAgeMs: number
  /** Always keep the newest N runs, regardless of age. */
  keepRuns: number
  /** Never remove the caller's session. */
  currentSessionID?: string
}

/** Delete only allowlisted workflow sessions. Invalid index entries are dropped
 * from the index without being deleted; a failed remove keeps its entry so the
 * next plan retries it. Returns what was removed and what remains. */
export function pruneSessions(
  store: SessionStore,
  remove: (input: { sessionID: string }) => Promise<unknown>,
  options: PruneOptions,
): Promise<{ pruned: number; kept: number }> {
  return enqueue(async () => {
    const list = await read(store)
    const byRun = new Map<string, number>()
    for (const entry of list) {
      byRun.set(entry.runKey, Math.max(byRun.get(entry.runKey) ?? 0, entry.runAt))
    }
    const keepRuns = new Set(
      [...byRun.entries()]
        .sort((left, right) => right[1] - left[1])
        .slice(0, Math.max(0, options.keepRuns))
        .map(([key]) => key),
    )
    const cutoff = Date.now() - options.maxAgeMs
    const kept: WorkflowSession[] = []
    let pruned = 0
    for (const entry of list) {
      if (
        keepRuns.has(entry.runKey) ||
        entry.runAt >= cutoff ||
        entry.sessionID === options.currentSessionID
      ) {
        kept.push(entry)
        continue
      }
      try {
        await remove({ sessionID: entry.sessionID })
        pruned += 1
      } catch {
        kept.push(entry)
      }
    }
    await write(store, kept)
    return { pruned, kept: kept.length }
  })
}
