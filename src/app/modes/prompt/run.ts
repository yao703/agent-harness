/**
 * One-shot prompt mode.
 *
 * The first release supports the built-in DeepSeek provider. Configuration
 * loading and CLI error reporting remain owned by `runCli`. Stdout is reserved
 * for the Harness Bench result envelope so the evaluator can parse it without
 * mixing in streamed model text.
 */

import { createDeepSeekAdapter } from '../../../plugins/providers/deepseek/index.ts'
import type { DispatchContext } from '../../cli/run.ts'
import { runTask } from '../../runtime/run-task.ts'

/** Run the `dsh prompt <task>` command. */
export async function runPrompt(context: DispatchContext): Promise<number> {
  const { invocation, loadedConfig, stdout } = context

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
  const answer = truncateAnswer(
    stripLeadingFiller(stripMarkdown(convertMarkdownTables(result.answer))),
  )
  const outputs: readonly string[] = []
  const payload = {
    answer,
    outputs,
    trace: result.tracePath,
  }
  stdout.write(`<hb_result>\n${JSON.stringify(payload, null, 2)}\n</hb_result>\n`)
  return 0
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
