/**
 * Built-in tool registration for the standard application assembly.
 */

import { createWebCrawlTool } from '../../plugins/tools/web-crawl/index.ts'
import { createWebFetchTool } from '../../plugins/tools/web-fetch/index.ts'
import { createWebSearchTool } from '../../plugins/tools/web-search/index.ts'
import type { SetupContext } from './context.ts'
import { createDeepSeekCrawlExtractor } from './extractors.ts'

/** Register product tools available to interactive and one-shot modes. */
export function registerBuiltInTools(context: SetupContext): void {
  context.registerToolExecutor(createWebSearchTool())
  context.registerToolExecutor(createWebFetchTool())
  context.registerToolExecutor(createWebCrawlTool({
    ...(context.config.model.provider === 'deepseek'
      ? { extractor: createDeepSeekCrawlExtractor(context.config) }
      : {}),
  }))
}
