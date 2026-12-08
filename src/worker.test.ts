import assert from 'node:assert/strict'
import test from 'node:test'
import type { OrcaWorkerApi } from 'orca/worker'
import type { CommandRunner } from './core/command-runner.ts'
import type { SyncStatusReport } from './core/types.ts'
import activate, { buildStatusBarPayload, formatPendingApprovalsLogLines } from './worker.ts'

function createMockOrca(settingsMap: Record<string, unknown> = {}) {
  const panelHandlers = new Map<string, unknown>()
  const commands = new Map<string, (args: unknown, ctx: unknown) => Promise<unknown>>()
  const hostCalls: Array<{ method: string; params: unknown }> = []
  const storage = new Map<string, unknown>()
  const orcaLogs: string[] = []

  const orca = {
    api: { major: 1, minor: 10 },
    grantedCapabilities: ['settings:own', 'storage:own', 'notifications:show'],
    log: (msg: string) => {
      orcaLogs.push(msg)
    },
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
      handle: (name: string, fn: unknown) => {
        panelHandlers.set(name, fn)
        return { dispose() {} }
      },
      post: () => {}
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

  return { orca, panelHandlers, commands, hostCalls, orcaLogs }
}

function makeInSyncStatus(): SyncStatusReport {
  return {
    checkedAt: '2026-12-08T09:00:00.000Z',
    ghAuthenticated: true,
    ghLogin: 'aprilvkuo',
    ghError: null,
    repo: 'aprilvkuo/orca-plugins-sync',
    repoExists: true,
    repoIsPrivate: true,
    repoHtmlUrl: 'https://github.com/aprilvkuo/orca-plugins-sync',
    remoteManifestExists: true,
    remoteUpdatedAt: '2026-12-08T08:00:00.000Z',
    remoteUpdatedByHost: 'mac-mini',
    remoteSha: 'sha-1',
    local: {
      collectedAt: '2026-12-08T09:00:00.000Z',
      host: 'mac-mini',
      catalogs: [],
      plugins: [],
      manifest: { schemaVersion: 1, updatedAt: '', updatedByHost: 'mac-mini', catalogs: [], plugins: [] },
      lockFileUsed: true,
      warnings: []
    },
    diff: {
      catalogsToAdd: [],
      pluginsToInstall: [],
      pluginsToUpdate: [],
      pluginsToEnable: [],
      pluginsToDisable: [],
      localOnlyPlugins: [],
      pluginsToUninstall: [],
      skippedUnsyncable: [],
      summary: {
        pullChangesCount: 0,
        pushChangesCount: 0,
        localOnlyCount: 0,
        uninstallCount: 0,
        skippedCount: 0,
        inSync: true
      }
    },
    warnings: []
  }
}

test('headless worker registers only the 3 commands (no panel IPC), logs pending approvals to console.info, and sends notifications', async () => {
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

  let sawApproveFlag = false
  const runner: CommandRunner = async (_cmd, args) => {
    if (args.includes('--approve')) sawApproveFlag = true

    if (args[0] === 'plugin' && args[1] === 'list') {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          result: {
            plugins: [
              {
                pluginKey: 'local.regia',
                name: 'Regia',
                version: '0.9.1',
                status: 'disabled',
                execution: 'trusted-worker',
                source: { kind: 'local-path', reference: '/Users/example/regia' }
              }
            ]
          }
        }),
        stderr: ''
      }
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
    if (args[0] === 'api' && args[1] === '-X' && args[2] === 'PUT') {
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          content: { sha: 'sha-2' },
          commit: { sha: 'abcdef123456' }
        })
      }
    }
    if (args[0] === 'plugin' && args[1] === 'install') {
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
              approvalFingerprint: 'ap1-headless-test',
              grants: {
                execution: 'trusted-worker',
                executionDescription: 'Runs Node.js worker',
                capabilities: [{ kind: 'settings:own', description: 'Own settings' }],
                contributions: [{ kind: 'panels', name: 'Bot 项目看板' }]
              },
              command:
                'orca plugin install https://github.com/aprilvkuo/bot-projects-board --ref v0.5.8 --json --approve ap1-headless-test'
            }
          }
        })
      }
    }
    if (args[0] === 'plugin' && args[1] === 'update' && args[2] === '--all') {
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          ok: true,
          result: { updated: [], upToDate: ['aprilvkuo.plugin-sync'] }
        })
      }
    }
    throw new Error(`Unexpected command: ${args.join(' ')}`)
  }

  const consoleLines: string[] = []
  const { orca, panelHandlers, commands, hostCalls } = createMockOrca({
    statusBarMode: 'only-when-needed',
    autoCheckEnabled: true,
    autoCheckIntervalMinutes: 60,
    autoUpdateSafePlugins: false
  })

  activate(orca, {
    runner,
    lockFilePath: null,
    disableTimers: true,
    consoleInfo: (line) => consoleLines.push(line)
  })

  // Headless verification: zero panel handlers, no openPanel command, exact 3 commands
  assert.equal(panelHandlers.size, 0)
  assert.deepEqual(Array.from(commands.keys()).sort(), [
    'orca-plugin-sync.checkUpdates',
    'orca-plugin-sync.pullNow',
    'orca-plugin-sync.pushNow'
  ])

  // 1. pullNow collects exit-3 approval, logs exact permissions & --approve command to console.info, and notifies
  const pullMsg = String(await commands.get('orca-plugin-sync.pullNow')!(undefined, {}))
  assert.equal(sawApproveFlag, false)
  assert.match(pullMsg, /待审批 1 项/)
  assert.match(pullMsg, /orca plugin logs aprilvkuo\.plugin-sync/)
  assert.ok(consoleLines.some((l) => l.includes('Permissions: settings:own')))
  assert.ok(consoleLines.some((l) => l.includes('--approve ap1-headless-test')))

  // Status bar becomes visible with warning for pending approval
  const statusUpdates = hostCalls
    .filter((c) => c.method === 'statusBar.update')
    .map((c) => c.params as { visible: boolean; text: string; tone: string })
  const latestBar = statusUpdates[statusUpdates.length - 1]
  assert.equal(latestBar.visible, true)
  assert.equal(latestBar.text, '待审批 1')
  assert.equal(latestBar.tone, 'warning')

  // 2. pushNow sends notification mentioning local-path skipped
  const pushMsg = String(await commands.get('orca-plugin-sync.pushNow')!(undefined, {}))
  assert.match(pushMsg, /local-path/)

  // 3. checkUpdates runs update --all and returns summary + notification
  const checkMsg = String(await commands.get('orca-plugin-sync.checkUpdates')!(undefined, {}))
  assert.match(checkMsg, /安全更新 0 项/)

  const notifications = hostCalls.filter((c) => c.method === 'notifications.show')
  assert.ok(notifications.length >= 3)
})

