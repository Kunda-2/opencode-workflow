import { Plugin } from "@opencode/plugin"
import { createHost } from "./src/host"
import { runWorkflowScript } from "./src/sandbox"

const DESCRIPTION = `Run a multi-agent workflow defined by a JavaScript script.

The script body is an async function. It can call:
- await agent(prompt, {agent?, model?, title?, keep?}) -> {sessionID, text, tokens, cost}
- await parallel(items, fn, {concurrency}) -> results in input order
- await run(command, {cwd?, timeoutMs?, allowFailure?}) -> {code, stdout, stderr}
- report(value) or \`return value\` -> the workflow result returned to you
- log(...), sleep(ms), console.log

Example:
const plan = await agent("List the files under src/ and propose a review split. Reply as JSON.")
const split = JSON.parse(plan.text.match(/\\[[\\s\\S]*\\]/)[0])
const reviews = await parallel(split, (item) => agent("Review " + item + ". Report findings."), {concurrency: 3})
report({ plan: plan.text, reviews: reviews.map((r) => r.text) })`

export default Plugin.define({
  id: "workflow",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as Record<string, unknown>
    const defaultAgent = typeof options.agent === "string" ? options.agent : "build"
    const keepSessions = options.keepSessions === true
    const shellTimeoutMs = numberOption(options.shellTimeoutMs, 120_000)
    const maxAgents = numberOption(options.maxAgents, 32)
    const maxCommands = numberOption(options.maxCommands, 200)

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "workflow",
        description: DESCRIPTION,
        options: { codemode: true },
        input: {
          type: "object",
          properties: {
            script: { type: "string", description: "Async function body. Use agent(), parallel(), run(), report()." },
            name: { type: "string", description: "Short label for this run, used in titles and progress." },
          },
          required: ["script"],
          additionalProperties: false,
        },
        execute: async (input: { script: string; name?: string }, context: any) => {
          const name = input.name?.trim() || "workflow"
          const host = createHost(ctx as any, {
            sessionID: context.sessionID,
            defaultAgent,
            keepSessions,
            shellTimeoutMs,
            maxAgents,
            maxCommands,
            signal: context.signal,
            onLog: (line: string) => void context.progress?.({ status: line.slice(0, 200) }),
          })

          let result
          try {
            result = await runWorkflowScript(input.script, host, { filename: `${name}.workflow.js` })
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            throw new Error(
              `${name} failed after ${host.stats.agents} agent(s), ${host.stats.commands} command(s): ${message}`,
            )
          }

          const seconds = (result.durationMs / 1000).toFixed(1)
          const header = `${name}: ok in ${seconds}s, ${host.stats.agents} agent(s), ${host.stats.commands} command(s)`
          const report = stringifyReport(result.report)
          const tail = result.logs.length > 0 ? `\n\nlog:\n${result.logs.slice(-15).join("\n")}` : ""
          return { content: `${header}\n\nreport:\n${report}${tail}` }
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
              "splits the work across agents, runs independent parts with parallel(), gates on",
              "run() where a command can decide, and reports a result that says what was verified",
              "and what was not. Check the report before answering.",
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

function numberOption(value: unknown, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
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
