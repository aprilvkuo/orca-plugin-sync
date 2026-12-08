import assert from 'node:assert/strict'
import test from 'node:test'
import { computeSyncDiff } from './diff.ts'
import type { LocalSnapshot, SyncManifest } from './types.ts'

function makeLocalSnapshot(): LocalSnapshot {
  return {
    collectedAt: '2026-12-08T09:00:00.000Z',
    host: 'mbp',
    lockFileUsed: true,
    warnings: [],
    catalogs: [
      {
        id: 'official',
        url: 'https://github.com/stablyai/orca-plugins.git',
        ref: 'main',
        name: 'Orca Official',
        owner: 'stablyai',
        official: true,
        stale: false,
        error: null
      }
    ],
    plugins: [
      {
        pluginKey: 'stablyai.orca-vscode-default-themes',
        name: 'VS Code Themes',
        version: '1.0.0',
        status: 'idle',
        enabled: true,
        execution: 'data',
        official: true,
        bundled: true,
        isDev: false,
        needsReconsent: false,
        repository: null,
        source: { kind: 'bundled', syncable: true },
        localSourceKind: 'bundled'
      },
      {
        pluginKey: 'aprilvkuo.bot-projects-board',
        name: 'Bot Projects Board',
        version: '0.5.7',
        status: 'disabled',
        enabled: false,
        execution: 'trusted-worker',
        official: false,
        bundled: false,
        isDev: false,
        needsReconsent: false,
        repository: 'https://github.com/aprilvkuo/bot-projects-board',
        source: {
          kind: 'git',
          syncable: true,
          url: 'https://github.com/aprilvkuo/bot-projects-board',
          ref: 'v0.5.7',
          resolvedCommit: 'aaaa1111'
        },
        localSourceKind: 'git'
      },
      {
        pluginKey: 'extra.local-only',
        name: 'Extra Local Only',
        version: '1.2.0',
        status: 'running',
        enabled: true,
        execution: 'data',
        official: false,
        bundled: false,
        isDev: false,
        needsReconsent: false,
        repository: 'https://github.com/extra/local-only',
        source: {
          kind: 'git',
          syncable: true,
          url: 'https://github.com/extra/local-only',
          ref: 'v1.2.0'
        },
        localSourceKind: 'git'
      },
      {
        pluginKey: 'local.regia',
        name: 'Regia',
        version: '0.9.1',
        status: 'disabled',
        enabled: false,
        execution: 'trusted-worker',
        official: false,
        bundled: false,
        isDev: false,
        needsReconsent: false,
        repository: null,
        source: { kind: 'local-path', syncable: false, note: 'Local-path omitted' },
        localSourceKind: 'local-path'
      }
    ],
    manifest: {
      schemaVersion: 1,
      updatedAt: '2026-12-08T09:00:00.000Z',
      updatedByHost: 'mbp',
      catalogs: [],
      plugins: []
    }
  }
}

function makeRemoteManifest(): SyncManifest {
  return {
    schemaVersion: 1,
    updatedAt: '2026-12-08T08:00:00.000Z',
    updatedByHost: 'mac-mini',
    catalogs: [
      {
        url: 'https://github.com/stablyai/orca-community-plugins.git',
        ref: 'main',
        name: 'Orca Community Plugins',
        owner: 'stablyai'
      }
    ],
    plugins: [
      {
        pluginKey: 'stablyai.orca-vscode-default-themes',
        name: 'VS Code Themes',
        version: '1.0.0',
        enabled: false,
        execution: 'data',
        source: { kind: 'bundled', syncable: true }
      },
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
          ref: 'v0.5.8',
          resolvedCommit: 'bbbb2222'
        }
      },
      {
        pluginKey: 'sonthh.pitwall',
        name: 'Pitwall',
        version: '0.3.0',
        enabled: false,
        execution: 'trusted-worker',
        source: {
          kind: 'marketplace',
          syncable: true,
          pluginKey: 'sonthh.pitwall',
          marketplaceUrl: 'https://github.com/stablyai/orca-community-plugins.git',
          marketplaceRef: 'main'
        }
      },
      {
        pluginKey: 'local.regia',
        name: 'Regia',
        version: '0.9.1',
        enabled: false,
        execution: 'trusted-worker',
        source: {
          kind: 'local-path',
          syncable: false,
          note: 'Local-path plugin is not synced across machines.'
        }
      }
    ]
  }
}

test('computeSyncDiff defaults to incremental sync without uninstalling local-only plugins', () => {
  const plan = computeSyncDiff(makeLocalSnapshot(), makeRemoteManifest())

  assert.equal(plan.catalogsToAdd.length, 1)
  assert.equal(plan.pluginsToInstall.map((p) => p.pluginKey).join(','), 'sonthh.pitwall')
  assert.equal(plan.pluginsToUpdate.length, 1)
  assert.equal(plan.pluginsToUpdate[0].pluginKey, 'aprilvkuo.bot-projects-board')
  assert.equal(plan.pluginsToUpdate[0].reason, 'version_changed')

  assert.deepEqual(
    plan.pluginsToEnable.map((e) => e.pluginKey),
    ['aprilvkuo.bot-projects-board']
  )
  assert.deepEqual(
    plan.pluginsToDisable.map((d) => ({ key: d.pluginKey, afterInstall: Boolean(d.afterInstall) })),
    [
      { key: 'stablyai.orca-vscode-default-themes', afterInstall: false },
      { key: 'sonthh.pitwall', afterInstall: true }
    ]
  )

  // Local-only plugin is preserved by default
  assert.deepEqual(plan.localOnlyPlugins.map((p) => p.pluginKey), ['extra.local-only'])
  assert.deepEqual(plan.pluginsToUninstall, [])

  // local-path is explicitly skipped
  assert.equal(plan.skippedUnsyncable.length, 1)
  assert.equal(plan.skippedUnsyncable[0].pluginKey, 'local.regia')
})

test('computeSyncDiff marks local-only plugins for uninstall only with prune or pruneKeys, never local-path or bundled', () => {
  const withPrune = computeSyncDiff(makeLocalSnapshot(), makeRemoteManifest(), { prune: true })
  assert.deepEqual(
    withPrune.pluginsToUninstall.map((p) => p.pluginKey),
    ['extra.local-only']
  )

  const withSelected = computeSyncDiff(makeLocalSnapshot(), makeRemoteManifest(), {
    prune: false,
    pruneKeys: ['extra.local-only', 'local.regia', 'stablyai.orca-vscode-default-themes']
  })
  assert.deepEqual(
    withSelected.pluginsToUninstall.map((p) => p.pluginKey),
    ['extra.local-only']
  )
})
