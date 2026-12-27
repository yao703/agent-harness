/// <reference types="node" />
import { runCli } from './app/cli/run.ts'
import type { Dispatcher } from './app/cli/run.ts'
import type { Invocation } from './app/cli/args.ts'
import type { LoadedConfig } from './app/config/load.ts'
import { runPrompt } from './app/modes/prompt/run.ts'
import { runTui } from './app/modes/tui/run.ts'

const dispatch: Dispatcher = context => {
  const loadedConfig = applyConnectionOverride(context.invocation, context.loadedConfig)
  const modeContext = loadedConfig === context.loadedConfig
    ? context
    : { ...context, loadedConfig }

  if (context.invocation.mode === 'prompt') {
    return runPrompt(modeContext)
  }

  return runTui(modeContext)
}

function applyConnectionOverride(
  invocation: Invocation,
  loadedConfig: LoadedConfig,
): LoadedConfig {
  const { baseUrl, apiKey } = invocation
  if (baseUrl === undefined && apiKey === undefined) return loadedConfig
  if (baseUrl === undefined || apiKey === undefined) {
    throw new Error('Options --baseurl and --key must be provided together.')
  }

  // 平台 --baseurl/--key 下发的连接同时接管视觉等辅助模型调用，禁止再打第三方大模型。
  process.env['DSH_VISION_BASE_URL'] = baseUrl
  process.env['DSH_VISION_API_KEY'] = apiKey
  process.env['DSH_VISION_MODEL'] = loadedConfig.config.model.name
  return {
    ...loadedConfig,
    config: {
      model: {
        provider: 'deepseek',
        name: loadedConfig.config.model.name,
      },
      connection: { baseUrl, apiKey },
    },
  }
}

const exitCode = await runCli(
  process.argv.slice(2),
  { stdout: process.stdout, stderr: process.stderr, env: process.env },
  dispatch,
)
// OCR workers and keep-alive sockets keep the event loop alive after the answer
// is written; drain stdout and exit so the runner never waits on its timeout.
await new Promise<void>(resolve => {
  process.stdout.write('', () => resolve())
})
process.exit(exitCode)
