import { describe, expect, it } from 'vitest'
import { orderForReading } from '../fetch.ts'

const opener = 'Annual Flow Report\n\nThis report describes naturalization in detail.'

describe('reading order projection', () => {
  it('leads with a table buried under prose', () => {
    const table = '| Region | 2002 | 2003 |\n| --- | --- | --- |\n| Caribbean | 58,943 | 46,154 |'
    const page = [opener, 'Narrative that runs on for a while before the table.', table].join('\n\n')
    const ordered = orderForReading(page)
    expect(ordered.indexOf('Caribbean')).toBeLessThan(ordered.indexOf('Annual Flow Report'))
  })

  it('leaves a narrative page untouched', () => {
    const page = [opener, 'Second paragraph.', 'Third paragraph.'].join('\n\n')
    expect(orderForReading(page)).toBe(page)
  })

  it('drops site chrome', () => {
    const page = [
      'Skip to main content',
      'An official website of the United States government',
      'Real content here.',
      'Another paragraph.',
    ].join('\n\n')
    expect(orderForReading(page)).not.toContain('Skip to main content')
    expect(orderForReading(page)).toContain('Real content here.')
  })

  it('keeps the table reachable inside one slice', () => {
    const filler = 'Narrative filler. '.repeat(900)
    const table = '| Region | 2002 |\n| --- | --- |\n| Oceania | 3,551 |'
    const ordered = orderForReading([filler, table].join('\n\n'))
    expect(ordered.slice(0, 500)).toContain('Oceania')
  })
})
