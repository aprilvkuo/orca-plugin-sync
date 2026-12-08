import assert from 'node:assert/strict'
import test from 'node:test'
import type { OrcaWorkerApi } from 'orca/worker'
import type { CommandRunner } from './core/command-runner.ts'
import type { SyncPanelState } from './protocol.ts'
import activate, { buildStatusBarPayload } from './worker.ts'

function createMockOrca(settingsMap: Record<string, unknown> = {}) {
  const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>()
  const commands = new Map<string, (args: unknown, ctx: unknown) => Promise<unknown>>()
  const hostCalls: Array<{ method: string; params: unknown }> = []
  const storage = new Map<string, unknown>()
  const posted: Array<{ event: string; payload: unknown }> = []

  const orca = {
    api: { major: 1, minor: 10 },
    grantedCapabilities: ['settings:own', 'storage:own', 'notifications:show'],
    log: () => {},
    commands: {
      register: (id: string, fn: (args: unknown, ctx: unknown) => Promise<unknown>) => {
        commands.set(id, fn)
        return { dispose() {} }
      }
    },
    events: {
      on: () => ({ dispose() {} })
    },
    hooks: {
      on: () => ({ dispose() {} })
    },
    panels: {
      handle: (name: string, fn: (input: unknown, ctx: unknown) => Promise<unknown>) => {
        handlers.set(name, fn)
        return { dispose() {} }
      },
      post: (event: string, payload: unknown) => {
        posted.push({ event, payload })
      }
    },
    storage: {
      get: async (k: string) => storage.get(k) ?? null,
      set: async (k: string, v: unknown) => {
        storage.set(k, v)
      },
      delete: async (k: string) => {
        storage.delete(k)
      },
      keys: async () => Array.from(storage.keys()),
      onDidChange: () => ({ dispose() {} })
    },
    settings: {
      get: async (k: string) => settingsMap[k],
      set: async (k: string, v: unknown) => {
        settingsMap[k] = v
      },
      onDidChange: () => ({ dispose() {} })
    },
    secrets: {
      get: async () => null,
      set: async () => {},
      delete: async () => {}
    },
    host: {
      has: () => true,
      call: async (method: string, params: unknown) => {
        hostCalls.push({ method, params })
        return { ok: true }
      }
    }
  } as unknown as OrcaWorkerApi

  return { orca, handlers, commands, hostCalls, posted }
}

test('worker IPC handles pull -> pending approval -> explicit confirmed approve and updates statusBar', async () => {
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

  let installed = false
  const runner: CommandRunner = async (_cmd, args) => {
    if (args[0] === 'plugin' && args[1] === 'list') {
      const plugins = installed
        ? [
            {
              pluginKey: 'aprilvkuo.bot-projects-board',
              name: 'Bot Projects Board',
              version: '0.5.8',
              status: 'running',
              execution: 'trusted-worker',
              source: {
                kind: 'git',
                url: 'https://github.com/aprilvkuo/bot-projects-board',
                ref: 'v0.5.8'
              }
            }
          ]
        : []
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { plugins } }), stderr: '' }
    }
    if (args[0] === 'plugin' && args[1] === 'catalog' && args[2] === 'list') {
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { catalogs: [] } }), stderr: '' }
    }
    if (args[0] === 'api' && args[1] === 'user') {
      return { exitCode: 0, stdout: 'aprilvkuo\n', stderr: '' }
    }
    if (args[0] === 'api' && args[1] === 'repos/aprilvkuo/orca-plugins-sync') {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ private: true, html_url: 'https://github.com/aprilvkuo/orca-plugins-sync' }),
        stderr: ''
      }
    }
    if (args[0] === 'api' && args[1]?.includes('/contents/manifest.json')) {
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          sha: 'sha-1',
          encoding: 'base64',
          content: Buffer.from(JSON.stringify(remoteManifest), 'utf8').toString('base64')
        })
      }
    }
    if (args[0] === 'plugin' && args[1] === 'install') {
      if (args.includes('--approve')) {
        installed = true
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
              approvalFingerprint: 'ap1-worker-test',
              grants: { execution: 'trusted-worker', capabilities: [], contributions: [] },
              command:
                'orca plugin install https://github.com/aprilvkuo/bot-projects-board --ref v0.5.8 --json --approve ap1-worker-test'
            }
          }
        })
      }
    }
    throw new Error(`Unexpected command: ${args.join(' ')}`)
  }

  const { orca, handlers, commands, hostCalls } = createMockOrca({
    autoCheckEnabled: true,
    autoCheckIntervalMinutes: 60,
    autoUpdateSafePlugins: false
  })

  activate(orca, { runner, lockFilePath: null, disableTimers: true })

  assert.ok(commands.has('orca-plugin-sync.openPanel'))
  assert.ok(commands.has('orca-plugin-sync.pushNow'))
  assert.ok(commands.has('orca-plugin-sync.pullNow'))
  assert.ok(commands.has('orca-plugin-sync.checkUpdates'))

  const initial = (await handlers.get('sync.getState')!({ force: true }, {})) as SyncPanelState
  assert.equal(initial.status?.diff?.summary.pullChangesCount, 1)

  const pullResp = (await handlers.get('sync.pull')!({ prune: false }, {})) as {
    state: SyncPanelState
  }
  assert.equal(pullResp.state.pendingApprovals.length, 1)
  const approvalId = pullResp.state.pendingApprovals[0].id

  // Must refuse unconfirmed approval
  await assert.rejects(
    () => handlers.get('sync.approve')!({ approvalId, confirmed: false }, {}),
    /confirmation is required/i
  )

  // Confirmed approval succeeds and status bar updates to synced
  const approveResp = (await handlers.get('sync.approve')!({ approvalId, confirmed: true }, {})) as {
    state: SyncPanelState
  }
  assert.equal(approveResp.state.pendingApprovals.length, 0)
  assert.equal(approveResp.state.status?.diff?.summary.inSync, true)

  const statusBarUpdates = hostCalls
    .filter((c) => c.method === 'statusBar.update')
    .map((c) => (c.params as { text: string }).text)
  assert.ok(statusBarUpdates.includes('待拉取 1'))
  assert.ok(statusBarUpdates.includes('待审批 1'))
  assert.ok(statusBarUpdates.includes('插件已同步'))
})

test('buildStatusBarPayload shows warning when gh is unauthenticated', () => {
  const payload = buildStatusBarPayload(
    {
      checkedAt: '2026-12-08T09:00:00.000Z',
      ghAuthenticated: false,
      ghLogin: null,
      ghError: 'not logged in',
      repo: null,
      repoExists: false,
      repoIsPrivate: null,
      repoHtmlUrl: null,
      remoteManifestExists: false,
      remoteUpdatedAt: null,
      remoteUpdatedByHost: null,
      remoteSha: null,
      local: {
        collectedAt: '2026-12-08T09:00:00.000Z',
        host: 'mbp',
        catalogs: [],
        plugins: [],
        manifest: { schemaVersion: 1, updatedAt: '', updatedByHost: 'mbp', catalogs: [], plugins: [] },
        lockFileUsed: false,
        warnings: []
      },
      diff: null,
      warnings: []
    },
    [],
    null
  )
  assert.equal(payload.text, '未登录 gh')
  assert.equal(payload.tone, 'warning')
})
