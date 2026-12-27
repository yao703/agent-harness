/**
 * Native HTTP(S) transport with optional CONNECT tunneling.
 *
 * Node's fetch/undici stack does not consistently honor HTTP(S)_PROXY, and
 * some runner proxies break undici's TLS handling. This module speaks
 * HTTP/1.1 through node:https/node:http instead: it opens its own CONNECT
 * tunnel when a proxy is configured, trusts NODE_EXTRA_CA_CERTS, follows
 * redirects, and returns the complete response body.
 */

import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { isIP } from 'node:net'
import type { Socket } from 'node:net'
import tls from 'node:tls'

/** Default limit for opening a tunnel and completing the TLS handshake. */
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000
/** Redirect budget shared by fetch-compatible callers. */
const DEFAULT_MAX_REDIRECTS = 10

/** One HTTPS POST with a complete, non-streamed request body. */
export interface HttpsTextRequest {
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
}

/** Route information reported before the request is sent. */
export interface HttpsRoute {
  readonly host: string
  readonly proxy: string | undefined
}

/** Per-request transport tuning. */
export interface HttpsRequestOptions {
  readonly signal?: AbortSignal
  readonly connectTimeoutMs?: number
  readonly onRoute?: (route: HttpsRoute) => void
}

/** Complete text response captured from the endpoint. */
export interface HttpsTextResult {
  readonly status: number
  readonly body: string
}

/** One HTTP(S) request. Bodies are fully buffered. */
export interface HttpsRequest {
  readonly url: string
  readonly method?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: string | Uint8Array
  readonly maxRedirects?: number
}

/** Complete response captured from the endpoint. */
export interface HttpsResponse {
  readonly status: number
  readonly statusText: string
  readonly url: string
  readonly redirected: boolean
  readonly headers: Headers
  readonly body: Buffer
}

/** Send one HTTPS POST and return the complete status and text body. */
export async function postHttpsText(
  input: HttpsTextRequest,
  options: HttpsRequestOptions = {},
): Promise<HttpsTextResult> {
  const response = await requestHttps(
    { url: input.url, method: 'POST', headers: input.headers, body: input.body },
    options,
  )
  return { status: response.status, body: response.body.toString('utf8') }
}

/** Send one HTTP(S) request and return the complete response. */
export async function requestHttps(
  input: HttpsRequest,
  options: HttpsRequestOptions = {},
): Promise<HttpsResponse> {
  throwIfAborted(options.signal)
  const maxRedirects = input.maxRedirects ?? DEFAULT_MAX_REDIRECTS
  let current = new URL(input.url)
  let method = (input.method ?? 'GET').toUpperCase()
  let body = normalizeBody(input.body)
  let headers: Record<string, string> = { ...input.headers }

  for (let redirects = 0; ; redirects += 1) {
    assertHttpProtocol(current)
    const port = current.port.length === 0
      ? (current.protocol === 'https:' ? 443 : 80)
      : Number(current.port)
    const proxy = proxyEndpoint()
    options.onRoute?.({
      host: current.host,
      proxy: proxy === undefined ? undefined : `${proxy.protocol}//${proxy.host}`,
    })

    const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    const socket = await connectTarget(current, port, proxy, connectTimeoutMs, options.signal)
    throwIfAborted(options.signal)
    const response = await sendRequest(
      current,
      port,
      current.protocol === 'https:',
      method,
      headers,
      body,
      socket,
      options.signal,
    )

    if (!isRedirectStatus(response.status)) {
      return { ...response, redirected: redirects > 0 }
    }
    const location = response.headers.get('location')
    if (maxRedirects === 0 || location === null || location.trim().length === 0) {
      return { ...response, redirected: redirects > 0 }
    }
    if (redirects >= maxRedirects) {
      throw new Error(`Too many redirects while requesting ${input.url}.`)
    }

    let next: URL
    try {
      next = new URL(location, current)
    } catch (error: unknown) {
      throw new Error(`Invalid redirect location "${location}".`, { cause: error })
    }
    if (next.origin !== current.origin) {
      headers = dropHeaders(headers, ['authorization', 'cookie', 'proxy-authorization'])
    }
    if (
      response.status === 303
      || ((response.status === 301 || response.status === 302)
        && method !== 'GET'
        && method !== 'HEAD')
    ) {
      method = 'GET'
      body = undefined
      headers = dropHeaders(headers, ['content-type', 'content-length'])
    }
    current = next
  }
}

