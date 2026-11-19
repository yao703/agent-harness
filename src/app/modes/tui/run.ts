/**
 * Interactive terminal mode.
 *
 * This module owns process-facing terminal concerns: raw mode, alternate-screen
 * setup, keypress installation, resize handling, render pacing, and restoration
 * on every exit path. Conversation behavior lives in `app.ts`.
 */

import { createDeepSeekAdapter } from '../../../plugins/providers/deepseek/index.ts'
import { createHarness } from '../../bootstrap/create-harness.ts'
import type { DispatchContext } from '../../cli/run.ts'
import { TuiApp } from './app.ts'
import type { TuiSize, TuiSnapshot } from './app.ts'
import { installKeypressHandler } from './input.ts'
import { layout } from './layout.ts'
import type { LayoutStatus } from './layout.ts'
import { DiffRenderer } from './renderer.ts'

/** Terminal streams used by the interactive mode. */
export interface TuiTerminal {
  readonly stdin: NodeJS.ReadStream
  readonly stdout: NodeJS.WriteStream
}

const ENTER_SCREEN = '\x1b[?1049h\x1b[?25l\x1b[H\x1b[2J'
const LEAVE_SCREEN = '\x1b[0m\x1b[?25h\x1b[?1049l'
const RENDER_INTERVAL_MS = 16
const PLACEHOLDER = 'Type a message and press Enter'

/** Run the interactive chat mode. */
export async function runTui(
  context: DispatchContext,
  terminal: TuiTerminal = { stdin: process.stdin, stdout: process.stdout },
): Promise<number> {
  if (context.invocation.mode !== 'tui') {
    throw new Error(`TUI mode received a "${context.invocation.mode}" invocation.`)
  }

  if (terminal.stdin.isTTY !== true || terminal.stdout.isTTY !== true) {
    context.stderr.write('dsh: interactive mode requires a TTY.\n')
    return 1
  }

  const { config } = context.loadedConfig
  if (config.model.provider !== 'deepseek') {
    throw new Error(
      `Model provider "${config.model.provider}" is not implemented for interactive mode yet.`,
    )
  }

  const adapter = createDeepSeekAdapter({
    model: config.model.name,
    baseUrl: config.connection.baseUrl,
    apiKey: config.connection.apiKey,
  })
  const harness = await createHarness({ loadedConfig: context.loadedConfig })
  const renderer = new DiffRenderer({ write: text => terminal.stdout.write(text) })
  const size = (): TuiSize => ({
    width: positiveDimension(terminal.stdout.columns, 80),
    height: positiveDimension(terminal.stdout.rows, 24),
  })

  let app: TuiApp | undefined
  let removeKeys: (() => void) | undefined
  let renderTimer: NodeJS.Timeout | undefined
  let active = true
  let failure: unknown
  let resolveExit: (() => void) | undefined

  const exitPromise = new Promise<void>(resolve => {
    resolveExit = resolve
  })

  const draw = (): void => {
    if (!active || app === undefined) return
    const snapshot = app.snapshot
    const dimensions = size()
    const status = statusFor(snapshot)

    renderer.render(layout({
      width: dimensions.width,
      height: dimensions.height,
      title: 'dsh',
      details: `${config.model.provider} · ${config.model.name} · ${harness.session.id.slice(0, 8)}`,
      entries: snapshot.entries,
      input: snapshot.input,
      cursor: snapshot.cursor,
      placeholder: PLACEHOLDER,
      scrollOffset: snapshot.scrollOffset,
      cursorVisible: snapshot.state === 'idle' || snapshot.state === 'error',
      status,
    }))
  }

  const scheduleDraw = (): void => {
    if (!active || renderTimer !== undefined) return
    renderTimer = setTimeout(() => {
      renderTimer = undefined
      draw()
    }, RENDER_INTERVAL_MS)
  }

  const onResize = (): void => {
    app?.handleResize()
    scheduleDraw()
  }

  const wasRaw = terminal.stdin.isRaw

  try {
    terminal.stdin.setRawMode(true)
    terminal.stdin.setEncoding('utf8')
    terminal.stdout.write(ENTER_SCREEN)
    terminal.stdout.on('resize', onResize)

    app = new TuiApp({
      adapter,
      harness,
      onChange: () => {
        scheduleDraw()
      },
      onExit: () => {
        resolveExit?.()
      },
      getSize: size,
    })

    removeKeys = installKeypressHandler(terminal.stdin, key => {
      app?.handleKey(key)
    })
    terminal.stdin.resume()
    app.start()
    draw()
    await exitPromise
  } catch (error: unknown) {
    failure = error
  } finally {
    active = false
    if (renderTimer !== undefined) {
      clearTimeout(renderTimer)
      renderTimer = undefined
    }
    removeKeys?.()
    removeKeys = undefined
    terminal.stdout.off('resize', onResize)

    const shutdown = app === undefined ? harness.dispose() : app.shutdown()

    try {
      terminal.stdout.write(LEAVE_SCREEN)
    } catch (error: unknown) {
      if (failure === undefined) failure = error
    }

    try {
      terminal.stdin.setRawMode(wasRaw)
    } catch (error: unknown) {
      if (failure === undefined) failure = error
    }

    try {
      terminal.stdin.pause()
    } catch (error: unknown) {
      if (failure === undefined) failure = error
    }

    try {
      await shutdown
    } catch (error: unknown) {
      if (failure === undefined) failure = error
    }
  }

  if (failure !== undefined) throw failure
  return 0
}

function positiveDimension(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) return fallback
  return Math.floor(value)
}

function statusFor(snapshot: TuiSnapshot): LayoutStatus {
  const scroll = snapshot.scrollOffset > 0 ? ` · ↑${snapshot.scrollOffset}` : ''

  switch (snapshot.state) {
    case 'idle':
      return {
        text: `ready${scroll}`,
        hint: 'Enter send · Esc cancel · ↑↓ scroll · Ctrl+C quit',
        style: 'status',
      }
    case 'running':
      return {
        text: snapshot.activity ?? `running${scroll}`,
        hint: 'Esc cancel · ↑↓ scroll · Ctrl+C quit',
        style: 'status',
      }
    case 'cancelling':
      return {
        text: `cancelling${scroll}`,
        hint: 'waiting for stream to stop',
        style: 'status',
      }
    case 'error':
      return {
        text: `error${scroll}: ${snapshot.error ?? 'unknown failure'}`,
        hint: 'Enter retry · Esc dismiss · Ctrl+C quit',
        style: 'status-error',
      }
  }
}
