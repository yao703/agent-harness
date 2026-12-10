/**
 * Built-in tool registration for the standard application assembly.
 */

import { createImageAnalyzerTool } from '../../plugins/tools/image-analyzer/index.ts'
import { createImageSearchTool } from '../../plugins/tools/image-search/index.ts'
import { createWebCrawlTool } from '../../plugins/tools/web-crawl/index.ts'
import { createWebFetchTool } from '../../plugins/tools/web-fetch/index.ts'
import { createWebSearchTool } from '../../plugins/tools/web-search/index.ts'
import { createWriteFileTool } from '../../plugins/tools/write-file/index.ts'
import type { SetupContext } from './context.ts'
import { createDeepSeekCrawlExtractor } from './extractors.ts'

/** Register product tools available to interactive and one-shot modes. */
export function registerBuiltInTools(context: SetupContext): void {
  context.registerToolExecutor(createWebSearchTool())
  context.registerToolExecutor(createWebFetchTool())
  context.registerToolExecutor(createImageAnalyzerTool())
  context.registerToolExecutor(createImageSearchTool())
  context.registerToolExecutor(createWriteFileTool({ cwd: context.cwd }))
  context.registerToolExecutor(createWebCrawlTool({
    ...(context.config.model.provider === 'deepseek'
      ? { extractor: createDeepSeekCrawlExtractor(context.config) }
      : {}),
  }))
}
