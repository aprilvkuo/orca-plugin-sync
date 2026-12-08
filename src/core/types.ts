export type PluginExecution =
  | 'data'
  | 'sandboxed-frame'
  | 'trusted-worker'
  | string

export type ManifestSource =
  | {
      kind: 'bundled'
      syncable: true
    }
  | {
      kind: 'marketplace'
      syncable: true
      pluginKey: string
      marketplaceUrl: string
      marketplaceRef: string
      authorRepository?: string | null
      resolvedCommit?: string | null
    }
  | {
      kind: 'git'
      syncable: true
      url: string
      ref?: string | null
      resolvedCommit?: string | null
    }
  | {
      kind: 'local-path'
      syncable: false
      note: string
    }

export interface ManifestCatalogEntry {
  url: string
  ref: string
  name?: string | null
  owner?: string | null
}

export interface ManifestPluginEntry {
  pluginKey: string
  name: string
  version: string
  enabled: boolean
  execution: PluginExecution
  source: ManifestSource
}

export interface SyncManifest {
  schemaVersion: 1
  updatedAt: string
  updatedByHost: string
  catalogs: ManifestCatalogEntry[]
  plugins: ManifestPluginEntry[]
}

export interface LocalCatalogRecord {
  id: string
  url: string
  ref: string
  name: string
  owner: string | null
  official: boolean
  stale: boolean
  error: string | null
}

export interface LocalPluginRecord {
  pluginKey: string
  name: string
  version: string
  status: string
  enabled: boolean
  execution: PluginExecution
  official: boolean
  bundled: boolean
  isDev: boolean
  needsReconsent: boolean
  repository: string | null
  source: ManifestSource
  /** Only kept in local memory for display; never serialized to remote manifest.json. */
  localSourceKind: 'bundled' | 'marketplace' | 'git' | 'local-path' | 'dev'
}

export interface LocalSnapshot {
  collectedAt: string
  host: string
  catalogs: LocalCatalogRecord[]
  plugins: LocalPluginRecord[]
  manifest: SyncManifest
  lockFileUsed: boolean
  warnings: string[]
}

export interface CatalogDiffItem {
  url: string
  ref: string
  name?: string | null
  owner?: string | null
}

export interface PluginUpdateDiffItem {
  pluginKey: string
  name: string
  localVersion: string
  remoteVersion: string
  localRef?: string | null
  remoteRef?: string | null
  localCommit?: string | null
  remoteCommit?: string | null
  source: ManifestSource
  reason: 'version_changed' | 'ref_changed' | 'commit_changed'
}

export interface PluginStateChangeItem {
  pluginKey: string
  name: string
  sourceKind: ManifestSource['kind']
  fromEnabled: boolean
  toEnabled: boolean
  afterInstall?: boolean
}

export interface SkippedUnsyncableItem {
  pluginKey: string
  name: string
  version: string
  location: 'remote' | 'local' | 'both'
  kind: 'local-path' | 'dev'
  reason: string
}

export interface SyncDiffPlan {
  catalogsToAdd: CatalogDiffItem[]
  pluginsToInstall: ManifestPluginEntry[]
  pluginsToUpdate: PluginUpdateDiffItem[]
  pluginsToEnable: PluginStateChangeItem[]
  pluginsToDisable: PluginStateChangeItem[]
  localOnlyPlugins: LocalPluginRecord[]
  pluginsToUninstall: LocalPluginRecord[]
  skippedUnsyncable: SkippedUnsyncableItem[]
  summary: {
    pullChangesCount: number
    pushChangesCount: number
    localOnlyCount: number
    uninstallCount: number
    skippedCount: number
    inSync: boolean
  }
}

export interface ApprovalCapability {
  kind: string
  description: string
}

export interface ApprovalContribution {
  kind: string
  name: string
}

export interface PendingApprovalItem {
  id: string
  kind: 'plugin' | 'catalog'
  action: 'catalog_add' | 'install' | 'update' | 'enable'
  target: string
  displayName: string
  version?: string | null
  ref?: string | null
  execution?: string | null
  executionDescription?: string | null
  capabilities: ApprovalCapability[]
  contributions: ApprovalContribution[]
  catalogGrants?: string[]
  why?: string | null
  fingerprint: string
  approveCommand: string
  approveArgs: string[]
  repository?: string | null
  publisher?: string | null
  stale?: boolean
}

export interface ExecutedActionRecord {
  action: 'catalog_add' | 'install' | 'update' | 'enable' | 'disable' | 'uninstall'
  target: string
  displayName: string
  detail?: string
}

export interface FailedActionRecord {
  action: 'catalog_add' | 'install' | 'update' | 'enable' | 'disable' | 'uninstall' | 'update_all'
  target: string
  displayName: string
  code: string
  message: string
}

export interface PullExecutionResult {
  dryRun: boolean
  plan: SyncDiffPlan
  applied: ExecutedActionRecord[]
  pendingApprovals: PendingApprovalItem[]
  failed: FailedActionRecord[]
  skipped: SkippedUnsyncableItem[]
}

export interface UpdateAllResult {
  ranAt: string
  updated: Array<{
    pluginKey: string
    name?: string
    fromVersion?: string | null
    toVersion?: string | null
    detail?: string
  }>
  upToDateCount: number
  pendingApprovals: PendingApprovalItem[]
  failed: FailedActionRecord[]
  rawMessage?: string | null
}

export interface ApproveExecutionResult {
  ok: boolean
  item: PendingApprovalItem
  message: string
  refreshedApproval?: PendingApprovalItem | null
  errorCode?: string | null
}

export interface RemoteRepoInfo {
  repo: string
  owner: string
  name: string
  exists: boolean
  isPrivate: boolean | null
  htmlUrl: string
  defaultBranch?: string | null
}

export interface RemoteManifestResult {
  repo: string
  exists: boolean
  manifest: SyncManifest | null
  sha: string | null
  htmlUrl: string | null
}

export interface PushResult {
  repo: string
  dryRun: boolean
  pushed: boolean
  skippedReason: 'no_changes' | 'dry_run' | null
  sha: string | null
  commitSha: string | null
  htmlUrl: string | null
  manifest: SyncManifest
  warnings: string[]
}

export interface InitRepoResult {
  repo: string
  createdRepo: boolean
  isPrivate: boolean
  filesCreated: string[]
  filesSkipped: string[]
  htmlUrl: string
}

export interface SyncStatusReport {
  checkedAt: string
  ghAuthenticated: boolean
  ghLogin: string | null
  ghError: string | null
  repo: string | null
  repoExists: boolean
  repoIsPrivate: boolean | null
  repoHtmlUrl: string | null
  remoteManifestExists: boolean
  remoteUpdatedAt: string | null
  remoteUpdatedByHost: string | null
  remoteSha: string | null
  local: LocalSnapshot
  diff: SyncDiffPlan | null
  warnings: string[]
}

export interface SyncRuntimeOptions {
  repo?: string
  orcaBin?: string
  ghBin?: string
  environment?: string
  lockFilePath?: string | null
}
