export interface StageSpec {
  id: string
  /** One line in the user's language: what this stage does. */
  summary?: string
  agent?: string
  role?: string
  model?: string
  /** Stages that name the same actor share one session and run serially. Only
   * an explicit actor opts in; role still selects the model. */
  actor?: string
  /** The concrete output this step must produce, appended to its prompt. */
  deliverable?: string
  /** When the step may stop; appended to its prompt. */
  stop?: string
  /** Optional per-step time budget. Overrun marks the step incomplete, not failed. */
  budgetMs?: number
  deps?: string[]
}

export type StageStatus = "pending" | "running" | "done" | "failed" | "incomplete"

export interface StageState extends StageSpec {
  status: StageStatus
  cached?: boolean
  sessionID?: string
  /** First message of this stage's turn in the (possibly reused) session. */
  boundary?: string
  durationMs?: number
  tokens?: { input: number; output: number }
  cost?: number
  error?: string
}

/** Validates declared stages and returns them in declaration order. */
export function normalizeStages(specs: StageSpec[]): StageSpec[] {
  if (!Array.isArray(specs) || specs.length === 0) throw new Error("plan(): pass a non-empty array of stages")
  const seen = new Set<string>()
  for (const spec of specs) {
    if (!spec || typeof spec.id !== "string" || spec.id.trim() === "") throw new Error("plan(): every stage needs a non-empty id")
    if (seen.has(spec.id)) throw new Error(`plan(): duplicate stage id "${spec.id}"`)
    seen.add(spec.id)
  }
  for (const spec of specs) {
    for (const dep of spec.deps ?? []) {
      if (!seen.has(dep)) throw new Error(`plan(): stage "${spec.id}" depends on unknown stage "${dep}"`)
      if (dep === spec.id) throw new Error(`plan(): stage "${spec.id}" depends on itself`)
    }
    if (
      spec.budgetMs !== undefined &&
      !(typeof spec.budgetMs === "number" && Number.isFinite(spec.budgetMs) && spec.budgetMs > 0)
    ) {
      throw new Error(`plan(): stage "${spec.id}" budgetMs must be a positive number of milliseconds`)
    }
  }
  assertAcyclic(specs)
  return specs
}

function assertAcyclic(specs: StageSpec[]) {
  const byID = new Map(specs.map((spec) => [spec.id, spec]))
  const visiting = new Set<string>()
  const done = new Set<string>()
  const visit = (id: string) => {
    if (done.has(id)) return
    if (visiting.has(id)) throw new Error(`plan(): dependency cycle through "${id}"`)
    visiting.add(id)
    for (const dep of byID.get(id)?.deps ?? []) visit(dep)
    visiting.delete(id)
    done.add(id)
  }
  for (const spec of specs) visit(spec.id)
}

export function label(stage: StageSpec | StageState): string {
  const detail = stage.role ?? stage.model
  const who = [stage.agent, detail, stage.actor ? `@${stage.actor}` : undefined].filter(Boolean).join(" · ")
  const head = who ? `${stage.id} (${who})` : stage.id
  return stage.summary ? `${head} — ${stage.summary}` : head
}

/** Indented flow: each stage sits under its first dependency, extra deps noted. */
export function renderFlow(stages: StageState[]): string {
  const byID = new Map(stages.map((stage) => [stage.id, stage]))
  const children = new Map<string, StageState[]>()
  const roots: StageState[] = []
  for (const stage of stages) {
    const deps = stage.deps ?? []
    const parent = deps.find((dep) => byID.has(dep))
    if (parent) children.set(parent, [...(children.get(parent) ?? []), stage])
    else roots.push(stage)
  }

  const line = (stage: StageState) => {
    const extra = (stage.deps ?? []).slice(1)
    return label(stage) + (extra.length > 0 ? `  [joins ${extra.join(", ")}]` : "")
  }
  const lines: string[] = []
  const walk = (stage: StageState, prefix: string, branch: string, last: boolean) => {
    lines.push(`${prefix}${branch}${line(stage)}`)
    const kids = children.get(stage.id) ?? []
    const childPrefix = prefix + (branch === "" ? "" : last ? "   " : "│  ")
    kids.forEach((child, index) => walk(child, childPrefix, index === kids.length - 1 ? "└─ " : "├─ ", index === kids.length - 1))
  }
  const rootsLast = roots.length - 1
  roots.forEach((root, index) => walk(root, "", roots.length > 1 ? (index === rootsLast ? "└─ " : "├─ ") : "", index === rootsLast))
  return lines.join("\n")
}

