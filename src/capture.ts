import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { Api, Model, SimpleStreamOptions } from '@earendil-works/pi-ai'
import { completeSimple } from '@earendil-works/pi-ai/compat'
import {
  convertToLlm,
  type ExtensionAPI,
  type ExtensionContext,
  serializeConversation,
} from '@earendil-works/pi-coding-agent'
import type { Backend } from './backend.ts'
import type { SummarizeConfig } from './contract.ts'
import { resolveDistillationModel } from './distillation-model.ts'
import { extractExchange, passesHardGates } from './exchange.ts'
import { appendMemoryEntry } from './memory-file.ts'
import { deriveCollection, resolveProjectScope, resolveRepositoryDir } from './scope.ts'

export const DISTILLATION_SYSTEM_PROMPT = `You distill one coding-agent exchange into long-term memory notes.
Write 2-10 markdown bullets ("- "), third person, past tense, in the user's primary language from the exchange.
Each bullet is one standalone fact worth recalling later: decisions made, fixes applied, facts learned, preferences stated, open follow-ups.
Refer to the user as "the user" and to the assistant as "the agent".
Output only the bullets: no headings, no preamble, no code fences.`

export const DEFAULT_DISTILLATION_TIMEOUT_MS = 30_000

const TRANSCRIPT_HEAD_CHARS = 10_000
const TRANSCRIPT_TAIL_CHARS = 70_000

export interface DistillationRequest {
  model: Model<Api>
  signal: AbortSignal
  systemPrompt: string
  transcript: string
}

export type Complete = (request: DistillationRequest) => Promise<string>

export interface CaptureDeps {
  backend: Pick<Backend, 'summarize' | 'summarizeConfig'>
  complete: Complete | undefined
  distillationTimeoutMs: number
  env: NodeJS.ProcessEnv
  now(): Date
  onWrite(cwd: string): void
  schedule(task: () => Promise<void>): void
  shutdownSignal(): AbortSignal
}

export function registerCapture(pi: ExtensionAPI, deps: CaptureDeps): void {
  let lastCapturedEntryId: string | undefined
  let hasSeenSettled = false

  // Hosts disagree on which lifecycle event marks a settled exchange: pi
  // dispatches `agent_settled`, some pi-family runtimes dispatch only
  // `agent_end`. Registering both keeps capture live on either; the entry-id
  // dedupe below makes a double dispatch extract nothing the second time.
  const captureExchange = (_event: unknown, ctx: ExtensionContext) => {
    // `agent_end` also fires for a failed attempt that is about to be retried,
    // carrying `willRetry`. Capturing that attempt would write a dead entry and
    // move the dedupe past the retried exchange; the retry settles on its own.
    if (_event && typeof _event === 'object' && 'willRetry' in _event && _event.willRetry === true) return
    if (deps.env['PI_MEMSEARCH_CAPTURE'] === 'off') return
    const transcriptPath = ctx.sessionManager.getSessionFile()
    if (!transcriptPath) return

    const exchange = extractExchange(ctx.sessionManager.getBranch(), lastCapturedEntryId)
    if (!exchange) return
    lastCapturedEntryId = exchange.lastEntryId
    if (!passesHardGates(exchange.messages)) return

    const anchor = {
      entryId: exchange.lastEntryId,
      sessionId: ctx.sessionManager.getSessionId(),
      timestamp: deps.now(),
      transcriptPath,
    }
    const scope = resolveProjectScope({ baseDir: ctx.cwd, env: deps.env })
    const transcript = serializeExchange(exchange.messages)
    const complete = deps.complete ?? defaultComplete(ctx)

    const cwd = ctx.cwd
    const repositoryDir = resolveRepositoryDir(cwd)
    deps.schedule(async () => {
      const signal = deps.shutdownSignal()
      let content: string
      try {
        const config = await deps.backend.summarizeConfig(deriveCollection(scope.dir), repositoryDir, { signal })
        if (!config.enabled) return
        if (usesManagedSummarize(config, deps.env))
          content = requireText(await deps.backend.summarize(transcript, repositoryDir, { signal }))
        else {
          const model = resolveDistillationModel({
            catalog: ctx.modelRegistry,
            configModel: config.model,
            env: deps.env,
            sessionModel: ctx.model,
          })
          content = await distill(complete, { model, transcript }, deps.distillationTimeoutMs, signal)
        }
      } catch (error) {
        content = diagnosticMarker(error)
      }
      appendMemoryEntry(scope.memoryDir, { ...anchor, content })
      deps.onWrite(cwd)
    })
  }
  pi.on('agent_settled', (event, ctx) => {
    hasSeenSettled = true
    captureExchange(event, ctx)
  })
  pi.on('agent_end', (event, ctx) => {
    if (hasSeenSettled) return
    captureExchange(event, ctx)
  })
}

