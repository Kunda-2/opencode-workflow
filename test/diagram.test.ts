import { expect, test } from "bun:test"
import { normalizeStages, renderFlow, renderMermaid, renderStatus, type StageState } from "../src/diagram"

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
