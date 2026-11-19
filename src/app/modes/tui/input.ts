/**
 * Keyboard input for the interactive terminal.
 *
 * Node's readline keypress decoder handles raw-mode escape sequences, including
 * arrows and a lone Escape key. This module maps those events into the small
 * command set consumed by the state machine.
 */

import { emitKeypressEvents } from 'node:readline'
import type { Key } from 'node:readline'

/** Semantic key events used by the TUI. */
export type TuiKey =
  | { readonly type: 'char'; readonly value: string }
  | { readonly type: 'enter' }
  | { readonly type: 'escape' }
  | { readonly type: 'up' }
  | { readonly type: 'down' }
  | { readonly type: 'pageup' }
  | { readonly type: 'pagedown' }
  | { readonly type: 'left' }
  | { readonly type: 'right' }
  | { readonly type: 'home' }
  | { readonly type: 'end' }
  | { readonly type: 'backspace' }
  | { readonly type: 'delete' }
  | { readonly type: 'clear-line' }
  | { readonly type: 'interrupt' }
  | { readonly type: 'eof' }

/** Translate one readline keypress into a TUI command. */
export function mapKeypress(input: string | undefined, key: Key): TuiKey | undefined {
  if (key.ctrl === true) {
    switch (key.name) {
      case 'c': return { type: 'interrupt' }
      case 'd': return { type: 'eof' }
      case 'u': return { type: 'clear-line' }
      case 'a': return { type: 'home' }
      case 'e': return { type: 'end' }
      default: return undefined
    }
  }

  if (key.meta === true && key.name !== 'escape') return undefined

  switch (key.name) {
    case 'return':
    case 'enter':
      return { type: 'enter' }
    case 'escape':
      return { type: 'escape' }
    case 'up':
      return { type: 'up' }
    case 'down':
      return { type: 'down' }
    case 'pageup':
      return { type: 'pageup' }
    case 'pagedown':
      return { type: 'pagedown' }
    case 'left':
      return { type: 'left' }
    case 'right':
      return { type: 'right' }
    case 'home':
      return { type: 'home' }
    case 'end':
      return { type: 'end' }
    case 'backspace':
      return { type: 'backspace' }
    case 'delete':
      return { type: 'delete' }
    case 'tab':
      return { type: 'char', value: '  ' }
    default:
      break
  }

  if (input === undefined || input.length === 0) return undefined
  if (input.startsWith('\x1b')) return undefined
  if (input.includes('\r') || input.includes('\n')) return { type: 'enter' }

  const printable = input.replace(/[\u0000-\u001f\u007f]/g, '')
  if (printable.length === 0) return undefined
  return { type: 'char', value: printable }
}

/**
 * Install a keypress listener and return its removal function.
 *
 * Callers must configure raw mode before invoking this helper.
 */
export function installKeypressHandler(
  stdin: NodeJS.ReadStream,
  handler: (key: TuiKey) => void,
): () => void {
  emitKeypressEvents(stdin)
  const listener = (input: string | undefined, key: Key): void => {
    const mapped = mapKeypress(input, key)
    if (mapped !== undefined) handler(mapped)
  }

  stdin.on('keypress', listener)
  return () => {
    stdin.off('keypress', listener)
  }
}
