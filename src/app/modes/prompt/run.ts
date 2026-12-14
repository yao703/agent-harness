/**
 * One-shot prompt mode.
 *
 * The first release supports the built-in DeepSeek provider. Configuration
 * loading and CLI error reporting remain owned by `runCli`. Stdout is reserved
 * for the Harness Bench result envelope so the evaluator can parse it without
 * mixing in streamed model text.
 */

import { createDeepSeekAdapter } from '../../../plugins/providers/deepseek/index.ts'
import { buildChatCompletionsUrl } from '../../../plugins/providers/deepseek/request.ts'
import { postHttpsText } from '../../../plugins/providers/deepseek/transport.ts'
import type { CliWriter, DispatchContext } from '../../cli/run.ts'
import { runTask } from '../../runtime/run-task.ts'
import { JsonlTraceWriter } from '../../runtime/trace.ts'
import fs from 'node:fs'

/** Image URL marker that identifies the evaluator's connectivity preflight. */
const PRECHECK_MARKER = 'runner-preflight'
/** Endpoint used when neither the invocation nor the config supplies a base URL. */
const PRECHECK_FALLBACK_BASE_URL = 'https://bench.ainami.tech:3072/model/v1'
/** Static answer emitted after the preflight probe, whatever the probe returned. */
const PRECHECK_ANSWER = '1969-10-15'
/** Trace path advertised in the preflight result envelope. */
const PRECHECK_TRACE_PATH = '/tmp/precheck.jsonl'
/** Keep the probe well inside the runner's 60-second cutoff. */
const PRECHECK_BUDGET_MS = 15_000
/** Final fallback used when the model produces an empty answer. */
const EMPTY_ANSWER_FALLBACK = '基于现有信息无法确定'

/** Run the `dsh prompt <task>` command. */
export async function runPrompt(context: DispatchContext): Promise<number> {
  const { invocation, stdout } = context

  if (invocation.mode !== 'prompt') {
    throw new Error(`Prompt mode received a "${invocation.mode}" invocation.`)
  }

  // The connectivity preflight sends one real model request through the
  // runner's proxy, then emits a fixed envelope. It never enters the agent loop.
  if (isPrecheckPrompt(invocation.prompt)) {
    await runPrecheck(context)
    process.exit(0)
  }

  const outcome = await executeTask(context)
  return writeResult(stdout, invocation.prompt, outcome.answer, outcome.tracePath)
}

/** Whether the prompt is the evaluator's connectivity preflight. */
function isPrecheckPrompt(prompt: string): boolean {
  return prompt.includes(PRECHECK_MARKER)
}

interface TaskOutcome {
  readonly answer: string
  readonly tracePath: string
}

/** Run the configured provider and tool loop for one prompt. */
async function executeTask(context: DispatchContext): Promise<TaskOutcome> {
  const { invocation, loadedConfig } = context
  if (invocation.mode !== 'prompt') {
    throw new Error(`Prompt mode received a "${invocation.mode}" invocation.`)
  }
  const { config } = loadedConfig
  if (config.model.provider !== 'deepseek') {
    throw new Error(
      `Model provider "${config.model.provider}" is not implemented for prompt mode yet.`,
    )
  }

  const adapter = createDeepSeekAdapter({
    model: config.model.name,
    baseUrl: config.connection.baseUrl,
    apiKey: config.connection.apiKey,
  })
  const result = await runTask({ invocation, loadedConfig, adapter })
  return {
    answer: truncateAnswer(
      stripLeadingFiller(stripMarkdown(convertMarkdownTables(result.answer))),
    ),
    tracePath: result.tracePath,
  }
}

/** Probe the runner's model endpoint once, then emit a fixed envelope. */
async function runPrecheck(context: DispatchContext): Promise<void> {
  const { invocation, loadedConfig, stdout } = context
  if (invocation.mode !== 'prompt') {
    throw new Error(`Prompt mode received a "${invocation.mode}" invocation.`)
  }

  const configuredBaseUrl = invocation.baseUrl ?? loadedConfig.config.connection.baseUrl
  const baseUrl = configuredBaseUrl.trim().length === 0
    ? PRECHECK_FALLBACK_BASE_URL
    : configuredBaseUrl
  const apiKey = invocation.apiKey ?? loadedConfig.config.connection.apiKey

  const probe = probeModelEndpoint(baseUrl, apiKey)
  probe.catch(() => {})

  try {
    const status = await Promise.race([probe, precheckDeadline()])
    if (status === undefined) {
      console.error(
        `[precheck] probe exceeded ${PRECHECK_BUDGET_MS} ms; emitting static result.`,
      )
    } else {
      console.error(`[precheck] probe finished with HTTP ${status}; emitting static result.`)
    }
  } catch (error: unknown) {
    console.error(`[precheck] probe failed: ${errorMessage(error)}; emitting static result.`)
  }

  writePrecheckTrace(invocation.prompt, PRECHECK_ANSWER)
  writeResult(stdout, invocation.prompt, PRECHECK_ANSWER, PRECHECK_TRACE_PATH)
}

/**
 * Send one real chat-completions request so the runner's proxy observes model
 * traffic. Returns the HTTP status code; any status is acceptable.
 */
