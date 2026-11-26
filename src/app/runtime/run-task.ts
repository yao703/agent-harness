/**
 * Execute one prompt through the assembled Harness.
 *
 * Assistant text streams to stdout. Tool progress and diagnostics go to
 * stderr so `dsh prompt "task" > report.md` remains a clean final answer.
 * The loop continues until the model stops requesting tools.
 */

import type {
  DeepSeekAdapter,
  DeepSeekChatMessage,
  DeepSeekChatRequest,
  DeepSeekToolCall,
  DeepSeekToolDefinition,
} from '../../plugins/providers/deepseek/index.ts'
import { normalizeSearchQuery } from '../../plugins/tools/web-search/index.ts'
import { createHarness } from '../bootstrap/create-harness.ts'
import type { Harness } from '../bootstrap/create-harness.ts'
import type { ToolExecutionResult, ToolExecutor } from '../bootstrap/context.ts'
import type { PromptInvocation } from '../cli/args.ts'
import type { CliWriter } from '../cli/run.ts'
import type { LoadedConfig } from '../config/load.ts'
import {
  findToolExecutor,
  normalizeToolName,
  TOOL_USE_SYSTEM_PROMPT,
  toDeepSeekTools,
} from './tool-schema.ts'

/** Inputs for one-shot prompt execution. */
export interface RunTaskOptions {
  readonly invocation: PromptInvocation
  readonly loadedConfig: LoadedConfig
  readonly adapter: DeepSeekAdapter
  readonly stdout: CliWriter
  readonly stderr: CliWriter
}

interface ToolCallAccumulator {
  id: string
  name: string
  arguments: string
}

interface CompletionRound {
  readonly text: string
  readonly toolCalls: readonly DeepSeekToolCall[]
}

/** Injectable inputs for the tool-aware prompt loop. */
export interface RunPromptLoopOptions {
  readonly adapter: DeepSeekAdapter
  readonly tools: readonly ToolExecutor[]
  readonly prompt: string
  readonly stdout: CliWriter
  readonly stderr: CliWriter
}

const MAX_TOOL_ROUNDS = 6

/** Run one prompt and stream assistant text to stdout. */
export async function runTask(options: RunTaskOptions): Promise<void> {
  let harness: Harness | undefined
  let succeeded = false

  try {
    harness = await createHarness({ loadedConfig: options.loadedConfig })
    await streamPrompt(options, harness)
    succeeded = true
  } finally {
    if (harness !== undefined) {
      try {
        await harness.dispose()
      } catch (error: unknown) {
        if (succeeded) throw error
      }
    }
  }
}

async function streamPrompt(options: RunTaskOptions, harness: Harness): Promise<void> {
  await runPromptLoop({
    adapter: options.adapter,
    tools: harness.tools,
    prompt: options.invocation.prompt,
    stdout: options.stdout,
    stderr: options.stderr,
  })
}

/** Run the model/tool loop until the model returns a final answer. */
export async function runPromptLoop(options: RunPromptLoopOptions): Promise<void> {
  const tools = toDeepSeekTools(options.tools)
  const working: DeepSeekChatMessage[] = [
    ...(tools.length === 0 ? [] : [{ role: 'system' as const, content: TOOL_USE_SYSTEM_PROMPT }]),
    { role: 'user', content: options.prompt },
  ]
  let wroteText = false
  let endedWithNewline = true
  let rounds = 0

  while (true) {
    if (rounds >= MAX_TOOL_ROUNDS) {
      options.stderr.write('[已达到工具调用轮数上限]\n')
      break
    }
    rounds += 1

    const round = await streamRound(options.adapter, working, tools, text => {
      wroteText = true
      endedWithNewline = text.endsWith('\n')
      options.stdout.write(text)
    })

    if (round.toolCalls.length === 0) break

    working.push({
      role: 'assistant',
      content: round.text,
      toolCalls: round.toolCalls,
    })

    for (const call of round.toolCalls) {
      const result = await executeToolCall(options.tools, call, options.stderr)
      working.push({
        role: 'tool',
        content: result.content,
        toolCallId: call.id,
      })
    }

    if (round.text.length > 0 && !endedWithNewline) {
      options.stdout.write('\n')
      endedWithNewline = true
    }
  }

  if (wroteText && !endedWithNewline) options.stdout.write('\n')
}

