import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { For, Show, createSignal } from "solid-js"
import { WorkflowRpc, type RunSnapshot } from "./src/rpc"

const PANEL = "workflow.run"
const [runs, setRuns] = createSignal<Record<string, RunSnapshot>>({})
const [now, setNow] = createSignal(Date.now())

const MARK: Record<string, string> = { pending: "·", running: "▶", done: "✓", failed: "✗" }
const LABEL: Record<string, string> = { running: "运行中", done: "已完成", failed: "失败" }

function progressBar(done: number, total: number): string {
  const width = 16
  if (total === 0) return `[${"-".repeat(width)}]`
  const filled = Math.round((done / total) * width)
  return `[${"=".repeat(filled)}${"-".repeat(width - filled)}]`
}

function seconds(ms: number | undefined): string {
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

    const color = (key: string) => context.theme?.text?.[key] ?? undefined

    const Panel = (props: { panel: any }) => {
      const run = () => runs()[props.panel.sessionID]
      const finished = () =>
        run()?.stages.filter((stage) => stage.status === "done" || stage.status === "failed").length ?? 0
      const total = () => run()?.stages.length ?? 0
      const elapsed = (stage: any) =>
        stage.status === "running" && run()?.startedAt
          ? `${Math.max(0, Math.round((now() - run()!.startedAt) / 1000))}s…`
          : stage.cached
            ? "cached"
            : seconds(stage.durationMs)

      return (
        <box flexDirection="column" padding={1}>
          <Show when={run()} fallback={<text fg={color("muted")}>没有正在运行或最近完成的工作流。</text>}>
            {(current) => (
              <box flexDirection="column">
                <box flexDirection="row" justifyContent="space-between">
                  <text fg={color("base")}>
                    {current().status === "running" ? "▶ 工作流运行中" : current().status === "done" ? "✓ 工作流已完成" : "✗ 工作流失败"}
                    {"  "}
                    {current().name}
                  </text>
                  <text fg={color("muted")}>
                    {finished()}/{total()} 阶段 · {current().agents} 个子代理 · {seconds(now() - current().startedAt)}
                  </text>
                </box>
                <text fg={color("base")}>
                  {progressBar(finished(), total())} {LABEL[current().status]}  模型 {current().model ?? "默认"}  并发{" "}
                  {current().concurrency}
                </text>
                <box flexDirection="column" paddingTop={1}>
                  <For each={current().stages}>
                    {(stage) => (
                      <box flexDirection="row">
                        <text fg={color("base")}>
                          {stage.cached ? "↺" : (MARK[stage.status] ?? "·")} {stage.id.padEnd(24)}
                        </text>
                        <text fg={color("muted")}>
                          [{stage.agent ?? "build"}
                          {stage.role ? ` · ${stage.role}` : stage.model ? ` · ${stage.model}` : ""}]
                        </text>
                        <text fg={color("muted")}>
                          {`  ${elapsed(stage)}`}
                          {stage.tokens && stage.tokens.output > 0 ? `  ${stage.tokens.output} tok` : ""}
                          {stage.error ? `  ${stage.error.slice(0, 50)}` : ""}
                        </text>
                      </box>
                    )}
                  </For>
                </box>
                <box flexDirection="row" paddingTop={1}>
                  <text fg={color("muted")}>
                    会话 {props.panel.sessionID.slice(0, 14)}… · 结果在最后一条工具输出里 · Esc 关闭
                  </text>
                </box>
              </box>
            )}
          </Show>
        </box>
      )
    }

    const Strip = (props: { sessionID?: string }) => {
      const run = () => runs()[props.sessionID ?? ""]
      const finished = () =>
        run()?.stages.filter((stage) => stage.status === "done" || stage.status === "failed").length ?? 0
      const running = () => run()?.stages.find((stage) => stage.status === "running")
      const fresh = () => {
        const current = run()
        if (!current) return false
        return current.status === "running" || !current.finishedAt || now() - current.finishedAt < 10 * 60_000
      }
      return (
        <Show when={fresh() && run()}>
          <box flexDirection="row" paddingLeft={1}>
            <text fg={color("muted")}>
              {run()!.status === "running" ? "▶" : run()!.status === "done" ? "✓" : "✗"} {run()!.name}{" "}
              {progressBar(finished(), run()!.stages.length)} {finished()}/{run()!.stages.length}
              {running() ? `  ${running()!.id}` : ""}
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
