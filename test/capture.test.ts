import type { Api, Model } from '@earendil-works/pi-ai'
import type { SessionEntry } from '@earendil-works/pi-coding-agent'
import { deepEqual, equal, match, ok } from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { type Complete, DISTILLATION_SYSTEM_PROMPT, type DistillationRequest } from '../src/capture.ts'
import type { ExecFn, ExecResult } from '../src/exec.ts'
import { createMemsearchExtension } from '../src/extension.ts'
import { deriveCollection } from '../src/scope.ts'
import { configListStdout, errResult, okResult, UVX_PREFIX, VERSION_STDOUT } from './fixtures.ts'
import {
  assistantEntry,
  createFakeContext,
  createFakePi,
  customMessageEntry,
  fakeModel,
  type FakeSession,
  seedHome,
  userEntry,
} from './harness.ts'

const TRANSCRIPT = '/home/user/.pi/agent/sessions/--project--/2026-08-13_abc.jsonl'

const SESSION: FakeSession = {
  entryId: 'ab12cd34',
  sessionId: '3f2c9b1e-8d4a-4f6b-9c0d-1a2b3c4d5e6f',
  transcriptPath: TRANSCRIPT,
}

const BULLETS = '- the user asked for a bug fix\n- the agent fixed it'

interface MemsearchCall {
  args: string[]
  cwd: string | undefined
  input: string | undefined
}

function setup(options: {
  branch: SessionEntry[]
  complete?: Complete
  configList?: ExecResult
  managed?: ExecResult
  env?: NodeJS.ProcessEnv
  model?: Model<Api> | undefined
  models?: Model<Api>[]
  session?: FakeSession
  timeoutMs?: number
}) {
  const root = mkdtempSync(join(tmpdir(), 'capture-'))
  mkdirSync(join(root, '.git'))

  const requests: DistillationRequest[] = []
  const tasks: Promise<void>[] = []
  const inner = options.complete ?? (async () => BULLETS)
  const complete: Complete = (request) => {
    requests.push(request)
    return inner(request)
  }

  const memsearchCalls: MemsearchCall[] = []
  const exec: ExecFn = async (_command, args, execOptions) => {
    const memsearchArgs = args.slice(UVX_PREFIX.length)
    if (memsearchArgs[0] === '--version') return okResult(VERSION_STDOUT)
    memsearchCalls.push({ args: memsearchArgs, cwd: execOptions.cwd, input: execOptions.input })
    if (memsearchArgs[0] === 'config') return options.configList ?? okResult(configListStdout())
    if (memsearchArgs[0] === 'summarize') return options.managed ?? okResult(`${BULLETS}\n`)
    if (memsearchArgs[0] === 'index') return okResult('Indexed 1 chunks.\n')
    throw new Error(`unexpected memsearch call: ${memsearchArgs.join(' ')}`)
  }

  const { fire, pi, tools } = createFakePi()
  createMemsearchExtension({
    complete,
    distillationTimeoutMs: options.timeoutMs ?? 1000,
    env: { HOME: seedHome(root), ...options.env },
    exec,
    now: () => new Date(2026, 7, 13, 22, 41),
    schedule: (task) => {
      tasks.push(task())
    },
    sleep: async () => {},
  })(pi)

  const ctx = createFakeContext({
    branch: options.branch,
    cwd: root,
    model: 'model' in options ? options.model : fakeModel({ id: 'session-model' }),
    models: options.models ?? [],
    session: options.session ?? SESSION,
  })
  const settle = async () => {
    await fire('agent_settled', {}, ctx)
    await Promise.all(tasks)
  }
  const file = join(root, '.memsearch', 'memory', '2026-08-13.md')
  return { ctx, file, fire, memsearchCalls, requests, root, settle, tasks, tools }
}

