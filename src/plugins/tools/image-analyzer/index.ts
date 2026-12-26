/**
 * Image analyzer tool entry point.
 *
 * The public shape matches the application's structural ToolExecutor
 * contract. Expected failures are returned as user-safe text so the model can
 * retry with another image or page URL instead of aborting the Agent task.
 */

import { analyzeImageSource } from './analyze.ts'
import { VISION_DESCRIPTION_QUESTION, describeImageWithVision, visionEnabled } from './vision.ts'
import { ImageAnalyzerError } from './types.ts'
import type {
  ImageAnalyzerOptions,
  ImageAnalyzerOutput,
} from './types.ts'

export const IMAGE_ANALYZER_TOOL_NAME = 'image_analyzer' as const

export const IMAGE_ANALYZER_TOOL_DESCRIPTION =
  'Read text and basic visual context from an image or a web page containing images. '
  + 'Pass an image URL to OCR that image. Pass a page URL to extract its <img> links, '
  + 'then OCR the first few images and return their captions, alt text, dimensions, and text. '
  + 'Use this when the answer depends on a chart, screenshot, scanned page, poster, '
  + 'diagram, or any text that appears inside an image.'

export const IMAGE_ANALYZER_PARAMETERS = {
  type: 'object',
  properties: {
    url: {
      type: 'string',
      description: 'Absolute HTTP(S) URL of an image or of a page that contains images.',
    },
  },
  required: ['url'],
  additionalProperties: false,
} as const

/** Context forwarded by the Agent task. */
export interface ImageAnalyzerToolContext {
  readonly signal?: AbortSignal
}

/** Text result sent back in a model `tool` message. */
export interface ImageAnalyzerToolResult {
  readonly content: string
  readonly isError?: boolean
}

/** Structural ToolExecutor implementation returned by the factory. */
export interface ImageAnalyzerTool {
  readonly name: typeof IMAGE_ANALYZER_TOOL_NAME
  readonly description: string
  readonly parameters: typeof IMAGE_ANALYZER_PARAMETERS
  execute(
    input: unknown,
    context: ImageAnalyzerToolContext,
  ): Promise<ImageAnalyzerToolResult>
}

/** Create the built-in image analyzer executor. */
export function createImageAnalyzerTool(
  options: ImageAnalyzerOptions = {},
): ImageAnalyzerTool {
  const analyzedByUrl = new Map<string, string>()
  return {
    name: IMAGE_ANALYZER_TOOL_NAME,
    description: IMAGE_ANALYZER_TOOL_DESCRIPTION,
    parameters: IMAGE_ANALYZER_PARAMETERS,
    async execute(
      input: unknown,
      context: ImageAnalyzerToolContext,
    ): Promise<ImageAnalyzerToolResult> {
      const url = readUrl(input)
      const seen = analyzedByUrl.get(url)
      if (seen !== undefined) {
        return {
          content: `这张图片已经分析过一次，禁止再次调用 image_analyzer。
以下为首次分析结果，请立刻基于它和已经读到的其它信息给出最终答案，不要再调用任何工具。

${seen}`,
        }
      }
      try {
        const output = await analyzeImageSource({ url }, {
          ...options,
          ...(context.signal === undefined ? {} : { signal: context.signal }),
        })
        const analysis = formatImageAnalysis(output)
        analyzedByUrl.set(url, analysis)
        const visionNote = visionEnabled()
          ? await describeImageWithVision({ url, question: VISION_DESCRIPTION_QUESTION })
              .then(answer => `视觉直读（图片来源 ${url}；模型直读、未经核验；涉及数值一律以图表/OCR 计算为准）：${answer.text}\n\n`)
              .catch(error => `视觉直读不可用：${error instanceof Error ? error.message : String(error)}\n\n`)
          : ''
        return {
          content: visionNote + `${analysis}

提示：同一图片只需分析一次。若这里的信息已经足够回答，请直接给出最终答案。`,
        }
      } catch (error: unknown) {
        if (error instanceof ImageAnalyzerError) {
          return {
            content: `图片分析失败：${error.message}\n错误码：${error.code}`,
            isError: true,
          }
        }
        throw error
      }
    },
  }
}

/** Convert one analyzer result into compact text for the model. */
export function formatImageAnalysis(output: ImageAnalyzerOutput): string {
  const lines: string[] = [
    `图片来源：${output.sourceUrl}`,
    `内容类型：${output.kind === 'page' ? '网页' : '图片'}`,
  ]

  if (output.pageTitle !== undefined) {
    lines.push(`网页标题：${output.pageTitle}`)
  }
  if (output.pageImages !== undefined && output.pageImages.length > 0) {
    lines.push('页面中的图片链接：')
    for (const url of output.pageImages.slice(0, MAX_FORMATTED_IMAGE_LINKS)) {
      lines.push(`- ${url}`)
    }
    if (output.pageImages.length > MAX_FORMATTED_IMAGE_LINKS) {
      lines.push(`- ……另有 ${output.pageImages.length - MAX_FORMATTED_IMAGE_LINKS} 个链接未列出`)
    }
  }
  if (output.skippedImages > 0) {
    lines.push(`未分析图片：${output.skippedImages} 张（已达到单次分析上限）`)
  }

  output.images.forEach((image, index) => {
    lines.push('')
    lines.push(`图片 ${index + 1}：${image.url}`)
    if (image.alt !== undefined) lines.push(`图片说明（alt）：${image.alt}`)
    if (image.chartContext !== undefined) {
      lines.push(`图表上下文：${image.chartContext}`)
    }
    if (image.width !== undefined && image.height !== undefined) {
      lines.push(`显示尺寸：${image.width}×${image.height}`)
    }
    if (image.contentType !== undefined) {
      const size = image.byteLength === undefined ? '' : `，${formatBytes(image.byteLength)}`
      lines.push(`文件类型：${image.contentType}${size}`)
    }

    if (image.error !== undefined) {
      lines.push(`识别失败：${image.error}`)
      return
    }
    if (image.text !== undefined && image.text.length > 0) {
      lines.push('图片中的文字是：')
      lines.push(image.text)
      if (image.confidence !== undefined) {
        lines.push(`OCR 置信度：${image.confidence}%`)
      }
      return
    }
    lines.push('图片中的文字是：（未识别到文字）')
  })

  return lines.join('\n')
}

const MAX_FORMATTED_IMAGE_LINKS = 20

function formatBytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KB`
  return `${(bytes / (1_024 * 1_024)).toFixed(1)} MB`
}

function readUrl(input: unknown): string {
  if (!isRecord(input) || typeof input.url !== 'string') {
    throw new Error('image_analyzer requires a string url argument.')
  }
  return input.url
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export { analyzeImageSource, requireImageAnalyzerUrl } from './analyze.ts'
export { createTesseractOcrEngine } from './ocr.ts'
export { extractPageImages, hasImageExtension } from './page.ts'
export { ImageAnalyzerError } from './types.ts'
export type {
  AnalyzedImage,
  ImageAnalyzerErrorCode,
  ImageAnalyzerInput,
  ImageAnalyzerOptions,
  ImageAnalyzerOutput,
  ImageCandidate,
  ImageOcrEngine,
  ImageOcrRequest,
  ImageOcrResult,
  ImageSourceKind,
} from './types.ts'
