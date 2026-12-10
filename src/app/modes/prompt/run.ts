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
  const { invocation, loadedConfig, stdout, stderr } = context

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

  const result = await runTask({ invocation, loadedConfig, adapter, stderr })
  const payload = {
    answer: result.answer,
    outputs: [],
    trace: result.tracePath,
  }
  stdout.write(`<hb_result>\n${JSON.stringify(payload, null, 2)}\n</hb_result>\n`)
  return 0
}
