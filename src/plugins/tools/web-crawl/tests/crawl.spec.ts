import { describe, expect, it } from 'vitest'
import { parseExtractedJson } from '../../../../app/bootstrap/extractors.ts'
import { crawlWebSite } from '../crawl.ts'
import { extractPageLinks } from '../fetcher.ts'
import { createWebCrawlTool } from '../index.ts'
import type { CrawlExtractor } from '../types.ts'

interface FakeRoute {
  readonly status?: number
  readonly body: string
  readonly contentType?: string
}

function createFakeFetch(routes: Readonly<Record<string, FakeRoute>>): typeof fetch {
  return async input => {
    const url = requestUrl(input)
    const route = routes[url]
    if (route === undefined) {
      return new Response('not found', {
        status: 404,
        headers: { 'content-type': 'text/plain' },
      })
    }
    return new Response(route.body, {
      status: route.status ?? 200,
      headers: { 'content-type': route.contentType ?? 'text/html; charset=utf-8' },
    })
  }
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  return input.url
}

const HOME = [
  '<html><head><title>Home</title></head><body>',
  '<nav>menu</nav>',
  '<main>',
  '<p>Home page content.</p>',
  '<a href="/page-a">A</a>',
  '<a href="https://other.example/b">B</a>',
  '<a href="#section">fragment</a>',
  '<a href="/logo.png">image</a>',
  '</main>',
  '</body></html>',
].join('')

const PAGE_A = [
  '<html><head><title>Page A</title></head><body>',
  '<article><p>Alpha content for extraction.</p></article>',
  '</body></html>',
].join('')

describe('extractPageLinks', () => {
  it('resolves relative links and honors a declared base', () => {
    const html = '<html><body><a href="post">Post</a><a href="/root">Root</a></body></html>'
    expect(extractPageLinks(html, 'https://example.com/blog/index.html')).toEqual([
      'https://example.com/blog/post',
      'https://example.com/root',
    ])

    expect(extractPageLinks(
      '<html><head><base href="https://example.com/articles/"></head><body><a href="../next">N</a></body></html>',
      'https://example.com/',
    )).toEqual(['https://example.com/next'])
  })

  it('drops fragments, non-HTTP targets, and non-page files', () => {
    const html = [
      '<a href="#top">top</a>',
      '<a href="mailto:hi@example.com">mail</a>',
      '<a href="/file.pdf">pdf</a>',
      '<a href="/app.js">js</a>',
      '<a href="/same">same</a>',
      '<a href="/same">duplicate</a>',
    ].join('')
    expect(extractPageLinks(html, 'https://example.com/')).toEqual([
      'https://example.com/same',
    ])
  })
})

