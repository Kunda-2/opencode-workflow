import { spawn } from "node:child_process"
import { normalizeModel } from "./ask"
import type { AgentOptions, AgentResult, RunOptions, RunResult } from "./sandbox"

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
    interrupt(input: { sessionID: string; resume?: boolean }): Promise<unknown>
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
  agentTimeoutMs: number
  /** Called with every session id this host creates, for session retention. */
  onSession?: (sessionID: string, stageID?: string) => void
  signal?: AbortSignal
}

export interface HostStats {
  agents: number
  commands: number
}

export interface Host {
  agent(prompt: string, options?: AgentOptions): Promise<AgentResult>
  run(command: string, options?: RunOptions): Promise<RunResult>
  stats: HostStats
}

const MAX_OUTPUT = 100_000

export function createHost(ctx: PluginContext, config: HostConfig): Host {
  const stats: HostStats = { agents: 0, commands: 0 }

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

    // Expose the id before the run finishes: the panel can open a running stage
    // and the session index can prune it later. `stageID` is a string because
    // options cross a structured-clone boundary; the callback itself stays here.
    config.onSession?.(session.id, options.stageID)

    try {
      await ctx.session.prompt({ sessionID: session.id, text: prompt })
      // One flag per call: once the deadline or the abort wins, the polling
      // coroutine left behind must stop instead of spinning until exit.
      const live = { value: true }
      const messages = await withDeadline(
        collectResult(ctx, session.id, live),
        config.agentTimeoutMs || 600_000,
        config.signal,
        () => {
          // An older runtime without interrupt must still time out, not throw
          // out of the timer and leave the promise unsettled.
          try {
            const interrupted = ctx.session.interrupt?.({ sessionID: session.id, resume: false })
            if (interrupted && typeof interrupted.catch === "function") interrupted.catch(() => {})
          } catch {
            // the session is kept for inspection anyway
          }
        },
        session.id,
        live,
      )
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

  return {
    agent,
    run,
    stats,
  }
}

/** Bounds a single agent call: a stuck subagent cannot hold the workflow until
 * the whole-run timeout. The session is interrupted and kept for inspection. */
async function withDeadline(
  work: Promise<Array<Record<string, any>>>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  onExpire: () => void,
  sessionID: string,
  live: { value: boolean },
): Promise<Array<Record<string, any>>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const expire = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onExpire()
      reject(new Error(`agent timed out after ${Math.round(timeoutMs / 1000)}s (session ${sessionID})`))
    }, timeoutMs)
  })
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      onExpire()
      reject(new Error("workflow aborted"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    if (signal?.aborted) onAbort()
  })
  try {
    return await Promise.race([work, expire, aborted])
  } finally {
    live.value = false
    if (timer) clearTimeout(timer)
    if (onAbort) signal?.removeEventListener("abort", onAbort)
  }
}

/** `wait` can return at once when a prompt is queued but the agent has not
 * started yet, so retry until a completed assistant message exists. The outer
 * withDeadline owns the timeout (and the abort); an inner deadline here would
 * fail a slow-starting but healthy subagent before agentTimeoutMs. Missing
 * completion surfaces as that timeout error, never as a successful empty result. */
async function collectResult(
  ctx: PluginContext,
  sessionID: string,
  live: { value: boolean },
): Promise<Array<Record<string, any>>> {
  while (live.value) {
    await ctx.session.wait({ sessionID })
    if (!live.value) return []
    const messages = (await ctx.session.context({ sessionID })) as Array<Record<string, any>>
    if (messages.some((message) => message?.type === "assistant" && message?.time?.completed)) return messages
    // `wait` can return before a queued prompt starts: yield so a session that
    // never emits completion cannot spin this loop until agentTimeoutMs.
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return []
}

function resolveModel(options: AgentOptions, config: HostConfig): string | undefined {
  if (options.model) return options.model
  if (options.role) {
    // Own property only: a role named "toString" is not a configured model.
    const model = Object.hasOwn(config.roles, options.role) ? config.roles[options.role] : undefined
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
  const [ref, variant] = normalizeModel(model).split("#", 2)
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
      detached: true,
      cwd: options.cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    })
    // shell: true means killing the shell alone leaves grandchildren running
    const killTree = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL")
        else child.kill("SIGKILL")
      } catch {
        child.kill("SIGKILL")
      }
    }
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
      killTree()
      finish(new Error(`command aborted: ${command}`))
    }
    const timer = setTimeout(() => {
      killTree()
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
