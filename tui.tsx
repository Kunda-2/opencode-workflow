import { Plugin } from "@opencode/plugin/tui"
import { For, Show, createSignal } from "solid-js"
import { label, levelsOf } from "./src/diagram"
import { WorkflowRpc, type RunSnapshot } from "./src/rpc"

const PANEL = "workflow.run"
const [runs, setRuns] = createSignal<Record<string, RunSnapshot>>({})
const [now, setNow] = createSignal(Date.now())
const [selected, setSelected] = createSignal(0)

const MARK: Record<string, string> = { pending: "○", running: "◐", done: "●", failed: "✗", incomplete: "◑" }
const HEAD: Record<string, string> = {
  planned: "待确认",
  running: "运行中",
  done: "已完成",
  failed: "失败",
  stopped: "已停止",
  incomplete: "未完成",
}

function dots(done: number, total: number): string {
  if (!total) return ""
  const shown = Math.min(total, 12)
  const filled = Math.round((done / total) * shown)
  return "●".repeat(filled) + "○".repeat(shown - filled)
}

function secs(ms: number | undefined): string {
  return ms === undefined || ms === null ? "" : `${(ms / 1000).toFixed(1)}s`
}

/** Dependency levels with a status mark per stage: stages on the same level run
 * in parallel, and `← 前置` lists what must finish first. */
