import { spawn } from "node:child_process"
import { normalizeStages, type StageSpec, type StageState } from "./diagram"
import type { AgentOptions, AgentResult, RunOptions, RunResult, WorkflowHost } from "./sandbox"

/** Minimal shape of the OpenCode plugin context; kept local so the plugin
 * needs no build-time dependency besides the runtime-provided module. */
type PluginContext = {
  location: { directory: string }
  session: {
    create(input: Record<string, unknown>): Promise<{ id: string }>
    prompt(input: Record<string, unknown>): Promise<unknown>
    wait(input: { sessionID: string }): Promise<void>
    context(input: { sessionID: string }): Promise<unknown[]>
    remove(input: { sessionID: string }): Promise<void>
  }
  permission: {
    assert(input: Record<string, unknown>): Promise<void>
  }
}

export interface HostConfig {
  sessionID: string
  defaultAgent: string
  defaultModel?: string
  roles: Record<string, string>
  keepSessions: boolean
  shellTimeoutMs: number
  maxAgents: number
  maxCommands: number
  signal?: AbortSignal
  onLog?: (line: string) => void
  onEvent?: (event: { type: "plan" | "stage"; stages: StageState[] }) => void
}

export interface Host extends WorkflowHost {
  stats: { agents: number; commands: number }
  stages: StageState[]
}

const MAX_OUTPUT = 100_000

