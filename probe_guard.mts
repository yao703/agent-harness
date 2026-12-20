import { fetchWebPage } from '/root/agent-harness/src/plugins/tools/web-fetch/fetch.ts'

async function main(): Promise<void> {
  const urls = [
    'https://www.youtube.com/@NGCTaiwan/videos',
    'https://www.youtube.com/feeds/videos.xml?channel_id=UCzuH3UncFcXOKrz4XOYARTw',
    'https://www.bing.com/search?q=NGCTaiwan',
  ]
  for (const url of urls) {
    const started = Date.now()
    try {
      const result = await fetchWebPage(url, { maxChars: 200 })
      console.log(`${url} ok status=${result.status} chars=${result.textLength} ms=${Date.now() - started}`)
    } catch (error) {
      const code = (error as { code?: string }).code
      console.log(`${url} ERR ${code} ${(error as Error).message} ms=${Date.now() - started}`)
    }
  }
  const started = Date.now()
  try {
    await fetchWebPage('https://www.youtube.com/@NGCTaiwan/videos')
  } catch (error) {
    const code = (error as { code?: string }).code
    console.log(`second youtube try ERR ${code} ${(error as Error).message} ms=${Date.now() - started}`)
  }
}

void main()
