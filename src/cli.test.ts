import assert from 'node:assert/strict'
import test from 'node:test'
import { parseCliArgs, runCli } from './cli.ts'
import type { CommandRunner } from './core/command-runner.ts'

test('parseCliArgs parses commands and options accurately', () => {
  const pullArgs = parseCliArgs([
    'pull',
    '--repo',
    'aprilvkuo/orca-plugins-sync',
    '--prune',
    '--interactive',
    '--environment',
    'gpu3',
    '--orca-bin',
    '/opt/homebrew/bin/orca',
    '--json'
  ])
  assert.equal(pullArgs.command, 'pull')
  assert.equal(pullArgs.repo, 'aprilvkuo/orca-plugins-sync')
  assert.equal(pullArgs.prune, true)
  assert.equal(pullArgs.interactive, true)
  assert.equal(pullArgs.environment, 'gpu3')
  assert.equal(pullArgs.orcaBin, '/opt/homebrew/bin/orca')
  assert.equal(pullArgs.json, true)
})

test('runCli pull returns exit code 3 when pending approvals remain, and exit 0 after interactive confirmation', async () => {
  const remoteManifest = {
    schemaVersion: 1,
    updatedAt: '2026-12-08T08:00:00.000Z',
    updatedByHost: 'mac-mini',
    catalogs: [],
    plugins: [
      {
        pluginKey: 'aprilvkuo.bot-projects-board',
        name: 'Bot Projects Board',
        version: '0.5.8',
        enabled: true,
        execution: 'trusted-worker',
        source: {
          kind: 'git',
          syncable: true,
          url: 'https://github.com/aprilvkuo/bot-projects-board',
          ref: 'v0.5.8'
        }
      }
    ]
  }

  const runner: CommandRunner = async (_cmd, args) => {
    if (args[0] === 'plugin' && args[1] === 'list') {
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { plugins: [] } }), stderr: '' }
    }
    if (args[0] === 'plugin' && args[1] === 'catalog' && args[2] === 'list') {
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { catalogs: [] } }), stderr: '' }
    }
    if (args[0] === 'api' && args[1] === 'user') {
      return { exitCode: 0, stdout: 'aprilvkuo\n', stderr: '' }
    }
    if (args[0] === 'api' && args[1]?.includes('/contents/manifest.json')) {
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          sha: 'sha1',
          encoding: 'base64',
          content: Buffer.from(JSON.stringify(remoteManifest), 'utf8').toString('base64')
        })
      }
    }
    if (args[0] === 'plugin' && args[1] === 'install') {
      if (args.includes('--approve')) {
        return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
      }
      return {
        exitCode: 3,
        stderr: '',
        stdout: JSON.stringify({
          ok: false,
          error: {
            code: 'approval_required',
            message: 'Needs approval',
            data: {
              pluginKey: 'aprilvkuo.bot-projects-board',
              name: 'Bot Projects Board',
              version: '0.5.8',
              approvalFingerprint: 'ap1-cli-test',
              grants: { execution: 'trusted-worker', capabilities: [], contributions: [] },
              command:
                'orca plugin install https://github.com/aprilvkuo/bot-projects-board --ref v0.5.8 --json --approve ap1-cli-test'
            }
          }
        })
      }
    }
    throw new Error(`Unexpected command: ${args.join(' ')}`)
  }

  // 1. Non-interactive pull exits 3 with pending approval JSON
  let out1 = ''
  const code1 = await runCli(['pull', '--json'], {
    stdout: (s) => {
      out1 += s
    },
    stderr: () => {},
    runner,
    lockFilePath: null
  })
  assert.equal(code1, 3)
  const json1 = JSON.parse(out1)
  assert.equal(json1.result.pendingApprovals.length, 1)
  assert.equal(json1.result.pendingApprovals[0].fingerprint, 'ap1-cli-test')

  // 2. Interactive pull with user confirmation exits 0
  let out2 = ''
  const code2 = await runCli(['pull', '--interactive', '--json'], {
    stdout: (s) => {
      out2 += s
    },
    stderr: () => {},
    confirm: async () => true,
    runner,
    lockFilePath: null
  })
  assert.equal(code2, 0)
  const json2 = JSON.parse(out2)
  assert.equal(json2.result.pendingApprovals.length, 0)
  assert.equal(json2.approvalsExecuted.length, 1)
  assert.equal(json2.approvalsExecuted[0].ok, true)
})
