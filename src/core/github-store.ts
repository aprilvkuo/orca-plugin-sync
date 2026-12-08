import {
  defaultCommandRunner,
  parseJsonSafe,
  resolveBinaryPath,
  type CommandRunner
} from './command-runner.ts'
import { assertManifestSafeForPush } from './sanitizer.ts'
import type {
  InitRepoResult,
  PushResult,
  RemoteManifestResult,
  RemoteRepoInfo,
  SyncManifest
} from './types.ts'

export const DEFAULT_SYNC_REPO_NAME = 'orca-plugins-sync'
export const MANIFEST_FILE_PATH = 'manifest.json'
export const CATALOG_FILE_PATH = 'orca-catalog.json'
export const README_FILE_PATH = 'README.md'

export interface GitHubStoreOptions {
  ghBin?: string
  runner?: CommandRunner
}

export interface AuthStatus {
  authenticated: boolean
  login: string | null
  error: string | null
}

export function validateRepoSlug(slug: string): { owner: string; name: string; repo: string } {
  const trimmed = slug.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '')
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(trimmed)
  if (!match) {
    throw new Error(`Invalid GitHub repository "${slug}". Expected format: owner/repo`)
  }
  return { owner: match[1], name: match[2], repo: `${match[1]}/${match[2]}` }
}

/**
 * Produces a deterministic canonical string for semantic comparison of two manifests,
 * ignoring transient metadata fields (`updatedAt`, `updatedByHost`).
 */
export function canonicalizeManifestContent(manifest: SyncManifest): string {
  const stable = {
    schemaVersion: manifest.schemaVersion,
    catalogs: [...manifest.catalogs]
      .map((c) => ({
        url: c.url,
        ref: c.ref,
        name: c.name ?? null,
        owner: c.owner ?? null
      }))
      .sort((a, b) => a.url.localeCompare(b.url) || a.ref.localeCompare(b.ref)),
    plugins: [...manifest.plugins]
      .map((p) => ({
        pluginKey: p.pluginKey,
        name: p.name,
        version: p.version,
        enabled: p.enabled,
        execution: p.execution,
        source: p.source
      }))
      .sort((a, b) => a.pluginKey.localeCompare(b.pluginKey))
  }
  return JSON.stringify(stable)
}

export function areManifestsSemanticallyEqual(a: SyncManifest, b: SyncManifest): boolean {
  return canonicalizeManifestContent(a) === canonicalizeManifestContent(b)
}

export function buildDefaultCatalogSkeleton(owner: string): Record<string, unknown> {
  return {
    $schema: 'https://raw.githubusercontent.com/stablyai/orca/main/docs/schemas/plugins/orca-catalog.v2.schema.json',
    catalogVersion: 2,
    name: `${owner} Personal Orca Plugins`,
    owner,
    plugins: []
  }
}

export function buildSyncRepoReadme(repo: string, owner: string): string {
  return [
    `# ${repo}`,
    '',
    'Private account-bound sync repository managed by **orca-plugin-sync**.',
    '',
    '## Files',
    '',
    '- `manifest.json` — Normalized, sanitized Orca plugin & catalog inventory synced across your machines.',
    '- `orca-catalog.json` — Optional personal Orca v2 plugin catalog skeleton. Add release entries via `orca plugin release-entry <dir>` and register with `orca plugin catalog add`.',
    '',
    '## Security Guarantees',
    '',
    '- Keep this repository **private**.',
    '- Never commit tokens, credentials, SSH keys, or local filesystem paths.',
    `- Generated for GitHub account \`${owner}\` by [orca-plugin-sync](https://github.com/aprilvkuo/orca-plugin-sync).`,
    ''
  ].join('\n')
}

export function buildEmptyManifest(host = 'init'): SyncManifest {
  return {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    updatedByHost: host,
    catalogs: [],
    plugins: []
  }
}

export class GitHubSyncStore {
  private readonly ghBinOverride?: string
  private readonly runner: CommandRunner

  constructor(options: GitHubStoreOptions = {}) {
    this.ghBinOverride = options.ghBin
    this.runner = options.runner ?? defaultCommandRunner
  }

  private async ghBin(): Promise<string> {
    return resolveBinaryPath(this.ghBinOverride, 'gh')
  }