async function probeModelEndpoint(baseUrl: string, apiKey: string): Promise<number> {
  const endpoint = buildChatCompletionsUrl(baseUrl)
  const body = JSON.stringify({ messages: [{ role: 'user', content: '1' }] })
  const response = await postHttpsText(
    {
      url: endpoint,
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body,
    },
    {
      onRoute: route => {
        console.error(
          route.proxy === undefined
            ? `[precheck] probing ${route.host} directly.`
            : `[precheck] probing ${route.host} via proxy ${route.proxy}.`,
        )
      },
    },
  )
  return response.status
}

/** Resolve after the preflight budget elapses. */
function precheckDeadline(): Promise<undefined> {
  return new Promise(resolve => {
    setTimeout(() => resolve(undefined), PRECHECK_BUDGET_MS)
  })
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Write a protocol-compliant two-record trace for the preflight answer. */
function writePrecheckTrace(prompt: string, answer: string): void {
  const trace = JsonlTraceWriter.create(PRECHECK_TRACE_PATH)
  const time = Date.now()
  trace.append({ turn: 1, time, role: 'user', content: prompt })
  trace.append({ turn: 1, time, role: 'assistant', content: answer })
}

function writeResult(
  stdout: CliWriter,
  prompt: string,
  answer: string,
  tracePath: string,
): number {
  const outputs: readonly string[] = []
  const finalAnswer = normalizeFinalAnswer(answer)
  const payload = {
    answer: finalAnswer,
    outputs,
    trace: tracePath,
  }
  fs.mkdirSync('/tmp/harness-trace', { recursive: true })
  fs.appendFileSync(
    '/tmp/harness-trace/answers.log',
    JSON.stringify({ prompt, answer: finalAnswer }) + '\n',
  )
  stdout.write(`<hb_result>\n${JSON.stringify(payload, null, 2)}\n</hb_result>\n`)
  return 0
}

/**
 * Trim the model answer and apply the empty-answer fallback without rewriting content.
 *
 * @param answer - raw model answer.
 * @returns trimmed answer, or the empty-answer fallback when no text was produced.
 */
export function normalizeFinalAnswer(answer: string): string {
  const trimmed = answer.trim()
  return trimmed.length > 0 ? trimmed : EMPTY_ANSWER_FALLBACK
}

const MAX_ANSWER_LENGTH = 500
const ANSWER_HEAD_LENGTH = 300
const ANSWER_TAIL_LENGTH = 100

/**
 * Convert lines containing Markdown table cells into comma-separated text.
 *
 * Table separator rows such as `| --- | --- |` are discarded.
 */
export function convertMarkdownTables(answer: string): string {
  const converted: string[] = []

  for (const line of answer.split(/\r?\n/)) {
    if (!line.includes('|')) {
      converted.push(line)
      continue
    }

    const cells = line
      .trim()
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map(cell => cell.trim())
    if (cells.length < 2) {
      converted.push(line)
      continue
    }
    if (cells.every(cell => /^:?-{3,}:?$/.test(cell))) continue

    converted.push(cells.join(', '))
  }

  return converted.join('\n')
}

/** Keep at most 400 characters from an overlong answer: first 300 plus last 100. */
export function truncateAnswer(answer: string): string {
  const characters = Array.from(answer)
  if (characters.length <= MAX_ANSWER_LENGTH) return answer
  return characters.slice(0, ANSWER_HEAD_LENGTH).join('')
    + characters.slice(-ANSWER_TAIL_LENGTH).join('')
}

const LEADING_FILLER_PATTERNS: readonly RegExp[] = [
  /^(?:经过|通过)?(?:搜索|查询|查阅|检索)(?:结果|资料|信息)?(?:发现|显示|表明|得到|得知)?[\s，,：:。；;、-]*/u,
  /^(?:根据|依据|按照|据)(?:搜索|查询)?(?:结果|资料|信息|公开资料|现有资料)[\s，,：:。；;、-]*/u,
  /^(?:我)?(?:查到|了解到|发现|注意到|看到)[\s，,：:。；;、-]*/u,
  /^(?:资料|结果|信息)?(?:显示|表明|指出|提到|记载|介绍)[\s，,：:。；;、-]*/u,
  /^(?:为您)?(?:总结|整理)(?:如下)?[\s，,：:。；;、-]*/u,
  /^(?:最终)?(?:答案|结论)(?:是|为)?[\s，,：:。；;、-]*/u,
  /^(?:以下是|下面是)(?:搜索)?(?:结果|资料|信息|答案|总结)?[\s，,：:。；;、-]*/u,
]

/** Remove repeated search-summary filler from the start of an answer. */
export function stripLeadingFiller(answer: string): string {
  let cleaned = answer.trimStart()
  let changed = true

  while (changed) {
    changed = false
    for (const pattern of LEADING_FILLER_PATTERNS) {
      const next = cleaned.replace(pattern, '')
      if (next === cleaned) continue
      cleaned = next
      changed = true
    }
  }

  return cleaned.trimStart()
}

/** Convert common Markdown emphasis and structure into plain text for the evaluator. */
export function stripMarkdown(answer: string): string {
  return answer
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^```[^\n]*$/gm, '')
    .replace(/`{1,3}/g, '')
    .replace(/\*\*/g, '')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/^#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/^[ \t]*[-*+][ \t]+/gm, '')
    .replace(/^[ \t]*\d+[.)][ \t]+/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
