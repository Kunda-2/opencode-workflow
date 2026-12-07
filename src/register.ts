import { parseRoles, type RunConfig } from "./ask"
import { renderFlow, renderMermaid, renderStatus, type StageState } from "./diagram"
import { createHost } from "./host"
import { clearJournal, journalKey, loadJournal, saveJournal } from "./journal"
import { formatRun } from "./report"
import { runWorkflow } from "./runner"
import type { RunSnapshot } from "./rpc"
const DESCRIPTION = `Run a multi-agent workflow defined by a JavaScript script.

Before calling it, ask the user with the question tool for (1) the default model for subagents,
(2) the maximum concurrency (1-16) and (3) optional per-role models; pass the answers as model,
concurrency and roles. Without model and concurrency this tool refuses to run, so the user's choice
is always explicit. Pass ask:false only when the user already decided to use the configured defaults.
It then shows the declared plan as a flow diagram and posts progress into the session as stages run.
Phrase the question in the same language as the user's request.

The script body is an async function. Declare the whole workflow first so it can be shown, then run it:
- plan([{ id, agent?, role?, model?, deps?: [id] }])  declares stages; deps order them
- await stage(id, prompt, { model?, role?, agent? }) -> {sessionID, text, tokens, cost}
- await parallel(items, fn, { concurrency }) -> results in input order
- await run(command, { cwd?, timeoutMs?, allowFailure? }) -> { code, stdout, stderr }
- await agent(prompt, { model?, role? }) for calls that are not stages
- report(value) or \`return value\` -> the workflow result returned to you
- log(...), sleep(ms), console.log

Model resolution: { model } > { role } > the user's answer. Roles are "role=provider/model" pairs
the user sets in the form. Never call this tool from inside a stage or agent prompt: no nested workflows.

Example:
plan([
  { id: "plan", agent: "build" },
  { id: "review:a", role: "review", deps: ["plan"] },
  { id: "review:b", role: "review", deps: ["plan"] },
  { id: "synth", agent: "build", deps: ["review:a", "review:b"] },
])
const planOut = await stage("plan", "List changed files and split them into two review groups. Reply as JSON.")
const groups = JSON.parse(planOut.text.match(/\\[[\\s\\S]*\\]/)[0]).slice(0, 2)
const reviews = await parallel(["review:a", "review:b"], (id, i) => stage(id, "Review " + groups[i].files.join(", ")))
const summary = await stage("synth", "Merge these findings:\\n" + reviews.map((r) => r.text).join("\\n"))
report({ plan: planOut.text, summary: summary.text })`

