/**
 * Row-differential terminal renderer.
 *
 * The layout always produces a full screen frame, but only rows whose styled
 * text changed are addressed and rewritten. Cursor state is updated separately
 * so typing and streaming do not repaint the whole terminal.
 */

import type { LayoutFrame, LineStyle, StyledLine } from './layout.ts'

/** Minimal writable sink used by the renderer. */
export interface RendererOutput {
  write(text: string): unknown
}

/** ANSI styling for one row. */
export function styleLine(line: StyledLine): string {
  if (line.text.length === 0) return ''
  return `${styleSequence(line.style)}${line.text}\x1b[0m`
}

/** Draws frames using row-level diffs. */
export class DiffRenderer {
  readonly #output: RendererOutput
  #width = 0
  #height = 0
  #previous: string[] = []
  #cursorRow = -1
  #cursorColumn = -1
  #cursorVisible = false

  constructor(output: RendererOutput) {
    this.#output = output
  }

  /** Render one frame, writing only changed rows. */
  render(frame: LayoutFrame): void {
    const resized = frame.width !== this.#width || frame.height !== this.#height
    let output = ''
    let changed = resized

    if (resized) {
      this.#width = frame.width
      this.#height = frame.height
      this.#previous = []
      output += '\x1b[H\x1b[2J'
    }

    const rows = Math.min(frame.height, frame.lines.length)
    for (let row = 0; row < rows; row += 1) {
      const line = styleLine(frame.lines[row] ?? { text: '', style: 'default' })
      if (this.#previous[row] !== line) {
        this.#previous[row] = line
        output += `\x1b[${row + 1};1H\x1b[2K${line}`
        changed = true
      }
    }

    const cursorMoved = frame.cursorRow !== this.#cursorRow
      || frame.cursorColumn !== this.#cursorColumn
    const visibilityChanged = frame.cursorVisible !== this.#cursorVisible

    if (!changed && !cursorMoved && !visibilityChanged) return

    this.#cursorRow = frame.cursorRow
    this.#cursorColumn = frame.cursorColumn
    this.#cursorVisible = frame.cursorVisible
    output = `\x1b[?25l${output}`

    if (frame.cursorVisible) {
      output += `\x1b[?25h\x1b[${frame.cursorRow + 1};${frame.cursorColumn + 1}H`
    }

    this.#output.write(output)
  }
}

function styleSequence(style: LineStyle): string {
  switch (style) {
    case 'header': return '\x1b[1;36m'
    case 'user': return '\x1b[1;36m'
    case 'assistant': return ''
    case 'system': return '\x1b[2m'
    case 'error': return '\x1b[31m'
    case 'tool': return '\x1b[1;33m'
    case 'composer': return '\x1b[36m'
    case 'status': return '\x1b[2m'
    case 'status-error': return '\x1b[41;97m'
    case 'dim': return '\x1b[2m'
    case 'default': return ''
  }
}
