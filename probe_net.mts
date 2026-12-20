import { nativeFetch } from '/root/agent-harness/src/plugins/providers/deepseek/transport.ts'

const urls = [
  'https://vidiq.com/youtube-stats/channel/@ngctaiwan/videos/',
  'https://playboard.co/en/channel/UCzuH3UncFcXOKrz4XOYARTw/videos/top',
  'https://us.youtubers.me/ngc-taiwan/youtube-videos-stats',
  'https://socialblade.com/youtube/handle/ngctaiwan/videos',
  'https://hypeauditor.com/youtube/UCzuH3UncFcXOKrz4XOYARTw/',
  'https://r.jina.ai/https://www.youtube.com/@NGCTaiwan/videos',
  'https://www.bing.com/search?q=NGCTaiwan+most+viewed+video',
  'https://www.youtube.com/@NGCTaiwan/videos',
]

async function main(): Promise<void> {
  for (const url of urls) {
    const started = Date.now()
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 25000)
      const response = await nativeFetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9',
        },
        signal: controller.signal,
      })
      clearTimeout(timer)
      const body = await response.text()
      console.log(`${url} status=${response.status} bytes=${body.length} ms=${Date.now() - started}`)
    } catch (error) {
      console.log(`${url} ERROR ${(error as Error).message} ms=${Date.now() - started}`)
    }
  }
}

void main()
