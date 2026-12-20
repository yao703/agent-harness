/**
 * Extract image candidates from one server-rendered HTML page.
 *
 * Pages commonly use `src`, lazy-loading attributes, or `srcset`. This module
 * prefers the largest `srcset` entry, resolves every candidate against the
 * page URL and `<base href>`, and drops obvious tracking pixels before the
 * analyzer spends time downloading anything.
 */

import { load } from 'cheerio'
import type { ImageCandidate } from './types.ts'

const MAX_TITLE_CHARS = 200
const MAX_CAPTION_CHARS = 300
const TRACKING_PIXEL_SIZE = 2

const IMAGE_SOURCE_ATTRIBUTES = [
  'data-src',
  'data-original',
  'data-lazy-src',
  'src',
  'data-url',
] as const

const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.avif', '.bmp', '.gif', '.jpeg', '.jpg', '.pbm', '.png', '.svg', '.tif',
  '.tiff', '.webp',
])

/** Images discovered on one page. */
export interface ExtractedPageImages {
  /** Page title, or an empty string when the page has none. */
  readonly title: string
  /** Unique image candidates in DOM order. */
  readonly images: readonly ImageCandidate[]
}

/** Read image candidates from an HTML document. */
export function extractPageImages(html: string, baseUrl: string): ExtractedPageImages {
  const $ = load(html)
  const title = truncate(
    normalizeText($('title').first().text() || $('h1').first().text()),
    MAX_TITLE_CHARS,
  )
  const declaredBase = $('base[href]').first().attr('href')
  const base = resolveBaseUrl(baseUrl, declaredBase)
  const seen = new Set<string>()
  const images: ImageCandidate[] = []

  $('img').each((_index, element) => {
    const image = $(element)
    const url = resolveFirstImageUrl(image, base)
    if (url === undefined || seen.has(url)) return

    const width = readDimension(image.attr('width'))
    const height = readDimension(image.attr('height'))
    if (isTrackingPixel(url, width, height)) return

    seen.add(url)
    const alt = readAttribute(image.attr('alt'))
    const imageTitle = readAttribute(image.attr('title'))
    const figure = image.closest('figure')
    const caption = readAttribute(
      figure.find('figcaption').first().text(),
      MAX_CAPTION_CHARS,
    )
    const contextText = readNearestContextText($, image, figure)

    images.push({
      url,
      ...(alt === undefined ? {} : { alt }),
      ...(imageTitle === undefined ? {} : { title: imageTitle }),
      ...(caption === undefined ? {} : { caption }),
      ...(contextText === undefined ? {} : { contextText }),
      ...(width === undefined ? {} : { width }),
      ...(height === undefined ? {} : { height }),
    })
  })

  return { title, images }
}

/** Whether a URL pathname ends in a known image extension. */
export function hasImageExtension(value: string): boolean {
  let pathname: string
  try {
    pathname = new URL(value).pathname
  } catch {
    pathname = value
  }
  const lastSegment = pathname.slice(pathname.lastIndexOf('/') + 1).toLowerCase()
  const extension = /\.[a-z0-9]+$/.exec(lastSegment)?.[0]
  return extension !== undefined && IMAGE_EXTENSIONS.has(extension)
}

interface AttributeReader {
  attr(name: string): string | undefined
}

function resolveFirstImageUrl(image: AttributeReader, base: string): string | undefined {
  const candidates = [
    bestSrcsetUrl(image.attr('srcset')),
    bestSrcsetUrl(image.attr('data-srcset')),
    ...IMAGE_SOURCE_ATTRIBUTES.map(attribute => image.attr(attribute)),
  ]

  for (const candidate of candidates) {
    if (candidate === undefined) continue
    const resolved = resolveImageUrl(candidate, base)
    if (resolved !== undefined) return resolved
  }
  return undefined
}

function bestSrcsetUrl(value: string | undefined): string | undefined {
  if (value === undefined || value.trim().length === 0) return undefined

  let best: { readonly url: string; readonly score: number } | undefined
  for (const entry of value.split(',')) {
    const parts = entry.trim().split(/\s+/)
    const url = parts[0]
    if (url === undefined || url.length === 0) continue
    const score = readSrcsetScore(parts[1])
    if (best === undefined || score > best.score) best = { url, score }
  }
  return best?.url
}

function readSrcsetScore(descriptor: string | undefined): number {
  if (descriptor === undefined) return 1
  if (descriptor.endsWith('w')) {
    const width = Number.parseFloat(descriptor.slice(0, -1))
    return Number.isFinite(width) ? width : 1
  }
  if (descriptor.endsWith('x')) {
    const density = Number.parseFloat(descriptor.slice(0, -1))
    return Number.isFinite(density) ? density * 1_000 : 1
  }
  return 1
}

function resolveImageUrl(raw: string, base: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.startsWith('#')) return undefined
  if (/^(?:data|blob|mailto|tel|javascript|file|ftp):/i.test(trimmed)) return undefined

  let parsed: URL
  try {
    parsed = new URL(trimmed, base)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  if (parsed.username.length > 0 || parsed.password.length > 0) return undefined
  parsed.hash = ''
  return parsed.toString()
}

function resolveBaseUrl(pageUrl: string, declaredBase: string | undefined): string {
  if (declaredBase === undefined || declaredBase.trim().length === 0) return pageUrl
  try {
    return new URL(declaredBase.trim(), pageUrl).toString()
  } catch {
    return pageUrl
  }
}

function isTrackingPixel(
  url: string,
  width: number | undefined,
  height: number | undefined,
): boolean {
  if (
    width !== undefined
    && height !== undefined
    && width <= TRACKING_PIXEL_SIZE
    && height <= TRACKING_PIXEL_SIZE
  ) {
    return true
  }

  let pathname = url
  try {
    pathname = new URL(url).pathname
  } catch {
    pathname = url
  }
  return /(?:^|[/._-])(?:1x1|spacer|pixel|blank|transparent)\.(?:gif|png)$/i
    .test(pathname)
}

function readNearestContextText(
  $: ReturnType<typeof load>,
  image: ReturnType<ReturnType<typeof load>>,
  figure: ReturnType<ReturnType<typeof load>>,
): string | undefined {
  const candidates = [
    figure.length > 0 ? figure.first().text() : '',
    image.parent('p').first().text(),
    image.parent('div').first().text(),
    image.prev('h1,h2,h3,h4,h5,h6,p,figcaption').first().text(),
    image.next('h1,h2,h3,h4,h5,h6,p,figcaption').first().text(),
  ]
  for (const raw of candidates) {
    const text = readAttribute(raw, MAX_CAPTION_CHARS)
    if (text !== undefined) return text
  }
  return undefined
}

function readDimension(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function readAttribute(
  value: string | undefined,
  maximum: number = MAX_CAPTION_CHARS,
): string | undefined {
  if (value === undefined) return undefined
  const text = truncate(normalizeText(value), maximum)
  return text.length === 0 ? undefined : text
}

function normalizeText(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/[\u00a0\u3000]/g, ' ')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function truncate(value: string, maximum: number): string {
  return value.length <= maximum ? value : `${value.slice(0, Math.max(0, maximum - 1))}…`
}
