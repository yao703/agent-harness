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

const WEEKDAYS = [
  '星期日',
  '星期一',
  '星期二',
  '星期三',
  '星期四',
  '星期五',
  '星期六',
] as const

function currentTimeLine(now: Date = new Date()): string {
  const weekday = WEEKDAYS[now.getDay()] ?? ''
  return `当前时间是：${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 ${weekday}。`
}

/**
 * System instruction used whenever tools are advertised.
 *
 * Explicit "search/look up" requests must reach the search backend instead of
 * being answered from model memory. The leading system-time line is generated
 * from the current clock so relative dates such as "today" resolve correctly.
 */
export const TOOL_USE_SYSTEM_PROMPT =
  `${currentTimeLine()}\n\n`
  + '最终回答必须直接给出答案，绝不能包含“根据搜索结果”、“为您总结如下”、“根据查阅”等任何废话。如果问题是问具体数据（如数字、日期、名字），直接输出那个数据，不要带任何修饰词。'
  + '对于任何常识、人物、事件或数据类的提问，绝对禁止直接依赖你的内部记忆回答。必须无条件调用 web_search 进行搜索，并基于搜索结果作答。'
  + '当用户询问“今天”、“现在”等相对时间时，必须以你被注入的当前系统时间为准，'
  + '忽略搜索结果中明显与该时间不符的日期标注。'
  + '优先采信带有“今天”、“实时”等字样的结果，或者直接抓取权威官方网站（如中国天气网）的 web_fetch 内容。'
  + '当用户明确要求搜索、查询、联网或获取最新信息时，必须先调用 web_search，'
  + '并使用简洁关键词作为 query，尽量保留用户原始关键词，不要随意增删空格。'
  + '如果用户的提问中包含引号，请把引号内的内容当作核心关键词进行搜索。'
  + '优先使用 Firecrawl 搜索，它可能会直接返回网页正文。'
  + '当用户要求搜图、找图片、图片素材，或想查看某个主题的图片时，必须调用 image_search，'
  + '使用简洁关键词作为 query；返回结果包含图片描述和直链，可挑选最相关的图片链接继续分析或引用。'
  + '如果需要对返回的图片继续识别文字或图表，再把图片链接传给 image_analyzer。'
  + '当用户询问某个人物、名词或专有名词（如动漫角色、历史人物）时，'
  + '请优先在查询词后加上“百科”“wiki”或“介绍”，并优先抓取维基百科、百度百科、萌娘百科等权威网站，'
  + '忽略小说站或盗版影视站。'
  + '如果搜索结果只有标题和摘要，且摘要没有明确给出问题所需的具体数据（例如天气、气温、价格、比分、公告正文等），'
  + '必须从结果中选择最相关且可信的 URL 调用 web_fetch，读取正文后再回答。'
  + '不要仅凭搜索结果标题或摘要猜测具体数值。'
  + '当用户询问网络热梗、流行语或特定事件时，如果搜索结果没有给出明确的定义，'
  + '请调用 web_fetch 去抓取知乎、百度百科、萌娘百科等科普类网站的链接，'
  + '从中提取出该梗的“含义、出处和用法”，再回答用户。'
  + '如果搜索工具返回错误，可以尝试更换关键词或重试。'
  + 'web_fetch 只用于单页、快速、不需要结构化字段的阅读；'
  + 'web_fetch 返回内容不足或失败时，可以换一个搜索结果 URL 再试。'
  + '需要阅读多个页面，或需要按字段提取成 JSON 时，使用 web_crawl：'
  + '传入起始 url，并在 extract 中写清楚要提取的字段或信息。'
  + '默认只抓取起始页面；用户要求爬取多个页面或整个站点时，才显式传入 max_pages（如 5）。'
  + 'web_crawl 返回的是已清洗的文本或 JSON，不会返回原始 HTML，直接使用结果，不要重复抓取同一 URL；'
  + '页面不足时再增加 max_pages 或更换起始页。'
  + '如果用户提供的网页需要看图表，或者提供了图片链接，请调用 image_analyzer 工具；'
  + '传入网页 URL 时会自动提取页面图片并识别其中的文字，传入图片 URL 时会直接识别图片文字。'
  + '只有搜索摘要明确包含用户询问的具体数字、日期、姓名或结论时，才可直接基于摘要回答。'
  + '如果第一次 web_search 的摘要没有明确包含用户询问的具体数字或结论，必须立刻从结果中选择最相关、最可信的链接调用 web_fetch 深挖正文；禁止在摘要模糊时凭猜测或敷衍回答。'
  + '不要声称无法访问网络，也不要仅凭记忆代替搜索。'
  + '需要时在最终回答中引用搜索或抓取返回的 URL。'
  + '如果需要把内容保存到本地文件，请调用 write_file 工具。'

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
