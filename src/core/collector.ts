import { readFile } from 'node:fs/promises'
import { homedir, hostname as osHostname, platform } from 'node:os'
import { join } from 'node:path'
import {
  defaultCommandRunner,
  parseJsonSafe,
  resolveBinaryPath,
  withEnvironmentArgs,
  type CommandRunner
} from './command-runner.ts'
import { sanitizeHostname, stripUrlCredentials } from './sanitizer.ts'
import type {
  LocalCatalogRecord,
  LocalPluginRecord,
  LocalSnapshot,
  ManifestCatalogEntry,
  ManifestPluginEntry,
  ManifestSource,
  SyncManifest
} from './types.ts'

interface RawOrcaPluginSource {
  kind?: string
  reference?: string | null
  url?: string | null
  ref?: string | null
  authorRepository?: string | null
  resolvedCommit?: string | null
  marketplace?: {
    reference?: string | null
    url?: string | null
    ref?: string | null
    resolvedCommit?: string | null
  } | null
}

interface RawOrcaPluginRow {
  pluginKey?: string
  name?: string
  version?: string
  status?: string
  execution?: string
  official?: boolean
  bundled?: boolean
  isDev?: boolean
  needsReconsent?: boolean
  repository?: string | null
  source?: RawOrcaPluginSource | null
}

interface RawOrcaCatalogRow {
  id?: string
  url?: string
  ref?: string
  name?: string
  owner?: string | null
  official?: boolean
  stale?: boolean
  error?: string | null
}

interface RawLockEntry {
  pluginKey?: string
  version?: string
  resolvedCommit?: string | null
  authorRepository?: string | null
  source?: {
    kind?: string
    url?: string
    ref?: string
    path?: string
    marketplace?: {
      url?: string
      ref?: string
      resolvedCommit?: string
    }
    plugin?: {
      url?: string
      ref?: string
    }
  }
}

interface RawLockFile {
  version?: number
  plugins?: Record<string, RawLockEntry>
}

export interface CollectOptions {
  orcaBin?: string
  environment?: string
  lockFilePath?: string | null
  runner?: CommandRunner
  now?: () => Date
  hostName?: string
}

export function getDefaultOrcaLockFilePath(): string {
  const home = homedir()
  const plat = platform()
  if (plat === 'darwin') {
    return join(home, 'Library', 'Application Support', 'orca', 'plugins', 'plugins.lock.json')
  }
  if (plat === 'win32') {
    const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming')
    return join(appData, 'orca', 'plugins', 'plugins.lock.json')
  }
  const xdg = process.env.XDG_CONFIG_HOME || join(home, '.config')
  return join(xdg, 'orca', 'plugins', 'plugins.lock.json')
}

async function readLockFileSafe(
  lockFilePath: string | null | undefined,
  isLocalEnv: boolean
): Promise<{ entries: Record<string, RawLockEntry>; used: boolean; warning?: string }> {
  if (lockFilePath === null) {
    return { entries: {}, used: false }
  }
  if (!lockFilePath && !isLocalEnv) {
    return { entries: {}, used: false }
  }
  const target = lockFilePath || getDefaultOrcaLockFilePath()
  try {
    const text = await readFile(target, 'utf8')
    const parsed = parseJsonSafe<RawLockFile>(text)
    if (parsed && parsed.plugins && typeof parsed.plugins === 'object') {
      return { entries: parsed.plugins, used: true }
    }
    return { entries: {}, used: false }
  } catch {
    return { entries: {}, used: false }
  }
}

