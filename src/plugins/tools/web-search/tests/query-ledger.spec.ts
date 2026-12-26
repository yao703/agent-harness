import { beforeEach, describe, expect, it } from 'vitest'
import {
  forgetSearchLedger,
  recordSearchResults,
  reserveAutoFetch,
  shouldPrefetchPage,
} from '../query-ledger.ts'

describe('search query ledger', () => {
  beforeEach(() => {
    forgetSearchLedger()
  })

  it('reports a repeated query', () => {
    const urls = ['https://a.test/1', 'https://a.test/2']
    expect(recordSearchResults('珠海 渔女 雕塑', urls).repeatedQuery).toBe(false)
    const second = recordSearchResults('珠海 渔女 雕塑', urls)
    expect(second.repeatedQuery).toBe(true)
    expect(second.repeatedUrls).toBe(2)
  })

  it('counts how many results were already seen', () => {
    recordSearchResults('q1', ['https://a.test/1', 'https://a.test/2'])
    const second = recordSearchResults('q2', ['https://a.test/1', 'https://a.test/3'])
    expect(second.repeatedQuery).toBe(false)
    expect(second.repeatedUrls).toBe(1)
    expect(second.resultCount).toBe(2)
    expect(second.seenUrlCount).toBe(3)
  })

  it('treats a fully repeated result set as exhausted', () => {
    const urls = ['https://a.test/1']
    recordSearchResults('q1', urls)
    const second = recordSearchResults('q2', urls)
    expect(second.repeatedUrls).toBe(second.resultCount)
  })

  it('asks for page text once the model keeps searching', () => {
    expect(shouldPrefetchPage()).toBe(false)
    recordSearchResults('q1', ['https://a.test/1'])
    expect(shouldPrefetchPage()).toBe(false)
    recordSearchResults('q2', ['https://a.test/2'])
    expect(shouldPrefetchPage()).toBe(true)
    reserveAutoFetch()
    expect(shouldPrefetchPage()).toBe(false)
  })
})
