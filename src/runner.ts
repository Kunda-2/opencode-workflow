import { Worker } from "node:worker_threads"
import type { StageState } from "./diagram"
import type { ScriptResult, WorkflowHost } from "./sandbox"

export interface RunnerOptions {
  script: string
  filename?: string
  concurrency: number
  roles: string[]
  plan?: unknown[]
  cached?: Record<string, unknown>
  onStageResult?: (id: string, result: unknown) => void
  timeoutMs: number
  signal?: AbortSignal
  host: Pick<WorkflowHost, "agent" | "run">
  onEvent?: (type: "plan" | "stage", stages: StageState[]) => void
  onLog?: (line: string) => void
}

/** Runs a workflow script in a worker thread. The worker is terminated on
 * timeout or abort, so a runaway script cannot freeze the server. */
export function runWorkflow(options: RunnerOptions): Promise<ScriptResult> {
  const worker = new Worker(new URL("./worker.ts", import.meta.url))

  return new Promise<ScriptResult>((resolve, reject) => {
    let settled = false
    const finish = (error: Error | undefined, result?: ScriptResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener("abort", onAbort)
      void worker.terminate()
      if (error) reject(error)
      else resolve(result as ScriptResult)
    }
    const onAbort = () => finish(new Error("workflow aborted"))
    const timer = setTimeout(
      () => finish(new Error(`workflow timed out after ${Math.round(options.timeoutMs / 1000)}s`)),
      options.timeoutMs,
    )
    options.signal?.addEventListener("abort", onAbort, { once: true })
    // A signal that was already aborted before the worker started must not run it.
    if (options.signal?.aborted) {
      onAbort()
      return
    }

    const reply = (id: number, ok: boolean, value?: unknown, error?: string) =>
      worker.postMessage({ type: "reply", id, ok, value, error })

    worker.on("message", async (message: any) => {
      if (message?.type === "call") {
        try {
          const method = message.method as "agent" | "run"
          const fn = options.host[method]
          if (typeof fn !== "function") throw new Error(`unknown host method "${message.method}"`)
          const value = await (fn as (...args: unknown[]) => Promise<unknown>)(...message.args)
          reply(message.id, true, value)
        } catch (error) {
          reply(message.id, false, undefined, error instanceof Error ? error.message : String(error))
        }
        return
      }

      if (message?.type === "event") {
        options.onEvent?.(message.event as "plan" | "stage", message.stages as StageState[])
        return
      }
      if (message?.type === "stage-result") {
        options.onStageResult?.(String(message.id), message.result)
        return
      }
      if (message?.type === "log") {
        options.onLog?.(String(message.line))
        return
      }
      if (message?.type === "done") {
        finish(undefined, message.result as ScriptResult)
        return
      }
      if (message?.type === "error") {
        finish(new Error(String(message.message)))
      }
    })

    worker.on("error", (error) => finish(error))
    worker.on("exit", (code) => finish(new Error(`workflow worker exited (${code}) without a result`)))

    worker.postMessage({
      type: "run",
      script: options.script,
      filename: options.filename,
      concurrency: options.concurrency,
      roles: options.roles,
      plan: options.plan ?? [],
      cached: options.cached ?? {},
    })
  })
}
