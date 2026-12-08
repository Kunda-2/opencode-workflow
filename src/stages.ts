import { normalizeStages, type StageSpec, type StageState } from "./diagram"
import type { AgentOptions, AgentResult } from "./sandbox"

export interface StageRuntime {
  readonly stages: StageState[]
  /** Kept only to give scripts that still call plan() a clear error. */
  plan(specs: StageSpec[]): void
  stage(id: string, prompt: string, options?: AgentOptions): Promise<AgentResult>
  /** Resolves when no stage call is still in flight, including calls the script
   * started but never awaited. The worker drains this before it reports a result. */
  drain(): Promise<void>
}

/** Stage bookkeeping for one workflow: declared plan, dependency checks,
 * status transitions, and the events the caller renders. */
export interface StageOptions {
  /** The plan the user confirmed in workflow_plan. */
  initialPlan?: StageSpec[]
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
  const { knownRoles = [], cached = {}, onResult, initialPlan = [] } = options
  const specs = normalizeStages(initialPlan)
  for (const spec of specs) {
    if (spec.role && !knownRoles.includes(spec.role)) {
      throw new Error(`stage "${spec.id}" uses role "${spec.role}" which the user did not define`)
    }
  }
  let stages: StageState[] = specs.map((spec) => ({ ...spec, status: "pending" }))
  emit("plan", stages)

  const plan = (_specs: StageSpec[]) => {
    throw new Error("the plan comes from workflow_plan: remove plan() from the script and call stage(id, prompt)")
  }

  // Track every call until its status update and journal callback have run, so
  // work a script started but did not await still has time to finish.
  let active = 0
  const drainWaiters: Array<() => void> = []
  const begin = () => {
    active += 1
  }
  const end = () => {
    active -= 1
    if (active === 0) for (const resolve of drainWaiters.splice(0)) resolve()
  }
  const drain = () =>
    active === 0
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          drainWaiters.push(resolve)
        })

  const stage = async (id: string, prompt: string, options: AgentOptions = {}): Promise<AgentResult> => {
    begin()
    try {
      const current = stages.find((candidate) => candidate.id === id)
      if (!current) {
        const declared = stages.map((candidate) => candidate.id).join(", ") || "none"
        throw new Error(`stage("${id}") is not in the plan (declared: ${declared})`)
      }
      // Each planned stage runs once per run. Rejecting running and finished
      // duplicates stops a late duplicate from overwriting an incomplete status
      // (and silently releasing its dependents). A cached result is still read
      // by the first call, which then counts as done.
      if (current.status !== "pending") {
        if (current.status === "incomplete") {
          throw new Error(`stage "${id}" is incomplete after its budget ran out; it cannot be retried in this run`)
        }
        throw new Error(`stage "${id}" is already ${current.status}; each planned stage may be called once per run`)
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
        current.sessionID = previous.sessionID
        current.boundary = previous.boundary
        emit("stage", stages)
        return previous
      }

      const started = Date.now()
      current.status = "running"
      emit("stage", stages)
      try {
        const result = await runAgent(withContract(prompt, current), {
          ...options,
          stageID: id,
          agent: options.agent ?? current.agent,
          model: options.model ?? current.model,
          role: options.role ?? current.role,
          actor: options.actor ?? current.actor,
          // Plan value only: a stage option must not extend the step's budget.
          budgetMs: current.budgetMs,
          title: options.title ?? `workflow: ${id}`,
        })
        current.status = "done"
        current.durationMs = Date.now() - started
        current.tokens = result.tokens
        current.cost = result.cost
        current.sessionID = result.sessionID
        current.boundary = result.boundary
        emit("stage", stages)
        onResult?.(id, result)
        return result
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        // A declared budget overrun is not a failure to retry: the step is simply
        // incomplete, its session stays inspectable, and its result is not cached.
        current.status = message.startsWith("stage budget exceeded") ? "incomplete" : "failed"
        current.durationMs = Date.now() - started
        current.error = message
        emit("stage", stages)
        throw error
      }
    } finally {
      end()
    }
  }

  return {
    get stages() {
      return stages
    },
    plan,
    stage,
    drain,
  }
}

/** Each step's deliverable and stop condition are appended to its own prompt, so
 * the agent sees the contract and a script cannot drop it. */
function withContract(prompt: string, spec: StageSpec): string {
  const hints = [
    spec.deliverable ? `- Deliverable: ${spec.deliverable}` : "",
    spec.stop ? `- Stop when: ${spec.stop}` : "",
    spec.budgetMs
      ? `- Time budget: ${Math.max(1, Math.round(spec.budgetMs / 1000))}s; an overrun is reported as incomplete.`
      : "",
  ].filter(Boolean)
  return hints.length > 0 ? `${prompt}\n\nStage contract:\n${hints.join("\n")}` : prompt
}