  async getAuthStatus(): Promise<AuthStatus> {
    const gh = await this.ghBin()
    try {
      const res = await this.runner(gh, ['api', 'user', '--jq', '.login'])
      if (res.exitCode !== 0) {
        const msg = (res.stderr || res.stdout).trim() || 'GitHub CLI is not authenticated'
        return {
          authenticated: false,
          login: null,
          error: `${msg}. Run \`gh auth login\` first.`
        }
      }
      const login = res.stdout.trim()
      if (!login) {
        return {
          authenticated: false,
          login: null,
          error: 'Could not determine GitHub login. Run `gh auth login` first.'
        }
      }
      return { authenticated: true, login, error: null }
    } catch (err) {
      return {
        authenticated: false,
        login: null,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  async resolveRepoSlug(explicitRepo?: string): Promise<{ repo: string; login: string | null }> {
    const trimmed = explicitRepo?.trim()
    if (trimmed) {
      const parsed = validateRepoSlug(trimmed)
      return { repo: parsed.repo, login: null }
    }
    const auth = await this.getAuthStatus()
    if (!auth.authenticated || !auth.login) {
      throw new Error(auth.error || 'GitHub CLI not authenticated. Run `gh auth login`.')
    }
    return {
      repo: `${auth.login}/${DEFAULT_SYNC_REPO_NAME}`,
      login: auth.login
    }
  }

  async getRepoInfo(repoSlug: string): Promise<RemoteRepoInfo> {
    const { owner, name, repo } = validateRepoSlug(repoSlug)
    const gh = await this.ghBin()
    const res = await this.runner(gh, ['api', `repos/${repo}`])
    if (res.exitCode !== 0) {
      const combined = `${res.stderr}\n${res.stdout}`
      if (/404|Not Found/i.test(combined)) {
        return {
          repo,
          owner,
          name,
          exists: false,
          isPrivate: null,
          htmlUrl: `https://github.com/${repo}`
        }
      }
      throw new Error(`Failed to inspect GitHub repo ${repo}: ${combined.trim()}`)
    }
    const parsed = parseJsonSafe<{
      private?: boolean
      html_url?: string
      default_branch?: string
    }>(res.stdout)
    return {
      repo,
      owner,
      name,
      exists: true,
      isPrivate: typeof parsed?.private === 'boolean' ? parsed.private : null,
      htmlUrl: parsed?.html_url || `https://github.com/${repo}`,
      defaultBranch: parsed?.default_branch ?? 'main'
    }
  }

  async readFileContent(
    repoSlug: string,
    filePath: string
  ): Promise<{ exists: boolean; content: string | null; sha: string | null; htmlUrl: string | null }> {
    const { repo } = validateRepoSlug(repoSlug)
    const gh = await this.ghBin()
    const res = await this.runner(gh, ['api', `repos/${repo}/contents/${filePath}`])
    if (res.exitCode !== 0) {
      const combined = `${res.stderr}\n${res.stdout}`
      if (/404|Not Found|This repository is empty/i.test(combined)) {
        return { exists: false, content: null, sha: null, htmlUrl: null }
      }
      throw new Error(`Failed to read ${filePath} from ${repo}: ${combined.trim()}`)
    }
    const parsed = parseJsonSafe<{
      content?: string
      encoding?: string
      sha?: string
      html_url?: string
    }>(res.stdout)
    if (!parsed) {
      throw new Error(`Invalid GitHub Contents API response for ${repo}/${filePath}`)
    }
    const rawContent = parsed.content ?? ''
    const decoded =
      parsed.encoding === 'base64'
        ? Buffer.from(rawContent.replace(/\n/g, ''), 'base64').toString('utf8')
        : rawContent
    return {
      exists: true,
      content: decoded,
      sha: parsed.sha ?? null,
      htmlUrl: parsed.html_url ?? null
    }
  }

  async putFileContent(params: {
    repo: string
    path: string
    content: string
    message: string
    sha?: string | null
  }): Promise<{ sha: string | null; commitSha: string | null; htmlUrl: string | null }> {
    const { repo } = validateRepoSlug(params.repo)
    const gh = await this.ghBin()
    const payload: Record<string, unknown> = {
      message: params.message,
      content: Buffer.from(params.content, 'utf8').toString('base64')
    }
    if (params.sha) {
      payload.sha = params.sha
    }
    const res = await this.runner(
      gh,
      ['api', '-X', 'PUT', `repos/${repo}/contents/${params.path}`, '--input', '-'],
      { input: JSON.stringify(payload) }
    )
    if (res.exitCode !== 0) {
      const combined = `${res.stderr}\n${res.stdout}`.trim()
      if (/409|does not match/i.test(combined)) {
        throw new Error(
          `Optimistic lock conflict updating ${repo}/${params.path}: remote manifest changed concurrently. Refresh and retry.`
        )
      }
      throw new Error(`Failed to write ${params.path} to ${repo}: ${combined}`)
    }
    const parsed = parseJsonSafe<{
      content?: { sha?: string; html_url?: string }
      commit?: { sha?: string }
    }>(res.stdout)
    return {
      sha: parsed?.content?.sha ?? null,
      commitSha: parsed?.commit?.sha ?? null,
      htmlUrl: parsed?.content?.html_url ?? null
    }
  }

  async readManifest(repoSlug: string): Promise<RemoteManifestResult> {
    const { repo } = validateRepoSlug(repoSlug)
    const file = await this.readFileContent(repo, MANIFEST_FILE_PATH)
    if (!file.exists || file.content === null) {
      return {
        repo,
        exists: false,
        manifest: null,
        sha: null,
        htmlUrl: null
      }
    }
    const parsed = parseJsonSafe<SyncManifest>(file.content)
    if (!parsed || parsed.schemaVersion !== 1 || !Array.isArray(parsed.plugins)) {
      throw new Error(`Invalid manifest.json format in ${repo} (expected schemaVersion: 1)`)
    }
    return {
      repo,
      exists: true,
      manifest: {
        schemaVersion: 1,
        updatedAt: String(parsed.updatedAt ?? ''),
        updatedByHost: String(parsed.updatedByHost ?? 'unknown'),
        catalogs: Array.isArray(parsed.catalogs) ? parsed.catalogs : [],
        plugins: parsed.plugins
      },
      sha: file.sha,
      htmlUrl: file.htmlUrl
    }
  }

  async initRepo(
    repoSlug: string,
    options: { initialManifest?: SyncManifest } = {}
  ): Promise<InitRepoResult> {
    const { owner, repo } = validateRepoSlug(repoSlug)
    const gh = await this.ghBin()
    const info = await this.getRepoInfo(repo)
    let createdRepo = false
    let isPrivate = info.isPrivate ?? true

    if (!info.exists) {
      const createRes = await this.runner(gh, [
        'repo',
        'create',
        repo,
        '--private',
        '--description',
        'Private Orca plugin sync manifest & optional custom catalog'
      ])
      if (createRes.exitCode !== 0) {
        throw new Error(
          `Failed to create private GitHub repo ${repo}: ${(createRes.stderr || createRes.stdout).trim()}`
        )
      }
      createdRepo = true
      isPrivate = true
    }

    const filesCreated: string[] = []
    const filesSkipped: string[] = []

    const ensureFile = async (filePath: string, content: string, message: string) => {
      const existing = await this.readFileContent(repo, filePath)
      if (existing.exists) {
        filesSkipped.push(filePath)
        return
      }
      await this.putFileContent({ repo, path: filePath, content, message })
      filesCreated.push(filePath)
    }

    await ensureFile(
      README_FILE_PATH,
      buildSyncRepoReadme(repo, owner),
      'chore: initialize Orca plugin sync repository README'
    )

    const manifestToSeed = options.initialManifest ?? buildEmptyManifest()
    assertManifestSafeForPush(manifestToSeed)
    await ensureFile(
      MANIFEST_FILE_PATH,
      `${JSON.stringify(manifestToSeed, null, 2)}\n`,
      'chore: initialize Orca plugin sync manifest'
    )

    await ensureFile(
      CATALOG_FILE_PATH,
      `${JSON.stringify(buildDefaultCatalogSkeleton(owner), null, 2)}\n`,
      'chore: add custom Orca v2 plugin catalog skeleton'
    )

    return {
      repo,
      createdRepo,
      isPrivate,
      filesCreated,
      filesSkipped,
      htmlUrl: `https://github.com/${repo}`
    }
  }

  async writeManifest(
    repoSlug: string,
    manifest: SyncManifest,
    options: {
      force?: boolean
      dryRun?: boolean
      expectedSha?: string | null
      message?: string
      warnings?: string[]
    } = {}
  ): Promise<PushResult> {
    const { repo } = validateRepoSlug(repoSlug)
    // Mandatory pre-push security guard
    assertManifestSafeForPush(manifest)

    const remote = await this.readManifest(repo)
    const targetSha = options.expectedSha !== undefined ? options.expectedSha : remote.sha

    if (
      remote.exists &&
      remote.manifest &&
      !options.force &&
      areManifestsSemanticallyEqual(remote.manifest, manifest)
    ) {
      return {
        repo,
        dryRun: Boolean(options.dryRun),
        pushed: false,
        skippedReason: 'no_changes',
        sha: remote.sha,
        commitSha: null,
        htmlUrl: remote.htmlUrl,
        manifest,
        warnings: options.warnings ?? []
      }
    }

    if (options.dryRun) {
      return {
        repo,
        dryRun: true,
        pushed: false,
        skippedReason: 'dry_run',
        sha: targetSha ?? null,
        commitSha: null,
        htmlUrl: remote.htmlUrl ?? `https://github.com/${repo}/blob/main/${MANIFEST_FILE_PATH}`,
        manifest,
        warnings: options.warnings ?? []
      }
    }

    const commitMessage =
      options.message ||
      `sync: update Orca plugin manifest from ${manifest.updatedByHost} (${manifest.plugins.length} plugins)`

    const written = await this.putFileContent({
      repo,
      path: MANIFEST_FILE_PATH,
      content: `${JSON.stringify(manifest, null, 2)}\n`,
      message: commitMessage,
      sha: targetSha
    })

    return {
      repo,
      dryRun: false,
      pushed: true,
      skippedReason: null,
      sha: written.sha,
      commitSha: written.commitSha,
      htmlUrl: written.htmlUrl ?? `https://github.com/${repo}/blob/main/${MANIFEST_FILE_PATH}`,
      manifest,
      warnings: options.warnings ?? []
    }
  }
}
