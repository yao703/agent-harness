/**
 * Execute one prompt through the assembled Harness.
 *
 * The final assistant answer is returned to the prompt mode, which emits the
 * Harness Bench result envelope on stdout. Tool progress and diagnostics go to
 * stderr. Every user, assistant, and tool step is appended to a unique
 * `trace-<timestamp>-<prompt-hash>.jsonl` file in the working directory. The
 * loop continues until the model stops requesting tools.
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
import type { LoadedConfig } from '../config/load.ts'
import {
  findToolExecutor,
  normalizeToolName,
  TOOL_USE_SYSTEM_PROMPT,
  toDeepSeekTools,
} from './tool-schema.ts'
import { createTracePath, JsonlTraceWriter } from './trace.ts'

/** Inputs for one-shot prompt execution. */
export interface RunTaskOptions {
  readonly invocation: PromptInvocation
  readonly loadedConfig: LoadedConfig
  readonly adapter: DeepSeekAdapter
}

/** Result of one prompt run. */
export interface RunTaskResult {
  /** Final assistant answer without any transport envelope. */
  readonly answer: string
  /** Absolute path to the JSONL trace written for this run. */
  readonly tracePath: string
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
  readonly trace: JsonlTraceWriter
}

const MAX_TOOL_ROUNDS = 12
/**
 * Wall-clock budget for one question. The platform kills a run at 180s and a
 * killed run scores nothing, so stop searching early enough that the final
 * answer -- which can take 30s+ on a large context -- still finishes in time.
 */
// The platform stops a question at 180s, and the final answer is a model round
// of its own: table answers have run ~50s. Stop retrieval early enough that
// writing the answer still fits.
const QUESTION_BUDGET_MS = 115_000
/** Hard wall-clock ceiling covering the final answer round; the platform kills at 180s. */
const HARD_LIMIT_MS = 168_000
/** Retries when the model returns neither text nor tool calls. */
const MAX_EMPTY_RETRIES = 2
/** Below this the call cannot finish usefully, so it is not dispatched at all. */
const MIN_TOOL_CALL_MS = 10_000
/** Independent calls in one round overlap; capped to stay polite to providers. */
const TOOL_CALL_CONCURRENCY = 3
const EMPTY_ANSWER_FALLBACK = '基于现有信息无法确定'