/** Display columns, so a box built with CJK text keeps its borders aligned. */
export function textWidth(text: string): number {
  let width = 0
  for (const char of text) width += WIDE.test(char) ? 2 : 1
  return width
}

const WIDE =
  /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F300}-\u{1FAFF}]/u

function clip(text: string, max: number): string {
  if (textWidth(text) <= max) return text
  let out = ""
  let width = 0
  for (const char of text) {
    const next = textWidth(char)
    if (width + next > max - 1) break
    out += char
    width += next
  }
  return `${out}…`
}

const UP = 1
const DOWN = 2
const LEFT = 4
const RIGHT = 8
const TILE: Record<number, string> = {
  [UP]: "│",
  [DOWN]: "│",
  [LEFT]: "─",
  [RIGHT]: "─",
  [UP | DOWN]: "│",
  [LEFT | RIGHT]: "─",
  [DOWN | RIGHT]: "┌",
  [DOWN | LEFT]: "┐",
  [UP | RIGHT]: "└",
  [UP | LEFT]: "┘",
  [UP | DOWN | RIGHT]: "├",
  [UP | DOWN | LEFT]: "┤",
  [DOWN | LEFT | RIGHT]: "┬",
  [UP | LEFT | RIGHT]: "┴",
  [UP | DOWN | LEFT | RIGHT]: "┼",
}

/** Dependency levels by longest path from a root: stages in the same level can
 * run in parallel; a stage sits one level past its deepest prerequisite. */
export function levelsOf(stages: StageSpec[]): StageSpec[][] {
  const byID = new Map(stages.map((stage) => [stage.id, stage]))
  const level = new Map<string, number>()
  const depth = (id: string): number => {
    const known = level.get(id)
    if (known !== undefined) return known
    level.set(id, 0) // a declared plan is acyclic; this also stops a cycle recursing
    const deps = (byID.get(id)?.deps ?? []).filter((dep) => byID.has(dep))
    const value = deps.length > 0 ? Math.max(...deps.map(depth)) + 1 : 0
    level.set(id, value)
    return value
  }
  const levels: StageSpec[][] = []
  for (const stage of stages) (levels[depth(stage.id)] ??= []).push(stage)
  return levels
}

/** Box-and-arrow chart for the plan the user is asked to approve: one row of
 * boxes per dependency level, stages of the same level side by side. `summaryMax`
 * clips the line under the id; 0 draws bare ids, for a narrow terminal or question. */