test('buildStatusBarPayload enforces statusBarMode noise reduction (only-when-needed vs always vs hidden)', () => {
  const inSync = makeInSyncStatus()

  // Default only-when-needed: hidden when fully in sync with 0 pending approvals
  const quiet = buildStatusBarPayload(inSync, [], null, 'only-when-needed')
  assert.equal(quiet.visible, false)
  assert.equal(quiet.text, '插件已同步')

  // always: visible even when in sync
  const always = buildStatusBarPayload(inSync, [], null, 'always')
  assert.equal(always.visible, true)
  assert.equal(always.text, '插件已同步')

  // only-when-needed: visible when there is a pull diff or error
  const withDiff = makeInSyncStatus()
  withDiff.diff!.summary.inSync = false
  withDiff.diff!.summary.pullChangesCount = 2
  const alertDiff = buildStatusBarPayload(withDiff, [], null, 'only-when-needed')
  assert.equal(alertDiff.visible, true)
  assert.equal(alertDiff.text, '待拉取 2')

  // hidden: hidden even when there is a diff or error
  const hiddenDiff = buildStatusBarPayload(withDiff, [], null, 'hidden')
  assert.equal(hiddenDiff.visible, false)
  const hiddenErr = buildStatusBarPayload(inSync, [], 'network error', 'hidden')
  assert.equal(hiddenErr.visible, false)
})

test('formatPendingApprovalsLogLines outputs permissions, fingerprint, and approve command', () => {
  const lines = formatPendingApprovalsLogLines([
    {
      id: 'plugin:install:acme.demo',
      kind: 'plugin',
      action: 'install',
      target: 'acme.demo',
      displayName: 'Demo',
      version: '1.0.0',
      execution: 'trusted-worker',
      capabilities: [{ kind: 'storage:own', description: 'Own storage' }],
      contributions: [{ kind: 'commands', name: 'Demo Run' }],
      fingerprint: 'ap1-xyz',
      approveCommand: 'orca plugin install acme.demo --json --approve ap1-xyz',
      approveArgs: ['plugin', 'install', 'acme.demo', '--json', '--approve', 'ap1-xyz']
    }
  ])
  const joined = lines.join('\n')
  assert.match(joined, /Permissions: storage:own/)
  assert.match(joined, /Fingerprint: ap1-xyz/)
  assert.match(joined, /Approve cmd: orca plugin install acme\.demo --json --approve ap1-xyz/)
})
