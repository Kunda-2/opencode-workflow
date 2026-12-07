import { Plugin } from "@opencode/plugin/tui"
import { For, Show, createSignal } from "solid-js"
import { WorkflowRpc, type RunSnapshot } from "./src/rpc"

const PANEL = "workflow.run"
const [runs, setRuns] = createSignal<Record<string, RunSnapshot>>({})
const [now, setNow] = createSignal(Date.now())
const [selected, setSelected] = createSignal(0)

const MARK: Record<string, string> = { pending: "○", running: "◐", done: "●", failed: "✗" }
const HEAD: Record<string, string> = { running: "运行中", done: "已完成", failed: "失败" }

function dots(done: number, total: number): string {
  if (!total) return ""
  const shown = Math.min(total, 12)
  const filled = Math.round((done / total) * shown)
  return "●".repeat(filled) + "○".repeat(shown - filled)
}

function secs(ms: number | undefined): string {
  return ms === undefined || ms === null ? "" : `${(ms / 1000).toFixed(1)}s`
}

export default Plugin.define({
  id: "workflow.tui",
  setup(context: any) {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    const fg = (key: string) => context.theme?.text?.[key] ?? undefined
    const rpc = context.client.rpc(WorkflowRpc)

    const stop = rpc.events.on("progress", (event: any) => {
      try {
        const run = JSON.parse(event.data.run) as RunSnapshot
        setRuns((previous) => ({ ...previous, [run.sessionID]: run }))
        setSelected(0)
        const route = context.ui.router.current?.()
        if (run.status === "running" && route?.type === "session" && route.sessionID === run.sessionID) {
          context.ui.panel.open(PANEL)
        }
      } catch {
        // a malformed snapshot must not break the TUI
      }
    })

    /** The whole panel is one column of pre-built strings: no mixed JSX children,
     * which is what crashed the slot renderer. */
    const lines = (sessionID: string | undefined): string[] => {
      const run = sessionID ? runs()[sessionID] : undefined
      if (!run) return ["没有正在运行或最近完成的工作流。"]
      const stages = Array.isArray(run.stages) ? run.stages : []
      const finished = stages.filter((stage) => stage.status === "done" || stage.status === "failed").length
      const out: string[] = []
      out.push(`${run.name}  ${HEAD[run.status] ?? run.status}`)
      out.push(`${dots(finished, stages.length)} ${finished}/${stages.length} · ${run.agents} 子代理 · ${run.model ?? "默认模型"} · 并发 ${run.concurrency}`)
      out.push("")
      stages.forEach((stage, index) => {
        const cursor = index === Math.min(selected(), stages.length - 1) ? "▸" : " "
        const mark = stage.cached ? "↺" : (MARK[stage.status] ?? "○")
        const agent = stage.agent ?? "build"
        const detail = stage.role ? `${agent}·${stage.role}` : agent
        const time =
          stage.status === "running"
            ? `${Math.max(0, Math.round((now() - run.startedAt) / 1000))}s…`
            : stage.cached
              ? "cached"
              : secs(stage.durationMs)
        const tokens = stage.tokens?.output ? `${stage.tokens.output} tok` : ""
        const error = stage.error ? stage.error.slice(0, 40) : ""
        out.push(`${cursor} ${mark} ${String(stage.id ?? "").padEnd(22)} ${detail}  ${[time, tokens, error].filter(Boolean).join("  ")}`)
      })
      out.push("")
      out.push("↑↓ 选择 · Enter 查看子会话 · Esc 关闭")
      return out
    }

    const Panel = (props: { panel: any }) => (
      <box flexDirection="column" paddingLeft={1} paddingRight={1} paddingTop={1}>
        <Show when={runs()[props.panel.sessionID]} fallback={<text fg={fg("muted")}>没有正在运行或最近完成的工作流。</text>}>
          <text fg={fg("base")}>{lines(props.panel.sessionID)[0]}</text>
          <text fg={fg("muted")}>{lines(props.panel.sessionID)[1]}</text>
          <For each={lines(props.panel.sessionID).slice(2, -1)}>
            {(line) => <text fg={fg("base")}>{line}</text>}
          </For>
          <text fg={fg("faint")}>{lines(props.panel.sessionID).at(-1)}</text>
        </Show>
      </box>
    )

    const Strip = (props: { sessionID?: string }) => {
      const run = () => (props.sessionID ? runs()[props.sessionID] : undefined)
      const active = () => run()?.status === "running"
      const finished = () =>
        run()?.stages?.filter((stage) => stage.status === "done" || stage.status === "failed").length ?? 0
      const runningID = () => run()?.stages?.find((stage) => stage.status === "running")?.id ?? ""
      const line = () => `◐ ${run()?.name ?? ""} ${dots(finished(), run()?.stages?.length ?? 0)} ${finished()}/${run()?.stages?.length ?? 0} · ${runningID()}`
      return (
        <Show when={active()}>
          <text fg={fg("muted")}>{line()}</text>
        </Show>
      )
    }

    const unregisterStrip = context.ui.slot({
      append: "session.composer.top",
      render: (input: any) => <Strip sessionID={input?.sessionID} />,
    })

    const unregisterPanel = context.ui.slot({
      append: "session.panel",
      render: (panel: any) => (panel?.name === PANEL ? <Panel panel={panel} /> : <box />),
    })

    const currentStage = () => {
      const route = context.ui.router.current?.()
      const run = route?.type === "session" ? runs()[route.sessionID] : undefined
      const stages = Array.isArray(run?.stages) ? run!.stages : []
      return stages[Math.min(selected(), stages.length - 1)]
    }
    const panelOpen = () => context.ui.panel.current?.()?.name === PANEL

    const unregisterKeys = context.keymap.layer(() => ({
      mode: "global",
      commands: [
        { id: "workflow.panel.down", bind: "down", run: () => void (panelOpen() && setSelected((i) => i + 1)) },
        { id: "workflow.panel.up", bind: "up", run: () => void (panelOpen() && setSelected((i) => Math.max(0, i - 1))) },
        {
          id: "workflow.panel.open",
          bind: "return",
          run: () => {
            if (!panelOpen()) return
            const stage = currentStage()
            if (!stage?.sessionID) {
              context.ui.toast.show({ message: `阶段 ${stage?.id ?? ""} 还没有可查看的会话`, variant: "info" })
              return
            }
            context.ui.panel.close?.()
            context.ui.router.navigate({ type: "session", sessionID: stage.sessionID })
          },
        },
        { id: "workflow.panel.close", bind: "escape", run: () => void (panelOpen() && context.ui.panel.close?.()) },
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
    }))

    return () => {
      clearInterval(timer)
      stop?.()
      unregisterStrip?.()
      unregisterPanel?.()
      unregisterKeys?.()
    }
  },
})
