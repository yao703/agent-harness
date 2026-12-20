import { describe, expect, it } from 'vitest'
import { analyzeImageSource } from '../analyze.ts'
import { createImageAnalyzerTool } from '../index.ts'
import { extractPageImages } from '../page.ts'
import type { ImageOcrEngine, ImageOcrRequest } from '../types.ts'
import { ImageAnalyzerError } from '../types.ts'

interface FakeRoute {
  readonly status?: number
  readonly body: string | Uint8Array
  readonly contentType?: string
}

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])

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
    return new Response(route.body as BodyInit, {
      status: route.status ?? 200,
      headers: { 'content-type': route.contentType ?? 'application/octet-stream' },
    })
  }
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  return input.url
}

function fakeOcr(text: string, confidence = 92): ImageOcrEngine {
  return {
    async recognize(_request: ImageOcrRequest) {
      return { text, confidence }
    },
  }
}

const PAGE = [
  '<html><head><title>Weather chart</title>',
  '<base href="https://example.com/"></head><body>',
  '<figure>',
  '<img src="/images/chart.png" alt="气温趋势图" width="800" height="600">',
  '<figcaption>未来七天天气趋势</figcaption>',
  '</figure>',
  '</body></html>',
].join('')

describe('extractPageImages', () => {
  it('resolves relative URLs, alt text, captions, and dimensions', () => {
    expect(extractPageImages(PAGE, 'https://example.com/article')).toEqual({
      title: 'Weather chart',
      images: [{
        url: 'https://example.com/images/chart.png',
        alt: '气温趋势图',
        caption: '未来七天天气趋势',
        contextText: '未来七天天气趋势',
        width: 800,
        height: 600,
      }],
    })
  })

  it('prefers the largest srcset candidate and deduplicates images', () => {
    const html = [
      '<html><body>',
      '<img srcset="/small.png 320w, /large.png 1280w" src="/fallback.png">',
      '<img src="/large.png">',
      '<img src="data:image/png;base64,abc">',
      '<img src="/pixel.gif" width="1" height="1">',
      '</body></html>',
    ].join('')

    expect(extractPageImages(html, 'https://example.com/page').images).toEqual([
      { url: 'https://example.com/large.png' },
    ])
  })
})

describe('analyzeImageSource', () => {
  it('downloads and OCRs a direct image URL', async () => {
    const output = await analyzeImageSource(
      { url: 'https://example.com/chart.png' },
      {
        fetch: createFakeFetch({
          'https://example.com/chart.png': {
            body: PNG_BYTES,
            contentType: 'image/png',
          },
        }),
        ocr: fakeOcr('最高气温 25℃'),
      },
    )

    expect(output.kind).toBe('image')
    expect(output.imageCount).toBe(1)
    expect(output.analyzedCount).toBe(1)
    expect(output.images[0]).toMatchObject({
      url: 'https://example.com/chart.png',
      contentType: 'image/png',
      text: '最高气温 25℃',
      confidence: 92,
    })
  })

  it('extracts page images and adds surrounding page context', async () => {
    const output = await analyzeImageSource(
      { url: 'https://example.com/article' },
      {
        fetch: createFakeFetch({
          'https://example.com/article': {
            body: PAGE,
            contentType: 'text/html; charset=utf-8',
          },
          'https://example.com/images/chart.png': {
            body: PNG_BYTES,
            contentType: 'image/png',
          },
        }),
        ocr: fakeOcr('周一 25℃ 周二 26℃'),
      },
    )

    expect(output.kind).toBe('page')
    expect(output.pageTitle).toBe('Weather chart')
    expect(output.pageImages).toEqual(['https://example.com/images/chart.png'])
    expect(output.images[0]).toMatchObject({
      url: 'https://example.com/images/chart.png',
      alt: '气温趋势图',
      caption: '未来七天天气趋势',
      width: 800,
      height: 600,
      text: '周一 25℃ 周二 26℃',
    })
  })

  it('keeps successful images when a sibling image fails', async () => {
    const html = [
      '<html><body>',
      '<img src="/ok.png">',
      '<img src="/missing.png">',
      '</body></html>',
    ].join('')

    const output = await analyzeImageSource(
      { url: 'https://example.com/page' },
      {
        fetch: createFakeFetch({
          'https://example.com/page': { body: html, contentType: 'text/html' },
          'https://example.com/ok.png': { body: PNG_BYTES, contentType: 'image/png' },
        }),
        ocr: fakeOcr('ok text'),
      },
    )

    expect(output.images).toHaveLength(2)
    expect(output.images[0]?.text).toBe('ok text')
    expect(output.images[1]?.error).toContain('404')
    expect(output.analyzedCount).toBe(1)
  })

  it('reports pages that contain no images', async () => {
    const tool = createImageAnalyzerTool({
      fetch: createFakeFetch({
        'https://example.com/empty': {
          body: '<html><body>no images here</body></html>',
          contentType: 'text/html',
        },
      }),
    })

    const result = await tool.execute({ url: 'https://example.com/empty' }, {})
    expect(result.isError).toBe(true)
    expect(result.content).toContain('NO_IMAGES')
  })
})

describe('createImageAnalyzerTool', () => {
  it('formats OCR text as a model-readable answer', async () => {
    const tool = createImageAnalyzerTool({
      fetch: createFakeFetch({
        'https://example.com/chart.png': {
          body: PNG_BYTES,
          contentType: 'image/png',
        },
      }),
      ocr: fakeOcr('销售额 120 万元', 88),
    })

    const result = await tool.execute({ url: 'https://example.com/chart.png' }, {})
    expect(result.isError).toBeUndefined()
    expect(result.content).toContain('图片中的文字是：')
    expect(result.content).toContain('销售额 120 万元')
    expect(result.content).toContain('OCR 置信度：88%')
  })

  it('returns structured errors instead of throwing for fetch failures', async () => {
    const tool = createImageAnalyzerTool({
      fetch: createFakeFetch({}),
      ocr: fakeOcr(''),
    })

    const result = await tool.execute({ url: 'https://example.com/missing.png' }, {})
    expect(result.isError).toBe(true)
    expect(result.content).toContain('HTTP_ERROR')
    expect(result.content).toContain('404')
  })

  it('reports a missing OCR component as a tool error', async () => {
    const tool = createImageAnalyzerTool({
      fetch: createFakeFetch({
        'https://example.com/chart.png': {
          body: PNG_BYTES,
          contentType: 'image/png',
        },
      }),
      ocr: {
        async recognize() {
          throw new ImageAnalyzerError('OCR_UNAVAILABLE', 'OCR 组件未安装。')
        },
      },
    })

    const result = await tool.execute({ url: 'https://example.com/chart.png' }, {})
    expect(result.isError).toBe(true)
    expect(result.content).toContain('OCR_UNAVAILABLE')
  })

  it('rejects a missing url argument', async () => {
    const tool = createImageAnalyzerTool({ fetch: createFakeFetch({}) })
    await expect(tool.execute({}, {})).rejects.toThrow('url')
  })
})
