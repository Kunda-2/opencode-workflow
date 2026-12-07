import { Plugin } from "@opencode/plugin/tui"
import { For, Show, createSignal } from "solid-js"
import { WorkflowRpc, type RunSnapshot } from "./src/rpc"

const PANEL = "workflow.run"
const [runs, setRuns] = createSignal<Record<string, RunSnapshot>>({})
const [now, setNow] = createSignal(Date.now())

const MARK: Record<string, string> = { pending: "○", running: "◐", done: "●", failed: "✗" }
const HEAD: Record<string, string> = { running: "运行中", done: "已完成", failed: "失败" }

function dots(done: number, total: number): string {
  if (total === 0) return ""
  const shown = Math.min(total, 12)
  const filled = Math.round((done / total) * shown)
  return "●".repeat(filled) + "○".repeat(shown - filled)
}

function elapsed(ms: number | undefined): string {
  return ms === undefined ? "" : `${(ms / 1000).toFixed(1)}s`
}

export default Plugin.define({
  id: "workflow.tui",
  setup(context: any) {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    const rpc = context.client.rpc(WorkflowRpc)
    const stop = rpc.events.on("progress", (event: any) => {
      try {
        const run = JSON.parse(event.data.run) as RunSnapshot
        setRuns((previous) => ({ ...previous, [run.sessionID]: run }))
        const route = context.ui.router.current?.()
        if (run.status === "running" && route?.type === "session" && route.sessionID === run.sessionID) {
          context.ui.panel.open(PANEL)
        }
      } catch {
        // a malformed snapshot must not break the TUI
      }
    })

    const fg = (key: string) => context.theme?.text?.[key] ?? undefined
    const stageColor = (stage: any) =>
      stage.status === "running" ? fg("action") : stage.status === "done" ? fg("done") : stage.status === "failed" ? fg("removed") : fg("faint")

    const Panel = (props: { panel: any }) => {
      const run = () => runs()[props.panel.sessionID]
      const [selected, setSelected] = createSignal(0)
      const stages = () => run()?.stages ?? []
      const finished = () => stages().filter((stage) => stage.status === "done" || stage.status === "failed").length
      const current = () => Math.max(0, Math.min(selected(), stages().length - 1))

      const move = (delta: number) => {
        if (stages().length === 0) return
        setSelected((index) => Math.max(0, Math.min(stages().length - 1, index + delta)))
      }
      const openSelected = () => {
        const stage = stages()[current()]
        if (!stage?.sessionID) {
          context.ui.toast.show({ message: `阶段 ${stage?.id ?? ""} 还没有可查看的会话`, variant: "info" })
          return
        }
        props.panel.close?.()
        context.ui.router.navigate({ type: "session", sessionID: stage.sessionID })
      }

      context.keymap.layer(() => ({
        mode: "global",
        commands: [
          { id: "workflow.panel.down", bind: "down", run: () => void move(1) },
          { id: "workflow.panel.up", bind: "up", run: () => void move(-1) },
          { id: "workflow.panel.open", bind: "return", run: openSelected },
          { id: "workflow.panel.close", bind: "escape", run: () => props.panel.close?.() },
        ],
      }))

      return (
        <box flexDirection="column" borderStyle="single" borderColor={context.theme?.border?.base ?? undefined} paddingLeft={1} paddingRight={1}>
          <Show when={run()} fallback={<text fg={fg("muted")}>没有正在运行或最近完成的工作流。</text>}>
            {(view) => (
              <box flexDirection="column">
                <box flexDirection="row" justifyContent="space-between">
                  <box flexDirection="row">
                    <text fg={fg("base")}>{view().name}</text>
                    <text fg={fg("muted")}>{"  "}{HEAD[view().status]}</text>
                  </box>
                  <text fg={fg("muted")}>
                    {dots(finished(), stages().length)} {finished()}/{stages().length} · {view().agents} 个子代理
                  </text>
                </box>
                <text fg={fg("faint")}>
                  {view().model ?? "默认模型"} · 并发 {view().concurrency}
                </text>
                <box flexDirection="column" paddingTop={1}>
                  <For each={stages()}>
                    {(stage, index) => (
                      <box flexDirection="row">
                        <text fg={fg("base")}>{index() === current() ? "▸ " : "  "}</text>
                        <text fg={index() === current() ? fg("base") : fg("muted")}>
                          {stage.id.padEnd(22)}
                        </text>
                        <text fg={stageColor(stage)}>{stage.cached ? "↺ " : `${MARK[stage.status] ?? "○"} `}</text>
                        <text fg={fg("muted")}>
                          {stage.agent ?? "build"}
                          {stage.role ? `·${stage.role}` : ""}
                          {"  "}
                          {stage.cached
                            ? "cached"
                            : stage.status === "running"
                              ? `${Math.max(0, Math.round((now() - (run()?.startedAt ?? now())) / 1000))}s…`
                              : elapsed(stage.durationMs)}
                          {stage.tokens?.output ? `  ${stage.tokens.output} tok` : ""}
                          {stage.error ? `  ${stage.error.slice(0, 40)}` : ""}
                        </text>
                      </box>
                    )}
                  </For>
                </box>
                <text fg={fg("faint")}>↑↓ 选择 · Enter 查看子会话 · Esc 关闭</text>
              </box>
            )}
          </Show>
        </box>
      )
    }

    const Strip = (props: { sessionID?: string }) => {
      const run = () => runs()[props.sessionID ?? ""]
      const running = () => run()?.status === "running"
      const finished = () =>
        run()?.stages.filter((stage) => stage.status === "done" || stage.status === "failed").length ?? 0
      return (
        <Show when={running()}>
          <box flexDirection="row" paddingLeft={1}>
            <text fg={fg("muted")}>
              ◐ {run()!.name} {dots(finished(), run()!.stages.length)} {finished()}/{run()!.stages.length} ·{" "}
              {run()!.stages.find((stage) => stage.status === "running")?.id ?? ""}
            </text>
          </box>
        </Show>
      )
    }

    const unregisterStrip = context.ui.slot({
      append: "session.composer.top",
      render: (input: any) => <Strip sessionID={input?.sessionID} />,
    })

    const unregisterPanel = context.ui.slot({
      append: "session.panel",
      render: (panel: any) => (panel.name === PANEL ? <Panel panel={panel} /> : null),
    })

    const unregisterCommands = context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "workflow.panel",
          title: "工作流面板",
          group: "Workflow",
          palette: true,
          slash: { name: "workflow-panel" },
          run: () => {
            const route = context.ui.router.current?.()
            if (route?.type === "session") context.ui.panel.open(PANEL)
            else context.ui.toast.show({ message: "先打开一个会话", variant: "warning" })
          },
        },
      ],
      bindings: ["workflow.panel"],
    }))

    return () => {
      clearInterval(timer)
      stop?.()
      unregisterStrip?.()
      unregisterPanel?.()
      unregisterCommands?.()
    }
  },
})
