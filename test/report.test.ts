import { expect, test } from "bun:test"
import { normalizeStages } from "../src/diagram"
import { formatRun, stringifyReport } from "../src/report"

const stages = () =>
  normalizeStages([
    { id: "plan", agent: "build" },
    { id: "review", role: "review", deps: ["plan"] },
  ]).map((spec, index) => ({
    ...spec,
    status: index === 0 ? ("done" as const) : ("pending" as const),
    durationMs: index === 0 ? 1200 : undefined,
    tokens: { input: 5, output: 6 },
  }))

test("the run output carries the header, plan, mermaid, status and report", () => {
  const out = formatRun({
    name: "review",
    durationMs: 2500,
    model: "p/fast",
    concurrency: 2,
    agents: 1,
    commands: 1,
    stages: stages(),
    logs: ["step one"],
    report: { ok: true },
  })

  expect(out.split("\n")[0]).toBe(
    "review: ok in 2.5s, model p/fast, concurrency 2, 1 agent(s), 1 command(s)",
  )
  expect(out).toContain("plan (build)")
  expect(out).toContain("```mermaid")
  expect(out).toContain("n0 --> n1")
  expect(out).toContain("progress 1/2")
  expect(out).toContain('"ok": true')
  expect(out.endsWith("log:\nstep one")).toBe(true)
})

test("a run without stages and logs stays short", () => {
  const out = formatRun({
    name: "quick",
    durationMs: 100,
    concurrency: 4,
    agents: 0,
    commands: 0,
    stages: [],
    logs: [],
    report: "plain text",
  })
  expect(out).toBe("quick: ok in 0.1s, model (agent default), concurrency 4, 0 agent(s), 0 command(s)\n\nreport:\nplain text")
})

test("stringifyReport handles undefined and unserializable values", () => {
  expect(stringifyReport(undefined)).toBe("(no report)")
  expect(stringifyReport("x")).toBe("x")
  const circular: Record<string, unknown> = {}
  circular.self = circular
  expect(stringifyReport(circular)).toBe("[object Object]")
})
