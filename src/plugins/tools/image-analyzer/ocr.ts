/**
 * Tesseract.js-backed OCR for the image analyzer.
 *
 * The dependency is imported lazily so the rest of the harness keeps working
 * when OCR is not installed or is disabled by configuration. Workers and
 * traineddata are cached for the process lifetime; OCR jobs are serialized
 * because one Tesseract worker is stateful.
 */

import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ImageAnalyzerError } from './types.ts'
import type { ImageOcrEngine, ImageOcrRequest, ImageOcrResult } from './types.ts'

const TESSERACT_MODULE = 'tesseract.js'
const DEFAULT_LANGUAGES = 'eng'
const DEFAULT_OCR_TIMEOUT_MS = 15_000
const LSTM_ONLY_OEM = 1

interface TesseractPageLike {
  readonly text?: string
  readonly confidence?: number
}

interface TesseractResultLike {
  readonly data: TesseractPageLike
}

interface TesseractWorkerLike {
  recognize(
    image: Uint8Array,
    options?: Readonly<Record<string, unknown>>,
  ): Promise<TesseractResultLike>
  setParameters?(parameters: Readonly<Record<string, string>>): Promise<unknown>
  terminate(): Promise<unknown>
}

interface TesseractModuleLike {
  readonly createWorker: (
    languages: string | readonly string[],
    oem?: number,
    options?: Readonly<Record<string, unknown>>,
  ) => Promise<TesseractWorkerLike>
}

/** Configuration for {@link createTesseractOcrEngine}. */
export interface TesseractOcrOptions {
  /** Language codes joined with `+`; defaults to `chi_sim+eng`. */
  readonly languages?: string
  /** OCR timeout in milliseconds; defaults to 90 seconds. */
  readonly timeoutMs?: number
  /** Directory used to cache downloaded traineddata files. */
  readonly cachePath?: string
}

const workers = new Map<string, Promise<TesseractWorkerLike>>()
let tesseractPromise: Promise<TesseractModuleLike> | undefined
let workQueue: Promise<unknown> = Promise.resolve()

/** Create an OCR engine backed by Tesseract.js. */
export function createTesseractOcrEngine(
  options: TesseractOcrOptions = {},
): ImageOcrEngine {
  const languages = readLanguages(options.languages)
  const languageKey = languages.join('+')
  const timeoutMs = resolvePositive(options.timeoutMs, DEFAULT_OCR_TIMEOUT_MS)
  const cachePath = options.cachePath ?? defaultCachePath()

  return {
    async recognize(request: ImageOcrRequest): Promise<ImageOcrResult> {
      return enqueue(async () => {
        throwIfAborted(request.signal)
        let timedOut = false
        try {
          const result = await withTimeout(
            recognizeWithWorker(languages, languageKey, cachePath, request),
            request.signal,
            timeoutMs,
            () => {
              timedOut = true
            },
          )
          return toOcrResult(result)
        } catch (error: unknown) {
          if (timedOut || request.signal?.aborted === true) {
            resetWorker(languageKey)
            throw error
          }
          // A broken or missing language pack poisons the worker for the whole
          // request, so fall back to Latin script once before giving up.
          if (languages.length > 1) {
            resetWorker(languageKey)
            const fallback = await withTimeout(
              recognizeWithWorker(['eng'], 'eng', cachePath, request),
              request.signal,
              timeoutMs,
              () => {
                timedOut = true
              },
            )
            return toOcrResult(fallback)
          }
          throw error
        }
      })
    },
  }
}

async function recognizeWithWorker(
  languages: readonly string[],
  languageKey: string,
  cachePath: string,
  request: ImageOcrRequest,
): Promise<TesseractResultLike> {
  const worker = await getWorker(languages, languageKey, cachePath)
  if (typeof worker.setParameters === 'function') {
    await worker.setParameters({
      preserve_interword_spaces: '1',
      user_defined_dpi: '300',
    })
  }
  return worker.recognize(
    request.image,
    request.rectangle === undefined ? undefined : { rectangle: request.rectangle },
  )
}

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const next = workQueue.then(task, task)
  workQueue = next.then(() => undefined, () => undefined)
  return next
}

