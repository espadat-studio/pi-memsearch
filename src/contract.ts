export const MEMSEARCH_SPEC = 'memsearch[onnx]>=0.4.28,<0.5'

// tokenizers 1.0 removed enable_padding, which memsearch's onnx embedder calls
// (zilliztech/memsearch#952). Drop once the spec floor includes the fix.
export const TOKENIZERS_CONSTRAINT = 'tokenizers<1'

export const UVX_SOURCE_ARGS = ['--from', MEMSEARCH_SPEC, '--with', TOKENIZERS_CONSTRAINT]

// Python picks its pipe encoding from the locale, so an explicitly non-UTF-8 locale fails any
// accented recall or compaction. memsearch reconfigures only its CLI's stdout and stderr; the
// sidecar is pi's own script and reads queries from stdin, so force UTF-8 on every child stream.
export function pythonChildEnv(): NodeJS.ProcessEnv {
  return { ...process.env, PYTHONIOENCODING: 'utf-8' }
}

const LOCK_PATTERNS = [
  /another process already has the database open/,
  /another process holds the lock/,
]

export function isLockContention(stderr: string): boolean {
  return LOCK_PATTERNS.some((pattern) => pattern.test(stderr))
}

const MISSING_COLLECTION_PATTERNS = [
  /Milvus error \(code 100\)/,
  /Error: Collection '[^']+' does not exist at /,
]

export function isMissingCollection(stderr: string): boolean {
  return MISSING_COLLECTION_PATTERNS.some((pattern) => pattern.test(stderr))
}

export function parseVersion(stdout: string): string | undefined {
  return /memsearch, version (\S+)/.exec(stdout)?.[1]
}

export function parseChunkCount(stdout: string): number {
  const count = /Total indexed chunks: (\d+)/.exec(stdout)?.[1]
  if (count === undefined)
    throw new Error(`memsearch stats output drifted: expected "Total indexed chunks: N", got "${stdout.trim()}"`)
  return Number(count)
}

export function parseIndexedChunks(stdout: string): number {
  const count = /Indexed (\d+) chunks\./.exec(stdout)?.[1]
  if (count === undefined)
    throw new Error(`memsearch index output drifted: expected "Indexed N chunks.", got "${stdout.trim()}"`)
  return Number(count)
}

export function parseCompactSummary(stdout: string): string | undefined {
  if (/^No chunks to compact\.$/m.test(stdout)) return undefined
  const marker = /Compact complete\. Summary:\n?/.exec(stdout)
  const summary = marker === null ? '' : stdout.slice(marker.index + marker[0].length).trim()
  if (summary === '') {
    throw new Error(
      `memsearch compact output drifted: expected "Compact complete. Summary:" and a summary, got "${
        truncate(stdout)
      }"`,
    )
  }
  return summary
}

export interface SkillsStatus {
  new_count: number
  pending_count: number
  updated_count: number
}

export function parseSkillsStatus(stdout: string): SkillsStatus {
  const record = asRecord(parseJson(stdout, 'skills status'), 'skills status', 'summary')
  return {
    new_count: requireNumber(record, 'new_count', 'skills status', 'summary'),
    pending_count: requireNumber(record, 'pending_count', 'skills status', 'summary'),
    updated_count: requireNumber(record, 'updated_count', 'skills status', 'summary'),
  }
}

export interface SummarizeConfig {
  enabled: boolean
  model: string
  provider: string
}

export function parseSummarizeConfig(stdout: string): SummarizeConfig {
  const command = 'config list'
  const root = asRecord(parseJson(stdout, command), command, 'config')
  const plugins = asRecord(root['plugins'], command, 'plugins')
  const pi = asRecord(plugins['pi'], command, 'plugins.pi')
  const summarize = asRecord(pi['summarize'], command, 'plugins.pi.summarize')
  return {
    enabled: requireBoolean(summarize, 'enabled', command, 'plugins.pi.summarize'),
    model: requireString(summarize, 'model', command, 'plugins.pi.summarize'),
    provider: requireString(summarize, 'provider', command, 'plugins.pi.summarize'),
  }
}

