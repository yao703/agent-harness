/**
 * Interactive chat state machine.
 *
 * The app owns the transcript, composer, request cancellation, and state
 * transitions. It receives already-assembled Harness and adapter instances so
 * terminal setup and process lifecycle remain in `run.ts`.
 */

import type {
  DeepSeekAdapter,
  DeepSeekChatMessage,
  DeepSeekToolCall,
  DeepSeekToolDefinition,
} from '../../../plugins/providers/deepseek/index.ts'
import { normalizeSearchQuery } from '../../../plugins/tools/web-search/index.ts'
import type { Harness } from '../../bootstrap/create-harness.ts'
import type { ToolExecutionResult } from '../../bootstrap/context.ts'
import {
  findToolExecutor,
  normalizeToolName,
  TOOL_USE_SYSTEM_PROMPT,
  toDeepSeekTools,
} from '../../runtime/tool-schema.ts'
import type { TuiKey } from './input.ts'
import { maxScrollOffset, nextCodePointIndex, previousCodePointIndex } from './layout.ts'
import type { TranscriptEntry } from './layout.ts'

/** Lifecycle states for the interactive session. */
export type TuiState = 'idle' | 'running' | 'cancelling' | 'error'

/** Terminal size in cells. */
export interface TuiSize {
  readonly width: number
  readonly height: number
}

/** Immutable view consumed by the renderer. */
export interface TuiSnapshot {
  readonly state: TuiState
  readonly entries: readonly TranscriptEntry[]
  readonly input: string
  readonly cursor: number
  readonly scrollOffset: number
  readonly error: string | undefined
  readonly activity: string | undefined
}

/** Dependencies supplied by the terminal runner. */
export interface TuiAppOptions {
  readonly adapter: DeepSeekAdapter
  readonly harness: Harness
  readonly onChange: (snapshot: TuiSnapshot) => void
  readonly onExit: () => void
  readonly getSize: () => TuiSize
}

interface MutableEntry {
  readonly role: TranscriptEntry['role']
  text: string
}

interface ToolCallAccumulator {
  id: string
  name: string
  arguments: string
}

interface CompletionRound {
  readonly text: string
  readonly toolCalls: readonly DeepSeekToolCall[]
  readonly entry: MutableEntry | undefined
}

const SCROLL_STEP = 3
const PAGE_STEP = 10
const MAX_INPUT_LENGTH = 16_384
const MAX_TOOL_ROUNDS = 10 // Raised from 6 to accommodate complex news research.

/** Interactive chat controller. */
export class TuiApp {
  readonly #adapter: DeepSeekAdapter
  readonly #harness: Harness
  readonly #onChange: (snapshot: TuiSnapshot) => void
  readonly #onExit: () => void
  readonly #getSize: () => TuiSize

  readonly #entries: MutableEntry[] = []
  #state: TuiState = 'idle'
  #input = ''
  #cursor = 0
  #scrollOffset = 0
  #error: string | undefined
  #activity: string | undefined
  #controller: AbortController | undefined
  #activeTask: Promise<void> | undefined
  #closed = false
  #exitRequested = false
  #shutdownPromise: Promise<void> | undefined

  constructor(options: TuiAppOptions) {
    this.#adapter = options.adapter
    this.#harness = options.harness
    this.#onChange = options.onChange
    this.#onExit = options.onExit
    this.#getSize = options.getSize
  }

  /** Current immutable view. */
  get snapshot(): TuiSnapshot {
    return {
      state: this.#state,
      entries: this.#entries,
      input: this.#input,
      cursor: this.#cursor,
      scrollOffset: this.#scrollOffset,
      error: this.#error,
      activity: this.#activity,
    }
  }

  /** Emit the initial frame. */
  start(): void {
    this.#emit()
  }

