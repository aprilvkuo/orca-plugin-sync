import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface CommandExecutionOptions {
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  input?: string
  cwd?: string
}

export interface CommandResult {
  exitCode: number
  stdout: string
  stderr: string
}

export type CommandRunner = (
  command: string,
  args: string[],
  options?: CommandExecutionOptions
) => Promise<CommandResult>

export const DEFAULT_COMMAND_TIMEOUT_MS = 60_000

export function buildCliEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const home = baseEnv.HOME || homedir()
  const extraPaths = [
    join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin'
  ]
  const existing = (baseEnv.PATH || '').split(':').filter(Boolean)
  const merged = [...existing]
  for (const p of extraPaths) {
    if (!merged.includes(p)) merged.push(p)
  }
  return {
    ...baseEnv,
    PATH: merged.join(':'),
    NO_COLOR: '1'
  }
}

export const defaultCommandRunner: CommandRunner = (
  command: string,
  args: string[],
  options: CommandExecutionOptions = {}
): Promise<CommandResult> => {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      {
        timeout: options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        env: options.env ?? buildCliEnv(),
        cwd: options.cwd
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
          return
        }
        const errObj = error as NodeJS.ErrnoException & { code?: number | string }
        if (typeof errObj.code === 'number') {
          resolve({
            exitCode: errObj.code,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? '')
          })
          return
        }
        if (errObj.code === 'ENOENT') {
          reject(new Error(`Command not found: ${command}`))
          return
        }
        // Killed / timeout / signal
        resolve({
          exitCode: 1,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? '') || errObj.message
        })
      }
    )

    if (options.input !== undefined && child.stdin) {
      child.stdin.write(options.input)
      child.stdin.end()
    }
  })
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

export async function resolveBinaryPath(
  preferred: string | undefined,
  binaryName: 'orca' | 'gh'
): Promise<string> {
  const trimmed = preferred?.trim()
  if (trimmed) return trimmed

  const home = homedir()
  const candidates =
    binaryName === 'orca'
      ? [
          join(home, '.local', 'bin', 'orca'),
          '/opt/homebrew/bin/orca',
          '/usr/local/bin/orca'
        ]
      : [
          '/opt/homebrew/bin/gh',
          '/usr/local/bin/gh',
          join(home, '.local', 'bin', 'gh'),
          '/usr/bin/gh'
        ]

  for (const candidate of candidates) {
    if (await isExecutable(candidate)) return candidate
  }
  return binaryName
}

export function withEnvironmentArgs(args: string[], environment?: string): string[] {
  const trimmed = environment?.trim()
  if (!trimmed) return [...args]
  return [...args, '--environment', trimmed]
}

export function parseJsonSafe<T = unknown>(text: string): T | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed) as T
  } catch {
    // Try extracting the last JSON object in case warnings preceded it
    const firstBrace = trimmed.indexOf('{')
    const lastBrace = trimmed.lastIndexOf('}')
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)) as T
      } catch {
        return null
      }
    }
    return null
  }
}

export function shellQuoteArg(arg: string): string {
  if (/^[a-zA-Z0-9_./:@=+-]+$/.test(arg)) return arg
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

export function formatShellCommand(bin: string, args: string[]): string {
  return [bin, ...args.map(shellQuoteArg)].join(' ')
}
