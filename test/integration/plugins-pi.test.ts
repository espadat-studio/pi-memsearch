import { equal, match, ok } from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import type { Complete } from '../../src/capture.ts'
import { assistantEntry, userEntry } from '../harness.ts'
import { type LiveHarness, setupLive, SKIP_UNLESS_GATED } from './live.ts'

function configureGlobally(live: LiveHarness, summarize: string): void {
  mkdirSync(join(live.home, '.memsearch'), { recursive: true })
  writeFileSync(
    join(live.home, '.memsearch', 'config.toml'),
    `[embedding]\nprovider = "onnx"\n\n[plugins.pi.summarize]\n${summarize}\n`,
  )
}

async function captureOneExchange(live: LiveHarness): Promise<void> {
  await live.fire('session_start')
  await live.settle()
  live.branch.push(userEntry('u1', 'which port does the dev server use?'), assistantEntry('a1', 'Port 4321.'))
  await live.fire('agent_settled')
  await live.settle()
  await live.fire('session_shutdown')
}

describe('[plugins.pi.summarize] read from real memsearch config', { skip: SKIP_UNLESS_GATED }, () => {
  test('enabled = false writes no entry and calls no model', async () => {
    let calls = 0
    const complete: Complete = async () => {
      calls++
      return '- unused'
    }
    const live = setupLive({ complete })
    configureGlobally(live, 'enabled = false')

    await captureOneExchange(live)

    equal(calls, 0)
    ok(!existsSync(live.memoryDir) || readdirSync(live.memoryDir).length === 0, 'capture wrote no daily file')
  })

  test('a named provider runs memsearch summarize, and its failure writes the marker without native fallback', async () => {
    let calls = 0
    const complete: Complete = async () => {
      calls++
      return '- native fallback'
    }
    const live = setupLive({ complete })
    configureGlobally(live, 'provider = "pi-memsearch-it-missing"')

    await captureOneExchange(live)

    equal(calls, 0)
    const [file] = readdirSync(live.memoryDir)
    ok(file)
    const content = readFileSync(join(live.memoryDir, file), 'utf8')
    match(content, /distillation failed: memsearch summarize failed: exit \d+/)
    ok(!/No such option|Missing option/.test(content), `the summarize CLI surface drifted:\n${content}`)
  })
})
