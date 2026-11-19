/**
 * Shared conversion and lookup helpers for registered tools.
 *
 * Both interactive and one-shot modes advertise the same schemas. Tool names
 * are compared with `-` and `_` treated as equivalent so a model that says
 * `web-search` still resolves the built-in `web_search` executor.
 */

import type { DeepSeekToolDefinition } from '../../plugins/providers/deepseek/index.ts'
import type { ToolExecutor } from '../bootstrap/context.ts'

const EMPTY_PARAMETERS = {
  type: 'object',
  properties: {},
  additionalProperties: false,
} as const

/**
 * System instruction used whenever tools are advertised.
 *
 * Explicit "search/look up" requests must reach the search backend instead of
 * being answered from model memory.
 */
export const TOOL_USE_SYSTEM_PROMPT =
  '当用户明确要求搜索、查询、联网或获取最新信息时，必须先调用 web_search，'
  + '并使用简洁关键词作为 query，尽量保留用户原始关键词，不要随意增删空格。'
  + '如果搜索结果只有标题和摘要，而问题需要网页中的具体数据（例如天气、气温、价格、比分、公告正文等），'
  + '必须从结果中选择最相关且可信的 URL 调用 web_fetch，读取正文后再回答。'
  + '不要仅凭搜索结果标题或摘要猜测具体数值。'
  + 'web_fetch 返回内容不足或失败时，可以换一个搜索结果 URL 再试。'
  + '不要声称无法访问网络，也不要仅凭记忆代替搜索。'
  + '需要时在最终回答中引用搜索或抓取返回的 URL。'

/** Convert registered executors into DeepSeek function tool definitions. */
export function toDeepSeekTools(
  tools: readonly ToolExecutor[],
): DeepSeekToolDefinition[] {
  return tools.map(tool => ({
    type: 'function',
    function: {
      name: tool.name,
      ...(tool.description === undefined ? {} : { description: tool.description }),
      parameters: tool.parameters ?? EMPTY_PARAMETERS,
    },
  }))
}

/** Resolve a model-requested name against registered executors. */
export function findToolExecutor(
  tools: readonly ToolExecutor[],
  requestedName: string,
): ToolExecutor | undefined {
  const normalized = normalizeToolName(requestedName)
  return tools.find(tool => normalizeToolName(tool.name) === normalized)
}

/** Treat hyphens and underscores as equivalent in model tool names. */
export function normalizeToolName(name: string): string {
  return name.trim().replace(/-/g, '_')
}