test('settled exchange with assistant text appends a distilled anchored entry', async () => {
  const { file, requests, settle } = setup({
    branch: [userEntry('u1', 'fix the login bug'), assistantEntry('a1', 'fixed it by escaping the query')],
  })

  await settle()

  equal(
    readFileSync(file, 'utf8'),
    `\n## Session 22:41\n\n### 22:41\n<!-- session:${SESSION.sessionId} turn:a1 transcript:${TRANSCRIPT} -->\n${BULLETS}\n\n`,
  )
  equal(requests.length, 1)
  const request = requests[0]
  ok(request)
  equal(request.systemPrompt, DISTILLATION_SYSTEM_PROMPT)
  equal(request.model.id, 'session-model')
  match(request.transcript, /\[User\]: fix the login bug/)
  match(request.transcript, /\[Assistant\]: fixed it by escaping the query/)
})

test('agent_end captures too, for hosts without agent_settled', async () => {
  const { ctx, file, fire, requests, tasks } = setup({
    branch: [userEntry('u1', 'fix the login bug'), assistantEntry('a1', 'fixed it by escaping the query')],
  })

  await fire('agent_end', {}, ctx)
  await Promise.all(tasks)

  equal(requests.length, 1)
  ok(existsSync(file))
})

test('dispatch on both events distills the exchange only once', async () => {
  const { ctx, fire, requests, settle, tasks } = setup({
    branch: [userEntry('u1', 'fix the login bug'), assistantEntry('a1', 'fixed it by escaping the query')],
  })

  await settle()
  await fire('agent_end', {}, ctx)
  await Promise.all(tasks)

  equal(requests.length, 1)
})

test('agent_end is ignored once the host has dispatched agent_settled', async () => {
  const branch = [userEntry('u1', 'fix the login bug'), assistantEntry('a1', 'fixed it by escaping the query')]
  const { ctx, fire, requests, settle, tasks } = setup({ branch })

  await settle()
  branch.push(userEntry('u2', 'now the signup bug'), assistantEntry('a2', 'fixed it too'))
  await fire('agent_end', {}, ctx)
  await Promise.all(tasks)

  equal(requests.length, 1, 'the mid-turn agent_end does not capture')
  await settle()
  equal(requests.length, 2, 'agent_settled captures the next exchange')
})

test('agent_end for an attempt that will retry captures nothing', async () => {
  const { ctx, fire, requests, settle, tasks } = setup({
    branch: [userEntry('u1', 'fix the login bug'), assistantEntry('a1', 'fixed it by escaping the query')],
  })

  await fire('agent_end', { willRetry: true }, ctx)
  await Promise.all(tasks)

  equal(requests.length, 0, 'the dead attempt is not distilled')
  await settle()
  await Promise.all(tasks)

  equal(requests.length, 1, 'the retried exchange is distilled exactly once')
})

test('no assistant text means no entry and no distillation call', async () => {
  const { file, requests, settle, tasks } = setup({
    branch: [userEntry('u1', 'just a prompt'), assistantEntry('a1', undefined)],
  })

  await settle()

  equal(tasks.length, 0)
  equal(requests.length, 0)
  ok(!existsSync(file))
})

test('aborted run means no entry and no distillation call', async () => {
  const { file, requests, settle, tasks } = setup({
    branch: [userEntry('u1', 'do something'), assistantEntry('a1', 'partial answer', 'aborted')],
  })

  await settle()

  equal(tasks.length, 0)
  equal(requests.length, 0)
  ok(!existsSync(file))
})

test('PI_MEMSEARCH_CAPTURE=off disables capture entirely', async () => {
  const { file, requests, settle, tasks } = setup({
    branch: [userEntry('u1', 'fix it'), assistantEntry('a1', 'done')],
    env: { PI_MEMSEARCH_CAPTURE: 'off' },
  })

  await settle()

  equal(tasks.length, 0)
  equal(requests.length, 0)
  ok(!existsSync(file))
})

test('a session without a transcript file is not captured', async () => {
  const { file, requests, settle } = setup({
    branch: [userEntry('u1', 'fix it'), assistantEntry('a1', 'done')],
    session: { ...SESSION, transcriptPath: undefined },
  })

  await settle()

  equal(requests.length, 0)
  ok(!existsSync(file))
})

