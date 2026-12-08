import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { startMockLLM, type MockLLM } from "./mock-llm"

const PLUGIN_DIR = resolve(import.meta.dir, "../..")
const OPENCODE = Bun.which("opencode")

let mock: MockLLM | undefined
afterEach(() => {
  mock?.stop()
  mock = undefined
})

interface RunResult {
  code: number
  output: string
}

/** Runs a real `opencode run --standalone` against a private config and data dir. */
async function runOpencode(mockURL: string, message: string, reuseRoot?: string): Promise<RunResult & { root: string }> {
  const root = reuseRoot ?? mkdtempSync(join(tmpdir(), "owf-e2e-"))
  const config = join(root, "config", "opencode")
  const work = join(root, "work")
  mkdirSync(config, { recursive: true })
  mkdirSync(work, { recursive: true })
  Bun.spawnSync(["git", "init", "-q"], { cwd: work })

  writeFileSync(
    join(config, "opencode.json"),
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        model: "mock/mock",
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
        providers: {
          mock: {
            name: "Mock",
            env: ["MOCK_API_KEY"],
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: mockURL },
            models: { mock: { name: "Mock", capabilities: { tools: true } } },
          },
        },
        plugins: [PLUGIN_DIR],
      },
      null,
      2,
    ),
  )

  const child = Bun.spawn(
    [OPENCODE!, "run", "--standalone", "--auto", "-m", "mock/mock", "--format", "json", message],
    {
      cwd: work,
      env: {
        ...process.env,
        MOCK_API_KEY: "x",
        XDG_CONFIG_HOME: join(root, "config"),
        XDG_DATA_HOME: join(root, "data"),
        XDG_STATE_HOME: join(root, "state"),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const timer = setTimeout(() => child.kill("SIGKILL"), 90_000)
  const output = (await new Response(child.stdout).text()) + (await new Response(child.stderr).text())
  const code = await child.exited
  clearTimeout(timer)
  return { code, output, root }
}

const skip = OPENCODE ? false : "opencode binary is not on PATH"

/** A stage session: the stage prompt is its user message, it has no tool call
 * or tool result, and it is not the session-title agent. */
function isChildCall(body: any): boolean {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  if (messages.some((message: any) => message.tool_calls || message.role === "tool")) return false
  const system = messages.find((message: any) => message.role === "system")
  if (JSON.stringify(system?.content ?? "").includes("You name conversations")) return false
  return messages.some(
    (message: any) =>
      message.role === "user" &&
      (JSON.stringify(message.content).includes("STAGE_TASK") || JSON.stringify(message.content).includes("SLOW_TASK")),
  )
}

test(
  "a sequential workflow runs end to end and returns only the report to the parent",
  async () => {
    mock = startMockLLM()
    const { code, output } = await runOpencode(mock.url, "run the audit")

    expect(code).toBe(0)
    expect(output).toContain("e2e: ok in")
    expect(output.split("CHILD_OUTPUT").length - 1).toBeGreaterThanOrEqual(2)
    expect(output).toContain("WORKFLOW_FINISHED: ok")

    const calls = mock.requests
    const children = calls.filter(isChildCall)
    expect(children).toHaveLength(2)
    // Each child only sees its own task: no parent prompt, no sibling result.
    for (const child of children) {
      const text = JSON.stringify(child)
      expect(text).not.toContain("run the audit")
      expect(text).not.toContain("WORKFLOW_FINISHED")
      expect(text).not.toContain("CHILD_OUTPUT")
    }

    // The parent only learns about the stages through the tool result, and the
    // synthetic progress does not flood its context (plan + final status max).
    const final = calls.at(-1)!
    expect(JSON.stringify(final)).toContain("CHILD_OUTPUT")
    const userMessages = (final.messages ?? []).filter((message: any) => message.role === "user")
    expect(userMessages.length).toBeLessThanOrEqual(3)
  },
  120_000,
)

test(
  "stages sharing an actor reuse one session and keep per-turn message boundaries",
  async () => {
    mock = startMockLLM()
    const { code, output } = await runOpencode(mock.url, "actor run")

    expect(code).toBe(0)
    expect(output).toContain("e2e: ok in")
    expect(output).toContain("WORKFLOW_FINISHED: ok")

    const children = mock.requests.filter(isChildCall)
    expect(children).toHaveLength(2)
    // The second stage's request runs in the session the first stage opened, so
    // it sees that earlier turn; a fresh session would not.
    expect(JSON.stringify(children[1])).toContain("STAGE_TASK one")
    expect(JSON.stringify(children[1])).toContain("STAGE_TASK two")

    // The script checked both results carry distinct msg_ boundaries; the tool
    // result with those ids reaches the parent.
    const final = JSON.stringify(mock.requests.at(-1))
    expect(final).toContain("msg_")
    expect(final).toContain("boundaries")
  },
  120_000,
)

test(
  "a stage over budget is incomplete; B does not start and C keeps its result",
  async () => {
    mock = startMockLLM()
    const { code, output } = await runOpencode(mock.url, "budget run")

    expect(code).toBe(0)
    expect(output).toContain("WORKFLOW_FINISHED: ok")

    const children = mock.requests.filter(isChildCall).map((body) => JSON.stringify(body))
    expect(children.some((body) => body.includes("SLOW_TASK"))).toBe(true)
    expect(children.some((body) => body.includes("STAGE_TASK c"))).toBe(true)
    // B depends on the incomplete A, so it never gets a model call.
    expect(children.some((body) => body.includes("STAGE_TASK b"))).toBe(false)

    // The parent learned the run was incomplete, not successful, and C stayed done.
    const final = JSON.stringify(mock.requests.at(-1))
    expect(final).toContain("incomplete")
    expect(final).toContain("not a pass")
    expect(final).toContain("✓ c")
  },
  120_000,
)

test(
  "parallel fan-out aggregates every stage into one report",
  async () => {
    mock = startMockLLM()
    const { code, output } = await runOpencode(mock.url, "parallel review")

    expect(code).toBe(0)
    expect(output).toContain("e2e: ok in")
    const children = mock.requests.filter(isChildCall)
    expect(children).toHaveLength(2)
    expect(children.every((body) => JSON.stringify(body).includes("STAGE_TASK")))

    expect(JSON.stringify(mock.requests.at(-1))).toContain("CHILD_OUTPUT")
    expect(output).toContain("WORKFLOW_FINISHED: ok")
  },
  120_000,
)

if (skip) test.skip("e2e needs the opencode binary", () => {})

test(
  "a failed run resumes and skips the stages that already finished",
  async () => {
    mock = startMockLLM({ failStageOnce: true })
    const first = await runOpencode(mock.url, "run the audit")

    expect(first.output).toContain("e2e failed after")
    const firstChildren = mock.requests.filter(isChildCall).map((body) => JSON.stringify(body))
    expect(firstChildren.filter((text) => text.includes("STAGE_TASK one"))).toHaveLength(1)
    expect(firstChildren.filter((text) => text.includes("STAGE_TASK two"))).toHaveLength(1)

    const second = await runOpencode(mock.url, "run the audit", first.root)
    expect(second.output).toContain("e2e: ok in")
    expect(second.output).toContain("resumed 1 stage(s)")
    expect(second.output).toContain("cached")
    expect(second.output).toContain("WORKFLOW_FINISHED: ok")

    const allChildren = mock.requests.filter(isChildCall).map((body) => JSON.stringify(body))
    // stage one stayed cached; only stage two ran again
    expect(allChildren.filter((text) => text.includes("STAGE_TASK one"))).toHaveLength(1)
    expect(allChildren.filter((text) => text.includes("STAGE_TASK two"))).toHaveLength(2)
  },
  180_000,
)