/**
 * Fetch-compatible adapter over the native transport.
 *
 * Tests may still inject their own fetch; production never reaches undici.
 */
export const nativeFetch: typeof fetch = async (input, init) => {
  const requestInit = init ?? {}
  const headers = normalizeRequestHeaders(requestInit.headers)
  const body = normalizeFetchBody(requestInit.body)
  const maxRedirects = requestInit.redirect === 'manual' ? 0 : DEFAULT_MAX_REDIRECTS
  const signal = requestInit.signal === null || requestInit.signal === undefined
    ? {}
    : { signal: requestInit.signal }
  const response = await requestHttps(
    {
      url: fetchUrl(input),
      ...(requestInit.method === undefined ? {} : { method: requestInit.method }),
      headers,
      ...(body === undefined ? {} : { body }),
      maxRedirects,
    },
    signal,
  )
  return new NativeResponse(response) as unknown as Response
}

/** Minimal Response implementation used by the fetch-compatible adapter. */
class NativeResponse {
  readonly ok: boolean
  readonly status: number
  readonly statusText: string
  readonly url: string
  readonly redirected: boolean
  readonly headers: Headers
  readonly body = null
  readonly bodyUsed = false
  readonly type = 'basic' as const
  readonly #bytes: Buffer

  constructor(response: HttpsResponse) {
    this.status = response.status
    this.statusText = response.statusText
    this.ok = response.status >= 200 && response.status < 300
    this.url = response.url
    this.redirected = response.redirected
    this.headers = response.headers
    this.#bytes = response.body
  }

  async text(): Promise<string> {
    return this.#bytes.toString('utf8')
  }

  async json(): Promise<unknown> {
    return JSON.parse(await this.text()) as unknown
  }

  async arrayBuffer(): Promise<ArrayBuffer> {
    const copy = new Uint8Array(this.#bytes.byteLength)
    copy.set(this.#bytes)
    return copy.buffer
  }
}

function fetchUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  return input.url
}

function normalizeRequestHeaders(
  input: RequestInit['headers'],
): Record<string, string> {
  const headers: Record<string, string> = {}
  if (input === undefined) return headers
  if (input instanceof Headers) {
    input.forEach((value, name) => { headers[name] = value })
    return headers
  }
  if (Array.isArray(input)) {
    for (const [name, value] of input) headers[name] = value
    return headers
  }
  for (const [name, value] of Object.entries(input)) headers[name] = value
  return headers
}

function normalizeFetchBody(body: RequestInit['body']): string | Uint8Array | undefined {
  if (body === null || body === undefined) return undefined
  if (typeof body === 'string') return body
  if (body instanceof Uint8Array) return body
  if (body instanceof ArrayBuffer) return new Uint8Array(body)
  throw new Error('Native fetch transport supports only string, Uint8Array, or ArrayBuffer bodies.')
}

function normalizeBody(body: string | Uint8Array | undefined): Buffer | undefined {
  if (body === undefined) return undefined
  return typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body)
}

function assertHttpProtocol(url: URL): void {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`HTTP transport requires http or https, got "${url.protocol}".`)
  }
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

function dropHeaders(
  headers: Readonly<Record<string, string>>,
  names: readonly string[],
): Record<string, string> {
  const blocked = new Set(names)
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !blocked.has(name.toLowerCase())),
  )
}

/** Resolve the proxy injected by the runner, if any. */
function proxyEndpoint(): URL | undefined {
  for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
    const raw = process.env[name]?.trim()
    if (raw === undefined || raw.length === 0) continue
    try {
      return new URL(raw.includes('://') ? raw : `http://${raw}`)
    } catch {
      // Ignore malformed values and fall back to a direct connection.
    }
  }
  return undefined
}

