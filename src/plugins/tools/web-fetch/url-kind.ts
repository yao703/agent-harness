/**
 * Classify a URL before any network work happens.
 *
 * Two cheap mistakes cost a full tool round each time: image or media URLs
 * that a text reader can never turn into text, and reader-proxy URLs (a model
 * may wrap a target in r.jina.ai on its own) whose real target is an asset.
 */
const ASSET_HINT = /\.(jpe?g|png|gif|svg|webp|avif|bmp|ico|mp3|mp4|webm|mov|css|js|woff2?|ttf|otf)(?:$|[?#])/i

const READER_PROXY = /^https?:\/\/r\.jina\.ai\/(https?:\/\/.+)$/i

/** Return the URL a reader proxy points at, or the input when it is not one. */
export function unwrapReaderProxy(url: string): string {
  const match = READER_PROXY.exec(url)
  if (match === null) return url
  return match[1] ?? url
}

/** Whether the URL names a binary asset that a text reader cannot use. */
export function isAssetUrl(url: string): boolean {
  return ASSET_HINT.test(url)
}