export function tree(stages: RunSnapshot["stages"], picked: number): string[] {
  const out: string[] = []
  levelsOf(stages as any).forEach((row, level) => {
    if (!row?.length) return
    out.push(`第 ${level + 1} 层${row.length > 1 ? ` · 并行 ${row.length}` : ""}`)
    for (const stage of row) {
      const index = stages.indexOf(stage as RunSnapshot["stages"][number])
      const mark = stage.cached ? "↺" : (MARK[(stage as any).status] ?? "○")
      const cursor = index === picked ? "▸" : " "
      const deps = stage.deps?.length ? `  ← 前置 ${stage.deps.join(", ")}` : ""
      out.push(`  ${cursor} ${mark} ${label(stage as any)}${deps}`)
    }
  })
  return out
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
          openPanelKeepingFocus()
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
      const finished = stages.filter(
        (stage) => stage.status === "done" || stage.status === "failed" || stage.status === "incomplete",
      ).length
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
        if (stage.summary) out.push(`  ${stage.summary}`)
        out.push(`  ${HEAD[stage.status] ?? stage.status}${time ? ` · ${time}` : ""}${stage.tokens?.output ? ` · ${stage.tokens.output} tok` : ""}`)
        if (stage.error) out.push(`  ${stage.error.slice(0, 60)}`)
      } else {
        out.push("（没有阶段）")
      }
      out.push("")
      out.push(
        "点击上方状态条或 /workflow-panel 打开 · 聚焦后 ↑↓ 选择 · Enter 查看子会话 · Esc 关闭" +
          (run.status === "running" ? " · x 停止" : ""),
      )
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
        run()?.stages?.filter(
          (stage) => stage.status === "done" || stage.status === "failed" || stage.status === "incomplete",
        ).length ?? 0
      const runningID = () => run()?.stages?.find((stage) => stage.status === "running")?.id ?? ""
      const head = () => (run()?.status === "planned" ? "○ 待确认 " : "◐ ")
      const line = () =>
        `${head()}${run()?.name ?? ""} ${dots(finished(), run()?.stages?.length ?? 0)} ${finished()}/${run()?.stages?.length ?? 0}${runningID() ? ` · ${runningID()}` : ""}`
      return (
        <Show when={active()}>
          <text
            fg={fg("muted")}
            onMouseDown={(event: any) => {
              // Do not let the click bubble to the composer and pull the focus back out of the panel.
              event?.stopPropagation?.()
              togglePanel()
            }}
          >
            {line()}
          </text>
        </Show>
      )
    }

    const unregisterStrip = context.ui.slot({
      append: "session.composer.top",
      render: (input: any) => <Strip sessionID={input?.sessionID} />,
    })

    // The host re-delivers the slot input on every focus change; the panel keys read it when pressed.
    let panelInput: any
    const unregisterPanel = context.ui.slot({
      append: "session.panel",
      render: (panel: any) => {
        panelInput = panel
        return panel?.name === PANEL ? <Panel panel={panel} /> : <box />
      },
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
    /** /workflow-panel gives the panel the keyboard, also when it is already showing: the host
     * only focuses a panel as it opens. */
    const openPanel = () => {
      const opened = context.ui.panel.open(PANEL)
      if (opened === false) context.ui.toast.show({ message: "先打开一个会话", variant: "warning" })
      else panelInput?.focus?.()
      return opened
    }
    /** Opening a panel moves the keyboard focus into it. A panel opened by a workflow event must
     * leave the composer focused, or typing and Enter stop working the moment a plan appears. */
    const openPanelKeepingFocus = () => {
      const focused = context.renderer.currentFocusedRenderable
      if (!context.ui.panel.open(PANEL)) return
      if (focused) context.renderer.focusRenderable(focused)
    }
    /** The status strip is the other way in: a click on it toggles the panel. */
    const togglePanel = () => (panelOpen() ? void context.ui.panel.close?.() : void openPanel())
    /** The panel owns Enter, the arrows and Escape only while the host has focused it. */
    const panelFocused = () => panelOpen() && panelInput?.name === PANEL && panelInput.focused === true

    /** These bindings live in a global layer, so every `run` must return false when it does
     * not handle the key ("Return false to continue"): anything else swallows the key
     * everywhere — Enter never reached the composer and Escape never closed a dialog. */
    const unregisterKeys = context.keymap.layer(() => ({
      mode: "global",
      commands: [
        { id: "workflow.panel.down", bind: "down", run: () => (panelFocused() ? void setSelected((i) => i + 1) : false) },
        { id: "workflow.panel.up", bind: "up", run: () => (panelFocused() ? void setSelected((i) => Math.max(0, i - 1)) : false) },
        {
          id: "workflow.panel.open",
          bind: "return",
          run: () => {
            if (!panelFocused()) return false
            const stage = currentStage()
            if (!stage?.sessionID) {
              context.ui.toast.show({ message: `阶段 ${stage?.id ?? ""} 还没有可查看的会话`, variant: "info" })
              return
            }
            // Navigate first; keep the panel on failure so a missing or pruned
            // session never closes the panel and leaves only an error toast.
            try {
              const result = context.ui.router.navigate({ type: "session", sessionID: stage.sessionID }) as unknown
              if (result && typeof (result as Promise<unknown>).then === "function") {
                void (result as Promise<unknown>).then(
                  () => context.ui.panel.close?.(),
                  () => context.ui.toast.show({ message: "会话不可用（可能已被清理）", variant: "warning" }),
                )
              }
            } catch {
              context.ui.toast.show({ message: "会话不可用（可能已被清理）", variant: "warning" })
            }
          },
        },
        {
          id: "workflow.panel.stop",
          bind: "x",
          run: () => {
            if (!panelFocused()) return false
            const sessionID = panelInput?.sessionID ?? activeSession
            if (!sessionID) return false
            try {
              // rpc.stop is only callable on a host that ships the stop method.
              if (typeof (rpc as any).stop !== "function") {
                context.ui.toast.show({ message: "当前宿主不支持停止工作流", variant: "warning" })
                return undefined
              }
              const result = (rpc as any).stop({ sessionID }) as Promise<{ stopped?: boolean }>
              Promise.resolve(result).then(
                (value) =>
                  context.ui.toast.show({
                    message: value?.stopped ? "已停止工作流" : "没有找到运行中的工作流",
                    variant: value?.stopped ? "info" : "warning",
                  }),
                (error: any) =>
                  context.ui.toast.show({
                    message: `停止失败：${error?.message ?? error}`,
                    variant: "warning",
                  }),
              )
            } catch {
              context.ui.toast.show({ message: "无法停止工作流", variant: "warning" })
            }
            return undefined
          },
        },
        { id: "workflow.panel.close", bind: "escape", run: () => (panelFocused() ? void context.ui.panel.close?.() : false) },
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
