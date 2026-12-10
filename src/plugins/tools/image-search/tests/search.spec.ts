import { describe, expect, it } from 'vitest'
import { createImageSearchTool } from '../index.ts'
import {
  parseBingImageResults,
  searchImages,
} from '../search.ts'

const BING_HTML = [
  '<html><body>',
  '<a class="iusc" m="{&quot;murl&quot;:&quot;https://example.com/a.jpg&quot;,'
    + '&quot;desc&quot;:&quot;A &amp; B&quot;}"><img alt="A alt"></a>',
  '<a class="iusc" m="{&quot;murl&quot;:&quot;https://example.com/b.jpg&quot;,'
    + '&quot;t&quot;:&quot;B title&quot;}"></a>',
  '<a class="iusc" m="{&quot;murl&quot;:&quot;https://example.com/a.jpg&quot;,'
    + '&quot;t&quot;:&quot;Duplicate&quot;}"></a>',
  '<a class="other" m="{&quot;murl&quot;:&quot;https://example.com/ignored.jpg&quot;}"></a>',
  '<a class="iusc" m="{&quot;murl&quot;:&quot;javascript:alert(1)&quot;}"></a>',
  '<a class="iusc" m="{&quot;murl&quot;:&quot;https://example.com/c.jpg&quot;}">'
    + '<img alt="Fallback description"></a>',
  '</body></html>',
].join('')

function requestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  return input.url
}

function fixedFetch(body: string, status = 200): typeof fetch {
  return async () => new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  })
}

describe('parseBingImageResults', () => {
  it('parses murl and description from a.iusc metadata', () => {
    expect(parseBingImageResults(BING_HTML)).toEqual([
      { description: 'A & B', url: 'https://example.com/a.jpg' },
      { description: 'B title', url: 'https://example.com/b.jpg' },
      { description: 'Fallback description', url: 'https://example.com/c.jpg' },
    ])
  })

  it('honors the result limit', () => {
    expect(parseBingImageResults(BING_HTML, 2)).toHaveLength(2)
  })

  it('accepts an unescaped JSON attribute as well', () => {
    const html = '<a class="iusc" m=\'{"murl":"https://example.com/raw.jpg",'
      + '"desc":"Raw result"}\'></a>'
    expect(parseBingImageResults(html)).toEqual([
      { description: 'Raw result', url: 'https://example.com/raw.jpg' },
    ])
  })

  it('returns an empty list when the page has no usable results', () => {
    expect(parseBingImageResults('<html><body>no results</body></html>')).toEqual([])
  })
})

describe('searchImages', () => {
  it('queries the Bing Images endpoint with the encoded query', async () => {
    let requested = ''
    const output = await searchImages('red panda', {
      fetch: async input => {
        requested = requestUrl(input)
        return new Response(BING_HTML, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      },
    })

    const target = new URL(requested)
    expect(`${target.origin}${target.pathname}`).toBe('https://www.bing.com/images/search')
    expect(target.searchParams.get('q')).toBe('red panda')
    expect(output.resultCount).toBe(3)
  })

  it('rejects an empty query', async () => {
    await expect(searchImages('   ', { fetch: fixedFetch(BING_HTML) }))
      .rejects.toMatchObject({ code: 'INVALID_QUERY' })
  })
})

describe('createImageSearchTool', () => {
  it('formats descriptions and links for the model', async () => {
    const tool = createImageSearchTool({ fetch: fixedFetch(BING_HTML) })
    const result = await tool.execute({ query: 'red panda' }, {})

    expect(result.content).toBe([
      '图片描述: A & B',
      '图片链接: https://example.com/a.jpg',
      '',
      '图片描述: B title',
      '图片链接: https://example.com/b.jpg',
      '',
      '图片描述: Fallback description',
      '图片链接: https://example.com/c.jpg',
    ].join('\n'))
  })

  it('reports an empty result set without raising an error', async () => {
    const tool = createImageSearchTool({
      fetch: fixedFetch('<html><body>no results</body></html>'),
    })
    const result = await tool.execute({ query: 'cat' }, {})

    expect(result.isError).toBeUndefined()
    expect(result.content).toBe('未找到与“cat”相关的图片搜索结果。')
  })

  it('returns structured errors for HTTP failures', async () => {
    const tool = createImageSearchTool({
      fetch: async () => new Response('forbidden', {
        status: 403,
        statusText: 'Forbidden',
      }),
    })
    const result = await tool.execute({ query: 'cat' }, {})

    expect(result.isError).toBe(true)
    expect(result.content).toContain('HTTP_ERROR')
  })

  it('rejects a missing query argument', async () => {
    const tool = createImageSearchTool({ fetch: fixedFetch(BING_HTML) })
    await expect(tool.execute({}, {})).rejects.toThrow('query')
  })
})