async function streamRound(
  adapter: DeepSeekAdapter,
  messages: readonly DeepSeekChatMessage[],
  tools: readonly DeepSeekToolDefinition[],
  onText: (text: string) => void,
): Promise<CompletionRound> {
  const pending = new Map<number, ToolCallAccumulator>()
  let text = ''
  const request: DeepSeekChatRequest = {
    messages,
    ...(tools.length === 0 ? {} : { tools }),
  }

  for await (const chunk of adapter.streamChat(request)) {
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
      text += delta
      onText(delta)
    }
  }

  return { text, toolCalls: finalizeToolCalls(pending) }
}

async function executeToolCall(
  tools: readonly ToolExecutor[],
  call: DeepSeekToolCall,
  stderr: CliWriter,
): Promise<ToolExecutionResult> {
  const name = call.function.name
  const canonicalName = normalizeToolName(name)
  let input: unknown

  try {
    input = call.function.arguments.trim().length === 0
      ? {}
      : JSON.parse(call.function.arguments)
  } catch {
    const message = `Tool "${name}" received invalid JSON arguments.`
    stderr.write(`[调用 ${name}: 参数解析失败]\n`)
    return { content: JSON.stringify({ error: message }), isError: true }
  }

  const tool = findToolExecutor(tools, name)
  if (tool === undefined) {
    const message = `Unknown tool "${name}".`
    stderr.write(`[调用 ${name}]\n`)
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
    stderr.write('▶ [正在执行 web-search 工具...]\n正在搜索...\n')
  } else if (crawlUrl !== undefined) {
    stderr.write(`▶ [正在爬取网页...]\n${truncate(crawlUrl, 120)}\n`)
  } else if (toolUrl !== undefined) {
    stderr.write('▶ [正在抓取网页...]\n')
  } else {
    stderr.write(`▶ [正在执行 ${name} 工具...]\n${describeArguments(toolInput)}\n`)
  }

  try {
    const result = await tool.execute(toolInput, {})
    const content = typeof result.content === 'string'
      ? result.content
      : JSON.stringify(result.content)
    const summary = summarizeToolResult(content)

    if (result.isError === true && canonicalName === 'web_search') {
      stderr.write(`✖ [web-search 调用失败: ${summary}]\n`)
    } else if (result.isError === true && canonicalName === 'web_fetch') {
      stderr.write(`✖ [web-fetch 调用失败: ${summary}]\n`)
    } else if (result.isError === true && canonicalName === 'web_crawl') {
      stderr.write(`✖ [web-crawl 调用失败: ${summary}]\n`)
    } else if (result.isError === true) {
      stderr.write(`✖ [${name} 调用失败: ${summary}]\n`)
    } else if (canonicalName === 'web_search') {
      stderr.write(`✔ [web-search 调用完成，返回 ${summary}]\n`)
    } else if (canonicalName === 'web_fetch') {
      stderr.write('✔ [web-fetch 调用完成]\n')
    } else if (canonicalName === 'web_crawl') {
      stderr.write(`✔ [web-crawl 调用完成，返回 ${summary}]\n`)
    } else {
      stderr.write(`✔ [${name} 调用完成]\n`)
    }

    return {
      content,
      ...(result.isError === true ? { isError: true } : {}),
    }
  } catch (error: unknown) {
    const message = `${name} failed: ${errorMessage(error)}`
    stderr.write(`✖ [${name} 调用失败: ${errorMessage(error)}]\n`)
    return { content: JSON.stringify({ error: message }), isError: true }
  }
}

function finalizeToolCalls(
  pending: ReadonlyMap<number, ToolCallAccumulator>,
): DeepSeekToolCall[] {
  return [...pending.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([index, call]) => {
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

function describeArguments(input: unknown): string {
  if (isRecord(input) && typeof input.query === 'string') {
    return `"${truncate(input.query, 80)}"`
  }
  if (isRecord(input) && typeof input.url === 'string') {
    return truncate(input.url, 120)
  }
  try {
    return truncate(JSON.stringify(input) ?? String(input), 100)
  } catch {
    return String(input)
  }
}

function summarizeToolResult(content: string): string {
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
    // Fall back to a plain-text summary.
  }
  return truncate(content.replace(/\s+/g, ' '), 160)
}

function truncate(text: string, maximum: number): string {
  return text.length <= maximum ? text : `${text.slice(0, Math.max(0, maximum - 1))}…`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
