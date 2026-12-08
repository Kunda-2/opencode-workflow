import { expect, mock, test } from "bun:test"

// tui.tsx imports the host's plugin modules and Solid; none is installed in this repo and
// nothing is rendered here, so they are replaced by inert stand-ins.
// A JSX element whose function components run once, the way the host renders them.
const element = (type: any, props: any, ...children: any[]) => {
  const next = children.length ? { ...props, children: children.length === 1 ? children[0] : children } : props
  return typeof type === "function" ? type(next) : { type, props: next }
}
// `bun test` compiles the JSX in tui.tsx with the classic React transform
;(globalThis as any).React = { createElement: element, Fragment: "Fragment" }
mock.module("@opencode/plugin/tui", () => ({ Plugin: { define: (plugin: unknown) => plugin } }))
mock.module("@opencode/plugin/rpc", () => ({ Rpc: { define: (definition: unknown) => definition } }))
mock.module("solid-js", () => ({ createSignal: (value: unknown) => [() => value, () => {}], For: "For", Show: "Show" }))
mock.module("solid-js/jsx-runtime", () => ({ jsx: element, jsxs: element, Fragment: "Fragment" }))
mock.module("solid-js/jsx-dev-runtime", () => ({ jsxDEV: element, Fragment: "Fragment" }))

const { default: plugin, tree } = await import("../tui")

type Command = { id?: string; bind?: false | string; run: () => unknown }
const PANEL = "workflow.run"

/** Starts the TUI plugin against a stand-in host that moves keyboard focus into a panel as it opens, as the real host does. */
function start() {
  let layer: { commands?: Command[] } | undefined
  let panel: { name: string } | undefined
  const composer = { id: "composer" }
  const panelNode = { id: "session-panel" }
  const host = { focused: composer as unknown }
  const calls = { close: 0, open: 0 }
  const stopped: string[] = []
  const slots: Record<string, (input: any) => unknown> = {}
  const handlers: Record<string, (event: unknown) => void> = {}
  // what the host delivers to the panel slot; focus() asks it to focus the panel
  const panelInput = (focused: boolean) => ({
    name: PANEL,
    sessionID: "ses",
    focused,
    focus: () => {
      host.focused = panelNode
      slots["session.panel"](panelInput(true))
    },
  })
  const context = {
    theme: { text: {} },
    renderer: {
      get currentFocusedRenderable() {
        return host.focused
      },
      focusRenderable: (node: unknown) => {
        host.focused = node
        // the real host re-delivers the panel slot input when the focus leaves the panel
        if (panel && node !== panelNode) slots["session.panel"](panelInput(false))
      },
    },
    client: {
      rpc: () => ({
        events: { on: (type: string, handler: (event: unknown) => void) => void (handlers[type] = handler) },
        stop: async (input: { sessionID: string }) => {
          stopped.push(input.sessionID)
          return { stopped: true }
        },
      }),
    },
    ui: {
      slot: (claim: { append: string; render: (input: unknown) => unknown }) => void (slots[claim.append] = claim.render),
      panel: {
        current: () => panel,
        open: () => {
          calls.open++
          // the real host focuses a panel only as it opens, not when it is already showing
          if (panel) return true
          panel = { name: PANEL }
          slots["session.panel"](panelInput(false))
          host.focused = panelNode
          slots["session.panel"](panelInput(true))
          return true
        },
        close: () => {
          calls.close++
          panel = undefined
          host.focused = composer
        },
      },
      toast: { show: () => {} },
      router: { current: () => ({ type: "home" }), navigate: () => {} },
    },
    keymap: {
      layer: (factory: () => { commands?: Command[] }) => {
        layer = factory()
      },
    },
  }
  const dispose = (plugin as { setup: (context: unknown) => () => void }).setup(context)
  const commands = layer?.commands ?? []
  return {
    bound: commands.filter((command) => command.bind),
    run: (id: string) => commands.find((command) => command.id === id)?.run(),
    calls,
    stopped,
    // the host re-delivers the panel slot input whenever its focus changes
    focusPanel: (focused: boolean) => void slots["session.panel"](panelInput(focused)),
    // a plan for the session the composer is showing arrives from the server part
    plan: () => {
      slots["session.composer.top"]({ sessionID: "ses" })
      handlers.progress({ data: { sessionID: "ses", run: JSON.stringify({ sessionID: "ses", name: "p", status: "planned" }) } })
    },
    keyboard: () => (host.focused === composer ? "composer" : host.focused === panelNode ? "panel" : "other"),
    // a click on the rendered status strip, wherever the handler sits below the slot root
    clickStrip: () => {
      let node: any = slots["session.composer.top"]({ sessionID: "ses" })
      while (node && typeof node !== "string") {
        if (node.props?.onMouseDown) return node.props.onMouseDown({ stopPropagation() {} })
        node = node.props?.children
      }
    },
    dispose,
  }
}

