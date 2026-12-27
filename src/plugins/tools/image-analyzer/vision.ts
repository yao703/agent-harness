/**
 * Optional vision pass over one image.
 *
 * OCR and chart geometry answer "what text is there" and "which point is
 * higher"; they cannot answer "what colour is the shirt". When a multimodal
 * endpoint is configured the image can be asked directly. Without a key the
 * pipeline is untouched, so this stays an opt-in capability.
 */

const DEFAULT_BASE_URL = 'https://open.bigmodel.cn/api/paas/v4'
const DEFAULT_MODEL = 'glm-4v-flash'
const DEFAULT_TIMEOUT_MS = 25_000

/** Asked when the caller gives no question: a plain description of what is visible. */
export const VISION_DESCRIPTION_QUESTION =
  '用两三句描述图中可见的内容：主要物体或人物、场景，以及明显的颜色、可见的品牌名或文字。'
  + '不要推测数字或图表数值。'

const INSTRUCTION =
  'Read the single image and answer the question from what is visible only. '
  + 'If the image does not contain the answer, say so in one short sentence. '
  + 'Answer in under 60 words; no preamble.'

export interface VisionRequest {
  /** Raw image bytes; ignored when `url` is given. */
  readonly bytes?: Uint8Array
  readonly mime?: string
  /** Public image URL, forwarded to the endpoint untouched. */
  readonly url?: string
  readonly question: string
  readonly timeoutMs?: number
  readonly fetchImpl?: typeof fetch
}

export interface VisionAnswer {
  readonly text: string
  readonly model: string
}

function apiKey(): string | undefined {
  const key = process.env.DSH_VISION_API_KEY ?? process.env.GLM_API_KEY ?? process.env.ZHIPU_API_KEY
  return key !== undefined && key.trim().length > 0 ? key.trim() : undefined
}

/** True when a multimodal endpoint is configured. */
export function visionEnabled(): boolean {
  return apiKey() !== undefined
}

export function visionModel(): string {
  return process.env.DSH_VISION_MODEL?.trim() || process.env.GLM_VISION_MODEL?.trim() || DEFAULT_MODEL
}

function baseUrl(): string {
  const configured = process.env.DSH_VISION_BASE_URL?.trim() || process.env.GLM_BASE_URL?.trim() || DEFAULT_BASE_URL
  return configured.replace(/\/+$/, '')
}

function readContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(part => (typeof part === 'object' && part !== null && 'text' in part
      ? String((part as { text?: unknown }).text ?? '')
      : ''))
    .join(' ')
}

const MAX_INLINE_BYTES = 4 * 1024 * 1024

/**
 * Turn the request into something the endpoint can consume.
 *
 * Sending a remote URL asks the provider to fetch it, which fails on hotlink
 * protection and odd content types, so the bytes are inlined here first and the
 * remote URL is only a fallback.
 */
async function resolveImage(request: VisionRequest, fetchImpl: typeof fetch): Promise<string> {
  if (request.bytes !== undefined && request.bytes.length > 0) {
    return `data:${request.mime ?? 'image/png'};base64,${Buffer.from(request.bytes).toString('base64')}`
  }
  const remote = request.url?.trim()
  if (remote === undefined || remote.length === 0) {
    throw new Error('视觉调用缺少图片地址或字节。')
  }
  try {
    const response = await fetchImpl(remote)
    if (response.ok) {
      const type = response.headers.get('content-type') ?? 'image/png'
      if (type.startsWith('image/')) {
        const buffer = Buffer.from(await response.arrayBuffer())
        if (buffer.byteLength > 0 && buffer.byteLength <= MAX_INLINE_BYTES) {
          return `data:${type.split(';')[0]};base64,${buffer.toString('base64')}`
        }
      }
    }
  } catch {
    // fall through: let the provider try the bare URL
  }
  return remote
}

/** Ask a multimodal model about one image. Throws when the call cannot be made. */
export async function describeImageWithVision(request: VisionRequest): Promise<VisionAnswer> {
  const key = apiKey()
  if (key === undefined) throw new Error('未配置 GLM_API_KEY，视觉通道未启用。')
  const model = visionModel()
  const fetchImpl = request.fetchImpl ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), request.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  try {
    const imageUrl = await resolveImage(request, fetchImpl)
    const response = await fetchImpl(`${baseUrl()}/chat/completions`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        messages: [{
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: imageUrl } },
            { type: 'text', text: `${INSTRUCTION}\n\nQuestion: ${request.question}` },
          ],
        }],
        temperature: 0.1,
        max_tokens: 700,
      }),
    })
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 200)
      throw new Error(`视觉接口返回 HTTP ${response.status}: ${detail}`)
    }
    const payload = (await response.json()) as {
      choices?: {
        message?: { content?: unknown; reasoning_content?: unknown }
        finish_reason?: string
      }[]
    }
    const choice = payload.choices?.[0]
    const text = readContent(choice?.message?.content).trim()
    if (text.length === 0) {
      throw new Error(`视觉接口返回了空内容（finish_reason=${choice?.finish_reason ?? 'unknown'}）。`)
    }
    return { text, model }
  } finally {
    clearTimeout(timer)
  }
}
