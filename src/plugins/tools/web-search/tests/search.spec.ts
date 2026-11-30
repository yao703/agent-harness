import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  parseAnySearchResults,
  parseBochaResults,
  parseDuckDuckGoLite,
  searchWeb,
  WebSearchError,
} from '../search.ts'

const DDG_HTML = [
  '<html><body><table>',
  '<tr><td valign="top">1.&nbsp;</td><td>',
  '<a rel="nofollow" class="result-link" '
    + 'href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Falpha&amp;rut=abc">',
  'Alpha &amp; Beta',
  '</a></td></tr>',
  '<tr><td>&nbsp;</td><td class="result-snippet">First <b>snippet</b>.</td></tr>',
  '<tr><td>&nbsp;</td><td><span class="link-text">example.com</span></td></tr>',
  '<tr><td valign="top">2.&nbsp;</td><td>',
  '<a class="result-link" href="https://example.org/beta">Second</a>',
  '</td></tr>',
  '<tr><td>&nbsp;</td><td class="result-snippet">Second snippet.</td></tr>',
  '</table></body></html>',
].join('')

const BOCHA_SUCCESS = JSON.stringify({
  code: 200,
  data: {
    webPages: {
      value: [
        { name: 'Bocha 结果', url: 'https://bocha.example/a', summary: '博查摘要' },
      ],
    },
  },
})

const ANYSEARCH_SUCCESS = JSON.stringify({
  code: 0,
  data: {
    results: [
      { title: 'AnySearch 结果', url: 'https://anysearch.example/a', snippet: '任意摘要' },
    ],
  },
})

const ANYSEARCH_FAILURE = JSON.stringify({ code: 500, message: 'upstream error' })
const ANYSEARCH_EMPTY = JSON.stringify({ code: 0, data: { results: [] } })

const BOCHA_EMPTY = JSON.stringify({
  code: 200,
  data: { webPages: { value: [] } },
})

const DEEPSEEK_SUCCESS = JSON.stringify({
  data: {
    results: [
      { title: 'DeepSeek 结果', url: 'https://deepseek.example/a', snippet: '深度摘要' },
    ],
  },
})

const DEEPSEEK_EMPTY = JSON.stringify({ data: { results: [] } })

function requestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  return input.url
}

function createFetch(routes: ReadonlyArray<{
  readonly match: string
  readonly status: number
  readonly body: string
}>): typeof fetch {
  return async input => {
    const url = requestUrl(input)
    const route = routes.find(candidate => url.startsWith(candidate.match))
    if (route === undefined) return new Response('not found', { status: 404 })
    return new Response(route.body, {
      status: route.status,
      headers: {
        'content-type': route.body.startsWith('<') ? 'text/html; charset=utf-8' : 'application/json',
      },
    })
  }
}

