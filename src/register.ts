import { randomUUID } from "node:crypto"
import { normalizeModel, parseRoles, type RunConfig } from "./ask"
import { normalizeStages, renderChart, renderMermaid, renderStatus, type StageSpec, type StageState } from "./diagram"
import { createHost, type Host } from "./host"
import { clearJournal, journalKey, loadJournal, saveJournal } from "./journal"
import { pruneSessions, recordSession } from "./sessions"
import { formatRun } from "./report"
import type { RunSnapshot } from "./rpc"
import { runWorkflow } from "./runner"

const PLAN_TTL_MS = 30 * 60_000

type RunningRun = { controller: AbortController; name: string }
// A plugin hot-reload re-evaluates this module; keeping the map on globalThis
// lets the new instance still stop a run started by the old one.
const RUNNING_KEY = Symbol.for("opencode-workflow.running")
const runningRuns: Map<string, RunningRun> =
  ((globalThis as any)[RUNNING_KEY] as Map<string, RunningRun> | undefined) ??
  new Map<string, RunningRun>()
;(globalThis as any)[RUNNING_KEY] = runningRuns

const PLAN_DESCRIPTION = `Create a workflow and show it to the user before anything runs.

Call it before you ask anything: it validates the plan and, without the user's model and concurrency,
returns the plan overview (a box-and-arrow chart plus one line per stage). Show that overview to the
user in a normal message — it scrolls — and keep it out of the question dialog.

Pass the whole plan up front: plan is an array of
{ id, summary?, agent?, role?, model?, actor?, deliverable?, stop?, budgetMs?, deps? }
(deps list the stage ids a stage waits for). summary is one line in the user's language saying what
that stage does and produces: the panel and the overview show it, so write it for every stage. actor
is optional and only when stages should share one session (for example a reviewer that reads its own
previous stage): stages naming the same actor run one at a time in one session and must use the same
agent and model; role still selects the model. Omit actor for a fresh session per stage.
deliverable is the concrete output of that step and stop is when it may stop; both are appended to
the step's prompt. budgetMs is an optional per-step time budget in milliseconds: when it runs out the
step is marked incomplete (not passed), its session is kept, and stages that depend on it do not
start. Only the plan sets the budget; a script cannot extend it. Omit budgetMs to keep the configured
agent timeout.

Then ask exactly once with the question tool, in the user's language, a SHORT question that only asks
for: (1) the default subagent model, (2) the max concurrency 1-16, (3) optional "role=provider/model"
pairs; options: start / adjust / cancel. Keep the chart, the stage list and the plan out of the
question — the overview is separate so the dialog fits one screen.

Model IDs are exactly provider/model with one slash, copied from the enabled models list
(vzenith/deepseek-flash); never add the provider twice (vzenith/vzenith/deepseek-flash).

After the answer, call this tool again with model, concurrency and roles, then run the returned token
with workflow({ token, script, confirmed: true }) when they said start.`

const RUN_DESCRIPTION = `Run a confirmed workflow plan with a JavaScript script.

The script body is an async function. The plan is already declared by workflow_plan; do not declare it again.
- await stage(id, prompt, { model?, role?, agent?, actor? }) -> {sessionID, boundary, text, tokens, cost}
  (actor is normally declared in the plan; stages sharing it reuse one session and run serially.
  Call each planned stage once per run: a duplicate while running or after it finished is rejected.)
- await parallel(items, fn, { concurrency }) -> results in input order
- await pipeline(items, fn) -> results in input order, one at a time
- await run(command, { cwd?, timeoutMs?, allowFailure? }) -> { code, stdout, stderr }
- await agent(prompt, { model?, role? }) for calls that are not stages
- report(value) or \`return value\` -> the workflow result returned to you
- log(...), sleep(ms), console.log

Model resolution: { model } > { role } > the user's answer. Never call these tools from inside a
stage or agent prompt: no nested workflows.`

interface PlanInput {
  name?: string
  plan: StageSpec[]
  ask?: boolean
  model?: string
  concurrency?: number
  roles?: string
}

interface RunInput {
  token: string
  script: string
  confirmed?: boolean
  resume?: boolean
}

interface PendingPlan {
  token: string
  sessionID: string
  name: string
  stages: StageSpec[]
  settings: RunConfig
  created: number
}

