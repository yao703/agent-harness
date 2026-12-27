import { describe, expect, it } from 'vitest'
import { collectDataFiles, describeDataFiles } from '../data-files.ts'

const page = 'https://ohss.dhs.gov/topics/immigration/yearbook/2022/table21'

describe('data file links', () => {
  it('resolves relative links against the page', () => {
    const html = '<a href="/files/table21.pdf">Table 21 (PDF)</a>'
    const files = collectDataFiles(html, page)
    expect(files).toHaveLength(1)
    expect(files[0]!.url).toBe('https://ohss.dhs.gov/files/table21.pdf')
    expect(files[0]!.kind).toBe('pdf')
  })

  it('skips formats the fetcher cannot read as rows', () => {
    const html = [
      '<a href="/files/tables.xlsx">Data tables</a>',
      '<a href="/files/tables.zip">Bulk</a>',
      '<a href="/style.css">css</a>',
      '<a href="/files/rows.csv">Rows</a>',
    ].join('')
    expect(collectDataFiles(html, page).map(file => file.kind)).toEqual(['csv'])
  })

  it('dedupes repeated links', () => {
    const html = '<a href="/a.csv">data</a><a href="/a.csv">data again</a>'
    expect(collectDataFiles(html, page)).toHaveLength(1)
  })

  it('puts question-relevant labels first', () => {
    const html = [
      '<a href="/a.pdf">Annual report</a>',
      '<a href="/b.csv">Table 21 download</a>',
    ].join('')
    expect(collectDataFiles(html, page)[0]!.url).toContain('b.csv')
  })

  it('formats a header the model can act on', () => {
    const note = describeDataFiles([{ label: 'Table 21', url: 'https://x.test/t.pdf', kind: 'pdf' }])
    expect(note).toContain('pdf')
    expect(note).toContain('https://x.test/t.pdf')
    expect(describeDataFiles([])).toBe('')
  })
})
