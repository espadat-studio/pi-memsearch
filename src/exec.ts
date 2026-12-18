import { spawn } from 'node:child_process'
import { pythonChildEnv } from './contract.ts'

export interface ExecOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  input?: string
  signal?: AbortSignal
  timeoutMs: number
}

export interface ExecResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  stderr: string
  stdout: string
}

export type ExecFn = (command: string, args: string[], options: ExecOptions) => Promise<ExecResult>

export const execProcess: ExecFn = (command, args, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...pythonChildEnv(), ...options.env },
      killSignal: 'SIGTERM',
      signal: options.signal,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: options.timeoutMs,
    })
    child.stdin.end(options.input)
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    let settled = false
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    child.on('error', fail)
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') fail(error)
    })
    child.on('close', (exitCode, signal) => {
      if (settled) return
      settled = true
      resolve({ exitCode, signal, stderr, stdout })
    })
  })
