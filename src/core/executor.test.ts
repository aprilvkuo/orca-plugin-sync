import assert from 'node:assert/strict'
import test from 'node:test'
import type { CommandRunner } from './command-runner.ts'
import { approvePendingItem, executePullPlan, runPluginUpdateAll } from './executor.ts'
import type { PendingApprovalItem, SyncDiffPlan } from './types.ts'

test('executePullPlan runs in order, collects exit-3 approvals without blocking other steps, and respects explicit approve', async () => {
  const calls: string[] = []
  const runner: CommandRunner = async (_cmd, args) => {
    calls.push(args.join(' '))

    // 1. catalog add -> exit 3 approval_required
    if (args[0] === 'plugin' && args[1] === 'catalog' && args[2] === 'add') {
      if (args.includes('--approve')) {
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { added: true } }), stderr: '' }
      }
      return {
        exitCode: 3,
        stderr: '',
        stdout: JSON.stringify({
          ok: false,
          error: {
            code: 'approval_required',
            message: 'Catalog needs approval',
            data: {
              kind: 'catalog',
              catalog: {
                url: 'https://github.com/stablyai/orca-community-plugins.git',
                ref: 'main',
                owner: 'stablyai',
                repository: 'github.com/stablyai/orca-community-plugins'
              },
              approvalFingerprint: 'cat1-abc123',
              grants: ['Lists plugins from this catalog'],
              why: 'Third-party catalog',
              command:
                'orca plugin catalog add https://github.com/stablyai/orca-community-plugins.git --ref main --json --approve cat1-abc123'
            }
          }
        })
      }
    }

    // 2. install git plugin -> exit 3 approval_required
    if (args[0] === 'plugin' && args[1] === 'install' && args[2]?.includes('bot-projects-board')) {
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
            message: 'Plugin needs approval',
            data: {
              pluginKey: 'aprilvkuo.bot-projects-board',
              name: 'Bot Projects Board',
              version: '0.5.8',
              action: 'install',
              approvalFingerprint: 'ap1-deadbeef',
              grants: {
                execution: 'trusted-worker',
                executionDescription: 'Runs Node.js worker',
                capabilities: [{ kind: 'settings:own', description: 'Read own settings' }],
                contributions: [{ kind: 'panels', name: 'Bot 项目看板' }]
              },
              why: 'Runs code',
              command:
                'orca plugin install https://github.com/aprilvkuo/bot-projects-board --ref v0.5.8 --json --approve ap1-deadbeef'
            }
          }
        })
      }
    }

    // 3. disable bundled theme -> exit 0 (must still run even though earlier steps needed approval!)
    if (args[0] === 'plugin' && args[1] === 'disable') {
      return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
    }

    return { exitCode: 1, stdout: '', stderr: `Unhandled: ${args.join(' ')}` }
  }

  const plan: SyncDiffPlan = {
    catalogsToAdd: [
      {
        url: 'https://github.com/stablyai/orca-community-plugins.git',
        ref: 'main',
        name: 'Orca Community Plugins'
      }
    ],
    pluginsToInstall: [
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
    ],
    pluginsToUpdate: [],
    pluginsToEnable: [],
    pluginsToDisable: [
      {
        pluginKey: 'stablyai.orca-vscode-default-themes',
        name: 'VS Code Themes',
        sourceKind: 'bundled',
        fromEnabled: true,
        toEnabled: false
      }
    ],
    localOnlyPlugins: [],
    pluginsToUninstall: [],
    skippedUnsyncable: [],
    summary: {
      pullChangesCount: 3,
      pushChangesCount: 0,
      localOnlyCount: 0,
      uninstallCount: 0,
      skippedCount: 0,
      inSync: false
    }
  }

  const res = await executePullPlan(plan, { orcaBin: 'orca', runner })
  assert.equal(res.failed.length, 0)
  assert.equal(res.applied.length, 1)
  assert.equal(res.applied[0].target, 'stablyai.orca-vscode-default-themes')
  assert.equal(res.pendingApprovals.length, 2)
  assert.equal(res.pendingApprovals[0].kind, 'catalog')
  assert.equal(res.pendingApprovals[0].fingerprint, 'cat1-abc123')
  assert.equal(res.pendingApprovals[1].kind, 'plugin')
  assert.equal(res.pendingApprovals[1].fingerprint, 'ap1-deadbeef')
  assert.equal(res.pendingApprovals[1].capabilities[0].kind, 'settings:own')

  // Guard: approvePendingItem must reject when userConfirmed !== true
  await assert.rejects(
    () => approvePendingItem(res.pendingApprovals[1], { orcaBin: 'orca', runner, userConfirmed: false }),
    /explicit user confirmation/i
  )

  // Explicit confirmation executes --approve <fingerprint>
  const approved = await approvePendingItem(res.pendingApprovals[1], {
    orcaBin: 'orca',
    runner,
    userConfirmed: true
  })
  assert.equal(approved.ok, true)
  assert.ok(calls.some((c) => c.includes('--approve ap1-deadbeef')))
})

