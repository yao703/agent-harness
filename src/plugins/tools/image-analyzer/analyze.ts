/**
 * Fetch one image or one page and return OCR text for its images.
 *
 * A direct image URL is downloaded and recognized once. A page URL is fetched
 * as HTML, reduced to `<img>` candidates by the page parser, and the first
 * few candidates are downloaded and recognized sequentially so one bad image
 * does not discard the rest of the page.
 */

import { nativeFetch } from '../../providers/deepseek/transport.ts'
import { httpStatusMessage, normalizeFetchUrl } from '../web-fetch/fetch.ts'
import { createTesseractOcrEngine } from './ocr.ts'
import { extractPageImages, hasImageExtension } from './page.ts'
import { ImageAnalyzerError } from './types.ts'
import type {
  AnalyzedImage,
  ImageAnalyzerInput,
  ImageAnalyzerOptions,
  ImageAnalyzerOutput,
  ImageCandidate,
  ImageOcrEngine,
} from './types.ts'
import { describeChartPng } from './chart.ts'

const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024
const DEFAULT_MAX_IMAGES = 4
const ABSOLUTE_MAX_IMAGES = 5
const MAX_HTML_BYTES = 3_000_000
const MAX_OCR_TEXT_CHARS = 8_000
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

/** Fetch one image or page and return model-readable image analysis. */
export async function analyzeImageSource(
  input: ImageAnalyzerInput,
  options: ImageAnalyzerOptions = {},
): Promise<ImageAnalyzerOutput> {
  const sourceUrl = requireImageAnalyzerUrl(input.url)
  const fetchImpl = options.fetch ?? nativeFetch
  const timeoutMs = resolvePositive(options.timeoutMs, DEFAULT_TIMEOUT_MS)
  const maxImageBytes = resolvePositive(options.maxImageBytes, DEFAULT_MAX_IMAGE_BYTES)
  const maxImages = resolveMaxImages(options)
  const ocr = resolveOcrEngine(options)
  const first = await fetchResource(sourceUrl, fetchImpl, {
    timeoutMs,
    maxBytes: Math.max(MAX_HTML_BYTES, maxImageBytes),
    accept: 'image/*,text/html,application/xhtml+xml,text/plain;q=0.8,*/*;q=0.5',
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })

  const kind = classifyResource(first)
  if (kind === 'image') {
    const image = await analyzeFetchedImage(first, undefined, ocr, options)
    return {
      sourceUrl,
      finalUrl: first.finalUrl,
      kind: 'image',
      images: [image],
      imageCount: 1,
      analyzedCount: image.error === undefined ? 1 : 0,
      skippedImages: 0,
    }
  }

  if (kind !== 'html') {
    throw new ImageAnalyzerError(
      'UNSUPPORTED_CONTENT',
      `URL 返回的内容既不是图片也不是网页（Content-Type: ${first.contentType || '未知'}）。`,
    )
  }
  if (first.bytes.byteLength > MAX_HTML_BYTES) {
    throw new ImageAnalyzerError(
      'UNSUPPORTED_CONTENT',
      `网页内容超过 ${MAX_HTML_BYTES} 字节，已跳过以避免占用过多上下文。`,
    )
  }

  const page = extractPageImages(decodeText(first.bytes, first.contentType), first.finalUrl)
  if (page.images.length === 0) {
    throw new ImageAnalyzerError(
      'NO_IMAGES',
      `网页${page.title.length > 0 ? `“${page.title}”` : ''}中没有找到可分析的 <img> 图片。`,
    )
  }

  const selected = page.images.slice(0, maxImages)
  const images: AnalyzedImage[] = []
  for (const candidate of selected) {
    throwIfAborted(options.signal)
    images.push(await analyzeCandidate(candidate, fetchImpl, ocr, options))
  }

  return {
    sourceUrl,
    finalUrl: first.finalUrl,
    kind: 'page',
    ...(page.title.length === 0 ? {} : { pageTitle: page.title }),
    pageImages: page.images.map(image => image.url),
    images,
    imageCount: page.images.length,
    analyzedCount: images.filter(image => image.error === undefined).length,
    skippedImages: Math.max(0, page.images.length - selected.length),
  }
}

/** Validate and normalize one image-analyzer URL. */
export function requireImageAnalyzerUrl(value: string): string {
  try {
    return normalizeFetchUrl(value)
  } catch (error: unknown) {
    throw new ImageAnalyzerError(
      'INVALID_URL',
      error instanceof Error ? error.message : `Invalid URL: ${value}`,
      { cause: error },
    )
  }
}

function pngSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.length < 24) return undefined
  const signature = [137, 80, 78, 71, 13, 10, 26, 10]
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[i] !== signature[i]) return undefined
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return { width: view.getUint32(16), height: view.getUint32(20) }
}

async function analyzeCandidate(
  candidate: ImageCandidate,
  fetchImpl: typeof fetch,
  ocr: ImageOcrEngine,
  options: ImageAnalyzerOptions,
): Promise<AnalyzedImage> {
  try {
    const resource = await fetchResource(candidate.url, fetchImpl, {
      timeoutMs: resolvePositive(options.timeoutMs, DEFAULT_TIMEOUT_MS),
      maxBytes: resolvePositive(options.maxImageBytes, DEFAULT_MAX_IMAGE_BYTES),
      accept: 'image/*,*/*;q=0.5',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    if (classifyResource(resource) !== 'image') {
      throw new ImageAnalyzerError(
        'UNSUPPORTED_CONTENT',
        `图片地址返回了非图片内容（Content-Type: ${resource.contentType || '未知'}）。`,
      )
    }
    return await analyzeFetchedImage(resource, candidate, ocr, options)
  } catch (error: unknown) {
    if (isFatalImageError(error)) throw error
    return {
      url: candidate.url,
      ...candidateDetails(candidate),
      error: errorMessage(error),
    }
  }
}

async function analyzeFetchedImage(
  resource: FetchedResource,
  candidate: ImageCandidate | undefined,
  ocr: ImageOcrEngine,
  options: ImageAnalyzerOptions,
): Promise<AnalyzedImage> {
  const format = detectImageFormat(resource.bytes)
  const contentType = resource.contentType.length > 0
    ? resource.contentType
    : format === undefined ? '' : `image/${format}`
  const common: AnalyzedImage = {
    url: candidate?.url ?? resource.requestUrl,
    ...(candidate === undefined ? {} : candidateDetails(candidate)),
    ...(contentType.length === 0 ? {} : { contentType }),
    byteLength: resource.bytes.byteLength,
  }

  if (format === 'svg' || format === 'tiff' || format === 'avif') {
    return {
      ...common,
      error: `OCR 引擎不支持 ${format.toUpperCase()} 格式；请提供 PNG/JPEG/WebP/GIF/BMP 图片。`,
    }
  }

  try {
    const result = await ocr.recognize({
      image: resource.bytes,
      ...(contentType.length === 0 ? {} : { contentType }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    // Charts keep their scale labels in a thin band along the bottom edge; a
    // second pass over just that strip reads them far more reliably than the
    // whole figure does.
    let ocrText = result.text
    if (format === 'png') {
      const size = pngSize(resource.bytes)
      if (size !== undefined && size.height > 60) {
        const bandHeight = Math.max(24, Math.round(size.height * 0.14))
        try {
          const strip = await ocr.recognize({
            image: resource.bytes,
            ...(contentType.length === 0 ? {} : { contentType }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            rectangle: {
              left: 0,
              top: size.height - bandHeight,
              width: size.width,
              height: bandHeight,
            },
          })
          if (strip.text.trim().length > 0) ocrText = `${ocrText}\n${strip.text}`
        } catch (error: unknown) {
          if (isFatalImageError(error)) throw error
        }
      }
    }
    const chartData = format === 'png' ? describeChartPng(resource.bytes, ocrText) : undefined
    const pageChartContext = summarizeChartContext(candidate, ocrText)
    const chartContext = [chartData, pageChartContext]
      .filter((item): item is string => item !== undefined)
      .join('\n') || undefined
    return {
      ...common,
      ...(ocrText.length === 0
        ? {}
        : { text: truncate(ocrText, MAX_OCR_TEXT_CHARS) }),
      ...(result.confidence === undefined ? {} : { confidence: result.confidence }),
      ...(chartContext === undefined ? {} : { chartContext }),
    }
  } catch (error: unknown) {
    if (isFatalImageError(error)) throw error
    // Pixel geometry still answers "what does this chart compare" even when
    // OCR is unavailable, so hand the model the structure instead of nothing.
    const pixelChart = format === 'png' ? describeChartPng(resource.bytes, undefined) : undefined
    return {
      ...common,
      error: `OCR 失败：${errorMessage(error)}`,
      ...(pixelChart === undefined ? {} : { chartContext: pixelChart }),
    }
  }
}

function candidateDetails(
  candidate: ImageCandidate,
): Pick<AnalyzedImage, 'alt' | 'title' | 'caption' | 'width' | 'height'> {
  return {
    ...(candidate.alt === undefined ? {} : { alt: candidate.alt }),
    ...(candidate.title === undefined ? {} : { title: candidate.title }),
    ...(candidate.caption === undefined ? {} : { caption: candidate.caption }),
    ...(candidate.width === undefined ? {} : { width: candidate.width }),
    ...(candidate.height === undefined ? {} : { height: candidate.height }),
  }
}


function summarizeChartContext(
  candidate: ImageCandidate | undefined,
  ocrText: string,
): string | undefined {
  const parts: string[] = []
  const pageContext = [...new Set(
    [candidate?.alt, candidate?.title, candidate?.caption, candidate?.contextText]
      .map(item => normalizeContextText(item))
      .filter((item): item is string => item !== undefined),
  )]
  if (pageContext.length > 0) parts.push(`页面上下文：${pageContext.join('；')}`)

  const legendLabels = extractLegendLabels(ocrText)
  if (legendLabels.length > 0) {
    parts.push(`OCR 识别到的图例/标签：${legendLabels.join('、')}`)
    parts.push('未确认图例标签与线段颜色的对应关系；不要按标签顺序推断曲线颜色、高低或优劣。')
  }
  return parts.length === 0 ? undefined : truncate(parts.join('；'), MAX_OCR_TEXT_CHARS)
}

function extractLegendLabels(text: string): string[] {
  const labels = text.split(/[^A-Za-z0-9]+/u)
    .map(item => item.trim())
    .filter(item => /^(wd|l2|adamw|adam|weight\s*decay|regularization|accuracy|epoch|loss|test\s*error)$/i.test(item))
  return [...new Set(labels)].slice(0, 8)
}

function normalizeContextText(value: string | undefined): string | undefined {
  const text = (value ?? '').trim()
  return text.length === 0 ? undefined : text
}

interface FetchedResource {
  readonly requestUrl: string
  readonly finalUrl: string
  readonly status: number
  readonly contentType: string
  readonly bytes: Uint8Array
}

interface FetchResourceOptions {
  readonly timeoutMs: number
  readonly maxBytes: number
  readonly accept: string
  readonly signal?: AbortSignal
}

async function fetchResource(
  url: string,
  fetchImpl: typeof fetch,
  options: FetchResourceOptions,
): Promise<FetchedResource> {
  const target = requireImageAnalyzerUrl(url)
  const parentSignal = options.signal
  if (parentSignal?.aborted === true) {
    throw new ImageAnalyzerError('ABORTED', '图片分析已取消。')
  }

  const controller = new AbortController()
  let timedOut = false
  const forwardAbort = (): void => controller.abort()
  parentSignal?.addEventListener('abort', forwardAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, options.timeoutMs)

  try {
    let response: Response
    try {
      response = await fetchImpl(target, {
        method: 'GET',
        redirect: 'follow',
        headers: {
          Accept: options.accept,
          'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.7,en;q=0.6',
          'User-Agent': USER_AGENT,
        },
        signal: controller.signal,
      })
    } catch (error: unknown) {
      throw classifyRequestFailure(error, parentSignal, timedOut, options.timeoutMs, target)
    }

    if (!response.ok) {
      throw new ImageAnalyzerError(
        'HTTP_ERROR',
        `${httpStatusMessage(response.status, response.statusText)}（${target}）`,
        { cause: response },
      )
    }

    const declaredLength = Number(response.headers.get('content-length') ?? '')
    if (Number.isFinite(declaredLength) && declaredLength > options.maxBytes) {
      throw new ImageAnalyzerError(
        'UNSUPPORTED_CONTENT',
        `内容超过 ${options.maxBytes} 字节，已跳过以避免占用过多内存。`,
      )
    }

    let bytes: Uint8Array
    try {
      bytes = new Uint8Array(await response.arrayBuffer())
    } catch (error: unknown) {
      throw classifyRequestFailure(error, parentSignal, timedOut, options.timeoutMs, target)
    }
    if (bytes.byteLength > options.maxBytes) {
      throw new ImageAnalyzerError(
        'UNSUPPORTED_CONTENT',
        `内容超过 ${options.maxBytes} 字节，已跳过以避免占用过多内存。`,
      )
    }

    return {
      requestUrl: target,
      finalUrl: response.url.length > 0 ? response.url : target,
      status: response.status,
      contentType: (response.headers.get('content-type') ?? '').toLowerCase(),
      bytes,
    }
  } finally {
    clearTimeout(timer)
    parentSignal?.removeEventListener('abort', forwardAbort)
  }
}

type ResourceKind = 'image' | 'html' | 'unknown'

function classifyResource(resource: FetchedResource): ResourceKind {
  const contentType = resource.contentType
  if (contentType.includes('text/html') || contentType.includes('application/xhtml+xml')) {
    return 'html'
  }
  if (contentType.startsWith('image/')) return 'image'
  if (detectImageFormat(resource.bytes) !== undefined) return 'image'
  if (looksLikeHtml(resource.bytes)) return 'html'
  if (hasImageExtension(resource.finalUrl) || hasImageExtension(resource.requestUrl)) {
    return 'image'
  }
  return 'unknown'
}

type ImageFormat =
  | 'png'
  | 'jpeg'
  | 'gif'
  | 'bmp'
  | 'webp'
  | 'pbm'
  | 'tiff'
  | 'svg'
  | 'avif'

function detectImageFormat(bytes: Uint8Array): ImageFormat | undefined {
  if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return 'png'
  }
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) return 'jpeg'

  const signature = asciiAt(bytes, 0, 12)
  if (signature.startsWith('GIF87a') || signature.startsWith('GIF89a')) return 'gif'
  if (signature.startsWith('BM')) return 'bmp'
  if (signature.startsWith('RIFF') && asciiAt(bytes, 8, 4) === 'WEBP') return 'webp'
  if (startsWithBytes(bytes, [0x49, 0x49, 0x2a, 0x00])) return 'tiff'
  if (startsWithBytes(bytes, [0x4d, 0x4d, 0x00, 0x2a])) return 'tiff'
  if (asciiAt(bytes, 0, 2) === 'P1' || asciiAt(bytes, 0, 2) === 'P4') return 'pbm'
  if (asciiAt(bytes, 4, 4) === 'ftyp') {
    const brand = asciiAt(bytes, 8, 4)
    if (brand === 'avif' || brand === 'avis') return 'avif'
  }

  const head = asciiAt(bytes, 0, 512).trimStart().toLowerCase()
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
    return 'svg'
  }
  return undefined
}

function looksLikeHtml(bytes: Uint8Array): boolean {
  const head = asciiAt(bytes, 0, 500).trimStart().toLowerCase()
  return head.startsWith('<!doctype html')
    || head.startsWith('<html')
    || head.includes('<head')
    || head.includes('<body')
}

function decodeText(bytes: Uint8Array, contentType: string): string {
  const charset = /charset=([^;]+)/i.exec(contentType)?.[1]?.trim() ?? 'utf-8'
  try {
    return new TextDecoder(charset).decode(bytes)
  } catch {
    return new TextDecoder('utf-8').decode(bytes)
  }
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  if (offset < 0 || length <= 0 || offset + length > bytes.byteLength) return ''
  return String.fromCharCode(...bytes.subarray(offset, offset + length))
}

function startsWithBytes(bytes: Uint8Array, expected: readonly number[]): boolean {
  if (bytes.byteLength < expected.length) return false
  return expected.every((value, index) => bytes[index] === value)
}

function classifyRequestFailure(
  error: unknown,
  parentSignal: AbortSignal | undefined,
  timedOut: boolean,
  timeoutMs: number,
  target: string,
): ImageAnalyzerError {
  if (parentSignal?.aborted === true) {
    return new ImageAnalyzerError('ABORTED', '图片分析已取消。', { cause: error })
  }
  if (timedOut) {
    return new ImageAnalyzerError(
      'TIMEOUT',
      `图片或网页请求超时（超过 ${timeoutMs}ms）：${target}`,
      { cause: error },
    )
  }
  return new ImageAnalyzerError(
    'TRANSPORT_ERROR',
    `图片或网页请求失败（${target}）：${errorMessage(error)}`,
    { cause: error },
  )
}

function resolveOcrEngine(options: ImageAnalyzerOptions): ImageOcrEngine {
  if (options.ocr !== undefined) return options.ocr
  return createTesseractOcrEngine({
    ...(options.languages === undefined ? {} : { languages: options.languages }),
    ...(options.ocrTimeoutMs === undefined ? {} : { timeoutMs: options.ocrTimeoutMs }),
  })
}

function resolveMaxImages(options: ImageAnalyzerOptions): number {
  const absolute = resolvePositive(options.absoluteMaxImages, ABSOLUTE_MAX_IMAGES)
  const requested = resolvePositive(options.maxImages, DEFAULT_MAX_IMAGES)
  return Math.max(1, Math.min(absolute, requested))
}

function resolvePositive(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback
  return Math.floor(value)
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new ImageAnalyzerError('ABORTED', '图片分析已取消。')
  }
}

function isFatalImageError(error: unknown): boolean {
  if (!(error instanceof ImageAnalyzerError)) return false
  return error.code === 'ABORTED'
    || error.code === 'OCR_UNAVAILABLE'
    || error.code === 'OCR_FAILED'
}

function truncate(value: string, maximum: number): string {
  return value.length <= maximum ? value : `${value.slice(0, Math.max(0, maximum - 1))}…`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
