import { parentPort } from "node:worker_threads"
import { runWorkflowScript } from "./sandbox"
import { createStages } from "./stages"

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void }

const pending = new Map<number, Pending>()
let nextID = 1

function call(method: string, args: unknown[]): Promise<any> {
  const id = nextID++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    parentPort?.postMessage({ type: "call", id, method, args })
  })
}

parentPort?.on("message", async (message: any) => {
  if (message?.type === "reply") {
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    if (message.ok) entry.resolve(message.value)
    else entry.reject(new Error(String(message.error)))
    return
  }
  if (message?.type !== "run") return

  let stages: ReturnType<typeof createStages> | undefined
  try {
    stages = createStages(
      (prompt, options) => call("agent", [prompt, options]),
      (event, states) => parentPort?.postMessage({ type: "event", event, stages: states }),
      {
        initialPlan: Array.isArray(message.plan) ? message.plan : [],
        knownRoles: Array.isArray(message.roles) ? message.roles : [],
        cached: (message.cached ?? {}) as Record<string, any>,
        onResult: (id, result) => parentPort?.postMessage({ type: "stage-result", id, result }),
      },
    )

    const result = await runWorkflowScript(message.script, {
      agent: (prompt, options) => call("agent", [prompt, options]),
      run: (command, options) => call("run", [command, options]),
      plan: stages.plan,
      stage: stages.stage,
      log: (line) => parentPort?.postMessage({ type: "log", line }),
    }, { filename: message.filename, concurrency: message.concurrency })
    // A script can start a stage and lose its promise (a fail-fast Promise.all
    // was the common case). Let that work finish and report before the worker
    // exits, so the main thread keeps its result.
    await stages.drain()
    parentPort?.postMessage({ type: "done", result: jsonSafe(result) })
  } catch (error) {
    await stages?.drain()
    parentPort?.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) })
  }
})

function jsonSafe(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return String(value)
  }
}
