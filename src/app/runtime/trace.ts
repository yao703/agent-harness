/**
 * Append-only JSONL trace for Harness Bench runs.
 *
 * Harness Bench validates the trace against the agent protocol: `seq` starts at
 * zero and increases by one for every record, timestamps are epoch
 * milliseconds, and tool records carry a name, JSON-object arguments, a result,
 * and an end timestamp. Writes are synchronous so the final record is durable
 * before the process exits.
 */

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, resolve } from 'node:path'

/** Roles accepted by the Harness Bench trace protocol. */
export type TraceRole = 'user' | 'assistant' | 'system' | 'context' | 'tool'

/** Fields accepted by the Harness Bench trace protocol. */
export interface TraceRecordInput {
  /** One-based conversation turn. Single-prompt runs use turn 1. */
  readonly turn: number
  /** Epoch milliseconds when the recorded step started. */
  readonly time: number
  /** Epoch milliseconds when a tool call finished. Required for tools. */
  readonly endTime?: number
  /** Record kind. */
  readonly role: TraceRole
  /** Message text for user, assistant, system, and context records. */
  readonly content?: string
  /** Tool name. Required for tool records. */
  readonly name?: string
  /** Parsed tool arguments. Tool records require a JSON object. */
  readonly arguments?: unknown
  /** Parsed tool result. Tool records require a non-empty JSON value. */
  readonly result?: unknown
}

/** JSONL writer whose records satisfy the Harness Bench trace protocol. */
export class JsonlTraceWriter {
  readonly path: string
  #seq = 0

  private constructor(path: string) {
    this.path = path
  }

  /**
   * Create an empty trace file and return a writer for it.
   *
   * @param path - absolute path to the JSONL trace file.
   * @returns a writer that appends one protocol-compliant record per call.
   */
  static create(path: string): JsonlTraceWriter {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, '', { encoding: 'utf8', mode: 0o600 })
    return new JsonlTraceWriter(path)
  }

  /**
   * Append one record and advance the protocol sequence number.
   *
   * @param input - record fields without the assigned sequence number.
   */
  append(input: TraceRecordInput): void {
    const record: Record<string, unknown> = {
      seq: this.#seq,
      turn: input.turn,
      time: input.time,
      role: input.role,
    }

    if (input.endTime !== undefined) record.end_time = input.endTime
    if (input.content !== undefined) record.content = input.content
    if (input.name !== undefined) record.name = input.name
    if (input.arguments !== undefined) record.arguments = input.arguments
    if (input.result !== undefined) record.result = input.result

    appendFileSync(this.path, `${JSON.stringify(record)}\n`, 'utf8')
    this.#seq += 1
  }
}

/**
 * Create a unique trace path for one prompt execution.
 *
 * The filename combines a millisecond timestamp with a short SHA-256 digest of
 * the prompt, so repeated evaluator runs never overwrite each other.
 *
 * @param directory - directory that should contain the trace file.
 * @param prompt - prompt text used to derive the stable content hash.
 * @param now - epoch milliseconds used for the timestamp; injectable for tests.
 * @returns an absolute path ending in `.jsonl`.
 */
export function createTracePath(
  directory: string,
  prompt: string,
  now = Date.now(),
): string {
  const timestamp = new Date(now).toISOString().replace(/[-:.]/g, '')
  const promptHash = createHash('sha256')
    .update(prompt, 'utf8')
    .digest('hex')
    .slice(0, 12)
  return resolve(directory, `trace-${timestamp}-${promptHash}.jsonl`)
}
