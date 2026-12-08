import { Rpc } from "@opencode/plugin/rpc"

/** Shared contract between the server part and the TUI panel. The run snapshot
 * travels as a JSON string so the schema stays one field wide. */
export const WorkflowRpc = Rpc.define({
  id: "workflow",
  methods: {
    state: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { run: { type: "string" } },
        required: ["run"],
        additionalProperties: false,
      },
    },
    stop: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { stopped: { type: "boolean" } },
        required: ["stopped"],
        additionalProperties: false,
      },
    },
  },
  events: {
    progress: {
      schema: {
        type: "object",
        properties: { sessionID: { type: "string" }, run: { type: "string" } },
        required: ["sessionID", "run"],
        additionalProperties: false,
      },
    },
  },
})

export interface RunSnapshot {
  sessionID: string
  name: string
  status: "planned" | "running" | "done" | "failed" | "stopped"
  model?: string
  concurrency: number
  startedAt: number
  finishedAt?: number
  agents: number
  stages: Array<{
    id: string
    summary?: string
    agent?: string
    role?: string
    model?: string
    actor?: string
    deps?: string[]
    status: "pending" | "running" | "done" | "failed" | "incomplete"
    cached?: boolean
    sessionID?: string
    durationMs?: number
    tokens?: { input: number; output: number }
    error?: string
  }>
}
