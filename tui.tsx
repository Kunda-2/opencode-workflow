import { Plugin } from "@opencode/plugin/tui"
import { For, Show, createSignal } from "solid-js"
import { label, renderFlow } from "./src/diagram"
import { WorkflowRpc, type RunSnapshot } from "./src/rpc"

const PANEL = "workflow.run"
const [runs, setRuns] = createSignal<Record<string, RunSnapshot>>({})
const [now, setNow] = createSignal(Date.now())
const [selected, setSelected] = createSignal(0)

const MARK: Record<string, string> = { pending: "○", running: "◐", done: "●", failed: "✗" }
const HEAD: Record<string, string> = { planned: "待确认", running: "运行中", done: "已完成", failed: "失败" }

function dots(done: number, total: number): string {
  if (!total) return ""
  const shown = Math.min(total, 12)
  const filled = Math.round((done / total) * shown)
  return "●".repeat(filled) + "○".repeat(shown - filled)
}

function secs(ms: number | undefined): string {
  return ms === undefined || ms === null ? "" : `${(ms / 1000).toFixed(1)}s`
}

/** The dependency tree with a status mark in front of every stage. */
function tree(stages: RunSnapshot["stages"], picked: number): string[] {
  const states = stages.map((stage) => ({ ...stage, status: stage.status }))
  return renderFlow(states as any).split("\n").map((line) => {
    const prefix = /^([│├└─ ]*)/.exec(line)?.[0] ?? ""
    const rest = line.slice(prefix.length)
    const index = stages.findIndex((stage) => rest.startsWith(label(stage as any)))
    const stage = stages[index]
    const mark = stage ? (stage.cached ? "↺" : (MARK[stage.status] ?? "○")) : " "
    const cursor = index === picked ? "▸" : " "
    return `${prefix}${cursor} ${mark} ${rest}`
  })
}

export default Plugin.define({
  id: "workflow.tui",
  setup(context: any) {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    const fg = (key: string) => context.theme?.text?.[key] ?? undefined
    const rpc = context.client.rpc(WorkflowRpc)
    // The session the user is looking at, learned from the composer slot; the
    // router route is not a reliable source for it.
    let activeSession: string | undefined

    const stop = rpc.events.on("progress", (event: any) => {
      try {
        const run = JSON.parse(event.data.run) as RunSnapshot
        setRuns((previous) => ({ ...previous, [run.sessionID]: run }))
        setSelected(0)
        if ((run.status === "planned" || run.status === "running") && run.sessionID === activeSession) {
          context.ui.panel.open(PANEL)
        }
      } catch {
        // a malformed snapshot must not break the TUI
      }
    })

    /** The whole panel is one column of pre-built strings: no mixed JSX children. */
    const lines = (sessionID: string | undefined): string[] => {
      const run = sessionID ? runs()[sessionID] : undefined
      if (!run) return ["这个会话还没有工作流。", "", "让助手先用 workflow_plan 创建一个。"]
      const stages = Array.isArray(run.stages) ? run.stages : []
      const finished = stages.filter((stage) => stage.status === "done" || stage.status === "failed").length
      const pick = stages.length ? Math.min(selected(), stages.length - 1) : -1
      const stage = stages[pick]

      const out: string[] = []
      out.push(`${run.name}  ${HEAD[run.status] ?? run.status}`)
      out.push(
        `${dots(finished, stages.length)} ${finished}/${stages.length} · ${run.model ?? "默认模型"} · 并发 ${run.concurrency}` +
          (run.agents ? ` · ${run.agents} 子代理` : ""),
      )
      out.push("")
      out.push(...tree(stages, pick))
      out.push("")
      if (stage) {
        const waits = stage.deps?.length ? `等待 ${stage.deps.join(", ")}` : "入口阶段"
        const time =
          stage.status === "running" && run.status === "running"
            ? `${Math.max(0, Math.round((now() - run.startedAt) / 1000))}s…`
            : stage.cached
              ? "cached"
              : secs(stage.durationMs)
        out.push(`▸ ${stage.id}  ${[stage.agent ?? "build", stage.role ?? stage.model ?? "", waits].filter(Boolean).join(" · ")}`)
        out.push(`  ${HEAD[stage.status] ?? stage.status}${time ? ` · ${time}` : ""}${stage.tokens?.output ? ` · ${stage.tokens.output} tok` : ""}`)
        if (stage.error) out.push(`  ${stage.error.slice(0, 60)}`)
      } else {
        out.push("（没有阶段）")
      }
      out.push("")
      out.push("↑↓ 选择 · Enter 查看子会话 · Esc 关闭 · /workflow-panel 重新打开")
      return out
    }

    const Panel = (props: { panel: any }) => (
      <box flexDirection="column" paddingLeft={1} paddingRight={1} paddingTop={1}>
        <Show when={runs()[props.panel.sessionID]}>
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
      activeSession = props.sessionID
      const run = () => (props.sessionID ? runs()[props.sessionID] : undefined)
      const active = () => run()?.status === "running" || run()?.status === "planned"
      const finished = () =>
        run()?.stages?.filter((stage) => stage.status === "done" || stage.status === "failed").length ?? 0
      const runningID = () => run()?.stages?.find((stage) => stage.status === "running")?.id ?? ""
      const head = () => (run()?.status === "planned" ? "○ 待确认 " : "◐ ")
      const line = () =>
        `${head()}${run()?.name ?? ""} ${dots(finished(), run()?.stages?.length ?? 0)} ${finished()}/${run()?.stages?.length ?? 0}${runningID() ? ` · ${runningID()}` : ""}`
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

    const panelOpen = () => {
      const current = context.ui.panel.current?.()
      return (typeof current === "string" ? current : current?.name) === PANEL
    }
    const currentStage = () => {
      const run = activeSession ? runs()[activeSession] : undefined
      const stages = Array.isArray(run?.stages) ? run!.stages : []
      return stages[Math.min(selected(), stages.length - 1)]
    }
    const openPanel = () => {
      const opened = context.ui.panel.open(PANEL)
      if (opened === false) context.ui.toast.show({ message: "先打开一个会话", variant: "warning" })
      return opened
    }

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
          run: openPanel,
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