export function renderChart(stages: StageSpec[], summaryMax = 24): string {
  if (stages.length === 0) return ""
  const levels = levelsOf(stages)

  const GAP = 4
  const boxes = levels.map((row) =>
    row.map((stage) => {
      const lines = [stage.id, ...(summaryMax > 0 && stage.summary ? [clip(stage.summary, summaryMax)] : [])]
      return { stage, lines, w: Math.max(...lines.map(textWidth)) + 4, x: 0, cx: 0 }
    }),
  )
  const widths = boxes.map((row) => row.reduce((sum, box) => sum + box.w, 0) + GAP * (row.length - 1))
  const width = Math.max(...widths)
  boxes.forEach((row, index) => {
    let x = Math.floor((width - widths[index]) / 2)
    for (const box of row) {
      box.x = x
      box.cx = x + Math.floor(box.w / 2)
      x += box.w + GAP
    }
  })
  // A single stage under a single parent sits exactly on its centre column, so a
  // straight chain stays a straight line instead of jogging one cell.
  boxes.forEach((row, index) => {
    if (index === 0 || row.length !== 1) return
    const child = row[0]
    const parents = boxes[index - 1].filter((parent) => (child.stage.deps ?? []).includes(parent.stage.id))
    if (parents.length !== 1) return
    const x = Math.max(0, Math.min(width - child.w, parents[0].cx - Math.floor(child.w / 2)))
    child.x = x
    child.cx = x + Math.floor(child.w / 2)
  })

  const out: string[] = []
  boxes.forEach((row, index) => {
    const height = Math.max(...row.map((box) => box.lines.length)) + 2
    for (let line = 0; line < height; line++) {
      let text = ""
      let cursor = 0
      for (const box of row) {
        const inner = box.w - 2
        const content = line > 0 && line < height - 1 ? (box.lines[line - 1] ?? "") : ""
        const body =
          line === 0
            ? `┌${"─".repeat(inner)}┐`
            : line === height - 1
              ? `└${"─".repeat(inner)}┘`
              : `│ ${content}${" ".repeat(inner - 2 - textWidth(content))} │`
        text += `${" ".repeat(box.x - cursor)}${body}`
        cursor = box.x + box.w
      }
      out.push(text.trimEnd())
    }

    const children = boxes[index + 1] ?? []
    const linked = children.filter((child) =>
      (child.stage.deps ?? []).some((dep) => row.some((parent) => parent.stage.id === dep)),
    )
    if (linked.length === 0) return
    const feeding = row.filter((parent) =>
      linked.some((child) => (child.stage.deps ?? []).includes(parent.stage.id)),
    )

    const stem = new Map<number, number>()
    for (const parent of feeding) stem.set(parent.cx, UP | DOWN)
    out.push(tiles(stem, width))

    // One bus per level: separate chains on the same level would be joined by
    // a horizontal line, which a linear workflow never shows.
    const bus = new Map<number, number>()
    const columns = [...feeding.map((parent) => parent.cx), ...linked.map((child) => child.cx)]
    const left = Math.min(...columns)
    const right = Math.max(...columns)
    for (let x = left; x <= right; x++) bus.set(x, (x > left ? LEFT : 0) | (x < right ? RIGHT : 0))
    for (const parent of feeding) bus.set(parent.cx, (bus.get(parent.cx) ?? 0) | UP)
    for (const child of linked) bus.set(child.cx, (bus.get(child.cx) ?? 0) | DOWN)
    // A straight chain needs no bus row; it would only stretch the gap.
    if ([...bus.values()].some((mask) => (mask & (LEFT | RIGHT)) !== 0)) out.push(tiles(bus, width))

    const arrow = new Map<number, number>()
    for (const child of linked) arrow.set(child.cx, -1)
    out.push(tiles(arrow, width))
  })
  return out.join("\n")
}

function tiles(cells: Map<number, number>, width: number): string {
  let text = ""
  for (let x = 0; x < width; x++) text += (cells.get(x) ?? 0) === -1 ? "▼" : (TILE[cells.get(x) ?? 0] ?? " ")
  return text.trimEnd()
}

export function renderMermaid(stages: StageState[]): string {
  const nodes = stages.map((stage, index) => `  n${index}["${label(stage).replaceAll('"', "'")}"]`)
  const edges = stages.flatMap((stage, index) =>
    (stage.deps ?? []).map((dep) => {
      const parent = stages.findIndex((candidate) => candidate.id === dep)
      return parent >= 0 ? `  n${parent} --> n${index}` : undefined
    }),
  )
  return ["flowchart TD", ...nodes, ...edges.filter(Boolean)].join("\n")
}

const MARK: Record<StageStatus, string> = { pending: "·", running: "▶", done: "✓", failed: "✗", incomplete: "◑" }

export function renderStatus(stages: StageState[]): string {
  const done = stages.filter((stage) => stage.status === "done").length
  const failed = stages.filter((stage) => stage.status === "failed").length
  const incomplete = stages.filter((stage) => stage.status === "incomplete").length
  const head = `progress ${done + failed + incomplete}/${stages.length}${incomplete ? ` · ${incomplete} incomplete` : ""}`
  const lines = stages.map((stage) => {
    const mark = stage.status === "done" && stage.cached ? "↺" : MARK[stage.status]
    const bits = [mark, stage.id.padEnd(22), stage.agent ?? ""].filter(Boolean).join(" ")
    const stats = [
      stage.cached ? "cached" : stage.status === "done" && stage.durationMs !== undefined ? `${(stage.durationMs / 1000).toFixed(1)}s` : "",
      stage.status === "incomplete"
        ? `incomplete${stage.budgetMs ? ` · budget ${Math.max(1, Math.round(stage.budgetMs / 1000))}s` : ""}`
        : "",
      stage.tokens && stage.tokens.output > 0 ? `${stage.tokens.output} out-tok` : "",
      stage.error ? `error: ${stage.error.slice(0, 80)}` : "",
    ]
      .filter(Boolean)
      .join(" · ")
    return `  ${bits}${stats ? `  ${stats}` : ""}`
  })
  return [head, ...lines].join("\n")
}
