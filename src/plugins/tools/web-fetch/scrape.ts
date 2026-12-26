/**
 * Firecrawl scrape fallback for pages a plain HTTP GET cannot read.
 *
 * PDFs are rejected outright as an unsupported content type, and script-rendered
 * pages come back as an empty shell. Firecrawl renders the page elsewhere and
 * returns markdown, so the evidence stays available to the model.
 */
import { nativeFetch } from '../../providers/deepseek/transport.ts'

const FIRECRAWL_SCRAPE_ENDPOINT = 'https://api.firecrawl.dev/v2/scrape'

/**
 * Once the account is out of credits every later scrape in this process would
 * fail the same way; remember it so the run stops paying for the round trip.
 */
let creditsExhausted = false

/** Inputs for one scrape attempt. */
export interface FirecrawlScrapeOptions {
  readonly timeoutMs: number
  readonly maxChars: number
  readonly signal?: AbortSignal
  readonly fetch?: typeof fetch
  readonly apiKey?: string
}

/** Markdown body plus the page title. */
export interface FirecrawlScrapeResult {
  readonly title: string
  readonly text: string
}

/** Scrape one page as markdown; throws when Firecrawl is missing or fails. */
export async function scrapeWithFirecrawl(
  url: string,
  options: FirecrawlScrapeOptions,
): Promise<FirecrawlScrapeResult> {
  if (creditsExhausted) throw new Error('Firecrawl credits are exhausted for this run')
  const apiKey = (options.apiKey ?? process.env.FIRECRAWL_API_KEY ?? '').trim()
  if (apiKey.length === 0) throw new Error('FIRECRAWL_API_KEY is not configured')
  const fetchImpl = options.fetch ?? nativeFetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs)
  const forwardAbort = (): void => controller.abort()
  options.signal?.addEventListener('abort', forwardAbort, { once: true })
  try {
    const response = await fetchImpl(FIRECRAWL_SCRAPE_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ url, formats: ['markdown'] }),
      signal: controller.signal,
    })
    if (!response.ok) {
      if (response.status === 402) creditsExhausted = true
      throw new Error(`Firecrawl scrape failed with HTTP ${response.status}`)
    }
    const payload: unknown = await response.json()
    const data = isRecord(payload) && isRecord(payload.data) ? payload.data : undefined
    if (data === undefined) throw new Error('Firecrawl scrape returned no data')
    const markdown = typeof data.markdown === 'string' ? data.markdown.trim() : ''
    if (markdown.length === 0) throw new Error('Firecrawl scrape returned empty markdown')
    const metadata = isRecord(data.metadata) ? data.metadata : {}
    const title = typeof metadata.title === 'string' ? metadata.title : ''
    return { title, text: markdown.slice(0, options.maxChars) }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', forwardAbort)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
