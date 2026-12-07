/** Asks the user for the run's model, concurrency and per-role models before a
 * workflow starts, and remembers the answer as the next run's defaults. */

type AskContext = {
  model: { list(input?: Record<string, unknown>): Promise<Array<Record<string, any>>> }
  session: {
    form: {
      create(input: Record<string, unknown>): Promise<{ id: string }>
      get(input: { sessionID: string; formID: string }): Promise<{ state: Record<string, any> }>
    }
  }
  event: {
    subscribe(options: { types: string[]; signal?: AbortSignal }): AsyncIterable<Record<string, any>>
  }
  storage: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
  }
}

export interface RunConfig {
  model?: string
  concurrency: number
  roles: Record<string, string>
}

const STORAGE_KEY = "defaults"
const MAX_OPTIONS = 80

/** Reads stored defaults and merges them with plugin config and caller input. */
export async function loadDefaults(ctx: AskContext, base: Partial<RunConfig>): Promise<RunConfig> {
  const saved = ((await ctx.storage.get(STORAGE_KEY).catch(() => undefined)) ?? {}) as Partial<RunConfig>
  return {
    model: base.model ?? saved.model,
    concurrency: base.concurrency ?? saved.concurrency ?? 4,
    roles: { ...saved.roles, ...base.roles },
  }
}

export async function askRunConfig(
  ctx: AskContext,
  options: { sessionID: string; name: string; defaults: RunConfig; signal?: AbortSignal },
): Promise<RunConfig> {
  if (typeof ctx.session.form?.create !== "function") return options.defaults

  const models = await ctx.model
    .list()
    .then((list) =>
      list
        .filter((model) => model.enabled !== false)
        .slice(0, MAX_OPTIONS)
        .map((model) => ({ value: `${model.providerID}/${model.modelID ?? model.id}`, label: String(model.name ?? model.id) })),
    )
    .catch(() => [])

  const form = await ctx.session.form.create({
    sessionID: options.sessionID,
    title: `workflow: ${options.name}`,
    fields: [
      {
        key: "model",
        type: "string",
        title: "Default model for subagents",
        description: "Scripts override it per call with agent(prompt, { model }) or { role }.",
        required: true,
        options: models,
        custom: true,
        default: options.defaults.model ?? "",
        placeholder: "provider/model",
      },
      {
        key: "concurrency",
        type: "integer",
        title: "Max concurrent subagents",
        minimum: 1,
        maximum: 16,
        required: true,
        default: options.defaults.concurrency,
      },
      {
        key: "roles",
        type: "string",
        title: "Per-role models (optional)",
        description: 'role=provider/model pairs, comma or newline separated, e.g. "review=gpt-6.2-sol, plan=claude-sonnet-5-5". Use agent(prompt, { role: "review" }).',
        required: false,
        options: roleOptions(options.defaults.roles),
        custom: true,
        default: formatRoles(options.defaults.roles),
      },
    ],
  })

  const answer = await waitForAnswer(ctx, { sessionID: options.sessionID, formID: form.id, signal: options.signal })

  if (!answer || answer.status === "cancelled") {
    throw new Error(`workflow "${options.name}" needs a model and concurrency: the form was cancelled`)
  }

  const config: RunConfig = {
    model: String(answer.answer?.model ?? options.defaults.model ?? "").trim() || undefined,
    concurrency: clampConcurrency(answer.answer?.concurrency, options.defaults.concurrency),
    roles: { ...options.defaults.roles, ...parseRoles(String(answer.answer?.roles ?? "")) },
  }
  await ctx.storage.set(STORAGE_KEY, config).catch(() => {})
  return config
}

export function parseRoles(text: string): Record<string, string> {
  const roles: Record<string, string> = {}
  for (const raw of text.split(/[,\n]/)) {
    const entry = raw.trim()
    if (!entry) continue
    const eq = entry.indexOf("=")
    if (eq < 1) throw new Error(`role must be "role=provider/model": ${entry}`)
    const role = entry.slice(0, eq).trim()
    const model = entry.slice(eq + 1).trim()
    if (!model.includes("/")) throw new Error(`role "${role}" needs a "provider/model" value: ${model}`)
    roles[role] = model
  }
  return roles
}

export function formatRoles(roles: Record<string, string>): string {
  return Object.entries(roles)
    .map(([role, model]) => `${role}=${model}`)
    .join(", ")
}

async function waitForAnswer(
  ctx: AskContext,
  options: { sessionID: string; formID: string; signal?: AbortSignal },
): Promise<{ status: string; answer?: Record<string, unknown> } | undefined> {
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  options.signal?.addEventListener("abort", onAbort, { once: true })
  try {
    const stream = ctx.event.subscribe({ types: ["form.replied", "form.cancelled"], signal: controller.signal })
    const iterator = stream[Symbol.asyncIterator]()

    // A reply can land between create() and the subscription; check once first.
    const current = await ctx.session.form.get({ sessionID: options.sessionID, formID: options.formID })
    if (current.state?.status && current.state.status !== "pending") {
      return { status: current.state.status, answer: current.state.answer }
    }

    while (true) {
      const next = await iterator.next()
      if (next.done) return { status: "cancelled" }
      const data = next.value?.data as Record<string, any> | undefined
      if (data?.id !== options.formID) continue
      return next.value.type === "form.replied"
        ? { status: "answered", answer: data.answer }
        : { status: "cancelled" }
    }
  } finally {
    controller.abort()
    options.signal?.removeEventListener("abort", onAbort)
  }
}

function clampConcurrency(value: unknown, fallback: number): number {
  const parsed = Math.floor(Number(value))
  if (!Number.isFinite(parsed) || parsed < 1) return fallback
  return Math.min(parsed, 16)
}

function roleOptions(roles: Record<string, string>): Array<{ value: string; label: string }> {
  return Object.entries(roles).map(([role, model]) => ({ value: `${role}=${model}`, label: `${role}=${model}` }))
}
