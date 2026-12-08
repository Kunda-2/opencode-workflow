import { expect, test } from "bun:test"
import { normalizeStages, renderChart, renderFlow, renderMermaid, renderStatus, type StageState } from "../src/diagram"

const staged = (): StageState[] =>
  normalizeStages([
    { id: "plan", agent: "build" },
    { id: "a", agent: "review", role: "review", deps: ["plan"] },
    { id: "b", agent: "review", deps: ["plan"] },
    { id: "synth", agent: "build", deps: ["a", "b"] },
  ]).map((spec) => ({ ...spec, status: "pending" as const }))

test("plan validation rejects duplicates, unknown deps and cycles", () => {
  expect(() => normalizeStages([])).toThrow()
  expect(() => normalizeStages([{ id: "a" }, { id: "a" }])).toThrow("duplicate")
  expect(() => normalizeStages([{ id: "a", deps: ["x"] }])).toThrow("unknown stage")
  expect(() => normalizeStages([{ id: "a", deps: ["b"] }, { id: "b", deps: ["a"] }])).toThrow("cycle")
})

test("a stage budget must be a positive number of milliseconds", () => {
  expect(() => normalizeStages([{ id: "a", budgetMs: 0 }])).toThrow("budgetMs")
  expect(() => normalizeStages([{ id: "a", budgetMs: -1 }])).toThrow("budgetMs")
  expect(() => normalizeStages([{ id: "a", budgetMs: Number.NaN }])).toThrow("budgetMs")
  expect(normalizeStages([{ id: "a", budgetMs: 1500 }])[0].budgetMs).toBe(1500)
})

test("an incomplete stage is shown as incomplete and counted as settled", () => {
  const stages = normalizeStages([
    { id: "a", budgetMs: 1500 },
    { id: "b", deps: ["a"] },
  ]).map((spec) => ({ ...spec, status: "pending" as const }))
  stages[0].status = "incomplete"
  stages[0].error = "stage budget exceeded after 2s"
  const status = renderStatus(stages)
  expect(status.split("\n")[0]).toBe("progress 1/2 · 1 incomplete")
  expect(status).toContain("◑ a")
  expect(status).toContain("budget 2s")
  expect(status).toContain("stage budget exceeded")
  expect(status).toContain("· b")
})

test("the flow nests stages under their first dependency", () => {
  expect(renderFlow(staged()).split("\n")).toEqual([
    "plan (build)",
    "├─ a (review · review)",
    "│  └─ synth (build)  [joins b]",
    "└─ b (review)",
  ])
})

test("mermaid output has one node per stage and one edge per dependency", () => {
  const mermaid = renderMermaid(staged())
  expect(mermaid.startsWith("flowchart TD")).toBe(true)
  expect(mermaid.split("\n").filter((line) => line.includes('["'))).toHaveLength(4)
  expect(mermaid).toContain("n0 --> n1")
  expect(mermaid).toContain("n0 --> n2")
  expect(mermaid).toContain("n1 --> n3")
  expect(mermaid).toContain("n2 --> n3")
})

test("status lines carry the mark, timing and errors", () => {
  const stages = staged()
  stages[0].status = "done"
  stages[0].durationMs = 1500
  stages[0].tokens = { input: 10, output: 5 }
  stages[1].status = "running"
  stages[2].status = "failed"
  stages[2].error = "boom"

  const status = renderStatus(stages)
  expect(status.split("\n")[0]).toBe("progress 2/4")
  expect(status).toContain("✓ plan")
  expect(status).toContain("1.5s")
  expect(status).toContain("▶ a")
  expect(status).toContain("error: boom")
})

test("a declared actor is shown so shared sessions are visible in the plan", () => {
  const stages = normalizeStages([{ id: "a", agent: "build", actor: "reviewer" }]).map((spec) => ({
    ...spec,
    status: "pending" as const,
  }))
  expect(renderFlow(stages)).toBe("a (build · @reviewer)")
})

test("a stage summary is shown next to the stage in the flow and mermaid", () => {
  const stages = normalizeStages([{ id: "plan", agent: "build", summary: "列出调研维度" }]).map((spec) => ({
    ...spec,
    status: "pending" as const,
  }))
  expect(renderFlow(stages)).toBe("plan (build) — 列出调研维度")
  expect(renderMermaid(stages)).toContain('"plan (build) — 列出调研维度"')
})

test("the chart draws a box row per level, siblings side by side, arrows between", () => {
  const chart = renderChart([
    { id: "plan", summary: "定框架" },
    { id: "a", summary: "第一路", deps: ["plan"] },
    { id: "b", summary: "第二路", deps: ["plan"] },
    { id: "synth", deps: ["a", "b"] },
  ])
  const lines = chart.split("\n")
  expect(lines[0].trim()).toStartWith("┌")
  expect(lines.find((line) => line.includes("│ a ") && line.includes("│ b "))).toBeTruthy()
  expect(chart.split("▼")).toHaveLength(4) // three arrows
  expect(chart).toContain("定框架")
  expect(chart).toContain("│ synth")
})