export async function register(ctx: any) {
  const options = (ctx.options ?? {}) as Record<string, unknown>
  const defaultAgent = typeof options.agent === "string" ? options.agent : "build"
  const ask = options.ask !== false
  const progressMode =
    options.progressMessages === "all" ? "all" : options.progressMessages === false ? "off" : "milestones"
  // Completed stage sessions are kept so the panel can open them; the session
  // index prunes them later (3 days / last 5 runs) instead of deleting at once.
  const keepSessions = options.keepSessions !== false
  const shellTimeoutMs = numberOption(options.shellTimeoutMs, 120_000)
  const runTimeoutMs = numberOption(options.runTimeoutMs, 30 * 60_000)
  const agentTimeoutMs = numberOption(options.agentTimeoutMs, 10 * 60_000)
  const maxAgents = numberOption(options.maxAgents, 32)
  const maxCommands = numberOption(options.maxCommands, 200)
  const configuredRoles = isRoles(options.roles) ? options.roles : {}
  const pendingPlans = new Map<string, PendingPlan>()
  // One cancellable run per session. The AbortSignal reaches the runner (worker
  // terminated) and the host (in-flight subagent sessions interrupted, shells killed).
  const running = runningRuns
  const stopRun = (sessionID: string): boolean => {
    const entry = running.get(sessionID)
    if (!entry) return false
    entry.controller.abort()
    return true
  }

  // Live run snapshots for the TUI panel. Guarded: an older server without
  // plugin RPC must not fail the whole plugin.
  const snapshots = new Map<string, RunSnapshot>()
  let emitProgress: ((snapshot: RunSnapshot) => void) | undefined
  try {
    // dynamic so the tool part stays loadable in tests and older runtimes
    const { WorkflowRpc } = await import("./rpc")
    const registration = await ctx.rpc.register(WorkflowRpc, {
      state: async (input: { sessionID: string }) => ({
        run: snapshots.get(input.sessionID) ? JSON.stringify(snapshots.get(input.sessionID)) : "",
      }),
      stop: async (input: { sessionID: string }) => ({ stopped: stopRun(input.sessionID) }),
    })
    emitProgress = (snapshot: RunSnapshot) => {
      // Re-insert so an active session's snapshot is the newest, then drop the
      // oldest sessions: the panel only needs the runs someone can look at.
      snapshots.delete(snapshot.sessionID)
      snapshots.set(snapshot.sessionID, snapshot)
      while (snapshots.size > 50) snapshots.delete(snapshots.keys().next().value as string)
      try {
        const emitted = registration.events.emit("progress", {
          sessionID: snapshot.sessionID,
          run: JSON.stringify(snapshot),
        }) as unknown
        if (emitted && typeof (emitted as Promise<unknown>).catch === "function") {
          void (emitted as Promise<unknown>).catch(() => {})
        }
      } catch {
        // no listeners or an older runtime: the tool still works
      }
    }
  } catch {
    // no RPC in this runtime: the tool and progress messages still work
  }

  const post = (sessionID: string, text: string) => {
    if (progressMode === "off") return
    // A runtime without session.synthetic must not lose a created plan or a
    // finished run's result.
    try {
      void ctx.session.synthetic({ sessionID, text }).catch(() => {})
    } catch {
      // progress messages are optional
    }
  }

  const toSnapshot = (
    plan: Pick<PendingPlan, "name" | "settings">,
    sessionID: string,
    status: RunSnapshot["status"],
    stages: StageState[],
    startedAt: number,
    agents: number,
  ): RunSnapshot => ({
    sessionID,
    name: plan.name,
    status,
    ...(status === "running" || status === "planned" ? {} : { finishedAt: Date.now() }),
    model: plan.settings.model,
    concurrency: plan.settings.concurrency,
    startedAt,
    agents,
    stages: stages.map((stage) => ({
      id: stage.id,
      summary: stage.summary,
      agent: stage.agent,
      role: stage.role,
      model: stage.model,
      actor: stage.actor,
      deps: stage.deps,
      status: stage.status,
      cached: stage.cached,
      sessionID: stage.sessionID,
      durationMs: stage.durationMs,
      tokens: stage.tokens,
      error: stage.error,
    })),
  })

  const diagram = (name: string, stages: StageState[], settings: RunConfig, state: string) =>
    [
      `workflow ${name} — ${state} · model ${settings.model ?? "(agent default)"} · concurrency ${settings.concurrency}`,
      "",
      renderChart(stages),
      "",
      "```mermaid",
      renderMermaid(stages),
      "```",
    ].join("\n")

  /** The plan the user reads before approving: chart plus one line per stage. It is
   * intentionally separate from the question dialog, which stays one screen tall. */
  const overview = (name: string, stages: StageState[]) =>
    [
      `workflow ${name}`,
      "",
      renderChart(stages),
      "",
      ...stages.map((stage) => {
        const after = stage.deps?.length ? ` (after ${stage.deps.join(", ")})` : ""
        const actor = stage.actor ? ` (actor @${stage.actor})` : ""
        const budget = stage.budgetMs ? ` (budget ${Math.max(1, Math.round(stage.budgetMs / 1000))}s)` : ""
        const deliverable = stage.deliverable ? `\n    deliverable: ${stage.deliverable}` : ""
        const stop = stage.stop ? `\n    stop: ${stage.stop}` : ""
        return `- ${stage.id}${stage.summary ? ` — ${stage.summary}` : ""}${after}${actor}${budget}${deliverable}${stop}`
      }),
    ].join("\n")

  await ctx.tool.transform((editor) => {
    editor.add({
      name: "workflow_plan",
      description: PLAN_DESCRIPTION,
      options: { codemode: true },
      input: {
        type: "object",
        properties: {
          name: { type: "string", description: "Short label for this workflow." },
          plan: {
            type: "array",
            description:
              "Every stage up front: { id, summary?, agent?, role?, model?, actor?, deliverable?, stop?, budgetMs?, deps? }.",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                summary: { type: "string", description: "One line in the user's language: what this stage does and produces." },
                agent: { type: "string" },
                role: { type: "string" },
                model: { type: "string" },
                actor: {
                  type: "string",
                  description:
                    "Optional. Stages naming the same actor reuse one session, serially, and must keep the same agent/model; omit for a fresh session.",
                },
                deliverable: {
                  type: "string",
                  description: "One line: the concrete output this step must produce. Appended to its prompt.",
                },
                stop: {
                  type: "string",
                  description: "One line: when this step may stop. Appended to its prompt.",
                },
                budgetMs: {
                  type: "integer",
                  description:
                    "Optional per-step time budget in milliseconds. Overrun marks the step incomplete (not passed) and keeps its session; dependent stages do not start.",
                },
                deps: { type: "array", items: { type: "string" } },
              },
              required: ["id"],
              additionalProperties: false,
            },
          },
          ask: { type: "boolean", description: "false uses the configured defaults without requiring model/concurrency." },
          model: { type: "string", description: "The user's chosen default subagent model (provider/model)." },
          concurrency: { type: "integer", description: "The user's chosen max concurrent subagents (1-16)." },
          roles: { type: "string", description: 'The user\'s per-role models: "review=provider/model".' },
        },
        required: ["plan"],
        additionalProperties: false,
      },
      execute: async (input: PlanInput, context: any) => {
        const name = input.name?.trim() || "workflow"
        const roles = { ...configuredRoles, ...parseRoles(input.roles ?? "") }

        const settings: RunConfig = {
          model: modelOption(input.model ?? options.model),
          concurrency: clampConcurrency(numberOption(input.concurrency ?? options.concurrency, 4)),
          roles,
        }
        // A role only names a per-role model. When the user gave no roles they
        // asked for one default model everywhere, so a declared role is dropped
        // instead of failing the plan; a typo among configured roles still errors.
        const hasRoles = Object.keys(roles).length > 0
        const specs = normalizeStages(input.plan).map((spec) => {
          if (!spec.role || Object.hasOwn(roles, spec.role)) return spec
          if (hasRoles) {
            throw new Error(
              `stage "${spec.id}" uses role "${spec.role}" which is not one of: ${Object.keys(roles).join(", ")}`,
            )
          }
          const { role: _dropped, ...rest } = spec
          return rest
        })
        const stages: StageState[] = specs.map((spec) => ({ ...spec, status: "pending" }))

        if (input.ask !== false && ask && (!input.model || !input.concurrency)) {
          // The overview stays in the tool result (shown as a normal message, which
          // scrolls); the question only asks for the settings so it fits one screen.
          throw new Error(
            `workflow "${name}" needs the user's choice first.\n\n` +
              "Overview — show this to the user in a normal assistant message, then keep it OUT of " +
              "the question dialog:\n\n" +
              `${overview(name, stages)}\n\n` +
              "Then ask ONCE with the question tool, in the user's language, a SHORT question that " +
              "only asks for: (1) the default model for subagents, (2) max concurrent subagents " +
              '1-16, (3) optional per-role models as "role=provider/model" pairs; options: start / ' +
              "adjust / cancel. Model IDs are exactly provider/model with one slash, copied from the " +
              "enabled models list (vzenith/deepseek-flash, never vzenith/vzenith/deepseek-flash). " +
              "Then call workflow_plan again with model, concurrency and roles, and run it with " +
              "confirmed: true if they said start.",
          )
        }

        // Lazy retention: only workflow-tracked sessions, older than 3 days and
        // outside the last 5 runs, are removed. Cleanup never blocks the plan.
        try {
          await pruneSessions(ctx.storage, (input) => ctx.session.remove(input), {
            maxAgeMs: 3 * 24 * 60 * 60 * 1000,
            keepRuns: 5,
            currentSessionID: context.sessionID,
          })
        } catch {
          // a cleanup failure must not prevent creating a plan
        }

        const token = randomUUID()
        pendingPlans.set(token, {
          token,
          sessionID: context.sessionID,
          name,
          stages: specs,
          settings,
          created: Date.now(),
        })
        if (pendingPlans.size > 50) {
          const oldest = [...pendingPlans.values()].sort((left, right) => left.created - right.created)[0]
          pendingPlans.delete(oldest.token)
        }

        // The plan is visible before anything runs: the panel opens with the
        // whole flow and the session gets the diagram.
        emitProgress?.(toSnapshot({ name, settings }, context.sessionID, "planned", stages, Date.now(), 0))
        post(context.sessionID, diagram(name, stages, settings, "planned, waiting for the user"))

        return {
          content:
            diagram(name, stages, settings, "created") +
            `\n\ntoken: ${token}` +
            "\n\nThe overview above is separate from the question. If the user still needs to choose, " +
            "ask once with the question tool a SHORT question for the model, concurrency and whether " +
            "to start; keep the chart and stage list out of it. If they already approved this exact " +
            "plan, run it with workflow({ token, script, confirmed: true }).",
        }
      },
    })

    editor.add({
      name: "workflow",
      description: RUN_DESCRIPTION,
      options: { codemode: true },
      input: {
        type: "object",
        properties: {
          token: { type: "string", description: "Token returned by workflow_plan for the confirmed plan." },
          script: { type: "string", description: "Async function body. Use stage(), parallel(), pipeline(), run(), report()." },
          confirmed: { type: "boolean", description: "true once the user agreed to the plan." },
          resume: { type: "boolean", description: "Resume stages finished in an earlier attempt of this plan and script. Default true." },
        },
        required: ["token", "script"],
        additionalProperties: false,
      },
      execute: async (input: RunInput, context: any) => {
        const plan = pendingPlans.get(input.token)
        if (!plan) throw new Error("unknown plan token: call workflow_plan first and use the token it returns")
        if (plan.sessionID !== context.sessionID) throw new Error("this plan was created in another session")
        if (Date.now() - plan.created > PLAN_TTL_MS) {
          pendingPlans.delete(input.token)
          throw new Error("this plan expired: call workflow_plan again")
        }
        if (input.confirmed !== true && ask) {
          throw new Error(
            "the user has not confirmed this plan. Show the overview from workflow_plan in their " +
              "language in a normal message (goal, what each stage produces, what runs in parallel, " +
              "the deliverable), then ask a SHORT question (question tool) with only start / adjust / " +
              "cancel; keep the overview out of the question. Then call workflow with confirmed: true.",
          )
        }
        if (running.has(context.sessionID)) {
          throw new Error("a workflow is already running in this session; stop it first")
        }
        pendingPlans.delete(input.token)

        const { name, settings } = plan
        // The tool call's own abort (Esc / Ctrl+C) and /workflow-stop both land here.
        const controller = new AbortController()
        const forwardAbort = () => controller.abort()
        if (context.signal?.aborted) controller.abort()
        else context.signal?.addEventListener("abort", forwardAbort, { once: true })
        // Claim the session before the first await: two concurrent calls would
        // otherwise both pass the guard, and the second set/delete would leave
        // the first run unstoppable.
        running.set(context.sessionID, { controller, name })
        let disposeHost: Host | undefined
        try {
          const runKey = journalKey({
            name,
            plan: plan.stages,
            script: input.script,
            model: settings.model,
            concurrency: settings.concurrency,
            roles: settings.roles,
          })
          const entry = input.resume === false ? undefined : await loadJournal(ctx.storage, runKey)
          const results: Record<string, unknown> = { ...(entry?.results ?? {}) }
          const resumed = Object.keys(results).length
          // Writes are serialized so a late stage save cannot resurrect an entry
          // after the final clear.
          let writes: Promise<unknown> = Promise.resolve()
          const persist = (status: "running" | "done" | "failed") => {
            writes = writes.then(() =>
              saveJournal(ctx.storage, {
                key: runKey,
                created: entry?.created ?? Date.now(),
                name,
                script: input.script,
                status,
                results: results as any,
              }),
            )
            return writes
          }

          // Session ids live in the main thread (the worker only sends plain
          // stage state), so the snapshot overlays them by stage id.
          const sessionByStage = new Map<string, string>()
          let reemit: (() => void) | undefined
          const host = createHost(ctx as any, {
            sessionID: context.sessionID,
            defaultAgent,
            defaultModel: settings.model,
            roles: settings.roles,
            keepSessions,
            shellTimeoutMs,
            maxAgents,
            maxCommands,
            agentTimeoutMs,
            onSession: (sessionID, stageID) => {
              if (stageID) sessionByStage.set(stageID, sessionID)
              void recordSession(ctx.storage, { sessionID, runAt: Date.now(), runKey })
              reemit?.()
            },
            signal: controller.signal,
          })
          disposeHost = host

          let stages: StageState[] = plan.stages.map((spec) => ({ ...spec, status: "pending" as const }))
          const startedAt = Date.now()
          const snapshot = (status: RunSnapshot["status"]) =>
            toSnapshot(
              { name, settings },
              context.sessionID,
              status,
              stages.map((stage) => ({ ...stage, sessionID: stage.sessionID ?? sessionByStage.get(stage.id) })),
              startedAt,
              host.stats.agents,
            )
          reemit = () => emitProgress?.(snapshot("running"))
          const describe = () => {
            const done = stages.filter((stage) => stage.status === "done").length
            return `workflow ${name}: ${done}/${stages.length} stages done, ${host.stats.agents} agent(s)`
          }

          emitProgress?.(snapshot("running"))
          let result
          try {
            result = await runWorkflow({
              script: input.script,
              filename: `${name}.workflow.js`,
              concurrency: settings.concurrency,
              roles: Object.keys(settings.roles),
              plan: plan.stages,
              cached: results as any,
              onStageResult: (id, stageResult) => {
                results[id] = stageResult
                void persist("running")
              },
              timeoutMs: runTimeoutMs,
              signal: controller.signal,
              host,
              onLog: (line) => void context.progress?.({ status: line.slice(0, 200) }),
              onEvent: (_type, next) => {
                stages = next
                emitProgress?.(snapshot("running"))
                if (progressMode === "all") post(context.sessionID, renderStatus(stages))
                void context.progress?.({ status: describe() })
              },
            })
          } catch (error) {
            const stopped = controller.signal.aborted
            controller.abort()
            emitProgress?.(snapshot(stopped ? "stopped" : "failed"))
            await persist("failed")
            if (stopped) {
              throw new Error(`${name} stopped by the user. Do not restart unless the user asks.`)
            }
            // A budget overrun is an incomplete run, not a failure to retry; the
            // journal stays so completed independent stages keep their results.
            if (stages.some((stage) => stage.status === "incomplete")) {
              throw new Error(incompleteMessage(name, stages))
            }
            const message = error instanceof Error ? error.message : String(error)
            throw new Error(
              `${name} failed after ${host.stats.agents} agent(s), ${host.stats.commands} command(s): ${message}`,
            )
          }

          // A script may catch the incomplete error and report success; the run
          // still must not pass. Keep the journal so completed stages are cached.
          if (stages.some((stage) => stage.status === "incomplete")) {
            emitProgress?.(snapshot("failed"))
            await persist("failed")
            throw new Error(incompleteMessage(name, stages))
          }

          emitProgress?.(snapshot("done"))
          // A finished run must not be resumed later with stale stage results.
          await writes
          await clearJournal(ctx.storage, runKey)
          post(context.sessionID, renderStatus(stages))

          return {
            content: formatRun({
              name,
              durationMs: result.durationMs,
              model: settings.model,
              concurrency: settings.concurrency,
              agents: host.stats.agents,
              commands: host.stats.commands,
              stages,
              logs: result.logs,
              report: result.report,
              resumed,
            }),
          }
        } finally {
          try {
            await disposeHost?.dispose()
          } catch {
            // Cleanup is best-effort: a failing dispose must not mask the run's
            // result or leave the session claimed as running.
          }
          running.delete(context.sessionID)
          context.signal?.removeEventListener("abort", forwardAbort)
        }
      },
    })
  })

  await ctx.command.transform((editor) => {
    editor.add({
      name: "workflow",
      description: "Plan and run this request as a scripted multi-agent workflow",
      execute: async ({ sessionID, prompt, delivery }) => {
        await ctx.session.prompt({
          ...prompt,
          sessionID,
          delivery,
          text: [
            "Handle this request as a workflow, in the user's language throughout:",
            "1. Call workflow_plan with the full plan (name, every stage with its summary and deps) and",
            "no model or concurrency yet. It fails on purpose with the plan overview (flow chart + one",
            "line per stage): show that overview to the user in a normal message, then treat the",
            "failure as your next message, not as an error to retry.",
            "2. Ask exactly once with the question tool a SHORT question that only asks for: the default",
            "subagent model (provider/model, one slash, from the enabled models list), the max",
            "concurrency (1-16), optional role=provider/model pairs; options: start / adjust / cancel.",
            "Keep the chart and stage list OUT of the question so the dialog fits one screen.",
            "3. Call workflow_plan again with model, concurrency and roles, then workflow with the token",
            "and confirmed: true once the user said start. The script runs the declared stages with",
            "stage(), parallel(), pipeline() and run(), and reports what was verified and what was not.",
            "Never call these tools from inside a workflow stage.",
            "",
            "Request:",
            prompt.text,
          ].join("\n"),
        })
      },
    })

    editor.add({
      name: "workflow-stop",
      description: "Stop the workflow running in this session",
      execute: async ({ sessionID }) => {
        if (!stopRun(sessionID)) throw new Error("没有运行中的工作流")
        post(sessionID, "已停止运行中的工作流")
      },
    })
  })
}