  /** Apply one semantic keyboard event. */
  handleKey(key: TuiKey): void {
    if (this.#closed || this.#exitRequested) return

    switch (key.type) {
      case 'interrupt':
      case 'eof':
        this.#requestExit()
        return
      case 'escape':
        this.#handleEscape()
        return
      case 'enter':
        if (this.#state === 'idle' || this.#state === 'error') this.#submit()
        return
      case 'up':
        this.#scroll(SCROLL_STEP)
        return
      case 'down':
        this.#scroll(-SCROLL_STEP)
        return
      case 'pageup':
        this.#scroll(PAGE_STEP)
        return
      case 'pagedown':
        this.#scroll(-PAGE_STEP)
        return
      case 'left':
        if (this.#beginEditing()) this.#moveCursor(-1)
        return
      case 'right':
        if (this.#beginEditing()) this.#moveCursor(1)
        return
      case 'home':
        if (this.#beginEditing()) this.#moveHome()
        return
      case 'end':
        if (this.#beginEditing()) this.#moveEnd()
        return
      case 'backspace':
        if (this.#beginEditing()) this.#backspace()
        return
      case 'delete':
        if (this.#beginEditing()) this.#deleteForward()
        return
      case 'clear-line':
        if (this.#beginEditing()) this.#clearInput()
        return
      case 'char':
        if (this.#beginEditing()) this.#insert(key.value)
        return
    }
  }

  /** Clamp scrolling after a terminal resize. */
  handleResize(): void {
    if (this.#closed) return
    const size = this.#getSize()
    const maximum = maxScrollOffset(this.#entries, size.width, size.height)
    this.#scrollOffset = clamp(this.#scrollOffset, 0, maximum)
    this.#emit()
  }

  /** Stop any request and release the Harness. Idempotent. */
  shutdown(): Promise<void> {
    if (this.#shutdownPromise !== undefined) return this.#shutdownPromise
    this.#closed = true
    this.#controller?.abort()
    this.#shutdownPromise = this.#dispose()
    return this.#shutdownPromise
  }

  async #dispose(): Promise<void> {
    const active = this.#activeTask
    if (active !== undefined) await active.catch(() => undefined)
    await this.#harness.dispose()
  }

  #handleEscape(): void {
    if (this.#state === 'running') {
      this.#state = 'cancelling'
      this.#controller?.abort()
      this.#emit()
      return
    }

    if (this.#state === 'error') {
      this.#state = 'idle'
      this.#error = undefined
      this.#emit()
    }
  }

  #submit(): void {
    const prompt = this.#input
    if (prompt.trim().length === 0) return

    this.#entries.push({ role: 'user', text: prompt })
    this.#input = ''
    this.#cursor = 0
    this.#scrollOffset = 0
    this.#error = undefined
    this.#activity = undefined
    this.#state = 'running'

    const messages = this.#buildMessages()
    this.#emit()
    this.#activeTask = this.#execute(messages)
  }

  #buildMessages(): DeepSeekChatMessage[] {
    const messages: DeepSeekChatMessage[] = []

    for (const entry of this.#entries) {
      if (entry.role !== 'user' && entry.role !== 'assistant') continue
      if (entry.text.length === 0) continue
      messages.push({ role: entry.role, content: entry.text })
    }

    return messages
  }

  async #execute(messages: readonly DeepSeekChatMessage[]): Promise<void> {
    const controller = new AbortController()
    this.#controller = controller
    const tools = this.#toolDefinitions()
    const working: DeepSeekChatMessage[] = tools.length === 0
      ? [...messages]
      : [{ role: 'system', content: TOOL_USE_SYSTEM_PROMPT }, ...messages]
    let assistant: MutableEntry | undefined
    let rounds = 0

    try {
      while (!this.#closed && !controller.signal.aborted) {
        if (rounds >= MAX_TOOL_ROUNDS) {
          this.#addSystem(
            `已达到 ${MAX_TOOL_ROUNDS} 轮工具调用上限。为避免继续反复检索，本次先停在这里；`
            + '你可以缩小问题范围，或直接指定要查看的页面后再试。',
          )
          break
        }
        rounds += 1

        const round = await this.#streamRound(working, assistant, tools, controller.signal)
        assistant = round.entry ?? assistant
        if (round.toolCalls.length === 0) break

        working.push({
          role: 'assistant',
          content: round.text,
          toolCalls: round.toolCalls,
        })

        for (const call of round.toolCalls) {
          if (this.#closed || controller.signal.aborted) break
          const result = await this.#executeTool(call, controller.signal)
          working.push({
            role: 'tool',
            content: result.content,
            toolCallId: call.id,
          })
        }

        this.#activity = undefined
        this.#emit()
      }

      if (!this.#closed) {
        if (controller.signal.aborted) this.#addSystem('Request cancelled.')
        this.#state = 'idle'
      }
    } catch (error: unknown) {
      if (!this.#closed) {
        if (controller.signal.aborted) {
          this.#addSystem('Request cancelled.')
          this.#state = 'idle'
        } else {
          const message = errorMessage(error)
          this.#error = message
          this.#state = 'error'
          this.#entries.push({ role: 'error', text: message })
        }
      }
    } finally {
      this.#activity = undefined
      if (this.#controller === controller) this.#controller = undefined
      this.#activeTask = undefined
      if (!this.#closed) this.#emit()
    }
  }

  async #streamRound(
    messages: readonly DeepSeekChatMessage[],
    assistant: MutableEntry | undefined,
    tools: readonly DeepSeekToolDefinition[],
    signal: AbortSignal,
  ): Promise<CompletionRound> {
    let entry = assistant
    let needsSeparator = entry !== undefined && entry.text.length > 0
    let text = ''
    const pending = new Map<number, ToolCallAccumulator>()
    const request = {
      messages,
      ...(tools.length === 0 ? {} : { tools }),
    }
    const stream = this.#adapter.streamChat(request, { signal })

    for await (const chunk of stream) {
      if (this.#closed) break

      for (const choice of chunk.choices) {
        if (choice.index !== 0) continue

        for (const call of choice.delta.toolCalls ?? []) {
          const accumulator = pending.get(call.index)
            ?? { id: '', name: '', arguments: '' }
          if (call.id !== undefined && call.id.length > 0) accumulator.id = call.id
          if (call.function?.name !== undefined) accumulator.name += call.function.name
          if (call.function?.arguments !== undefined) {
            accumulator.arguments += call.function.arguments
          }
          pending.set(call.index, accumulator)
        }

        const delta = choice.delta.content
        if (delta === undefined || delta.length === 0) continue

        if (entry === undefined) {
          entry = { role: 'assistant', text: '' }
          this.#entries.push(entry)
        }
        if (needsSeparator) {
          entry.text += '\n\n'
          needsSeparator = false
        }
        entry.text += delta
        text += delta
        this.#emit()
      }
    }

    return {
      text,
      toolCalls: finalizeToolCalls(pending),
      entry,
    }
  }

  #toolDefinitions(): DeepSeekToolDefinition[] {
    return toDeepSeekTools(this.#harness.tools)
  }

  async #executeTool(
    call: DeepSeekToolCall,
    signal: AbortSignal,
  ): Promise<ToolExecutionResult> {
    const name = call.function.name
    let input: unknown
    try {
      input = call.function.arguments.trim().length === 0
        ? {}
        : JSON.parse(call.function.arguments)
    } catch {
      const message = `Tool "${name}" received invalid JSON arguments.`
      this.#addSystem(message)
      this.#emit()
      return { content: JSON.stringify({ error: message }), isError: true }
    }

    const canonicalName = normalizeToolName(name)
    const tool = findToolExecutor(this.#harness.tools, name)
    if (tool === undefined) {
      const message = `Unknown tool "${name}".`
      this.#addSystem(message)
      this.#emit()
      return { content: JSON.stringify({ error: message }), isError: true }
    }

    const toolInput = canonicalName === 'web_search'
      && isRecord(input)
      && typeof input.query === 'string'
      ? { ...input, query: normalizeSearchQuery(input.query) }
      : input
    const toolUrl = canonicalName === 'web_fetch'
      && isRecord(toolInput)
      && typeof toolInput.url === 'string'
      ? toolInput.url
      : undefined
    const crawlUrl = canonicalName === 'web_crawl'
      && isRecord(toolInput)
      && typeof toolInput.url === 'string'
      ? toolInput.url
      : undefined

    if (canonicalName === 'web_search' && isRecord(toolInput) && typeof toolInput.query === 'string') {
      this.#activity = '正在搜索...'
      this.#addTool('▶ [正在执行 web-search 工具...]')
    } else if (crawlUrl !== undefined) {
      this.#activity = '正在爬取网页...'
      this.#addTool(`▶ [正在爬取网页...] ${truncate(crawlUrl, 120)}`)
    } else if (toolUrl !== undefined) {
      this.#activity = '正在抓取网页...'
      this.#addTool('▶ [正在抓取网页...]')
    } else {
      this.#activity = `正在调用 ${name}...`
      this.#addTool(`▶ [正在执行 ${name} 工具...]`)
    }
    this.#emit()

    try {
      const result = await tool.execute(toolInput, { signal })
      const content = typeof result.content === 'string'
        ? result.content
        : JSON.stringify(result.content)
      const summary = summarizeToolResult(result)
      if (result.isError === true && canonicalName === 'web_search') {
        this.#addTool(`✖ [web-search 调用失败: ${summary}]`)
      } else if (result.isError === true && canonicalName === 'web_fetch') {
        this.#addTool(`✖ [web-fetch 调用失败: ${summary}]`)
      } else if (result.isError === true && canonicalName === 'web_crawl') {
        this.#addTool(`✖ [web-crawl 调用失败: ${summary}]`)
      } else if (result.isError === true) {
        this.#addTool(`✖ [${name} 调用失败: ${summary}]`)
      } else if (canonicalName === 'web_search') {
        this.#addTool(`✔ [web-search 调用完成，返回 ${summary}]`)
      } else if (canonicalName === 'web_fetch') {
        this.#addTool('✔ [web-fetch 调用完成]')
      } else if (canonicalName === 'web_crawl') {
        this.#addTool(`✔ [web-crawl 调用完成，返回 ${summary}]`)
      } else {
        this.#addTool(`✔ [${name} 调用完成]`)
      }
      this.#emit()
      return {
        content,
        ...(result.isError === true ? { isError: true } : {}),
      }
    } catch (error: unknown) {
      if (signal.aborted) throw error
      const message = `${name} failed: ${errorMessage(error)}`
      this.#addTool(`✖ [${name} 调用失败: ${errorMessage(error)}]`)
      this.#emit()
      return { content: JSON.stringify({ error: message }), isError: true }
    }
  }

  #addSystem(text: string): void {
    this.#entries.push({ role: 'system', text })
  }

  #addTool(text: string): void {
    this.#entries.push({ role: 'tool', text })
  }

  #requestExit(): void {
    if (this.#exitRequested) return
    this.#exitRequested = true
    this.#controller?.abort()
    this.#onExit()
  }

  #scroll(delta: number): void {
    const size = this.#getSize()
    const maximum = maxScrollOffset(this.#entries, size.width, size.height)
    const next = clamp(this.#scrollOffset + delta, 0, maximum)
    if (next === this.#scrollOffset) return
    this.#scrollOffset = next
    this.#emit()
  }

  #beginEditing(): boolean {
    if (this.#state === 'running' || this.#state === 'cancelling') return false
    if (this.#state === 'error') {
      this.#state = 'idle'
      this.#error = undefined
      this.#emit()
    }
    return true
  }

  #insert(text: string): void {
    const printable = text.replace(/[\u0000-\u001f\u007f]/g, '')
    if (printable.length === 0) return
    if (this.#input.length + printable.length > MAX_INPUT_LENGTH) return

    this.#input = `${this.#input.slice(0, this.#cursor)}${printable}${this.#input.slice(this.#cursor)}`
    this.#cursor += printable.length
    this.#emit()
  }

  #backspace(): void {
    if (this.#cursor === 0) return
    const previous = previousCodePointIndex(this.#input, this.#cursor)
    this.#input = `${this.#input.slice(0, previous)}${this.#input.slice(this.#cursor)}`
    this.#cursor = previous
    this.#emit()
  }

  #deleteForward(): void {
    if (this.#cursor >= this.#input.length) return
    const next = nextCodePointIndex(this.#input, this.#cursor)
    this.#input = `${this.#input.slice(0, this.#cursor)}${this.#input.slice(next)}`
    this.#emit()
  }

  #moveCursor(direction: -1 | 1): void {
    const next = direction === -1
      ? previousCodePointIndex(this.#input, this.#cursor)
      : nextCodePointIndex(this.#input, this.#cursor)
    if (next === this.#cursor) return
    this.#cursor = next
    this.#emit()
  }

  #moveHome(): void {
    if (this.#cursor === 0) return
    this.#cursor = 0
    this.#emit()
  }

  #moveEnd(): void {
    if (this.#cursor === this.#input.length) return
    this.#cursor = this.#input.length
    this.#emit()
  }

  #clearInput(): void {
    if (this.#input.length === 0 && this.#cursor === 0) return
    this.#input = ''
    this.#cursor = 0
    this.#emit()
  }

  #emit(): void {
    if (this.#closed) return
    this.#onChange(this.snapshot)
  }
}

function finalizeToolCalls(
  pending: ReadonlyMap<number, ToolCallAccumulator>,
): DeepSeekToolCall[] {
  const entries = [...pending.entries()].sort((left, right) => left[0] - right[0])
  return entries.map(([index, call]) => {
    if (call.id.length === 0 || call.name.length === 0) {
      throw new Error(`Model returned incomplete tool call ${index}.`)
    }
    return {
      id: call.id,
      type: 'function',
      function: {
        name: call.name,
        arguments: call.arguments,
      },
    }
  })
}

function summarizeToolResult(result: ToolExecutionResult): string {
  const content = typeof result.content === 'string' ? result.content : JSON.stringify(result.content)
  if (content.trim().length === 0) return 'empty result'

  try {
    const parsed: unknown = JSON.parse(content)
    if (isRecord(parsed)) {
      if (typeof parsed.pageCount === 'number') {
        const failures = Array.isArray(parsed.failures) ? parsed.failures.length : 0
        return failures > 0
          ? `${parsed.pageCount} 个页面，${failures} 个失败`
          : `${parsed.pageCount} 个页面`
      }
      if (typeof parsed.resultCount === 'number') {
        return `${parsed.resultCount} 条结果`
      }
      if (typeof parsed.status === 'number' && typeof parsed.textLength === 'number') {
        const truncated = parsed.truncated === true ? '（已截断）' : ''
        return `HTTP ${parsed.status} · ${parsed.textLength} 字符${truncated}`
      }
      if (typeof parsed.error === 'string') return truncate(parsed.error, 160)
      if (typeof parsed.message === 'string') return truncate(parsed.message, 160)
    }
  } catch {
    // Fall through to the textual summary.
  }

  return truncate(content.replace(/\s+/g, ' '), 160)
}

function truncate(text: string, maximum: number): string {
  return text.length <= maximum ? text : `${text.slice(0, Math.max(0, maximum - 1))}…`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value))
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