test('distillation failure writes a diagnostic marker with the anchor retained', async () => {
  const { file, settle } = setup({
    branch: [userEntry('u1', 'fix it'), assistantEntry('a1', 'done')],
    complete: async () => {
      throw new Error('provider exploded')
    },
  })

  await settle()

  const content = readFileSync(file, 'utf8')
  match(content, new RegExp(`<!-- session:${SESSION.sessionId} turn:a1 transcript:${TRANSCRIPT} -->`))
  match(content, /- \[pi-memsearch\] distillation failed: provider exploded/)
})

test('distillation timeout writes a diagnostic marker', async () => {
  const { file, settle } = setup({
    branch: [userEntry('u1', 'fix it'), assistantEntry('a1', 'done')],
    complete: () => new Promise(() => {}),
    timeoutMs: 10,
  })

  await settle()

  match(readFileSync(file, 'utf8'), /distillation failed: distillation timed out after 10ms/)
})

test('empty distillation output writes a diagnostic marker', async () => {
  const { file, settle } = setup({
    branch: [userEntry('u1', 'fix it'), assistantEntry('a1', 'done')],
    complete: async () => '  \n ',
  })

  await settle()

  match(readFileSync(file, 'utf8'), /distillation failed: distillation returned no text/)
})

test('PI_MEMSEARCH_CAPTURE_MODEL override routes distillation to that model', async () => {
  const { requests, settle } = setup({
    branch: [userEntry('u1', 'fix it'), assistantEntry('a1', 'done')],
    env: { PI_MEMSEARCH_CAPTURE_MODEL: 'openai/gpt-mini' },
    models: [fakeModel({ id: 'gpt-mini', provider: 'openai' })],
  })

  await settle()

  equal(requests[0]?.model.id, 'gpt-mini')
})

test('unresolvable capture model writes a diagnostic marker instead of silently falling back', async () => {
  const { file, requests, settle } = setup({
    branch: [userEntry('u1', 'fix it'), assistantEntry('a1', 'done')],
    env: { PI_MEMSEARCH_CAPTURE_MODEL: 'ghost' },
  })

  await settle()

  equal(requests.length, 0)
  match(readFileSync(file, 'utf8'), /distillation failed: capture model 'ghost' not found/)
})

test('default model is the cheapest available one from the session provider', async () => {
  const expensive = fakeModel({ id: 'big', input: 15, output: 75 })
  const { requests, settle } = setup({
    branch: [userEntry('u1', 'fix it'), assistantEntry('a1', 'done')],
    model: expensive,
    models: [expensive, fakeModel({ id: 'small', input: 1, output: 5 })],
  })

  await settle()

  equal(requests[0]?.model.id, 'small')
})

test('injected auto-context custom_message entries never reach distillation', async () => {
  const { requests, settle } = setup({
    branch: [
      userEntry('u1', 'fix the login bug'),
      customMessageEntry('c1', 'Project memory (auto-context): recalled chunk about the login bug'),
      assistantEntry('a1', 'fixed it by escaping the query'),
    ],
  })

  await settle()

  equal(requests.length, 1)
  const request = requests[0]
  ok(request)
  ok(!/auto-context/.test(request.transcript))
  ok(!/recalled chunk/.test(request.transcript))
  match(request.transcript, /fix the login bug/)
  match(request.transcript, /fixed it by escaping the query/)
})