describe('crawlWebSite', () => {
  it('fetches only the starting page when maxPages is one', async () => {
    const output = await crawlWebSite({ url: 'https://example.com/', maxPages: 1 }, {
      fetch: createFakeFetch({
        'https://example.com/': { body: HOME },
        'https://example.com/page-a': { body: PAGE_A },
      }),
      requestDelayMs: 0,
    })

    expect(output.pageCount).toBe(1)
    expect(output.pages[0]?.url).toBe('https://example.com/')
    expect(output.failures).toEqual([])
  })

  it('follows same-site links and returns cleaned text without extraction', async () => {
    const output = await crawlWebSite({ url: 'https://example.com/', maxPages: 2 }, {
      fetch: createFakeFetch({
        'https://example.com/': { body: HOME },
        'https://example.com/page-a': { body: PAGE_A },
      }),
      requestDelayMs: 0,
    })

    expect(output.pageCount).toBe(2)
    expect(output.pages.map(page => page.title)).toEqual(['Home', 'Page A'])
    expect(output.pages[1]?.text).toContain('Alpha content')
    expect(output.pages[1]?.data).toBeUndefined()
    expect(output.failures).toEqual([])
  })

  it('queues list pagination links before ordinary navigation links', async () => {
    const listHome = [
      '<html><head><title>List</title></head><body>',
      '<nav><a href="/page-a">Navigation</a></nav>',
      '<div class="wp_paging">',
      '<a href="/list2.htm">Next page</a>',
      '</div>',
      '</body></html>',
    ].join('')
    const pageTwo = '<html><head><title>List 2</title></head><body>Second list page.</body></html>'

    const output = await crawlWebSite(
      { url: 'https://example.com/list.htm', maxPages: 2 },
      {
        fetch: createFakeFetch({
          'https://example.com/list.htm': { body: listHome },
          'https://example.com/list2.htm': { body: pageTwo },
          'https://example.com/page-a': { body: PAGE_A },
        }),
        requestDelayMs: 0,
      },
    )

    expect(output.pageCount).toBe(2)
    expect(output.pages.map(page => page.url)).toEqual([
      'https://example.com/list.htm',
      'https://example.com/list2.htm',
    ])
  })

  it('extracts structured data once per page', async () => {
    const seen: string[] = []
    const extractor: CrawlExtractor = {
      async extract(request) {
        seen.push(request.url)
        return { title: request.title, length: request.text.length }
      },
    }

    const output = await crawlWebSite(
      { url: 'https://example.com/', extract: 'title and length', maxPages: 2 },
      {
        fetch: createFakeFetch({
          'https://example.com/': { body: HOME },
          'https://example.com/page-a': { body: PAGE_A },
        }),
        extractor,
        requestDelayMs: 0,
      },
    )

    expect(seen).toEqual(['https://example.com/', 'https://example.com/page-a'])
    expect(output.pages[0]?.data?.title).toBe('Home')
    expect(output.pages[1]?.data?.title).toBe('Page A')
  })

  it('records a linked page failure and keeps the rest of the crawl', async () => {
    const output = await crawlWebSite({ url: 'https://example.com/', maxPages: 2 }, {
      fetch: createFakeFetch({ 'https://example.com/': { body: HOME } }),
      requestDelayMs: 0,
    })

    expect(output.pageCount).toBe(1)
    expect(output.failures).toEqual([
      { url: 'https://example.com/page-a', error: expect.stringContaining('404') },
    ])
  })

  it('fails loudly when the start page cannot be fetched', async () => {
    await expect(crawlWebSite({ url: 'https://example.com/' }, {
      fetch: createFakeFetch({}),
      requestDelayMs: 0,
    })).rejects.toMatchObject({ code: 'HTTP_ERROR' })
  })

  it('requires an extractor before accepting an extraction description', async () => {
    await expect(crawlWebSite({
      url: 'https://example.com/',
      extract: 'title',
    }, {
      fetch: createFakeFetch({ 'https://example.com/': { body: HOME } }),
      requestDelayMs: 0,
    })).rejects.toMatchObject({ code: 'NOT_CONFIGURED' })
  })

  it('applies the absolute page cap regardless of the model argument', async () => {
    const output = await crawlWebSite({ url: 'https://example.com/', maxPages: 8 }, {
      fetch: createFakeFetch({
        'https://example.com/': { body: HOME },
        'https://example.com/page-a': { body: PAGE_A },
      }),
      absoluteMaxPages: 1,
      requestDelayMs: 0,
    })

    expect(output.pageCount).toBe(1)
  })

  it('keeps extracted text when the extractor fails for one page', async () => {
    const extractor: CrawlExtractor = {
      async extract() {
        throw new Error('model unavailable')
      },
    }

    const output = await crawlWebSite(
      { url: 'https://example.com/', extract: 'title', maxPages: 1 },
      {
        fetch: createFakeFetch({ 'https://example.com/': { body: HOME } }),
        extractor,
        requestDelayMs: 0,
      },
    )

    expect(output.pages[0]?.data).toBeUndefined()
    expect(output.pages[0]?.extractionError).toContain('model unavailable')
    expect(output.pages[0]?.text).toContain('Home page content')
  })
})

describe('createWebCrawlTool', () => {
  it('returns structured crawl errors instead of throwing', async () => {
    const tool = createWebCrawlTool({
      fetch: createFakeFetch({}),
      requestDelayMs: 0,
    })

    const result = await tool.execute({ url: 'https://example.com/' }, {})
    expect(result.isError).toBe(true)
    const payload: unknown = JSON.parse(result.content)
    expect(payload).toMatchObject({ code: 'HTTP_ERROR' })
  })

  it('rejects a non-string url argument', async () => {
    const tool = createWebCrawlTool({ fetch: createFakeFetch({}) })
    await expect(tool.execute({}, {})).rejects.toThrow('url')
  })
})

describe('parseExtractedJson', () => {
  it('accepts a plain JSON object', () => {
    expect(parseExtractedJson('{"title":"Hello"}')).toEqual({ title: 'Hello' })
  })

  it('unwraps a fenced code block', () => {
    expect(parseExtractedJson('```json\n{"title":"Hello"}\n```')).toEqual({ title: 'Hello' })
  })

  it('slices JSON out of surrounding prose', () => {
    expect(parseExtractedJson('Here is the result: {"title":"Hello"} Done.')).toEqual({
      title: 'Hello',
    })
  })

  it('wraps a top-level array under items', () => {
    expect(parseExtractedJson('[{"title":"A"}]')).toEqual({ items: [{ title: 'A' }] })
  })

  it('rejects a reply that contains no JSON', () => {
    expect(() => parseExtractedJson('no data')).toThrow('JSON')
  })
})
