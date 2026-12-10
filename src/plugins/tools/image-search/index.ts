/**
 * Image search tool entry point.
 *
 * The public shape matches the application's structural ToolExecutor
 * contract. The tool returns plain text, matching the existing web search
 * tool, so the model can quote descriptions and reuse direct image URLs.
 */

import { ImageSearchError, searchImages } from './search.ts'
import type { ImageSearchOptions } from './search.ts'
import type { ImageSearchOutput } from './types.ts'

export const IMAGE_SEARCH_TOOL_NAME = 'image_search' as const

export const IMAGE_SEARCH_TOOL_DESCRIPTION =
  'Search Bing Images without an API key and return the top 5 direct image URLs. '
  + 'Each result contains a short description and an HTTP(S) image link. '
  + 'Use this when the user asks to search for pictures, find image assets, '
  + 'or see images of a subject. Do not use web_search for image requests.'

export const IMAGE_SEARCH_PARAMETERS = {
  type: 'object',
  properties: {
    query: {
      type: 'string',
      description: 'A concise image search query.',
    },
  },
  required: ['query'],
  additionalProperties: false,
} as const

/** Context forwarded by the Agent task. */
export interface ImageSearchToolContext {
  readonly signal?: AbortSignal
}

/** Text result sent back in a model `tool` message. */
export interface ImageSearchToolResult {
  readonly content: string
  readonly isError?: boolean
}

/** Structural ToolExecutor implementation returned by the factory. */
export interface ImageSearchTool {
  readonly name: typeof IMAGE_SEARCH_TOOL_NAME
  readonly description: string
  readonly parameters: typeof IMAGE_SEARCH_PARAMETERS
  execute(input: unknown, context: ImageSearchToolContext): Promise<ImageSearchToolResult>
}

/** Create the built-in Bing image search executor. */
export function createImageSearchTool(
  options: ImageSearchOptions = {},
): ImageSearchTool {
  return {
    name: IMAGE_SEARCH_TOOL_NAME,
    description: IMAGE_SEARCH_TOOL_DESCRIPTION,
    parameters: IMAGE_SEARCH_PARAMETERS,
    async execute(
      input: unknown,
      context: ImageSearchToolContext,
    ): Promise<ImageSearchToolResult> {
      const query = readQuery(input)
      try {
        const output = await searchImages(query, {
          ...options,
          ...(context.signal === undefined ? {} : { signal: context.signal }),
        })
        return { content: formatImageSearchResults(output) }
      } catch (error: unknown) {
        if (error instanceof ImageSearchError) {
          return {
            content: `图片搜索失败：${error.message}\n错误码：${error.code}`,
            isError: true,
          }
        }
        throw error
      }
    },
  }
}

/** Format results exactly as two lines per image for the model. */
export function formatImageSearchResults(output: ImageSearchOutput): string {
  if (output.results.length === 0) {
    return `未找到与“${output.query}”相关的图片搜索结果。`
  }
  return output.results
    .map(result => `图片描述: ${result.description}\n图片链接: ${result.url}`)
    .join('\n\n')
}

function readQuery(input: unknown): string {
  if (!isRecord(input) || typeof input.query !== 'string') {
    throw new Error('image_search requires a string "query" argument.')
  }
  return input.query
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export {
  parseBingImageResults,
  searchImages,
} from './search.ts'
export { ImageSearchError } from './search.ts'
export type { ImageSearchErrorCode, ImageSearchOptions } from './search.ts'
export type {
  ImageSearchInput,
  ImageSearchOutput,
  ImageSearchResult,
} from './types.ts'