/** The tool error for a run with a stage that ran out of budget. */
function incompleteMessage(name: string, stages: StageState[]): string {
  const detail = stages
    .filter((stage) => stage.status === "incomplete")
    .map((stage) => {
      const budget = stage.budgetMs ? ` (${Math.max(1, Math.round(stage.budgetMs / 1000))}s budget)` : ""
      return `stage "${stage.id}"${budget}`
    })
    .join(", ")
  return (
    `${name} incomplete: ${detail} ran out of time budget. This is not a pass; the stage ` +
    `session was kept and stages that depend on it were not started.\n\n${renderStatus(stages)}`
  )
}

function numberOption(value: unknown, fallback: number): number {
  const parsed = optionalNumber(value)
  return parsed ?? fallback
}

/** The schema says 1-16 and the ask prompt promises it; numberOption only
 * rejects non-positive numbers, so cap here rather than trust the caller. */
function clampConcurrency(value: number): number {
  return Math.min(16, Math.max(1, Math.floor(value)))
}

function optionalNumber(value: unknown): number | undefined {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function modelOption(value: unknown): string | undefined {
  const text = stringOption(value)
  return text ? normalizeModel(text) : undefined
}

function stringOption(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function isRoles(value: unknown): value is Record<string, string> {
  return typeof value === "object" && value !== null && Object.values(value).every((entry) => typeof entry === "string")
}