export function createHost(ctx: PluginContext, config: HostConfig): Host {
  const stats = { agents: 0, commands: 0 }
  let stages: StageState[] = []
  const emit = () => config.onEvent?.({ type: "stage", stages })

  const abort = () => {
    if (config.signal?.aborted) throw new Error("workflow aborted")
  }

  const agent = async (prompt: string, options: AgentOptions = {}): Promise<AgentResult> => {
    abort()
    if (typeof prompt !== "string" || prompt.trim() === "") throw new Error("agent(prompt): prompt must be a non-empty string")

    const agentID = options.agent ?? config.defaultAgent
    const model = resolveModel(options, config)
    const title = truncate(options.title ?? `workflow: ${summarize(prompt)}`, 80)
    await ctx.permission.assert({
      sessionID: config.sessionID,
      action: "subagent",
      resources: [agentID],
      save: [agentID],
    })
    abort()

    stats.agents += 1
    if (stats.agents > config.maxAgents) throw new Error(`workflow exceeded ${config.maxAgents} agent calls`)
    const session = await ctx.session.create({
      title,
      agent: agentID,
      model: parseModel(model),
      location: { directory: ctx.location.directory },
    })

    try {
      await ctx.session.prompt({ sessionID: session.id, text: prompt })
      const messages = await collectResult(ctx, session.id)
      const result = readResult(messages, agentID, session.id)
      if (!options.keep && !config.keepSessions) {
        await ctx.session.remove({ sessionID: session.id }).catch(() => {})
      }
      return { ...result, sessionID: session.id }
    } catch (error) {
      // Keep a failed session around so the run can be inspected.
      throw withSession(error, session.id)
    }
  }

  const run = async (command: string, options: RunOptions = {}): Promise<RunResult> => {
    abort()
    if (typeof command !== "string" || command.trim() === "") throw new Error("run(command): command must be a non-empty string")

    await ctx.permission.assert({
      sessionID: config.sessionID,
      action: "shell",
      resources: [command],
    })
    abort()

    stats.commands += 1
    if (stats.commands > config.maxCommands) throw new Error(`workflow exceeded ${config.maxCommands} command calls`)
    const result = await exec(command, {
      cwd: options.cwd ?? ctx.location.directory,
      timeoutMs: options.timeoutMs ?? config.shellTimeoutMs,
      signal: config.signal,
    })
    if (!options.allowFailure && result.code !== 0) {
      throw new Error(
        `command failed (exit ${result.code}): ${command}\n${truncate(result.stderr || result.stdout, 2000)}`,
      )
    }
    return result
  }

  const plan = (specs: StageSpec[]) => {
    if (stages.length > 0) throw new Error("plan() can only be declared once per workflow")
    stages = normalizeStages(specs).map((spec) => ({ ...spec, status: "pending" }))
    config.onEvent?.({ type: "plan", stages })
  }

  const stage = async (id: string, prompt: string, options: AgentOptions = {}): Promise<AgentResult> => {
    abort()
    const current = stages.find((candidate) => candidate.id === id)
    if (!current) {
      const declared = stages.map((candidate) => candidate.id).join(", ") || "none"
      throw new Error(`stage("${id}") is not in the plan (declared: ${declared})`)
    }
    const blocked = (current.deps ?? []).filter(
      (dep) => stages.find((candidate) => candidate.id === dep)?.status !== "done",
    )
    if (blocked.length > 0) throw new Error(`stage "${id}" started before ${blocked.join(", ")} finished`)

    const started = Date.now()
    current.status = "running"
    emit()
    try {
      const result = await agent(prompt, {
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
      emit()
      return result
    } catch (error) {
      current.status = "failed"
      current.durationMs = Date.now() - started
      current.error = error instanceof Error ? error.message : String(error)
      emit()
      throw error
    }
  }

  return {
    agent,
    run,
    plan,
    stage,
    log: (line: string) => config.onLog?.(line),
    stats,
    get stages() {
      return stages
    },
  }
}

/** `wait` can return at once when a prompt is queued but the agent has not
 * started yet, so retry briefly until a completed assistant message exists. */
async function collectResult(ctx: PluginContext, sessionID: string): Promise<Array<Record<string, any>>> {
  let messages: Array<Record<string, any>> = []
  for (let attempt = 0; attempt < 10; attempt++) {
    await ctx.session.wait({ sessionID })
    messages = (await ctx.session.context({ sessionID })) as Array<Record<string, any>>
    if (messages.some((message) => message?.type === "assistant" && message?.time?.completed)) return messages
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return messages
}

function resolveModel(options: AgentOptions, config: HostConfig): string | undefined {
  if (options.model) return options.model
  if (options.role) {
    const model = config.roles[options.role]
    if (!model) {
      const known = Object.keys(config.roles).join(", ") || "none configured"
      throw new Error(`unknown role "${options.role}" (${known})`)
    }
    return model
  }
  return config.defaultModel
}

function parseModel(model?: string): { providerID: string; id: string; variant?: string } | undefined {
  if (!model) return undefined
  const [ref, variant] = model.split("#", 2)
  const slash = ref.indexOf("/")
  if (slash < 1) throw new Error(`model must be "provider/model": ${model}`)
  return { providerID: ref.slice(0, slash), id: ref.slice(slash + 1), ...(variant ? { variant } : {}) }
}

function readResult(messages: Array<Record<string, any>>, agentID: string, sessionID: string): Omit<AgentResult, "sessionID"> {
  const assistants = messages.filter((message) => message?.type === "assistant")
  const failure = assistants.map((message) => message?.error).filter(Boolean).at(-1)
  if (failure) {
    throw new Error(`agent ${agentID} failed in session ${sessionID}: ${errorText(failure)}`)
  }

  let text = ""
  for (let i = assistants.length - 1; i >= 0 && !text; i--) {
    const parts = Array.isArray(assistants[i]?.content) ? assistants[i].content : []
    text = parts
      .filter((part: Record<string, unknown>) => part?.type === "text" && typeof part.text === "string")
      .map((part: Record<string, string>) => part.text)
      .join("\n")
      .trim()
  }

  const tokens = assistants.reduce(
    (total, message) => ({
      input: total.input + (Number(message?.tokens?.input) || 0),
      output: total.output + (Number(message?.tokens?.output) || 0),
    }),
    { input: 0, output: 0 },
  )
  const cost = assistants.reduce((total, message) => total + (Number(message?.cost) || 0), 0)
  return { agent: agentID, text, tokens, cost }
}

function errorText(error: unknown): string {
  if (typeof error === "string") return error
  const value = error as Record<string, any>
  return String(value?.message ?? value?.data?.message ?? JSON.stringify(error))
}

function withSession(error: unknown, sessionID: string): Error {
  const message = error instanceof Error ? error.message : String(error)
  return new Error(`${message} (session ${sessionID})`)
}

function exec(
  command: string,
  options: { cwd: string; timeoutMs: number; signal?: AbortSignal },
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      shell: true,
      cwd: options.cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    let settled = false

    const finish = (result: RunResult | Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener("abort", onAbort)
      if (result instanceof Error) reject(result)
      else resolve(result)
    }
    const onAbort = () => {
      child.kill("SIGKILL")
      finish(new Error(`command aborted: ${command}`))
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      finish(new Error(`command timed out after ${options.timeoutMs}ms: ${command}`))
    }, options.timeoutMs)

    options.signal?.addEventListener("abort", onAbort, { once: true })

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk.toString()
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk.toString()
    })
    child.on("error", (error) => finish(error))
    child.on("close", (code) => finish({ code: code ?? -1, stdout, stderr }))
  })
}

function summarize(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 60)
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}