async function distill(
  complete: Complete,
  request: { model: Model<Api>; transcript: string },
  timeoutMs: number,
  shutdownSignal: AbortSignal,
): Promise<string> {
  const controller = new AbortController()
  const aborted = new Promise<never>((_, reject) => {
    const timer = setTimeout(() => {
      const error = new Error(`distillation timed out after ${timeoutMs}ms`)
      controller.abort(error)
      reject(error)
    }, timeoutMs)
    const onShutdownCap = () => {
      const error = new Error('aborted by the shutdown cap')
      controller.abort(error)
      reject(error)
    }
    if (shutdownSignal.aborted) onShutdownCap()
    else shutdownSignal.addEventListener('abort', onShutdownCap, { once: true })
    controller.signal.addEventListener('abort', () => {
      clearTimeout(timer)
      shutdownSignal.removeEventListener('abort', onShutdownCap)
    }, { once: true })
  })
  try {
    const text = await Promise.race([
      complete({ ...request, signal: controller.signal, systemPrompt: DISTILLATION_SYSTEM_PROMPT }),
      aborted,
    ])
    return requireText(text)
  } finally {
    controller.abort()
  }
}

function usesManagedSummarize(config: SummarizeConfig, env: NodeJS.ProcessEnv): boolean {
  if (env['PI_MEMSEARCH_CAPTURE_MODEL']) return false
  return config.provider !== '' && config.provider !== 'native'
}

function requireText(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) throw new Error('distillation returned no text')
  return trimmed
}

function diagnosticMarker(error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error)
  return `- [pi-memsearch] distillation failed: ${reason}`
}

function serializeExchange(messages: AgentMessage[]): string {
  const text = serializeConversation(convertToLlm(messages))
  if (text.length <= TRANSCRIPT_HEAD_CHARS + TRANSCRIPT_TAIL_CHARS) return text
  return `${text.slice(0, TRANSCRIPT_HEAD_CHARS)}\n\n[... exchange truncated ...]\n\n${
    text.slice(-TRANSCRIPT_TAIL_CHARS)
  }`
}

function defaultComplete(ctx: ExtensionContext): Complete {
  return async ({ model, signal, systemPrompt, transcript }) => {
    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model)
    if (!auth.ok) throw new Error(auth.error)

    const options: SimpleStreamOptions = { cacheRetention: 'none', signal }
    if (auth.apiKey !== undefined) options.apiKey = auth.apiKey
    if (auth.headers !== undefined) options.headers = auth.headers
    if (auth.env !== undefined) options.env = auth.env
    if (model.reasoning) options.reasoning = 'low'

    const response = await completeSimple(
      model,
      { messages: [{ content: transcript, role: 'user', timestamp: Date.now() }], systemPrompt },
      options,
    )
    if (response.stopReason === 'error' || response.stopReason === 'aborted')
      throw new Error(response.errorMessage ?? `distillation stopped: ${response.stopReason}`)
    return response
      .content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
  }
}