test("a panel key falls through while the panel is closed", () => {
  const { bound, dispose } = start()
  // The layer is global: OpenCode hands the key to the next handler only when run returns false.
  expect(bound.length).toBeGreaterThan(0)
  for (const command of bound) expect(command.run()).toBe(false)
  dispose()
})

test("the panel keys act only while the panel has the keyboard focus", () => {
  const { bound, plan, calls, focusPanel, dispose } = start()
  plan()
  // the panel is showing but the composer is focused: Enter and the arrows stay with the composer
  for (const command of bound) expect(command.run()).toBe(false)
  expect(calls.close).toBe(0)

  focusPanel(true)
  for (const command of bound) expect(command.run()).not.toBe(false)
  expect(calls.close).toBe(1)
  dispose()
})

test("a panel opened by a workflow event leaves the composer focused", () => {
  const { plan, calls, keyboard, dispose } = start()
  plan()
  expect(calls.open).toBe(1)
  expect(keyboard()).toBe("composer")
  dispose()
})

test("the /workflow-panel command hands the keyboard to the panel", () => {
  const { run, calls, keyboard, dispose } = start()
  run("workflow.panel")
  expect(calls.open).toBe(1)
  expect(keyboard()).toBe("panel")
  dispose()
})

test("x stops the run from a focused panel", () => {
  const { plan, focusPanel, run, stopped, dispose } = start()
  plan()
  focusPanel(true)
  run("workflow.panel.stop")
  expect(stopped).toEqual(["ses"])
  dispose()
})

test("clicking the status strip toggles the panel", () => {
  const { plan, clickStrip, calls, keyboard, dispose } = start()
  plan()
  // the plan event already opened the panel
  expect(calls.open).toBe(1)
  clickStrip()
  expect(calls.close).toBe(1)
  expect(keyboard()).toBe("composer")
  clickStrip()
  expect(calls.open).toBe(2)
  expect(keyboard()).toBe("panel")
  dispose()
})

test("the tree groups parallel stages by level and shows prerequisites", () => {
  const lines = tree(
    [
      { id: "a", status: "pending" },
      { id: "b", status: "pending", deps: ["a"] },
      { id: "a2", status: "done", deps: ["a"], sessionID: "ses_a2" },
    ],
    -1,
  )
  const text = lines.join("\n")
  expect(lines[0]).toBe("第 1 层")
  expect(text).toContain("第 2 层 · 并行 2")
  expect(text).toContain("○ a")
  expect(text).toContain("● a2")
  expect(text).toContain("← 前置 a")
})

test("/workflow-panel also focuses a panel that is already showing", () => {
  const { run, plan, calls, keyboard, dispose } = start()
  plan()
  expect(keyboard()).toBe("composer")
  run("workflow.panel")
  expect(calls.open).toBe(2)
  expect(keyboard()).toBe("panel")
  dispose()
})