function normalizePluginRecord(
  row: RawOrcaPluginRow,
  lockEntry: RawLockEntry | undefined
): LocalPluginRecord | null {
  const pluginKey = String(row.pluginKey ?? '').trim()
  if (!pluginKey) return null

  const name = String(row.name ?? pluginKey).trim() || pluginKey
  const version = String(row.version ?? lockEntry?.version ?? '0.0.0').trim()
  const status = String(row.status ?? 'idle').trim()
  const enabled = status !== 'disabled'
  const execution = String(row.execution ?? 'data').trim() || 'data'
  const isDev = Boolean(row.isDev)
  const bundled = Boolean(row.bundled || row.source?.kind === 'bundled')
  const rawKind = isDev
    ? 'dev'
    : bundled
      ? 'bundled'
      : String(row.source?.kind ?? lockEntry?.source?.kind ?? 'local-path')

  let source: ManifestSource
  let localSourceKind: LocalPluginRecord['localSourceKind']

  if (rawKind === 'bundled') {
    localSourceKind = 'bundled'
    source = { kind: 'bundled', syncable: true }
  } else if (rawKind === 'marketplace') {
    localSourceKind = 'marketplace'
    const marketplaceUrl = stripUrlCredentials(
      String(
        row.source?.marketplace?.url ??
          row.source?.marketplace?.reference ??
          lockEntry?.source?.marketplace?.url ??
          ''
      )
    )
    const marketplaceRef =
      String(
        row.source?.marketplace?.ref ?? lockEntry?.source?.marketplace?.ref ?? 'main'
      ).trim() || 'main'
    const authorRepoRaw =
      row.source?.authorRepository ?? lockEntry?.authorRepository ?? row.repository ?? null
    const authorRepository = authorRepoRaw ? stripUrlCredentials(String(authorRepoRaw)) : null
    const resolvedCommit =
      row.source?.resolvedCommit ?? lockEntry?.resolvedCommit ?? null

    source = {
      kind: 'marketplace',
      syncable: true,
      pluginKey,
      marketplaceUrl,
      marketplaceRef,
      ...(authorRepository ? { authorRepository } : {}),
      ...(resolvedCommit ? { resolvedCommit: String(resolvedCommit) } : {})
    }
  } else if (rawKind === 'git') {
    localSourceKind = 'git'
    const rawUrl = String(
      row.source?.url ?? lockEntry?.source?.url ?? row.source?.reference ?? row.repository ?? ''
    )
    const cleanUrl = stripUrlCredentials(rawUrl)
    const ref = row.source?.ref ?? lockEntry?.source?.ref ?? null
    const resolvedCommit = row.source?.resolvedCommit ?? lockEntry?.resolvedCommit ?? null
    source = {
      kind: 'git',
      syncable: true,
      url: cleanUrl,
      ...(ref ? { ref: String(ref) } : {}),
      ...(resolvedCommit ? { resolvedCommit: String(resolvedCommit) } : {})
    }
  } else {
    localSourceKind = isDev ? 'dev' : 'local-path'
    source = {
      kind: 'local-path',
      syncable: false,
      note: isDev
        ? 'Development folder plugin is excluded from cross-host sync (local path omitted).'
        : 'Local-path plugin is not synced across machines (local path omitted for privacy).'
    }
  }

  return {
    pluginKey,
    name,
    version,
    status,
    enabled,
    execution,
    official: Boolean(row.official),
    bundled,
    isDev,
    needsReconsent: Boolean(row.needsReconsent),
    repository: row.repository ? stripUrlCredentials(String(row.repository)) : null,
    source,
    localSourceKind
  }
}

export function buildManifestFromLocal(params: {
  catalogs: LocalCatalogRecord[]
  plugins: LocalPluginRecord[]
  updatedAt: string
  updatedByHost: string
}): SyncManifest {
  const manifestCatalogs: ManifestCatalogEntry[] = params.catalogs
    .filter((c) => !c.official && Boolean(c.url))
    .map((c) => ({
      url: stripUrlCredentials(c.url),
      ref: c.ref || 'main',
      ...(c.name ? { name: c.name } : {}),
      ...(c.owner ? { owner: c.owner } : {})
    }))
    .sort((a, b) => a.url.localeCompare(b.url) || a.ref.localeCompare(b.ref))

  const manifestPlugins: ManifestPluginEntry[] = params.plugins
    .filter((p) => !p.isDev)
    .map((p) => ({
      pluginKey: p.pluginKey,
      name: p.name,
      version: p.version,
      enabled: p.enabled,
      execution: p.execution,
      source: p.source
    }))
    .sort((a, b) => a.pluginKey.localeCompare(b.pluginKey))

  return {
    schemaVersion: 1,
    updatedAt: params.updatedAt,
    updatedByHost: sanitizeHostname(params.updatedByHost),
    catalogs: manifestCatalogs,
    plugins: manifestPlugins
  }
}