/** Run one prompt and return its final answer with the trace location. */
export async function runTask(options: RunTaskOptions): Promise<RunTaskResult> {
  const tracePath = createTracePath(process.cwd(), options.invocation.prompt)
  const trace = JsonlTraceWriter.create(tracePath)
  let harness: Harness | undefined
  let succeeded = false

  try {
    harness = await createHarness({ loadedConfig: options.loadedConfig })
    const answer = await streamPrompt(options, harness, trace)
    succeeded = true
    return { answer, tracePath }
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

async function streamPrompt(
  options: RunTaskOptions,
  harness: Harness,
  trace: JsonlTraceWriter,
): Promise<string> {
  return runPromptLoop({
    adapter: options.adapter,
    tools: harness.tools,
    prompt: options.invocation.prompt,
    trace,
  })
}

/** Run the model/tool loop until the model returns a final answer. */
export async function runPromptLoop(options: RunPromptLoopOptions): Promise<string> {
  const tools = toDeepSeekTools(options.tools)
  const working: DeepSeekChatMessage[] = [
    ...(tools.length === 0 ? [] : [{ role: 'system' as const, content: TOOL_USE_SYSTEM_PROMPT }]),
    { role: 'user', content: options.prompt },
  ]
  const turn = 1
  const questionStartedAt = Date.now()
  let finalAnswer = ''
  let rounds = 0
  let emptyRetries = 0

  options.trace.append({
    turn,
    time: Date.now(),
    role: 'user',
    content: options.prompt,
  })

  while (true) {
    const elapsedMs = Date.now() - questionStartedAt
    if (rounds >= MAX_TOOL_ROUNDS || elapsedMs >= QUESTION_BUDGET_MS) {
      console.error(
        rounds >= MAX_TOOL_ROUNDS
          ? `[已达到 ${MAX_TOOL_ROUNDS} 轮工具调用上限，停止继续检索。]`
          : `[已用 ${Math.round(elapsedMs / 1000)} 秒，用完本题时间预算，停止继续检索。]`,
      )
      working.push({
        role: 'user',
        content: '[不能再调用任何工具。请立即基于上面已获取到的全部信息给出最终答案：直接输出答案本身，不要留空，不要解释检索过程。]',
      })
      const finalRound = await streamRound(options.adapter, working, [], remainingHardMs(questionStartedAt))
      finalAnswer = finalRound.text
      options.trace.append({
        turn,
        time: Date.now(),
        role: 'assistant',
        content: finalRound.text,
      })
      break
    }
    rounds += 1

    const round = await streamRound(options.adapter, working, tools, remainingHardMs(questionStartedAt))
    finalAnswer = round.text
    options.trace.append({
      turn,
      time: Date.now(),
      role: 'assistant',
      content: round.text,
    })

    if (round.toolCalls.length === 0) {
      if (
        round.text.trim().length === 0
        && emptyRetries < MAX_EMPTY_RETRIES
        && Date.now() - questionStartedAt < QUESTION_BUDGET_MS
      ) {
        emptyRetries += 1
        console.error('[模型返回空响应，重试一次。]')
        working.push({ role: 'user', content: '[上一轮没有返回任何内容。请直接给出最终答案。]' })
        continue
      }
      break
    }

    working.push({
      role: 'assistant',
      content: round.text,
      toolCalls: round.toolCalls,
    })

    const toolCalls = round.toolCalls
    const outcomes: { content: string; isError?: boolean; startedAt: number; endedAt: number }[] = []
    let nextCall = 0
    const worker = async (): Promise<void> => {
      while (nextCall < toolCalls.length) {
        const index = nextCall
        nextCall += 1
        const call = toolCalls[index]
        const startedAt = Date.now()
        const remainingMs = QUESTION_BUDGET_MS - (startedAt - questionStartedAt)
        const result = remainingMs >= MIN_TOOL_CALL_MS
          ? await awaitWithBudget(executeToolCall(options.tools, call), remainingMs)
          : {
              content: JSON.stringify({
                error: `本题仅剩 ${Math.round(remainingMs / 1000)} 秒，不足以完成该调用，未发起请求。请基于已有信息给出最终答案。`,
              }),
              isError: true,
            }
        outcomes[index] = {
          content: result.content,
          isError: result.isError,
          startedAt,
          endedAt: Date.now(),
        }
      }
    }
    const workers = Math.max(1, Math.min(TOOL_CALL_CONCURRENCY, toolCalls.length))
    await Promise.all(Array.from({ length: workers }, () => worker()))
    for (let index = 0; index < toolCalls.length; index += 1) {
      const call = toolCalls[index]
      const outcome = outcomes[index]!
      options.trace.append({
        turn,
        time: outcome.startedAt,
        endTime: outcome.endedAt,
        role: 'tool',
        name: call.function.name,
        arguments: traceToolArguments(call.function.arguments),
        result: traceToolResult(outcome.content),
      })
      working.push({
        role: 'tool',
        content: outcome.content,
        toolCallId: call.id,
      })
    }

  }

  const trimmed = finalAnswer.trim()
  return trimmed.length > 0 ? trimmed : EMPTY_ANSWER_FALLBACK
}

function remainingHardMs(questionStartedAt: number): number {
  return Math.max(3_000, HARD_LIMIT_MS - (Date.now() - questionStartedAt))
}
async function streamRound(
  adapter: DeepSeekAdapter,
  messages: readonly DeepSeekChatMessage[],
  tools: readonly DeepSeekToolDefinition[],
  timeoutMs?: number,
): Promise<CompletionRound> {
  const pending = new Map<number, ToolCallAccumulator>()
  let text = ''
  const request: DeepSeekChatRequest = {
    messages,
    ...(tools.length === 0 ? {} : { tools }),
  }
  const iterator = adapter.streamChat(request)[Symbol.asyncIterator]()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutHit = new Promise<'timeout'>(resolve => {
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => resolve('timeout'), timeoutMs)
    }
  })
  try {
    while (true) {
      const nextPromise = iterator.next()
      nextPromise.catch(() => undefined)
      const step = timeoutMs === undefined
        ? await nextPromise
        : await Promise.race([nextPromise, timeoutHit])
      if (step === 'timeout') {
        console.error(`[模型调用超过 ${Math.round((timeoutMs ?? 0) / 1000)} 秒上限，提前收尾。]`)
        break
      }
      if (step.done === true) break
      const chunk = step.value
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
      }
    }
  } catch (error) {
    console.error(`[模型调用失败：${error instanceof Error ? error.message : String(error)}]`)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
  return { text, toolCalls: finalizeToolCalls(pending) }
}