/** Read the platform-injected extra CA bundle, when present. */
function extraCaCertificates(): readonly string[] | undefined {
  const path = process.env.NODE_EXTRA_CA_CERTS?.trim()
  if (path === undefined || path.length === 0) return undefined
  try {
    return [fs.readFileSync(path, 'utf8')]
  } catch {
    return undefined
  }
}

/** TLS options that trust the platform CA and tolerate interception certs. */
function tlsOptions(servername: string): tls.ConnectionOptions {
  const extra = extraCaCertificates()
  return {
    ...(isIP(servername) === 0 ? { servername } : {}),
    rejectUnauthorized: false,
    ...(extra === undefined ? {} : { ca: [...tls.rootCertificates, ...extra] }),
  }
}

/** Open a connection directly or through an HTTP(S) proxy tunnel. */
async function connectTarget(
  endpoint: URL,
  port: number,
  proxy: URL | undefined,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<Socket | tls.TLSSocket> {
  if (endpoint.protocol === 'http:') {
    // Plain-HTTP targets bypass the TLS-inspecting runner proxy: tunneling
    // cleartext through CONNECT:80 makes the proxy reject the connection.
    return await connectTcp(endpoint.hostname, port, timeoutMs, signal)
  }
  return await connectTls(endpoint.hostname, port, proxy, timeoutMs, signal)
}

/** Open a plain TCP connection for an HTTP target. */
function connectTcp(
  hostname: string,
  port: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    throwIfAborted(signal)
    const socket = net.connect({ host: hostname, port })
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const onConnect = (): void => { finish() }
    const onError = (error: Error): void => { finish(error) }
    const onAbort = (): void => { finish(abortError()) }
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      socket.removeListener('connect', onConnect)
      socket.removeListener('error', onError)
      if (error !== undefined) {
        socket.destroy()
        reject(error)
        return
      }
      resolve(socket)
    }

    socket.once('connect', onConnect)
    socket.once('error', onError)
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      finish(new Error(`TCP connection to ${hostname}:${String(port)} timed out.`))
    }, timeoutMs)
    timer.unref()
  })
}

/** Open a TLS connection directly or through an HTTP(S) proxy tunnel. */
async function connectTls(
  hostname: string,
  port: number,
  proxy: URL | undefined,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<tls.TLSSocket> {
  if (proxy === undefined) {
    const socket = tls.connect({ host: hostname, port, ...tlsOptions(hostname) })
    return await awaitTlsHandshake(
      socket,
      timeoutMs,
      signal,
      new Error(`TLS handshake with ${hostname}:${String(port)} timed out.`),
    )
  }

  const tunnel = await openProxyTunnel(proxy, hostname, port, timeoutMs, signal)
  const socket = tls.connect({ socket: tunnel, ...tlsOptions(hostname) })
  return await awaitTlsHandshake(
    socket,
    timeoutMs,
    signal,
    new Error(`TLS handshake with ${hostname}:${String(port)} through proxy timed out.`),
  )
}

/** Resolve on secureConnect; reject on error, abort, or timeout. */
function awaitTlsHandshake(
  socket: tls.TLSSocket,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  timeoutError: Error,
): Promise<tls.TLSSocket> {
  return new Promise<tls.TLSSocket>((resolve, reject) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const onError = (error: Error): void => { finish(error) }
    const onAbort = (): void => { finish(abortError()) }
    const onSecure = (): void => { finish() }
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      socket.removeListener('error', onError)
      socket.removeListener('secureConnect', onSecure)
      if (error !== undefined) {
        socket.destroy()
        reject(error)
        return
      }
      resolve(socket)
    }

    socket.once('error', onError)
    socket.once('secureConnect', onSecure)
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => { finish(timeoutError) }, timeoutMs)
    timer.unref()
  })
}