test('runPluginUpdateAll parses updated items and exit-3 pending approvals without passing --approve', async () => {
  let sawApproveFlag = false
  const runner: CommandRunner = async (_cmd, args) => {
    if (args.includes('--approve')) sawApproveFlag = true
    return {
      exitCode: 3,
      stderr: '',
      stdout: JSON.stringify({
        ok: false,
        error: {
          code: 'approval_required',
          message: 'One update needs approval',
          data: {
            updated: [{ pluginKey: 'acme.theme', fromVersion: '1.0.0', toVersion: '1.1.0' }],
            upToDate: ['stablyai.orca-github-vscode-theme'],
            approvals: [
              {
                pluginKey: 'aprilvkuo.bot-projects-board',
                name: 'Bot Projects Board',
                version: '0.6.0',
                approvalFingerprint: 'ap1-newperm',
                grants: {
                  execution: 'trusted-worker',
                  capabilities: [{ kind: 'notifications:show', description: 'Show notifications' }]
                },
                command: 'orca plugin update aprilvkuo.bot-projects-board --json --approve ap1-newperm'
              }
            ]
          }
        }
      })
    }
  }

  const res = await runPluginUpdateAll({ orcaBin: 'orca', runner })
  assert.equal(sawApproveFlag, false)
  assert.equal(res.updated.length, 1)
  assert.equal(res.upToDateCount, 1)
  assert.equal(res.pendingApprovals.length, 1)
  assert.equal(res.pendingApprovals[0].fingerprint, 'ap1-newperm')
})

test('approvePendingItem surfaces approval_stale refreshed fingerprint without silently retrying', async () => {
  let callCount = 0
  const runner: CommandRunner = async () => {
    callCount++
    return {
      exitCode: 3,
      stderr: '',
      stdout: JSON.stringify({
        ok: false,
        error: {
          code: 'approval_stale',
          message: 'Fingerprint changed',
          data: {
            pluginKey: 'acme.demo',
            name: 'Demo',
            version: '1.0.1',
            approvalFingerprint: 'ap1-fresh999'
          }
        }
      })
    }
  }

  const staleItem: PendingApprovalItem = {
    id: 'plugin:install:acme.demo',
    kind: 'plugin',
    action: 'install',
    target: 'acme.demo',
    displayName: 'Demo',
    capabilities: [],
    contributions: [],
    fingerprint: 'ap1-old111',
    approveCommand: 'orca plugin install acme.demo --json --approve ap1-old111',
    approveArgs: ['plugin', 'install', 'acme.demo', '--json', '--approve', 'ap1-old111']
  }

  const res = await approvePendingItem(staleItem, { orcaBin: 'orca', runner, userConfirmed: true })
  assert.equal(callCount, 1)
  assert.equal(res.ok, false)
  assert.equal(res.errorCode, 'approval_stale')
  assert.equal(res.refreshedApproval?.fingerprint, 'ap1-fresh999')
  assert.equal(res.refreshedApproval?.stale, true)
})
