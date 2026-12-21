/**
 * Image analyzer contracts.
 *
 * The tool accepts either one image URL or one web page URL. Web pages are
 * reduced to their `<img>` candidates before any image bytes are downloaded,
 * and OCR results are returned as model-readable text rather than raw binary
 * data or HTML.
 */

/** Arguments accepted by the image analyzer tool. */
export interface ImageAnalyzerInput {
  /** Absolute HTTP(S) URL of an image or a web page containing images. */
  readonly url: string
}

/** Stable categories for image-analysis failures. */
export type ImageAnalyzerErrorCode =
  | 'INVALID_URL'
  | 'ABORTED'
  | 'TIMEOUT'
  | 'TRANSPORT_ERROR'
  | 'HTTP_ERROR'
  | 'UNSUPPORTED_CONTENT'
  | 'NO_IMAGES'
  | 'OCR_UNAVAILABLE'
  | 'OCR_FAILED'

/** A user-safe image-analysis failure. */
export class ImageAnalyzerError extends Error {
  readonly code: ImageAnalyzerErrorCode

  constructor(
    code: ImageAnalyzerErrorCode,
    message: string,
    options: ErrorOptions = {},
  ) {
    super(message, options)
    this.name = 'ImageAnalyzerError'
    this.code = code
  }
}

/** One image handed to an OCR engine. */
export interface ImageOcrRequest {
  /** Raw image bytes; callers have already enforced the size limit. */
  readonly image: Uint8Array
  /** Response content type, when the server supplied one. */
  readonly contentType?: string
  /** Cancellation from the active Agent task. */
  readonly signal?: AbortSignal
  /** Optional crop inside the image, used to re-read a chart's axis labels. */
  readonly rectangle?: {
    readonly left: number
    readonly top: number
    readonly width: number
    readonly height: number
  }
}

/** Text extracted from one image. */
export interface ImageOcrResult {
  /** Recognized text, normalized and possibly empty. */
  readonly text: string
  /** Engine confidence from 0 to 100, when available. */
  readonly confidence?: number
}

/** Pluggable OCR backend used by the analyzer. */
export interface ImageOcrEngine {
  recognize(request: ImageOcrRequest): Promise<ImageOcrResult>
}

/** One `<img>` element discovered on a page. */
export interface ImageCandidate {
  /** Absolute HTTP(S) image URL. */
  readonly url: string
  /** Alternate text supplied by the page author. */
  readonly alt?: string
  /** Image title attribute supplied by the page author. */
  readonly title?: string
  /** Nearest `<figcaption>` text, when present. */
  readonly caption?: string
  /** Nearest surrounding paragraph or heading text, when present. */
  readonly contextText?: string
  /** Declared width in pixels, when present. */
  readonly width?: number
  /** Declared height in pixels, when present. */
  readonly height?: number
}

/** One image after download and OCR. */
export interface AnalyzedImage {
  /** Absolute image URL. */
  readonly url: string
  /** Alternate text from the page, when available. */
  readonly alt?: string
  /** Title attribute from the page, when available. */
  readonly title?: string
  /** Nearest figure caption from the page, when available. */
  readonly caption?: string
  /** Declared width in pixels, when available. */
  readonly width?: number
  /** Declared height in pixels, when available. */
  readonly height?: number
  /** Detected response content type, when available. */
  readonly contentType?: string
  /** Number of downloaded image bytes. */
  readonly byteLength?: number
  /** Recognized text; omitted when no text was found. */
  readonly text?: string
  /** OCR confidence from 0 to 100, when available. */
  readonly confidence?: number
  /** Generic chart/legend context gathered from page context and OCR labels. */
  readonly chartContext?: string
  /** Per-image failure; other images in the same page still contribute. */
  readonly error?: string
}

/** Whether the requested URL was an image itself or a page. */
export type ImageSourceKind = 'image' | 'page'

/** Structured result returned by {@link analyzeImageSource}. */
export interface ImageAnalyzerOutput {
  /** URL requested by the model. */
  readonly sourceUrl: string
  /** URL after redirects, when the fetch implementation exposes it. */
  readonly finalUrl: string
  /** Whether the source was an image or an HTML page. */
  readonly kind: ImageSourceKind
  /** Page title, or an empty string when the page has none. */
  readonly pageTitle?: string
  /** Every image URL discovered on the page, including skipped ones. */
  readonly pageImages?: readonly string[]
  /** Downloaded and analyzed images, in page order. */
  readonly images: readonly AnalyzedImage[]
  /** Number of image candidates discovered before the per-call limit. */
  readonly imageCount: number
  /** Number of images downloaded without a per-image failure. */
  readonly analyzedCount: number
  /** Images discovered but not analyzed because of the per-call limit. */
  readonly skippedImages: number
}

/** Configuration and test seams for {@link analyzeImageSource}. */
export interface ImageAnalyzerOptions {
  /** Fetch-compatible test seam; production uses the native HTTPS transport. */
  readonly fetch?: typeof fetch
  /** OCR implementation; production uses Tesseract.js. */
  readonly ocr?: ImageOcrEngine
  /** Per-request timeout in milliseconds; defaults to 15 seconds. */
  readonly timeoutMs?: number
  /** OCR timeout in milliseconds; defaults to 90 seconds. */
  readonly ocrTimeoutMs?: number
  /** Maximum downloaded image size in bytes; defaults to 10 MiB. */
  readonly maxImageBytes?: number
  /** Images analyzed from one page; defaults to 2. */
  readonly maxImages?: number
  /** Absolute per-call image cap; defaults to 5 and cannot be raised by the model. */
  readonly absoluteMaxImages?: number
  /** Tesseract language codes joined with `+`; defaults to `chi_sim+eng`. */
  readonly languages?: string
  /** Cancellation from the active Agent task. */
  readonly signal?: AbortSignal
}
