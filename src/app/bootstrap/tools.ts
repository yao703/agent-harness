/**
 * Built-in tool registration for the standard application assembly.
 */

import { createWebSearchTool } from '../../plugins/tools/web-search/index.ts'
import { createWebFetchTool } from '../../plugins/tools/web-fetch/index.ts'
import type { SetupContext } from './context.ts'

/** Register product tools available to interactive and one-shot modes. */
export function registerBuiltInTools(context: SetupContext): void {
  context.registerToolExecutor(createWebSearchTool())
  context.registerToolExecutor(createWebFetchTool())
}
