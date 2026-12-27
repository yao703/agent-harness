/**
 * Remember hosts that failed at transport level during this process run.
 *
 * A web-search task often retries the same blackholed host several times, and
 * every attempt costs a whole tool round plus the request timeout. A hostname
 * that already reset/refused the connection, returned 502 from the gateway, or
 * timed out twice will not answer a third time, so reply instantly and tell the
 * caller to switch source instead of burning the round budget.
 */
const HOST_TTL_MS = 15 * 60 * 1000
const MAX_ENTRIES = 200

type FailureKind = 'transport' | 'timeout' | 'gateway' | 'blocked' | 'shell'

interface HostFailure {
  readonly hard: boolean
  readonly reason: string
  readonly failures: number
  readonly at: number
}

const failures = new Map<string, HostFailure>()

function hostOf(url: string): string | undefined {
  try {
    const hostname = new URL(url).hostname.toLowerCase()
    return hostname.length === 0 ? undefined : hostname
  } catch {
    return undefined
  }
}

/** Record one failure for the URL's host; hard failures block further tries. */
export function rememberHostFailure(url: string, kind: FailureKind, reason: string): void {
  const host = hostOf(url)
  if (host === undefined) return
  const previous = failures.get(host)
  const count = (previous?.failures ?? 0) + 1
  const hard = (kind !== 'timeout' && kind !== 'blocked' && kind !== 'shell') || count >= 2
  failures.delete(host)
  failures.set(host, { hard, reason, failures: count, at: Date.now() })
  if (failures.size > MAX_ENTRIES) {
    const oldest = failures.keys().next()
    if (!oldest.done) failures.delete(oldest.value)
  }
}

/** Message explaining why this host is skipped, or undefined when it is usable. */
export function describeHostBlock(url: string): string | undefined {
  const host = hostOf(url)
  if (host === undefined) return undefined
  const record = failures.get(host)
  if (record === undefined) return undefined
  if (Date.now() - record.at > HOST_TTL_MS) {
    failures.delete(host)
    return undefined
  }
  if (!record.hard) return undefined
  return `${host} 本轮已连接失败（${record.reason}），重试同一域名不会有结果；`
    + '请改用其他来源或搜索摘要，不要再抓这个域名。'
}

/** Test seam: drop every recorded failure. */
export function forgetHostFailures(): void {
  failures.clear()
}