async function getWorker(
  languages: readonly string[],
  languageKey: string,
  cachePath: string,
): Promise<TesseractWorkerLike> {
  const key = `${languageKey}|${cachePath}`
  let entry = workers.get(key)
  if (entry === undefined) {
    entry = createWorker(languages, cachePath).catch((error: unknown) => {
      workers.delete(key)
      throw error
    })
    workers.set(key, entry)
  }
  return entry
}

async function createWorker(
  languages: readonly string[],
  cachePath: string,
): Promise<TesseractWorkerLike> {
  try {
    await mkdir(cachePath, { recursive: true })
    const tesseract = await loadTesseract()
    return await tesseract.createWorker(languages, LSTM_ONLY_OEM, { cachePath })
  } catch (error: unknown) {
    if (error instanceof ImageAnalyzerError) throw error
    throw new ImageAnalyzerError(
      'OCR_FAILED',
      `OCR 初始化失败：${errorMessage(error)}`,
      { cause: error },
    )
  }
}

function resetWorker(languageKey: string): void {
  const prefix = `${languageKey}|`
  for (const [key, entry] of workers) {
    if (!key.startsWith(prefix)) continue
    workers.delete(key)
    void entry
      .then(worker => worker.terminate())
      .catch(() => {
        // The worker may already have exited after a timeout or abort.
      })
  }
}

function loadTesseract(): Promise<TesseractModuleLike> {
  tesseractPromise ??= import(TESSERACT_MODULE)
    .then((value: unknown) => asTesseractModule(value))
    .catch((error: unknown) => {
      tesseractPromise = undefined
      throw new ImageAnalyzerError(
        'OCR_UNAVAILABLE',
        'OCR 组件未安装或无法加载，请先执行 pnpm install（需要 tesseract.js）。',
        { cause: error },
      )
    })
  return tesseractPromise
}

function asTesseractModule(value: unknown): TesseractModuleLike {
  if (isRecord(value) && typeof value.createWorker === 'function') {
    return value as unknown as TesseractModuleLike
  }
  if (
    isRecord(value)
    && isRecord(value.default)
    && typeof value.default.createWorker === 'function'
  ) {
    return value.default as unknown as TesseractModuleLike
  }
  throw new ImageAnalyzerError(
    'OCR_UNAVAILABLE',
    'OCR 组件导出了无法识别的模块结构。',
  )
}

function toOcrResult(result: TesseractResultLike): ImageOcrResult {
  const text = typeof result.data.text === 'string'
    ? normalizeOcrText(result.data.text)
    : ''
  const confidence = typeof result.data.confidence === 'number'
    && Number.isFinite(result.data.confidence)
    ? Math.round(result.data.confidence)
    : undefined

  return {
    text,
    ...(confidence === undefined ? {} : { confidence }),
  }
}

function withTimeout<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  onTimeout: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const settle = (callback: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      callback()
    }
    const onAbort = (): void => {
      settle(() => reject(new ImageAnalyzerError('ABORTED', '图片分析已取消。')))
    }
    const timer = setTimeout(() => {
      onTimeout()
      settle(() => reject(new ImageAnalyzerError(
        'TIMEOUT',
        `OCR 超时（超过 ${timeoutMs}ms）。`,
      )))
    }, timeoutMs)

    if (signal?.aborted === true) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        settle(() => resolve(value))
      },
      (error: unknown) => {
        settle(() => reject(error instanceof Error ? error : new Error(String(error))))
      },
    )
  })
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new ImageAnalyzerError('ABORTED', '图片分析已取消。')
  }
}

function readLanguages(value: string | undefined): readonly string[] {
  const languages = (value ?? DEFAULT_LANGUAGES)
    .split(/[+,]/)
    .map(language => language.trim())
    .filter(language => /^[a-z0-9_]+$/i.test(language))
  return languages.length > 0 ? [...new Set(languages)] : ['eng']
}

function defaultCachePath(): string {
  return join(tmpdir(), 'dsh-image-analyzer-tesseract')
}

function resolvePositive(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback
  return Math.floor(value)
}

function normalizeOcrText(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
