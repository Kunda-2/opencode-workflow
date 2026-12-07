import vm from "node:vm"

export interface AgentOptions {
  agent?: string
  model?: string
  title?: string
  keep?: boolean
}

export interface AgentResult {
  sessionID: string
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
  options: { filename?: string; timeoutMs?: number } = {},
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
    log: record,
    report: (value: unknown) => {
      reportValue = value
      reported = true
    },
    sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0))),
    parallel: makeParallel(),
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

/**
 * Ordered fan-out with a concurrency cap. A failure stops new items from
 * starting; already-running calls finish before the error surfaces.
 */
function makeParallel() {
  return async function parallel<T, R>(
    items: Iterable<T>,
    fn: (item: T, index: number) => Promise<R>,
    options: { concurrency?: number } = {},
  ): Promise<R[]> {
    const list = Array.from(items)
    const limit = Math.max(1, Math.floor(Number(options.concurrency) || 4))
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

    await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker))
    return results
  }
}