function traceToolArguments(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return {}

  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isRecord(parsed) ? parsed : { value: parsed }
  } catch {
    return { raw }
  }
}

function traceToolResult(content: string): unknown {
  try {
    return JSON.parse(content) as unknown
  } catch {
    return content
  }
}

/**
 * Give a single tool call only the time left in the question budget, so one
 * hanging request cannot push the whole run past the platform's cut-off.
 */
async function awaitWithBudget(
  pending: Promise<ToolExecutionResult>,
  budgetMs: number,
): Promise<ToolExecutionResult> {
  if (budgetMs <= 0) {
    return {
      content: JSON.stringify({ error: '本题时间预算已用尽，工具未执行。' }),
      isError: true,
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<ToolExecutionResult>(resolve => {
    timer = setTimeout(() => {
      resolve({
        content: JSON.stringify({
          error: `工具调用超出本题剩余时间预算（${Math.round(budgetMs / 1000)}s），已中断。`,
        }),
        isError: true,
      })
    }, budgetMs)
  })
  pending.catch(() => undefined)
  try {
    return await Promise.race([pending, expired])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function executeToolCall(
  tools: readonly ToolExecutor[],
  call: DeepSeekToolCall,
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
    console.error(`[调用 ${name}: 参数解析失败]`)
    return { content: JSON.stringify({ error: message }), isError: true }
  }

  const tool = findToolExecutor(tools, name)
  if (tool === undefined) {
    const message = `Unknown tool "${name}".`
    console.error(`[调用 ${name}]`)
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
    console.error('▶ [正在执行 web-search 工具...]\n正在搜索...')
  } else if (crawlUrl !== undefined) {
    console.error(`▶ [正在爬取网页...]\n${truncate(crawlUrl, 120)}`)
  } else if (toolUrl !== undefined) {
    console.error('▶ [正在抓取网页...]')
  } else {
    console.error(`▶ [正在执行 ${name} 工具...]\n${describeArguments(toolInput)}`)
  }

  try {
    const result = await tool.execute(toolInput, {})
    const content = typeof result.content === 'string'
      ? result.content
      : JSON.stringify(result.content)
    const summary = summarizeToolResult(content)

    if (result.isError === true && canonicalName === 'web_search') {
      console.error(`✖ [web-search 调用失败: ${summary}]`)
    } else if (result.isError === true && canonicalName === 'web_fetch') {
      console.error(`✖ [web-fetch 调用失败: ${summary}]`)
    } else if (result.isError === true && canonicalName === 'web_crawl') {
      console.error(`✖ [web-crawl 调用失败: ${summary}]`)
    } else if (result.isError === true) {
      console.error(`✖ [${name} 调用失败: ${summary}]`)
    } else if (canonicalName === 'web_search') {
      console.error(`✔ [web-search 调用完成，返回 ${summary}]`)
    } else if (canonicalName === 'web_fetch') {
      console.error('✔ [web-fetch 调用完成]')
    } else if (canonicalName === 'web_crawl') {
      console.error(`✔ [web-crawl 调用完成，返回 ${summary}]`)
    } else {
      console.error(`✔ [${name} 调用完成]`)
    }

    return {
      content,
      ...(result.isError === true ? { isError: true } : {}),
    }
  } catch (error: unknown) {
    const message = `${name} failed: ${errorMessage(error)}`
    console.error(`✖ [${name} 调用失败: ${errorMessage(error)}]`)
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