export interface SearchHit {
  chunk_hash: string
  content: string
  end_line: number
  heading: string
  heading_level: number
  score: number
  source: string
  start_line: number
}

export function parseSearchHits(stdout: string): SearchHit[] {
  return parseSearchHitList(parseJson(stdout, 'search'))
}

export function parseSearchHitList(data: unknown): SearchHit[] {
  if (!Array.isArray(data)) throw driftError('search', `expected an array, got ${typeof data}`)
  return data.map((item, index) => {
    const record = asRecord(item, 'search', `result ${index}`)
    const at = `result ${index}`
    return {
      chunk_hash: requireString(record, 'chunk_hash', 'search', at),
      content: requireString(record, 'content', 'search', at),
      end_line: requireNumber(record, 'end_line', 'search', at),
      heading: requireString(record, 'heading', 'search', at),
      heading_level: requireNumber(record, 'heading_level', 'search', at),
      score: requireNumber(record, 'score', 'search', at),
      source: requireString(record, 'source', 'search', at),
      start_line: requireNumber(record, 'start_line', 'search', at),
    }
  })
}

export function formatHitBlock(hit: SearchHit, index: number, origin?: string): string {
  const label = origin === undefined ? '' : ` | ${origin}`
  return `${index + 1}. score ${
    hit.score.toFixed(3)
  } | chunk ${hit.chunk_hash}${label} | ${hit.source}:${hit.start_line}-${hit.end_line}\n${hit.content}`
}

export interface ExpandedSection {
  anchor?: SectionAnchor
  chunk_hash: string
  content: string
  end_line: number
  heading: string
  source: string
  start_line: number
}

export interface SectionAnchor {
  session: string
  transcript: string
  turn: string
}

export function parseExpandedSection(stdout: string): ExpandedSection {
  const record = asRecord(parseJson(stdout, 'expand'), 'expand', 'result')
  const section: ExpandedSection = {
    chunk_hash: requireString(record, 'chunk_hash', 'expand', 'result'),
    content: requireString(record, 'content', 'expand', 'result'),
    end_line: requireNumber(record, 'end_line', 'expand', 'result'),
    heading: requireString(record, 'heading', 'expand', 'result'),
    source: requireString(record, 'source', 'expand', 'result'),
    start_line: requireNumber(record, 'start_line', 'expand', 'result'),
  }
  if (record['anchor'] !== undefined) {
    const anchor = asRecord(record['anchor'], 'expand', 'anchor')
    section.anchor = {
      session: requireString(anchor, 'session', 'expand', 'anchor'),
      transcript: requireString(anchor, 'transcript', 'expand', 'anchor'),
      turn: requireString(anchor, 'turn', 'expand', 'anchor'),
    }
  }
  return section
}

function parseJson(stdout: string, command: string): unknown {
  try {
    return JSON.parse(stdout)
  } catch {
    throw driftError(command, `not valid JSON: "${truncate(stdout)}"`)
  }
}

function driftError(command: string, detail: string): Error {
  return new Error(`memsearch ${command} JSON output drifted: ${detail}`)
}

function asRecord(value: unknown, command: string, context: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw driftError(command, `${context} is not an object`)
  return value as Record<string, unknown>
}

function requireString(record: Record<string, unknown>, key: string, command: string, context: string): string {
  const value = record[key]
  if (typeof value !== 'string')
    throw driftError(command, `${context} field "${key}" expected a string, got ${typeof value}`)
  return value
}

function requireBoolean(record: Record<string, unknown>, key: string, command: string, context: string): boolean {
  const value = record[key]
  if (typeof value !== 'boolean')
    throw driftError(command, `${context} field "${key}" expected a boolean, got ${typeof value}`)
  return value
}

function requireNumber(record: Record<string, unknown>, key: string, command: string, context: string): number {
  const value = record[key]
  if (typeof value !== 'number')
    throw driftError(command, `${context} field "${key}" expected a number, got ${typeof value}`)
  return value
}

function truncate(text: string): string {
  const trimmed = text.trim()
  return trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed
}