export async function collectLocalSnapshot(options: CollectOptions = {}): Promise<LocalSnapshot> {
  const runner = options.runner ?? defaultCommandRunner
  const orcaBin = await resolveBinaryPath(options.orcaBin, 'orca')
  const warnings: string[] = []
  const now = options.now ? options.now() : new Date()
  const updatedAt = now.toISOString()
  const host = sanitizeHostname(options.hostName ?? osHostname())
  const isLocalEnv = !options.environment || options.environment.trim() === 'local'

  const listArgs = withEnvironmentArgs(['plugin', 'list', '--json'], options.environment)
  const catalogArgs = withEnvironmentArgs(['plugin', 'catalog', 'list', '--json'], options.environment)

  const [listRes, catalogRes, lockInfo] = await Promise.all([
    runner(orcaBin, listArgs),
    runner(orcaBin, catalogArgs),
    readLockFileSafe(options.lockFilePath, isLocalEnv)
  ])

  if (listRes.exitCode !== 0) {
    throw new Error(
      `Failed to run "${orcaBin} plugin list --json" (exit ${listRes.exitCode}): ${listRes.stderr || listRes.stdout}`
    )
  }

  const listJson = parseJsonSafe<{
    ok?: boolean
    result?: { plugins?: RawOrcaPluginRow[] }
    error?: { message?: string }
  }>(listRes.stdout)
  if (!listJson || listJson.ok === false || !Array.isArray(listJson.result?.plugins)) {
    throw new Error(
      `Unexpected JSON from orca plugin list: ${listJson?.error?.message || listRes.stdout.slice(0, 200)}`
    )
  }

  let catalogs: LocalCatalogRecord[] = []
  if (catalogRes.exitCode === 0) {
    const catJson = parseJsonSafe<{
      ok?: boolean
      result?: { catalogs?: RawOrcaCatalogRow[] }
    }>(catalogRes.stdout)
    if (catJson?.ok !== false && Array.isArray(catJson?.result?.catalogs)) {
      catalogs = catJson.result.catalogs
        .map((c) => ({
          id: String(c.id ?? ''),
          url: stripUrlCredentials(String(c.url ?? '')),
          ref: String(c.ref ?? 'main') || 'main',
          name: String(c.name ?? c.url ?? ''),
          owner: c.owner ? String(c.owner) : null,
          official: Boolean(c.official),
          stale: Boolean(c.stale),
          error: c.error ? String(c.error) : null
        }))
        .filter((c) => Boolean(c.url))
        .sort((a, b) => a.url.localeCompare(b.url))
    }
  } else {
    warnings.push(
      `Could not read plugin catalogs (exit ${catalogRes.exitCode}): ${(catalogRes.stderr || catalogRes.stdout).trim()}`
    )
  }

  const plugins: LocalPluginRecord[] = []
  for (const row of listJson.result.plugins) {
    const key = String(row.pluginKey ?? '').trim()
    const normalized = normalizePluginRecord(row, lockInfo.entries[key])
    if (normalized) {
      plugins.push(normalized)
      if (normalized.localSourceKind === 'local-path') {
        warnings.push(
          `Skipped local-path details for ${normalized.pluginKey} (${normalized.name}): marked unsyncable and local path omitted.`
        )
      } else if (normalized.localSourceKind === 'dev') {
        warnings.push(
          `Excluded development plugin ${normalized.pluginKey} (${normalized.name}) from remote manifest.`
        )
      }
    }
  }
  plugins.sort((a, b) => a.pluginKey.localeCompare(b.pluginKey))

  const manifest = buildManifestFromLocal({
    catalogs,
    plugins,
    updatedAt,
    updatedByHost: host
  })

  return {
    collectedAt: updatedAt,
    host,
    catalogs,
    plugins,
    manifest,
    lockFileUsed: lockInfo.used,
    warnings
  }
}