const BOCHA_OPTIONS = {
  endpoint: 'https://bocha.example/search',
  apiKey: 'test-key',
  deepSeekEndpoint: 'https://deepseek.example/search',
  deepSeekApiKey: 'test-key',
  anySearchEndpoint: 'https://anysearch.example/v1/search',
  duckDuckGoEndpoint: 'https://ddg.example/lite/',
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('parseBochaResults', () => {
  it('maps ranked pages and prefers the generated summary', () => {
    expect(parseBochaResults({
      data: {
        webPages: {
          value: [
            { name: ' One ', url: 'https://example.com/a#frag', summary: 'summary', snippet: 'snippet' },
            { name: '', url: 'https://example.com/ignored' },
            { name: 'Dup', url: 'https://example.com/a' },
          ],
        },
      },
    })).toEqual([
      { title: 'One', url: 'https://example.com/a', snippet: 'summary' },
    ])
  })

  it('rejects a response without data.webPages', () => {
    expect(() => parseBochaResults({})).toThrow(WebSearchError)
  })
})

describe('parseAnySearchResults', () => {
  it('maps the data array and drops invalid or duplicate entries', () => {
    expect(parseAnySearchResults({
      code: 0,
      data: [
        { title: ' One ', url: 'https://example.com/a#frag', snippet: ' summary ' },
        { title: '', url: 'https://example.com/ignored' },
        { title: 'Dup', url: 'https://example.com/a' },
      ],
    })).toEqual([
      { title: 'One', url: 'https://example.com/a', snippet: 'summary' },
    ])
  })

  it('unwraps nested data.results and data.webPages.value envelopes', () => {
    expect(parseAnySearchResults({
      code: 0,
      data: { results: [{ title: 'R', url: 'https://example.com/r', snippet: 's' }] },
    })).toEqual([
      { title: 'R', url: 'https://example.com/r', snippet: 's' },
    ])

    expect(parseAnySearchResults({
      code: 0,
      data: {
        webPages: {
          value: [{ title: 'W', url: 'https://example.com/w', snippet: 'w' }],
        },
      },
    })).toEqual([
      { title: 'W', url: 'https://example.com/w', snippet: 'w' },
    ])
  })

  it('rejects a response without a recognizable result array', () => {
    expect(() => parseAnySearchResults({ code: 0 })).toThrow(WebSearchError)
  })
})

describe('parseDuckDuckGoLite', () => {
  it('unwraps redirect links and decodes result text', () => {
    expect(parseDuckDuckGoLite(DDG_HTML)).toEqual([
      { title: 'Alpha & Beta', url: 'https://example.com/alpha', snippet: 'First snippet.' },
      { title: 'Second', url: 'https://example.org/beta', snippet: 'Second snippet.' },
    ])
  })

  it('honors the result limit', () => {
    expect(parseDuckDuckGoLite(DDG_HTML, 1)).toHaveLength(1)
  })
})

describe('searchWeb failover', () => {
  it('uses Bocha when the primary provider succeeds', async () => {
    const fetchImpl = createFetch([
      { match: 'https://bocha.example', status: 200, body: BOCHA_SUCCESS },
      { match: 'https://ddg.example', status: 200, body: DDG_HTML },
    ])
    const output = await searchWeb('湛江 天气', { ...BOCHA_OPTIONS, fetch: fetchImpl })
    expect(output.query).toBe('湛江天气')
    expect(output.resultCount).toBe(1)
    expect(output.results[0]?.url).toBe('https://bocha.example/a')
  })

  it('adds definition hints to slang queries', async () => {
    const bodies: string[] = []
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = requestUrl(input)
      if (url.startsWith('https://bocha.example')) {
        bodies.push(String(init?.body ?? ''))
        return new Response(BOCHA_SUCCESS, { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }

    const definition = await searchWeb('班味 是什么意思', {
      ...BOCHA_OPTIONS,
      fetch: fetchImpl,
    })
    const explanation = await searchWeb('City不City 为什么火', {
      ...BOCHA_OPTIONS,
      fetch: fetchImpl,
    })

    expect(definition.query).toBe('班味是什么意思')
    expect(JSON.parse(bodies[0] ?? '{}')).toMatchObject({
      query: '班味是什么意思 含义 出处 知乎 百科',
    })
    expect(explanation.query).toBe('City不City 为什么火')
    expect(JSON.parse(bodies[1] ?? '{}')).toMatchObject({
      query: 'City不City 为什么火 解释 出处 知乎 百科',
    })
  })

  it('falls back to DeepSeek when Bocha returns no results', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchImpl = createFetch([
      { match: 'https://bocha.example', status: 200, body: BOCHA_EMPTY },
      { match: 'https://deepseek.example', status: 200, body: DEEPSEEK_SUCCESS },
    ])
    const output = await searchWeb('班味 是什么意思', { ...BOCHA_OPTIONS, fetch: fetchImpl })
    expect(output.results.map(result => result.url)).toEqual([
      'https://deepseek.example/a',
    ])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('DeepSeek')
  })

  it('returns no results only after every provider returns no matches', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchImpl = createFetch([
      { match: 'https://bocha.example', status: 200, body: BOCHA_EMPTY },
      { match: 'https://deepseek.example', status: 200, body: DEEPSEEK_EMPTY },
      { match: 'https://anysearch.example', status: 200, body: ANYSEARCH_EMPTY },
      { match: 'https://ddg.example', status: 200, body: '<html></html>' },
    ])
    const output = await searchWeb('班味 是什么意思', { ...BOCHA_OPTIONS, fetch: fetchImpl })
    expect(output.resultCount).toBe(0)
    expect(warn).toHaveBeenCalledTimes(3)
  })

  it('falls back to AnySearch when Bocha and DeepSeek fail', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchImpl = createFetch([
      { match: 'https://bocha.example', status: 429, body: 'rate limited' },
      { match: 'https://deepseek.example', status: 429, body: 'rate limited' },
      { match: 'https://anysearch.example', status: 200, body: ANYSEARCH_SUCCESS },
      { match: 'https://ddg.example', status: 200, body: DDG_HTML },
    ])
    const output = await searchWeb('湛江 天气', { ...BOCHA_OPTIONS, fetch: fetchImpl })
    expect(output.results.map(result => result.url)).toEqual([
      'https://anysearch.example/a',
    ])
    expect(warn).toHaveBeenCalledTimes(2)
    const messages = warn.mock.calls.map(call => String(call[0])).join(' | ')
    expect(messages).toContain('DeepSeek')
    expect(messages).toContain('AnySearch')
  })

  it('falls back to DuckDuckGo Lite when Bocha, DeepSeek, and AnySearch fail', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchImpl = createFetch([
      { match: 'https://bocha.example', status: 403, body: 'quota exceeded' },
      { match: 'https://deepseek.example', status: 403, body: 'quota exceeded' },
      { match: 'https://anysearch.example', status: 200, body: ANYSEARCH_FAILURE },
      { match: 'https://ddg.example', status: 200, body: DDG_HTML },
    ])
    const output = await searchWeb('湛江 天气', { ...BOCHA_OPTIONS, fetch: fetchImpl })
    expect(output.results.map(result => result.url)).toEqual([
      'https://example.com/alpha',
      'https://example.org/beta',
    ])
    expect(warn).toHaveBeenCalledTimes(3)
  })

  it('retries DuckDuckGo Lite after a transport failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    let duckDuckGoCalls = 0
    const fetchImpl: typeof fetch = async input => {
      const url = requestUrl(input)
      if (url.startsWith('https://bocha.example')) {
        return new Response('quota exceeded', { status: 403 })
      }
      if (url.startsWith('https://deepseek.example')) {
        return new Response('quota exceeded', { status: 403 })
      }
      if (url.startsWith('https://anysearch.example')) {
        return new Response(ANYSEARCH_FAILURE, { status: 200 })
      }
      duckDuckGoCalls += 1
      if (duckDuckGoCalls === 1) throw new Error('fetch failed')
      return new Response(DDG_HTML, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
    }
    const output = await searchWeb('湛江 天气', { ...BOCHA_OPTIONS, fetch: fetchImpl })
    expect(duckDuckGoCalls).toBe(2)
    expect(output.results).toHaveLength(2)
  })

  it('reports ALL_PROVIDERS_FAILED after DuckDuckGo Lite retries are exhausted', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    let duckDuckGoCalls = 0
    const fetchImpl: typeof fetch = async input => {
      const url = requestUrl(input)
      if (url.startsWith('https://bocha.example')) {
        return new Response('quota exceeded', { status: 403 })
      }
      if (url.startsWith('https://deepseek.example')) {
        return new Response('quota exceeded', { status: 403 })
      }
      if (url.startsWith('https://anysearch.example')) {
        return new Response(ANYSEARCH_FAILURE, { status: 200 })
      }
      duckDuckGoCalls += 1
      throw new Error('fetch failed')
    }
    await expect(searchWeb('湛江 天气', { ...BOCHA_OPTIONS, fetch: fetchImpl }))
      .rejects.toMatchObject({ code: 'ALL_PROVIDERS_FAILED' })
    expect(duckDuckGoCalls).toBe(2)
  })

  it('reports a unified error when every provider fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchImpl = createFetch([
      { match: 'https://bocha.example', status: 403, body: 'quota exceeded' },
      { match: 'https://deepseek.example', status: 403, body: 'quota exceeded' },
      { match: 'https://anysearch.example', status: 200, body: ANYSEARCH_FAILURE },
      { match: 'https://ddg.example', status: 500, body: 'boom' },
    ])
    await expect(searchWeb('湛江 天气', { ...BOCHA_OPTIONS, fetch: fetchImpl }))
      .rejects.toMatchObject({ code: 'ALL_PROVIDERS_FAILED' })
  })

  it('does not start a search when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(searchWeb('湛江 天气', {
      ...BOCHA_OPTIONS,
      fetch: createFetch([]),
      signal: controller.signal,
    })).rejects.toMatchObject({ code: 'ABORTED' })
  })
})
