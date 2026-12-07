import { renderFlow, renderMermaid, renderStatus, type StageState } from "./diagram"

export interface RunSummary {
  name: string
  durationMs: number
  model?: string
  concurrency: number
  agents: number
  commands: number
  stages: StageState[]
  logs: string[]
  report: unknown
  resumed?: number
}

/** Tool output for one workflow run: header, plan diagram, status table, report. */
export function formatRun(summary: RunSummary): string {
  const seconds = (summary.durationMs / 1000).toFixed(1)
  const header =
    `${summary.name}: ok in ${seconds}s, model ${summary.model ?? "(agent default)"}, ` +
    `concurrency ${summary.concurrency}, ${summary.agents} agent(s), ${summary.commands} command(s)` +
    (summary.resumed ? `, resumed ${summary.resumed} stage(s)` : "")
  const diagram =
    summary.stages.length > 0
      ? `\n\nplan:\n${renderFlow(summary.stages)}\n\n` +
        "```mermaid\n" +
        renderMermaid(summary.stages) +
        "\n```\n\nstatus:\n" +
        renderStatus(summary.stages)
      : ""
  const report = stringifyReport(summary.report)
  const tail = summary.logs.length > 0 ? `\n\nlog:\n${summary.logs.slice(-15).join("\n")}` : ""
  return `${header}${diagram}\n\nreport:\n${report}${tail}`
}

export function stringifyReport(value: unknown): string {
  if (value === undefined) return "(no report)"
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}
