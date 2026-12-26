import { describe, expect, it } from 'vitest'
import { collectDataFiles, describeDataFiles } from '../data-files.ts'

const page = 'https://ohss.dhs.gov/topics/immigration/yearbook/2022/table21'

describe('data file links', () => {
  it('resolves relative links against the page', () => {
    const html = '<a href="/files/table21.xlsx">Table 21 (Excel)</a>'
    const files = collectDataFiles(html, page)
    expect(files).toHaveLength(1)
    expect(files[0].url).toBe('https://ohss.dhs.gov/files/table21.xlsx')
    expect(files[0].kind).toBe('xlsx')
  })

  it('keeps only data files', () => {
    const html = [
      '<a href="/style.css">css</a>',
      '<a href="/logo.png">logo</a>',
      '<a href="#section">anchor</a>',
      '<a href="/files/report.pdf">Report</a>',
    ].join('')
    expect(collectDataFiles(html, page).map(file => file.kind)).toEqual(['pdf'])
  })

  it('dedupes repeated links', () => {
    const html = '<a href="/a.csv">data</a><a href="/a.csv">data again</a>'
    expect(collectDataFiles(html, page)).toHaveLength(1)
  })

  it('puts question-relevant labels first', () => {
    const html = [
      '<a href="/a.pdf">Annual report</a>',
      '<a href="/b.xlsx">Table 21 download</a>',
    ].join('')
    expect(collectDataFiles(html, page)[0].url).toContain('b.xlsx')
  })

  it('formats a header the model can act on', () => {
    const note = describeDataFiles([{ label: 'Table 21', url: 'https://x.test/t.xlsx', kind: 'xlsx' }])
    expect(note).toContain('xlsx')
    expect(note).toContain('https://x.test/t.xlsx')
    expect(describeDataFiles([])).toBe('')
  })
})
