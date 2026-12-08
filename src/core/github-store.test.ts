import assert from 'node:assert/strict'
import test from 'node:test'
import type { CommandRunner } from './command-runner.ts'
import { GitHubSyncStore } from './github-store.ts'
import { SanitizationError } from './sanitizer.ts'
import type { SyncManifest } from './types.ts'

const sampleManifest: SyncManifest = {
  schemaVersion: 1,
  updatedAt: '2026-12-08T09:00:00.000Z',
  updatedByHost: 'mac-mini',
  catalogs: [
    {
      url: 'https://github.com/stablyai/orca-community-plugins.git',
      ref: 'main',
      name: 'Orca Community Plugins'
    }
  ],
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

test('GitHubSyncStore auto-derives <login>/orca-plugins-sync and skips no-op semantic pushes', async () => {
  const putInputs: Array<Record<string, unknown>> = []
  const remoteManifest: SyncManifest = {
    ...sampleManifest,
    updatedAt: '2026-12-07T01:00:00.000Z',
    updatedByHost: 'old-mbp'
  }

  const runner: CommandRunner = async (_cmd, args, opts) => {
    if (args[0] === 'api' && args[1] === 'user') {
      return { exitCode: 0, stdout: 'aprilvkuo\n', stderr: '' }
    }
    if (args[0] === 'api' && args[1] === 'repos/aprilvkuo/orca-plugins-sync/contents/manifest.json') {
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          sha: 'sha-existing-123',
          encoding: 'base64',
          html_url: 'https://github.com/aprilvkuo/orca-plugins-sync/blob/main/manifest.json',
          content: Buffer.from(JSON.stringify(remoteManifest), 'utf8').toString('base64')
        })
      }
    }
    if (args[0] === 'api' && args[1] === '-X' && args[2] === 'PUT') {
      putInputs.push(JSON.parse(opts?.input || '{}'))
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          content: { sha: 'sha-new-456', html_url: 'https://github.com/aprilvkuo/orca-plugins-sync/blob/main/manifest.json' },
          commit: { sha: 'commit-789' }
        })
      }
    }
    throw new Error(`Unexpected gh args: ${args.join(' ')}`)
  }

  const store = new GitHubSyncStore({ ghBin: 'gh', runner })
  const resolved = await store.resolveRepoSlug()
  assert.equal(resolved.repo, 'aprilvkuo/orca-plugins-sync')

  // Identical semantic content (only updatedAt/updatedByHost differ) -> skipped
  const noop = await store.writeManifest(resolved.repo, sampleManifest)
  assert.equal(noop.pushed, false)
  assert.equal(noop.skippedReason, 'no_changes')
  assert.equal(putInputs.length, 0)

  // With force=true -> PUT with optimistic lock sha
  const forced = await store.writeManifest(resolved.repo, sampleManifest, { force: true })
  assert.equal(forced.pushed, true)
  assert.equal(forced.commitSha, 'commit-789')
  assert.equal(putInputs.length, 1)
  assert.equal(putInputs[0].sha, 'sha-existing-123')
})

test('GitHubSyncStore initRepo creates private repo and skeleton files; blocks unsafe manifest push', async () => {
  const createdPaths: string[] = []
  let createdPrivateRepo = false

  const runner: CommandRunner = async (_cmd, args) => {
    if (args[0] === 'api' && args[1] === 'repos/aprilvkuo/orca-plugins-sync') {
      return { exitCode: 1, stdout: '', stderr: 'HTTP 404: Not Found' }
    }
    if (args[0] === 'repo' && args[1] === 'create') {
      assert.ok(args.includes('--private'))
      createdPrivateRepo = true
      return { exitCode: 0, stdout: 'https://github.com/aprilvkuo/orca-plugins-sync\n', stderr: '' }
    }
    if (args[0] === 'api' && args[1]?.includes('/contents/')) {
      return { exitCode: 1, stdout: '', stderr: 'HTTP 404: Not Found' }
    }
    if (args[0] === 'api' && args[1] === '-X' && args[2] === 'PUT') {
      const targetPath = args[3].split('/contents/')[1]
      createdPaths.push(targetPath)
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({ content: { sha: `sha-${targetPath}` }, commit: { sha: 'abc' } })
      }
    }
    throw new Error(`Unexpected gh args: ${args.join(' ')}`)
  }

  const store = new GitHubSyncStore({ ghBin: 'gh', runner })
  const res = await store.initRepo('aprilvkuo/orca-plugins-sync')
  assert.equal(createdPrivateRepo, true)
  assert.equal(res.createdRepo, true)
  assert.equal(res.isPrivate, true)
  assert.deepEqual(createdPaths, ['README.md', 'manifest.json', 'orca-catalog.json'])

  // Unsafe manifest must fail BEFORE invoking gh
  await assert.rejects(
    () =>
      store.writeManifest('aprilvkuo/orca-plugins-sync', {
        ...sampleManifest,
        plugins: [
          {
            pluginKey: 'leak.token',
            name: 'ghp_123456789012345678901234567890',
            version: '1.0.0',
            enabled: true,
            execution: 'data',
            source: { kind: 'bundled', syncable: true }
          }
        ]
      }),
    SanitizationError
  )
})
