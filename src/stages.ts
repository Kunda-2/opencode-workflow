import { normalizeStages, type StageSpec, type StageState } from "./diagram"
import type { AgentOptions, AgentResult } from "./sandbox"

export interface StageRuntime {
  readonly stages: StageState[]
  plan(specs: StageSpec[]): void
  stage(id: string, prompt: string, options?: AgentOptions): Promise<AgentResult>
}

/** Stage bookkeeping for one workflow: declared plan, dependency checks,
 * status transitions, and the events the caller renders. */
export interface StageOptions {
  knownRoles?: string[]
  /** Results from a previous attempt of the same run, keyed by stage id. */
  cached?: Record<string, AgentResult>
  onResult?: (id: string, result: AgentResult) => void
}

export function createStages(
  runAgent: (prompt: string, options: AgentOptions) => Promise<AgentResult>,
  emit: (type: "plan" | "stage", stages: StageState[]) => void,
  options: StageOptions = {},
): StageRuntime {
  const { knownRoles = [], cached = {}, onResult } = options
  let stages: StageState[] = []

  const plan = (specs: StageSpec[]) => {
    if (stages.length > 0) throw new Error("plan() can only be declared once per workflow")
    for (const spec of normalizeStages(specs)) {
      if (spec.role && !knownRoles.includes(spec.role)) {
        throw new Error(`unknown role "${spec.role}" (${knownRoles.join(", ") || "none configured"})`)
      }
    }
    stages = normalizeStages(specs).map((spec) => ({ ...spec, status: "pending" }))
    emit("plan", stages)
  }

  const stage = async (id: string, prompt: string, options: AgentOptions = {}): Promise<AgentResult> => {
    const current = stages.find((candidate) => candidate.id === id)
    if (!current) {
      const declared = stages.map((candidate) => candidate.id).join(", ") || "none"
      throw new Error(`stage("${id}") is not in the plan (declared: ${declared})`)
    }
    const blocked = (current.deps ?? []).filter(
      (dep) => stages.find((candidate) => candidate.id === dep)?.status !== "done",
    )
    if (blocked.length > 0) throw new Error(`stage "${id}" started before ${blocked.join(", ")} finished`)

    // The run is identified by its script, so a cached stage means this exact
    // stage already finished in an earlier attempt.
    const previous = cached[id]
    if (previous) {
      current.status = "done"
      current.cached = true
      current.durationMs = 0
      current.tokens = previous.tokens
      current.cost = previous.cost
      emit("stage", stages)
      return previous
    }

    const started = Date.now()
    current.status = "running"
    emit("stage", stages)
    try {
      const result = await runAgent(prompt, {
        ...options,
        agent: options.agent ?? current.agent,
        model: options.model ?? current.model,
        role: options.role ?? current.role,
        title: options.title ?? `workflow: ${id}`,
      })
      current.status = "done"
      current.durationMs = Date.now() - started
      current.tokens = result.tokens
      current.cost = result.cost
      current.sessionID = result.sessionID
      emit("stage", stages)
      onResult?.(id, result)
      return result
    } catch (error) {
      current.status = "failed"
      current.durationMs = Date.now() - started
      current.error = error instanceof Error ? error.message : String(error)
      emit("stage", stages)
      throw error
    }
  }

  return {
    get stages() {
      return stages
    },
    plan,
    stage,
  }
}
