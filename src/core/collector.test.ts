import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { collectLocalSnapshot } from './collector.ts'
import type { CommandRunner } from './command-runner.ts'
import {
  SanitizationError,
  assertManifestSafeForPush,
  stripUrlCredentials
} from './sanitizer.ts'
import type { SyncManifest } from './types.ts'

test('collectLocalSnapshot normalizes bundled, marketplace, git, local-path, and dev plugins with lock file ref enrichment', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-sync-collector-'))
  const lockPath = join(dir, 'plugins.lock.json')

  try {
    await writeFile(
      lockPath,
      JSON.stringify({
        version: 1,
        plugins: {
          'aprilvkuo.bot-projects-board': {
            pluginKey: 'aprilvkuo.bot-projects-board',
            version: '0.5.8',
            source: {
              kind: 'git',
              url: 'https://user:secretpass@github.com/aprilvkuo/bot-projects-board',
              ref: 'v0.5.8'
            },
            resolvedCommit: '90d764d6e0add6144f81638d31e42a4341fa497e'
          },
          'local.regia': {
            pluginKey: 'local.regia',
            version: '0.9.1',
            source: {
              kind: 'local-path',
              path: '/Users/alice/private-plugins/orca-regia'
            }
          }
        }
      }),
      'utf8'
    )

    const runner: CommandRunner = async (_cmd, args) => {
      if (args[0] === 'plugin' && args[1] === 'list') {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            result: {
              plugins: [
                {
                  pluginKey: 'stablyai.orca-github-vscode-theme',
                  name: 'GitHub Themes',
                  version: '1.0.0',
                  status: 'idle',
                  execution: 'data',
                  official: true,
                  bundled: true,
                  isDev: false,
                  source: { kind: 'bundled', reference: 'bundled:stablyai.orca-github-vscode-theme' }
                },
                {
                  pluginKey: 'sonthh.pitwall',
                  name: 'Pitwall',
                  version: '0.3.0',
                  status: 'disabled',
                  execution: 'trusted-worker',
                  official: false,
                  bundled: false,
                  isDev: false,
                  source: {
                    kind: 'marketplace',
                    authorRepository: 'https://github.com/sonthh/orca-pitwall',
                    resolvedCommit: '7149f643',
                    marketplace: {
                      reference: 'https://github.com/stablyai/orca-community-plugins.git',
                      ref: 'main'
                    }
                  }
                },
                {
                  pluginKey: 'aprilvkuo.bot-projects-board',
                  name: 'Bot Projects Board',
                  version: '0.5.8',
                  status: 'running',
                  execution: 'trusted-worker',
                  official: false,
                  bundled: false,
                  isDev: false,
                  source: {
                    kind: 'git',
                    url: 'https://user:secretpass@github.com/aprilvkuo/bot-projects-board',
                    resolvedCommit: '90d764d6e0add6144f81638d31e42a4341fa497e'
                  }
                },
                {
                  pluginKey: 'local.regia',
                  name: 'Regia',
                  version: '0.9.1',
                  status: 'disabled',
                  execution: 'trusted-worker',
                  official: false,
                  bundled: false,
                  isDev: false,
                  source: {
                    kind: 'local-path',
                    reference: '/Users/alice/private-plugins/orca-regia'
                  }
                },
                {
                  pluginKey: 'local.my-dev',
                  name: 'Dev Scratch',
                  version: '0.0.1',
                  status: 'running',
                  execution: 'trusted-worker',
                  official: false,
                  bundled: false,
                  isDev: true,
                  source: {
                    kind: 'local-path',
                    reference: '/Users/alice/dev/my-dev'
                  }
                }
              ]
            }
          })
        }
      }
      if (args[0] === 'plugin' && args[1] === 'catalog' && args[2] === 'list') {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            result: {
              catalogs: [
                {
                  id: 'official-id',
                  url: 'https://github.com/stablyai/orca-plugins.git',
                  ref: 'main',
                  name: 'Orca Official Plugins',
                  owner: 'stablyai',
                  official: true
                },
                {
                  id: 'community-id',
                  url: 'https://github.com/stablyai/orca-community-plugins.git',
                  ref: 'main',
                  name: 'Orca Community Plugins',
                  owner: 'stablyai',
                  official: false
                }
              ]
            }
          })
        }
      }
      throw new Error(`Unexpected command: ${args.join(' ')}`)
    }

    const snap = await collectLocalSnapshot({
      orcaBin: 'orca',
      lockFilePath: lockPath,
      runner,
      hostName: 'Mac-mini.local',
      now: () => new Date('2026-12-08T09:00:00.000Z')
    })

    assert.equal(snap.lockFileUsed, true)
    assert.equal(snap.manifest.updatedByHost, 'Mac-mini')
    assert.equal(snap.manifest.catalogs.length, 1)
    assert.equal(snap.manifest.catalogs[0].url, 'https://github.com/stablyai/orca-community-plugins.git')

    // Dev plugin is excluded from remote manifest; 4 remain sorted by pluginKey
    assert.deepEqual(
      snap.manifest.plugins.map((p) => p.pluginKey),
      [
        'aprilvkuo.bot-projects-board',
        'local.regia',
        'sonthh.pitwall',
        'stablyai.orca-github-vscode-theme'
      ]
    )

    const gitPlugin = snap.manifest.plugins.find((p) => p.pluginKey === 'aprilvkuo.bot-projects-board')
    assert.ok(gitPlugin && gitPlugin.source.kind === 'git')
    assert.equal(gitPlugin.source.url, 'https://github.com/aprilvkuo/bot-projects-board')
    assert.equal(gitPlugin.source.ref, 'v0.5.8')
    assert.equal(gitPlugin.enabled, true)

    const localPlugin = snap.manifest.plugins.find((p) => p.pluginKey === 'local.regia')
    assert.ok(localPlugin && localPlugin.source.kind === 'local-path')
    assert.equal(localPlugin.source.syncable, false)
    assert.equal(JSON.stringify(snap.manifest).includes('/Users/'), false)

    // Must pass strict sanitizer guard
    assert.doesNotThrow(() => assertManifestSafeForPush(snap.manifest))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('sanitizer strips URL credentials and blocks secrets, private keys, and local paths', () => {
  assert.equal(
    stripUrlCredentials('https://alice:ghp_secret123456789012345@github.com/acme/repo.git'),
    'https://github.com/acme/repo.git'
  )
  assert.equal(
    stripUrlCredentials('git@github.com:acme/private-plugin.git'),
    'git@github.com:acme/private-plugin.git'
  )

  const base: SyncManifest = {
    schemaVersion: 1,
    updatedAt: '2026-12-08T09:00:00.000Z',
    updatedByHost: 'mac-mini',
    catalogs: [],
    plugins: []
  }

  // GitHub token blocked
  assert.throws(
    () =>
      assertManifestSafeForPush({
        ...base,
        plugins: [
          {
            pluginKey: 'acme.bad',
            name: 'Bad ghp_1234567890abcdefghij123456',
            version: '1.0.0',
            enabled: true,
            execution: 'data',
            source: { kind: 'bundled', syncable: true }
          }
        ]
      }),
    SanitizationError
  )

  // Local absolute path blocked
  assert.throws(
    () =>
      assertManifestSafeForPush({
        ...base,
        plugins: [
          {
            pluginKey: 'local.leak',
            name: 'Leak',
            version: '1.0.0',
            enabled: false,
            execution: 'trusted-worker',
            source: {
              kind: 'local-path',
              syncable: false,
              note: 'Stored at /Users/example/secret-plugin'
            }
          }
        ]
      }),
    SanitizationError
  )

  // Private key header blocked
  assert.throws(
    () =>
      assertManifestSafeForPush({
        ...base,
        updatedByHost: '-----BEGIN OPENSSH PRIVATE KEY-----'
      }),
    SanitizationError
  )
})
