/// <reference types="node" />
import { runCli } from './app/cli/run.ts'
import type { Dispatcher } from './app/cli/run.ts'
import { runPrompt } from './app/modes/prompt/run.ts'
import { runTui } from './app/modes/tui/run.ts'

const dispatch: Dispatcher = context => {
  if (context.invocation.mode === 'prompt') {
    return runPrompt(context)
  }

  return runTui(context)
}

process.exitCode = await runCli(
  process.argv.slice(2),
  { stdout: process.stdout, stderr: process.stderr, env: process.env },
  dispatch,
)
