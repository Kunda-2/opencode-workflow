import { Plugin } from "@opencode/plugin"
import { askRunConfig, loadDefaults, parseRoles, type RunConfig } from "./src/ask"
import { renderFlow, renderMermaid, renderStatus, type StageState } from "./src/diagram"
import { createHost } from "./src/host"
import { runWorkflow } from "./src/runner"

const DESCRIPTION = `Run a multi-agent workflow defined by a JavaScript script.

Before running, this tool asks the user (via a form) which model the subagents should use, the maximum
concurrency, and optional per-role models. It then shows the declared plan as a flow diagram, and posts
progress updates to the session as stages start and finish. Pass ask:false only when the user already
decided model and concurrency.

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

export default Plugin.define({
  id: "workflow",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as Record<string, unknown>
    const defaultAgent = typeof options.agent === "string" ? options.agent : "build"
    const ask = options.ask !== false
    const progressMessages = options.progressMessages !== false
    const keepSessions = options.keepSessions === true
    const shellTimeoutMs = numberOption(options.shellTimeoutMs, 120_000)
    const runTimeoutMs = numberOption(options.runTimeoutMs, 30 * 60_000)
    const maxAgents = numberOption(options.maxAgents, 32)
    const maxCommands = numberOption(options.maxCommands, 200)
    const configuredRoles = isRoles(options.roles) ? options.roles : {}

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
            ask: { type: "boolean", description: "Ask the user for model/concurrency/roles first. Default true." },
            model: { type: "string", description: "Prefill for the default subagent model (provider/model)." },
            concurrency: { type: "integer", description: "Prefill for max concurrent subagents (1-16)." },
            roles: { type: "string", description: 'Prefill for per-role models: "review=provider/model, plan=provider/model".' },
          },
          required: ["script"],
          additionalProperties: false,
        },
        execute: async (input: WorkflowInput, context: any) => {
          const name = input.name?.trim() || "workflow"
          const seed: Partial<RunConfig> = {
            model: input.model ?? stringOption(options.model),
            concurrency: input.concurrency ?? optionalNumber(options.concurrency),
            roles: { ...configuredRoles, ...parseRoles(input.roles ?? "") },
          }
          const defaults = await loadDefaults(ctx as any, seed)
          const settings =
            input.ask === false || !ask
              ? defaults
              : await askRunConfig(ctx as any, {
                  sessionID: context.sessionID,
                  name,
                  defaults,
                  signal: context.signal,
                })

          const post = (text: string) => {
            if (!progressMessages) return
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
            signal: context.signal,
          })

          let stages: StageState[] = []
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
              timeoutMs: runTimeoutMs,
              signal: context.signal,
              host,
              onLog: (line) => void context.progress?.({ status: line.slice(0, 200) }),
              onEvent: (type, next) => {
                stages = next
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
                } else {
                  post(renderStatus(stages))
                }
                void context.progress?.({ status: describe() })
              },
            })
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            if (stages.length > 0) post(renderStatus(stages))
            throw new Error(
              `${name} failed after ${host.stats.agents} agent(s), ${host.stats.commands} command(s): ${message}`,
            )
          }

          const seconds = (result.durationMs / 1000).toFixed(1)
          const header =
            `${name}: ok in ${seconds}s, model ${settings.model ?? "(agent default)"}, ` +
            `concurrency ${settings.concurrency}, ${host.stats.agents} agent(s), ${host.stats.commands} command(s)`
          const diagram =
            stages.length > 0
              ? `\n\nplan:\n${renderFlow(stages)}\n\n\`\`\`mermaid\n${renderMermaid(stages)}\n\`\`\`\n\nstatus:\n${renderStatus(stages)}`
              : ""
          const report = stringifyReport(result.report)
          const tail = result.logs.length > 0 ? `\n\nlog:\n${result.logs.slice(-15).join("\n")}` : ""
          return { content: `${header}${diagram}\n\nreport:\n${report}${tail}` }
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
              "The tool asks the user for model, concurrency and per-role models before it runs.",
              "Do not pass model/concurrency unless the user already stated them; check the report",
              "before answering. Do not call the workflow tool from inside a workflow stage.",
              "",
              "Request:",
              prompt.text,
            ].join("\n"),
          })
        },
      })
    })
  },
})

interface WorkflowInput {
  script: string
  name?: string
  ask?: boolean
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

function stringifyReport(value: unknown): string {
  if (value === undefined) return "(no report)"
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}