export async function register(ctx: any) {
    const options = (ctx.options ?? {}) as Record<string, unknown>
    const defaultAgent = typeof options.agent === "string" ? options.agent : "build"
    const ask = options.ask !== false
    const progressMode = options.progressMessages === 'all' ? 'all' : options.progressMessages === false ? 'off' : 'milestones'
    const keepSessions = options.keepSessions === true
    const shellTimeoutMs = numberOption(options.shellTimeoutMs, 120_000)
    const runTimeoutMs = numberOption(options.runTimeoutMs, 30 * 60_000)
    const agentTimeoutMs = numberOption(options.agentTimeoutMs, 10 * 60_000)
    const maxAgents = numberOption(options.maxAgents, 32)
    const maxCommands = numberOption(options.maxCommands, 200)
    const configuredRoles = isRoles(options.roles) ? options.roles : {}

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
      })
      emitProgress = (snapshot: RunSnapshot) => {
        snapshots.set(snapshot.sessionID, snapshot)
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

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "workflow",
        description: DESCRIPTION,
        options: { codemode: true },
        input: {
          type: "object",
          properties: {
            script: { type: "string", description: "Async function body. Use plan(), stage(), parallel(), run(), report()." },
            name: { type: "string", description: "Short label for this run, used in titles and progress." },
            ask: { type: "boolean", description: "false uses the configured defaults without requiring model/concurrency." },
            model: { type: "string", description: "The user's chosen default subagent model (provider/model)." },
            concurrency: { type: "integer", description: "The user's chosen max concurrent subagents (1-16)." },
            resume: {
              type: "boolean",
              description: "Resume stages that finished in an earlier attempt of this exact script. Default true.",
            },
            roles: {
              type: "string",
              description: 'The user\'s per-role models: "review=provider/model, plan=provider/model".',
            },
          },
          required: ["script"],
          additionalProperties: false,
        },
        execute: async (input: WorkflowInput, context: any) => {
          const name = input.name?.trim() || "workflow"
          const roles = { ...configuredRoles, ...parseRoles(input.roles ?? "") }
          const askUser = input.ask !== false && ask
          if (askUser && (!input.model || !input.concurrency)) {
            throw new Error(
              `workflow "${name}" needs the user's choice first. Ask with the question tool: ` +
                "(1) default model for subagents — offer a few enabled provider/model IDs, " +
                "(2) max concurrent subagents 1-16, " +
                '(3) optional per-role models as "role=provider/model" pairs. ' +
                "Ask in the same language as the user's request. " +
                "Then call workflow again with model, concurrency and roles. " +
                "Pass ask:false only if the user already decided to use the defaults.",
            )
          }

          const runKey = journalKey({
            name,
            script: input.script,
            model: input.model ?? stringOption(options.model),
            concurrency: numberOption(input.concurrency ?? options.concurrency, 4),
            roles,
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

          const settings: RunConfig = {
            model: input.model ?? stringOption(options.model),
            concurrency: numberOption(input.concurrency ?? options.concurrency, 4),
            roles,
          }

          const post = (text: string) => {
            if (progressMode === "off") return
            void ctx.session.synthetic({ sessionID: context.sessionID, text }).catch(() => {})
          }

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
            signal: context.signal,
          })

          let stages: StageState[] = []
          const startedAt = Date.now()
          const snapshot = (status: RunSnapshot["status"]): RunSnapshot => ({
            sessionID: context.sessionID,
            name,
            status,
            ...(status === "running" ? {} : { finishedAt: Date.now() }),
            model: settings.model,
            concurrency: settings.concurrency,
            startedAt,
            agents: host.stats.agents,
            stages: stages.map((stage) => ({
              id: stage.id,
              agent: stage.agent,
              role: stage.role,
              model: stage.model,
              status: stage.status,
              cached: stage.cached,
              sessionID: stage.sessionID,
              durationMs: stage.durationMs,
              tokens: stage.tokens,
              error: stage.error,
            })),
          })
          const describe = () => {
            const done = stages.filter((stage) => stage.status === "done").length
            return `workflow ${name}: ${done}/${stages.length} stages done, ${host.stats.agents} agent(s)`
          }

          let result
          try {
            result = await runWorkflow({
              script: input.script,
              filename: `${name}.workflow.js`,
              concurrency: settings.concurrency,
              roles: Object.keys(settings.roles),
              cached: results as any,
              onStageResult: (id, result) => {
                results[id] = result
                persist("running")
              },
              timeoutMs: runTimeoutMs,
              signal: context.signal,
              host,
              onLog: (line) => void context.progress?.({ status: line.slice(0, 200) }),
              onEvent: (type, next) => {
                stages = next
                emitProgress?.(snapshot("running"))
                if (progressMode === "off") {
                  void context.progress?.({ status: describe() })
                  return
                }
                if (type === "plan") {
                  post(
                    [
                      `workflow ${name} plan — model ${settings.model ?? "(agent default)"}, concurrency ${settings.concurrency}`,
                      "",
                      renderFlow(stages),
                      "",
                      "```mermaid",
                      renderMermaid(stages),
                      "```",
                    ].join("\n"),
                  )
                } else if (progressMode === "all") {
                  post(renderStatus(stages))
                }
                void context.progress?.({ status: describe() })
              },
            })
          } catch (error) {
            emitProgress?.(snapshot("failed"))
            await persist("failed")
            const message = error instanceof Error ? error.message : String(error)
            throw new Error(
              `${name} failed after ${host.stats.agents} agent(s), ${host.stats.commands} command(s): ${message}`,
            )
          }

          emitProgress?.(snapshot("done"))
          // A finished run must not be resumed later with stale stage results.
          await writes
          await clearJournal(ctx.storage, runKey)
          if (progressMode !== "off") post(renderStatus(stages))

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
              "Handle this request as a workflow: call the `workflow` tool once with a script that",
              "declares a plan([...]) of stages first, runs them with stage(), parallel() and run(),",
              "and reports a result that says what was verified and what was not.",
              "First ask the user with the question tool, in the same language as the request:",
              "the default model for subagents (offer a",
              "few enabled provider/model IDs), the max concurrency (1-16) and optional per-role",
              'models ("role=provider/model" pairs). Then call workflow with model, concurrency and',
              "roles; it refuses to run without them. Check the report before answering.",
              "Do not call the workflow tool from inside a workflow stage.",
              "",
              "Request:",
              prompt.text,
            ].join("\n"),
          })
        },
      })
    })
}

interface WorkflowInput {
  script: string
  name?: string
  ask?: boolean
  resume?: boolean
  model?: string
  concurrency?: number
  roles?: string
}

function numberOption(value: unknown, fallback: number): number {
  const parsed = optionalNumber(value)
  return parsed ?? fallback
}

function optionalNumber(value: unknown): number | undefined {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function stringOption(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function isRoles(value: unknown): value is Record<string, string> {
  return typeof value === "object" && value !== null && Object.values(value).every((entry) => typeof entry === "string")
}