test('the same settled exchange is never captured twice', async () => {
  const { file, requests, settle } = setup({
    branch: [userEntry('u1', 'fix it'), assistantEntry('a1', 'done')],
  })

  await settle()
  await settle()

  equal(requests.length, 1)
  equal(readFileSync(file, 'utf8').match(/^### /gm)?.length, 1)
})

test('a gated exchange never becomes distillation input for the next capture', async () => {
  const branch = [userEntry('u1', 'discarded aborted prompt'), assistantEntry('a1', 'partial', 'aborted')]
  const { file, requests, settle } = setup({ branch })

  await settle()
  branch.push(userEntry('u2', 'second prompt'), assistantEntry('a2', 'second answer'))
  await settle()

  equal(requests.length, 1)
  ok(!/discarded aborted prompt/.test(requests[0]?.transcript ?? ''))
  match(requests[0]?.transcript ?? '', /second prompt/)
  match(readFileSync(file, 'utf8'), /turn:a2/)
})

test('a later exchange captures only the messages since the last capture', async () => {
  const branch = [userEntry('u1', 'first prompt'), assistantEntry('a1', 'first answer')]
  const { file, requests, settle } = setup({ branch })

  await settle()
  branch.push(userEntry('u2', 'second prompt'), assistantEntry('a2', 'second answer'))
  await settle()

  equal(requests.length, 2)
  match(requests[1]?.transcript ?? '', /second prompt/)
  ok(!/first prompt/.test(requests[1]?.transcript ?? ''))
  equal(readFileSync(file, 'utf8').match(/^### /gm)?.length, 2)
  match(readFileSync(file, 'utf8'), /turn:a2/)
})

const EXCHANGE = [userEntry('u1', 'fix it'), assistantEntry('a1', 'done')]

function configured(summarize: Record<string, unknown>): ExecResult {
  return okResult(configListStdout(summarize))
}

test('capture reads the resolved config at the project dir under the derived default collection', async () => {
  const { memsearchCalls, root, settle } = setup({ branch: EXCHANGE })

  await settle()

  const read = memsearchCalls.find((call) => call.args[0] === 'config')
  deepEqual(read?.args, ['config', 'list', '--json-output', '--default-collection', deriveCollection(root)])
  equal(read?.cwd, root)
})

test('config list runs once per project dir per process', async () => {
  const branch = [userEntry('u1', 'first'), assistantEntry('a1', 'one')]
  const { memsearchCalls, settle } = setup({ branch })

  await settle()
  branch.push(userEntry('u2', 'second'), assistantEntry('a2', 'two'))
  await settle()

  equal(memsearchCalls.filter((call) => call.args[0] === 'config').length, 1)
})

test('a failed config read writes the diagnostic marker and calls no model', async () => {
  const { file, requests, settle } = setup({
    branch: EXCHANGE,
    configList: errResult(1, 'Configuration error: bad toml\n'),
  })

  await settle()

  equal(requests.length, 0)
  match(readFileSync(file, 'utf8'), /distillation failed: memsearch config list failed: exit 1: Configuration error/)
})

test('summarize.enabled = false writes no entry and calls no model, but memory_write still writes', async () => {
  const { ctx, file, memsearchCalls, requests, settle, tools } = setup({
    branch: EXCHANGE,
    configList: configured({ enabled: false }),
  })

  await settle()

  equal(requests.length, 0)
  ok(!memsearchCalls.some((call) => call.args[0] === 'summarize'))
  ok(!existsSync(file))
  await tools.get('memory_write')?.execute('call-1', { content: 'kept by hand' }, undefined, undefined, ctx)
  match(readFileSync(file, 'utf8'), /kept by hand/)
})

test('summarize.model picks the distillation model', async () => {
  const { requests, settle } = setup({
    branch: EXCHANGE,
    configList: configured({ model: 'openai/gpt-mini' }),
    models: [fakeModel({ id: 'gpt-mini', provider: 'openai' })],
  })

  await settle()

  equal(requests[0]?.model.id, 'gpt-mini')
})

test('a summarize.model missing from the registry writes the marker naming it', async () => {
  const { file, requests, settle } = setup({ branch: EXCHANGE, configList: configured({ model: 'ghost' }) })

  await settle()

  equal(requests.length, 0)
  match(
    readFileSync(file, 'utf8'),
    /distillation failed: capture model 'ghost' not found .*plugins\.pi\.summarize\.model/,
  )
})

test('PI_MEMSEARCH_CAPTURE_MODEL beats both summarize.model and a named summarize.provider', async () => {
  const { memsearchCalls, requests, settle } = setup({
    branch: EXCHANGE,
    configList: configured({ model: 'openai/config-pick', provider: 'openai' }),
    env: { PI_MEMSEARCH_CAPTURE_MODEL: 'openai/env-pick' },
    models: [fakeModel({ id: 'config-pick', provider: 'openai' }), fakeModel({ id: 'env-pick', provider: 'openai' })],
  })

  await settle()

  equal(requests[0]?.model.id, 'env-pick')
  ok(!memsearchCalls.some((call) => call.args[0] === 'summarize'))
})

test('summarize.provider = native keeps distillation native', async () => {
  const { memsearchCalls, requests, settle } = setup({
    branch: EXCHANGE,
    configList: configured({ provider: 'native' }),
  })

  await settle()

  equal(requests.length, 1)
  ok(!memsearchCalls.some((call) => call.args[0] === 'summarize'))
})

test('a named summarize.provider writes what memsearch summarize returns for the exchange on stdin', async () => {
  const { file, memsearchCalls, requests, root, settle } = setup({
    branch: [userEntry('u1', 'fix the login bug'), assistantEntry('a1', 'fixed it by escaping the query')],
    configList: configured({ provider: 'openai' }),
    managed: okResult('- managed bullet one\n- managed bullet two\n'),
  })

  await settle()

  equal(requests.length, 0)
  const call = memsearchCalls.find((entry) => entry.args[0] === 'summarize')
  deepEqual(call?.args, ['summarize', '--plugin', 'pi', '--agent-name', 'Pi'])
  equal(call?.cwd, root)
  match(call?.input ?? '', /\[User\]: fix the login bug/)
  match(readFileSync(file, 'utf8'), /-->\n- managed bullet one\n- managed bullet two\n/)
})

test('a failed managed summarize writes the marker and never calls the native model', async () => {
  const { file, requests, settle } = setup({
    branch: EXCHANGE,
    configList: configured({ provider: 'openai' }),
    managed: errResult(
      2,
      "Plugin 'pi' is configured for native summarization; no memsearch-managed provider selected.\n",
    ),
  })

  await settle()

  equal(requests.length, 0)
  match(readFileSync(file, 'utf8'), /distillation failed: memsearch summarize failed: exit 2: Plugin 'pi'/)
})

test('an empty managed summarize writes the marker', async () => {
  const { file, settle } = setup({
    branch: EXCHANGE,
    configList: configured({ provider: 'openai' }),
    managed: okResult(' \n'),
  })

  await settle()

  match(readFileSync(file, 'utf8'), /distillation failed: distillation returned no text/)
})

test('summarize.max_input_chars does not shrink the exchange sent to distillation', async () => {
  const long = 'x'.repeat(500)
  const { requests, settle } = setup({
    branch: [userEntry('u1', long), assistantEntry('a1', 'done')],
    configList: configured({ max_input_chars: 10 }),
  })

  await settle()

  ok(requests[0]?.transcript.includes(long))
})

test('config list output without plugins.pi.summarize fails loudly as drift', async () => {
  const { file, requests, settle } = setup({ branch: EXCHANGE, configList: okResult('{"plugins": {}}') })

  await settle()

  equal(requests.length, 0)
  match(
    readFileSync(file, 'utf8'),
    /distillation failed: memsearch config list JSON output drifted: plugins\.pi is not an object/,
  )
})

test('a failed config read is not cached, so the next capture reads again', async () => {
  const branch = [userEntry('u1', 'first'), assistantEntry('a1', 'one')]
  const { memsearchCalls, requests, settle } = setup({ branch, configList: errResult(1, 'Configuration error\n') })

  await settle()
  branch.push(userEntry('u2', 'second'), assistantEntry('a2', 'two'))
  await settle()

  equal(memsearchCalls.filter((call) => call.args[0] === 'config').length, 2)
  equal(requests.length, 0)
})
