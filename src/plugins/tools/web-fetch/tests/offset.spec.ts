import { describe, expect, it } from 'vitest'
import { fetchWebPage } from '../fetch.ts'

const LONG_BODY = `<html><head><title>Long page</title></head><body>${
  Array.from(
    { length: 300 },
    (_, index) => `<p>Paragraph ${index} about measurement, sampling and analysis.</p>`,
  ).join('')
}</body></html>`

function htmlResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  })
}

describe('web fetch progressive disclosure', () => {
  it('returns a slice with totalChars/nextOffset and serves the next slice from cache', async () => {
    let calls = 0
    const fetchImpl: typeof fetch = async () => {
      calls += 1
      return htmlResponse(LONG_BODY)
    }

    const first = await fetchWebPage('https://example.test/long', { fetch: fetchImpl, maxChars: 500 })
    expect(first.text.length).toBe(500)
    expect(first.totalChars ?? 0).toBeGreaterThan(500)
    expect(first.nextOffset).toBe(500)

    const second = await fetchWebPage('https://example.test/long', {
      fetch: fetchImpl,
      maxChars: 500,
      offset: first.nextOffset!,
    })
    expect(second.text.length).toBe(500)
    expect(second.text).not.toBe(first.text)
    expect(second.nextOffset).toBe(1_000)
    expect(calls).toBe(1)
  })

  it('treats a negative offset as the beginning of the page', async () => {
    const fetchImpl: typeof fetch = async () => htmlResponse(LONG_BODY)
    const page = await fetchWebPage('https://example.test/negative', {
      fetch: fetchImpl,
      maxChars: 200,
      offset: -40,
    })
    expect(page.text.length).toBe(200)
  })

  it('returns an empty tail without nextOffset past the end of the body', async () => {
    const fetchImpl: typeof fetch = async () => htmlResponse(LONG_BODY)
    const page = await fetchWebPage('https://example.test/past-end', {
      fetch: fetchImpl,
      maxChars: 200,
      offset: 10_000_000,
    })
    expect(page.text).toBe('')
    expect(page.nextOffset).toBeUndefined()
  })
})
