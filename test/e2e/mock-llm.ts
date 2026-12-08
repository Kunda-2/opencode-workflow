/**
 * Deterministic OpenAI-compatible endpoint for E2E tests.
 *
 * Behaviour is decided by the request body:
 *  - a message containing "STAGE_TASK" -> plain text "CHILD_OUTPUT"
 *  - a tool result present -> final assistant text "WORKFLOW_FINISHED: ok"
 *  - otherwise -> a tool call that starts a fixed workflow script
 *
 * Every request body is recorded so tests can assert on what each session saw.
 */
export interface MockLLM {
  url: string
  requests: any[]
  stop(): void
}

export function startMockLLM(options: { failStageOnce?: boolean } = {}): MockLLM {
  const requests: any[] = []
  // Fails the second stage for the whole first parent run, so the retries do not
  // mask it and a rerun has to resume from the journal.
  let runCalls = 0
  let failStageTwo = false

  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname.endsWith("/models")) {
        return Response.json({ object: "list", data: [{ id: "mock", object: "model" }] })
      }
      if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 })

      const body = await request.json()
      requests.push(body)
      const userText = lastUserText(body)
      const toolText = toolResults(body)

      if (userText.includes("SLOW_TASK")) {
        // Longer than the plan's 500ms budget, so the host has to interrupt it.
        await new Promise((resolve) => setTimeout(resolve, 2000))
        return sse([chunk({ role: "assistant", content: "CHILD_OUTPUT" }, null), chunk({}, "stop")])
      }
      if (userText.includes("STAGE_TASK")) {
        if (failStageTwo && userText.includes("STAGE_TASK two")) {
          return new Response("mock stage failure", { status: 400 })
        }
        return sse([chunk({ role: "assistant", content: "CHILD_OUTPUT" }, null), chunk({}, "stop")])
      }
      if (isTitleRequest(body)) {
        return sse([chunk({ role: "assistant", content: "mock title" }, null), chunk({}, "stop")])
      }

      // Plan and script are chosen from all user-role messages: the request that
      // carries the plan token ends with the tool result, not the user's words.
      // Exclude the system prompt, which may mention "parallel" itself.
      const userMessages = (body.messages ?? [])
        .filter((message: any) => message.role === "user")
        .map((message: any) => JSON.stringify(message.content))
        .join("\n")
      const parallel = /parallel/i.test(userMessages)
      const sharedActor = /actor run/i.test(userMessages)
      const budgetRun = /budget run/i.test(userMessages)
      const plan = parallel
        ? [{ id: "a" }, { id: "b" }]
        : sharedActor
          ? [
              { id: "a", actor: "shared" },
              { id: "b", actor: "shared", deps: ["a"] },
            ]
          : budgetRun
            ? [
                {
                  id: "a",
                  budgetMs: 500,
                  deliverable: "the slow task result",
                  stop: "when the slow task returns",
                },
                { id: "b", deps: ["a"] },
                { id: "c" },
              ]
            : [{ id: "a" }, { id: "b", deps: ["a"] }]
      const script = parallel
        ? [
            'const out = await parallel(["a", "b"], (id) => stage(id, "STAGE_TASK " + id))',
            "report({ texts: out.map((item) => item.text) })",
          ].join("\n")
        : budgetRun
          ? [
              'let first = ""',
              'try { await parallel(["a", "c"], (id) => stage(id, id === "a" ? "SLOW_TASK" : "STAGE_TASK c")) } catch (e) { first = String(e) }',
              'let second = ""',
              'try { await stage("b", "STAGE_TASK b") } catch (e) { second = String(e) }',
              "report({ first, second })",
            ].join("\n")
          : [
              'const one = await stage("a", "STAGE_TASK one")',
              'const two = await stage("b", "STAGE_TASK two")',
              ...(sharedActor
                ? [
                    'if (one.sessionID !== two.sessionID) throw new Error("actor did not reuse one session")',
                    'if (!one.boundary || !two.boundary) throw new Error("stage result has no message boundary")',
                    'if (one.boundary === two.boundary) throw new Error("reused stages share one boundary")',
                  ]
                : []),
              "report({ texts: [one.text, two.text], sessions: [one.sessionID, two.sessionID], boundaries: [one.boundary, two.boundary] })",
            ].join("\n")

      const token = /token: ([0-9a-f-]+)/.exec(toolText)?.[1]
      if (token && !/e2e: ok in|e2e failed after|e2e incomplete/.test(toolText)) {
        // second step: the plan is confirmed, start the run
        runCalls += 1
        failStageTwo = options.failStageOnce === true && runCalls === 1
        const args = JSON.stringify({ token, script, confirmed: true })
        return sse([
          chunk(
            {
              role: "assistant",
              content: null,
              tool_calls: [{ index: 0, id: "call_mock_2", type: "function", function: { name: "workflow", arguments: args } }],
            },
            null,
          ),
          chunk({}, "tool_calls"),
        ])
      }
      if (token) {
        return sse([chunk({ role: "assistant", content: "WORKFLOW_FINISHED: ok" }, null), chunk({}, "stop")])
      }

      // first step: create the plan (no confirmation needed in the mock run)
      const args = JSON.stringify({ name: "e2e", plan, ask: false, model: "mock/mock", concurrency: 2 })
      return sse([
        chunk(
          {
            role: "assistant",
            content: null,
            tool_calls: [{ index: 0, id: "call_mock_1", type: "function", function: { name: "workflow_plan", arguments: args } }],
          },
          null,
        ),
        chunk({}, "tool_calls"),
      ])
    },
  })

  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    requests,
    stop: () => server.stop(true),
  }
}

function toolResults(body: any): string {
  return (body?.messages ?? [])
    .filter((message: any) => message?.role === "tool")
    .map((message: any) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
    .join("\n")
}

function lastUserText(body: any): string {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const content = messages[index]?.content
    if (typeof content === "string") return content
    if (Array.isArray(content)) return content.map((part: any) => part?.text ?? "").join("\n")
  }
  return ""
}

function isTitleRequest(body: any): boolean {
  const system = (body?.messages ?? []).find((message: any) => message?.role === "system")
  return JSON.stringify(system?.content ?? "").includes("You name conversations")
}

function chunk(delta: Record<string, unknown>, finish: string | null) {
  return `data: ${JSON.stringify({
    id: "chatcmpl-mock",
    object: "chat.completion.chunk",
    created: 0,
    model: "mock",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`
}

function sse(lines: string[]) {
  return new Response(lines.join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  })
}

if (import.meta.main) {
  const mock = startMockLLM()
  console.log(`mock-llm on ${mock.url}`)
}