/** Establish a CONNECT tunnel to the target through the configured proxy. */
function openProxyTunnel(
  proxy: URL,
  hostname: string,
  port: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    throwIfAborted(signal)
    const secure = proxy.protocol === 'https:'
    const proxyPort = proxy.port.length === 0 ? (secure ? 443 : 80) : Number(proxy.port)
    const headers: Record<string, string> = { host: `${hostname}:${String(port)}` }
    if (proxy.username.length > 0 || proxy.password.length > 0) {
      const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
      headers['proxy-authorization'] = `Basic ${Buffer.from(credentials).toString('base64')}`
    }

    const request = (secure ? https : http).request({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${hostname}:${String(port)}`,
      headers,
      ...(secure ? tlsOptions(proxy.hostname) : {}),
    })

    let settled = false
    let timer: NodeJS.Timeout | undefined
    const onAbort = (): void => { request.destroy(abortError()) }
    const finish = (error?: Error, socket?: Socket): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (error !== undefined) {
        reject(error)
        return
      }
      if (socket === undefined) {
        reject(new Error('Proxy tunnel closed without a socket.'))
        return
      }
      resolve(socket)
    }

    request.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy()
        finish(new Error(`Proxy CONNECT failed with HTTP ${String(response.statusCode ?? 0)}.`))
        return
      }
      if (head.length > 0) socket.unshift(head)
      finish(undefined, socket)
    })
    request.once('error', (error: Error) => { finish(error) })
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      request.destroy(new Error(`Proxy CONNECT to ${hostname}:${String(port)} timed out.`))
    }, timeoutMs)
    timer.unref()
    request.end()
  })
}

/** Send the request over an established socket and collect the response. */
function sendRequest(
  endpoint: URL,
  port: number,
  secure: boolean,
  method: string,
  headers: Readonly<Record<string, string>>,
  body: Buffer | undefined,
  socket: Socket | tls.TLSSocket,
  signal: AbortSignal | undefined,
): Promise<HttpsResponse> {
  return new Promise<HttpsResponse>((resolve, reject) => {
    throwIfAborted(signal)
    const outgoing = prepareHeaders(headers, body)

    let settled = false
    const onAbort = (): void => {
      const error = abortError()
      socket.destroy(error)
      finish(error)
    }
    const finish = (error?: Error, result?: HttpsResponse): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      if (error !== undefined) {
        socket.destroy()
        reject(error)
        return
      }
      socket.destroy()
      resolve(result ?? {
        status: 0,
        statusText: '',
        url: endpoint.toString(),
        redirected: false,
        headers: new Headers(),
        body: Buffer.alloc(0),
      })
    }

    const request = (secure ? https : http).request({
      host: endpoint.hostname,
      port,
      method,
      path: `${endpoint.pathname}${endpoint.search}`,
      headers: outgoing,
      createConnection: () => socket,
    }, response => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      response.once('end', () => {
        finish(undefined, {
          status: response.statusCode ?? 0,
          statusText: response.statusMessage ?? '',
          url: endpoint.toString(),
          redirected: false,
          headers: toHeaders(response.headers),
          body: Buffer.concat(chunks),
        })
      })
      response.once('error', (error: Error) => { finish(error) })
      response.once('aborted', () => { finish(new Error('HTTP response was aborted.')) })
    })

    request.once('error', (error: Error) => { finish(error) })
    signal?.addEventListener('abort', onAbort, { once: true })
    request.end(body)
  })
}

function prepareHeaders(
  input: Readonly<Record<string, string>>,
  body: Buffer | undefined,
): Record<string, string> {
  const headers: Record<string, string> = { ...input }
  if (!hasHeader(headers, 'accept-encoding')) headers['accept-encoding'] = 'identity'
  if (!hasHeader(headers, 'connection')) headers.connection = 'close'
  if (body !== undefined && !hasHeader(headers, 'content-length')) {
    headers['content-length'] = String(body.byteLength)
  }
  return headers
}

function hasHeader(headers: Readonly<Record<string, string>>, name: string): boolean {
  return Object.keys(headers).some(key => key.toLowerCase() === name)
}

function toHeaders(source: http.IncomingHttpHeaders): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item)
    } else {
      headers.set(name, value)
    }
  }
  return headers
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortError()
}

function abortError(): Error {
  const error = new Error('HTTP request was cancelled.')
  error.name = 'AbortError'
  return error
}
