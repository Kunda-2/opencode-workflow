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
  /** Remove actor sessions kept alive for reuse when keepSessions is off. */
  dispose(): Promise<void>
}

/** One reusable actor session within a run. Turns queue on `tail` so the same
 * actor never runs two turns at once; `sessionID` is cleared after a failed
 * turn so the next call creates a fresh session instead of reusing a poisoned one. */
interface ActorSlot {
  agent: string
  model?: string
  sessionID?: string
  keep: boolean
  /** True while a turn is running; dispose must not remove a live session. */
  busy: boolean
  tail: Promise<void>
}

const MAX_OUTPUT = 100_000

export function createHost(ctx: PluginContext, config: HostConfig): Host {
  const stats: HostStats = { agents: 0, commands: 0 }
  // Per-run only: actors never continue across workflow runs.
  const actors = new Map<string, ActorSlot>()
  // Set synchronously by dispose(): a turn already queued behind another one
  // must not start (or prompt) after the run has ended, even when the run-level
  // timeout did not abort the signal.
  let closed = false

  const abort = () => {
    if (config.signal?.aborted) throw new Error("workflow aborted")
  }

  const turn = async (
    prompt: string,
    options: AgentOptions,
    agentID: string,
    model: string | undefined,
    slot?: ActorSlot,
  ): Promise<AgentResult> => {
    // A turn queued behind another one must notice the abort or the run's end
    // before it creates a session: neither may start work that never ran.
    abort()
    if (closed) throw new Error("workflow run ended")
    if (slot) slot.busy = true
    try {
      const sessionID =
        slot?.sessionID ??
        (
          await ctx.session.create({
            title: truncate(options.title ?? `workflow: ${summarize(prompt)}`, 80),
            agent: agentID,
            model: parseModel(model),
            location: { directory: ctx.location.directory },
          })
        ).id
      if (slot) slot.sessionID = sessionID

      // Expose the id for every turn, not only creation: the panel maps the
      // stage that is running now; the session index dedups by session id.
      // `stageID` is a string because options cross a structured-clone boundary;
      // the callback itself stays here.
      config.onSession?.(sessionID, options.stageID)

      try {
        abort()
        if (closed) throw new Error("workflow run ended")
        const inbox = await ctx.session.prompt({ sessionID, text: prompt })
        const boundary = boundaryOf(inbox)
        if (!boundary.id) throw new Error(`session ${sessionID} did not return the user message id`)
        // A declared stage budget replaces the default per-agent timeout for this
        // turn only, so every step (including a same-actor step) has its own. The
        // clock starts here, after the session exists and the prompt is queued
        // (and after any same-actor queue wait), so it covers the agent run.
        const budgetMs =
          typeof options.budgetMs === "number" && Number.isFinite(options.budgetMs) && options.budgetMs > 0
            ? options.budgetMs
            : undefined
        // One flag per call: once the deadline or the abort wins, the polling
        // coroutine left behind must stop instead of spinning until exit.
        const live = { value: true }
        const messages = await withDeadline(
          collectResult(ctx, sessionID, boundary, live),
          budgetMs ?? (config.agentTimeoutMs || 600_000),
          config.signal,
          () => {
            // An older runtime without interrupt must still time out, not throw
            // out of the timer and leave the promise unsettled.
            try {
              const interrupted = ctx.session.interrupt?.({ sessionID, resume: false })
              if (interrupted && typeof interrupted.catch === "function") interrupted.catch(() => {})
            } catch {
              // the session is kept for inspection anyway
            }
          },
          sessionID,
          live,
          budgetMs !== undefined,
        )
        const result = readResult(messages, agentID, sessionID, boundary.id)
        if (slot) slot.keep = slot.keep || options.keep === true
        else if (!options.keep && !config.keepSessions) {
          await ctx.session.remove({ sessionID }).catch(() => {})
        }
        return { ...result, sessionID }
      } catch (error) {
        // A timed-out or interrupted turn must not be reused; the session itself
        // stays around so the run can be inspected.
        if (slot) slot.sessionID = undefined
        throw withSession(error, sessionID)
      }
    } finally {
      if (slot) slot.busy = false
    }
  }

  const agent = async (prompt: string, options: AgentOptions = {}): Promise<AgentResult> => {
    abort()
    if (closed) throw new Error("workflow run ended")
    if (typeof prompt !== "string" || prompt.trim() === "") throw new Error("agent(prompt): prompt must be a non-empty string")

    const agentID = options.agent ?? config.defaultAgent
    const model = resolveModel(options, config)
    const actor = typeof options.actor === "string" && options.actor.trim() !== "" ? options.actor : undefined
    await ctx.permission.assert({
      sessionID: config.sessionID,
      action: "subagent",
      resources: [agentID],
      save: [agentID],
    })
    abort()

    stats.agents += 1
    if (stats.agents > config.maxAgents) throw new Error(`workflow exceeded ${config.maxAgents} agent calls`)

    if (!actor) return turn(prompt, options, agentID, model)

    let slot = actors.get(actor)
    if (slot) {
      if (slot.agent !== agentID || slot.model !== model) {
        throw new Error(
          `actor "${actor}" identity conflict: already ${identity(slot.agent, slot.model)}, requested ${identity(agentID, model)}`,
        )
      }
    } else {
      slot = { agent: agentID, model, keep: false, busy: false, tail: Promise.resolve() }
      actors.set(actor, slot)
    }
    const run = slot.tail.then(() => turn(prompt, options, agentID, model, slot))
    slot.tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  const dispose = async () => {
    // Synchronous admission close: queued turns check this before create/prompt.
    closed = true
    if (config.keepSessions) return
    await Promise.all(
      [...actors.values()].map(async (slot) => {
        // A turn still in flight (a run timeout or a fire-and-forget call) keeps
        // its session; removing it mid-turn would leave the agent without one.
        if (!slot.sessionID || slot.keep || slot.busy) return
        await ctx.session.remove({ sessionID: slot.sessionID }).catch(() => {})
      }),
    )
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
    dispose,
  }
}

interface Boundary {
  id?: string
  created?: number
}

/** `session.prompt` returns the queued user message; its id opens this turn. */
function boundaryOf(returned: unknown): Boundary {
  const value = returned as Record<string, any> | undefined
  const item = value && typeof value === "object" && "data" in value ? value.data : value
  const id = item?.id
  const created = item?.time?.created
  return {
    id: typeof id === "string" && id !== "" ? id : undefined,
    created: typeof created === "number" ? created : undefined,
  }
}

/** Everything after the user message that opened this turn. Falls back to the
 * prompt's creation time when a compaction removed that message mid-turn. */
function afterBoundary(messages: Array<Record<string, any>>, boundary: Boundary): Array<Record<string, any>> {
  const index = boundary.id ? messages.findIndex((message) => message?.id === boundary.id) : -1
  if (index >= 0) return messages.slice(index + 1)
  if (boundary.created === undefined) return []
  return messages.filter((message) => Number(message?.time?.created) >= boundary.created!)
}

function identity(agent: string, model?: string): string {
  return model ? `${agent} / ${model}` : agent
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
  budget = false,
): Promise<Array<Record<string, any>>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const expire = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onExpire()
      // The prefix is the durable signal across the worker boundary: the worker
      // only sees error.message, and it turns this into an incomplete stage.
      const reason = budget ? "stage budget exceeded" : "agent timed out"
      reject(new Error(`${reason} after ${Math.round(timeoutMs / 1000)}s (session ${sessionID})`))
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
  boundary: Boundary,
  live: { value: boolean },
): Promise<Array<Record<string, any>>> {
  while (live.value) {
    await ctx.session.wait({ sessionID })
    if (!live.value) return []
    const messages = (await ctx.session.context({ sessionID })) as Array<Record<string, any>>
    const turn = afterBoundary(messages, boundary)
    if (turn.some((message) => message?.type === "assistant" && message?.time?.completed)) return turn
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

function readResult(
  messages: Array<Record<string, any>>,
  agentID: string,
  sessionID: string,
  boundary: string,
): Omit<AgentResult, "sessionID"> {
  // Callers pass only this turn's messages, so usage never includes older turns
  // of a reused actor session.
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
  return { agent: agentID, text, tokens, cost, boundary }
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
