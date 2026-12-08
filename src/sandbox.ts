import vm from "node:vm"
import type { StageSpec } from "./diagram"

export interface AgentOptions {
  agent?: string
  model?: string
  role?: string
  /** Stages naming the same actor reuse one session within this run, serially. */
  actor?: string
  title?: string
  keep?: boolean
  /** Internal: stage id, so the host can attribute the created session. It must
   * stay a plain string: options cross a structured-clone boundary. */
  stageID?: string
  /** Internal: the stage plan's budget. Stages always overwrite this from the
   * plan, so a script cannot extend a step's budget. Plain number for the clone. */
  budgetMs?: number
}

export interface AgentResult {
  sessionID: string
  /** First message of this call's turn; older turns in a reused session are skipped. */
  boundary?: string
  agent: string
  text: string
  tokens: { input: number; output: number }
  cost: number
}

export interface RunOptions {
  cwd?: string
  timeoutMs?: number
  allowFailure?: boolean
}

export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

export interface WorkflowHost {
  agent(prompt: string, options?: AgentOptions): Promise<AgentResult>
  run(command: string, options?: RunOptions): Promise<RunResult>
  plan(stages: StageSpec[]): void
  stage(id: string, prompt: string, options?: AgentOptions): Promise<AgentResult>
  log(line: string): void
}

export interface ScriptResult {
  report: unknown
  logs: string[]
  durationMs: number
}

const MAX_LOGS = 200

/** Runs a workflow script. The script body is an async function body; it may
 * `return` a value or call `report(value)`. Isolation is a guardrail, not a
 * security boundary: a hostile script can still reach the host process. */
export async function runWorkflowScript(
  script: string,
  host: WorkflowHost,
  options: { filename?: string; timeoutMs?: number; concurrency?: number } = {},
): Promise<ScriptResult> {
  const started = Date.now()
  const logs: string[] = []
  let reportValue: unknown
  let reported = false

  const record = (...parts: unknown[]) => {
    const line = parts
      .map((part) => (typeof part === "string" ? part : safeStringify(part)))
      .join(" ")
    if (logs.length < MAX_LOGS) logs.push(line)
    host.log(line)
  }

  const sandbox: Record<string, unknown> = {
    agent: host.agent,
    run: host.run,
    plan: host.plan,
    stage: host.stage,
    log: record,
    report: (value: unknown) => {
      reportValue = value
      reported = true
    },
    sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0))),
    parallel: makeParallel(options.concurrency ?? 4),
    pipeline: makePipeline(),
    console: { log: record, info: record, warn: record, error: record, debug: record },
    JSON,
    Math,
    Date,
    Promise,
    Map,
    Set,
    RegExp,
    Error,
    Array,
    Object,
    String,
    Number,
    Boolean,
  }

  const context = vm.createContext(sandbox, { name: "workflow" })
  const source = `(async () => {\n${script}\n})()`
  const returned = await vm.runInContext(source, context, {
    filename: options.filename ?? "workflow.js",
    timeout: options.timeoutMs ?? 30_000,
  })

  const result = await returned
  return {
    report: reported ? reportValue : result,
    logs,
    durationMs: Date.now() - started,
  }
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

const MAX_ITEMS = 4096

/**
 * Ordered fan-out with a concurrency cap. A failure stops new items from
 * starting; already-running calls finish before the error surfaces.
 */
function makeParallel(defaultLimit: number) {
  return async function parallel<T, R>(
    items: Iterable<T>,
    fn: (item: T, index: number) => Promise<R>,
    options: { concurrency?: number } = {},
  ): Promise<R[]> {
    const list = Array.from(items)
    if (list.length > MAX_ITEMS) throw new Error(`parallel(): ${list.length} items exceeds the ${MAX_ITEMS} cap`)
    const limit = Math.max(1, Math.floor(Number(options.concurrency) || defaultLimit))
    const results = new Array<R>(list.length)
    let cursor = 0
    let failed = false

    const worker = async () => {
      while (!failed) {
        const index = cursor++
        if (index >= list.length) return
        try {
          results[index] = await fn(list[index], index)
        } catch (error) {
          failed = true
          throw error
        }
      }
    }

    // Drain: a failure stops new items, but every item already running must
    // settle before the error surfaces, or a caller that catches it could let
    // the worker exit while those calls still have results to report.
    const settled = await Promise.allSettled(Array.from({ length: Math.min(limit, list.length) }, worker))
    const failure = settled.find((entry) => entry.status === "rejected")
    if (failure) throw (failure as PromiseRejectedResult).reason
    return results
  }
}

/** Sequential per-item pipeline: order is preserved and the first failure stops
 * the run, matching the gated style of Claude Code's pipeline(). */
function makePipeline() {
  return async function pipeline<T, R>(items: Iterable<T>, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
    const list = Array.from(items)
    if (list.length > MAX_ITEMS) throw new Error(`pipeline(): ${list.length} items exceeds the ${MAX_ITEMS} cap`)
    const results: R[] = []
    for (let index = 0; index < list.length; index += 1) results.push(await fn(list[index], index))
    return results
  }
}
