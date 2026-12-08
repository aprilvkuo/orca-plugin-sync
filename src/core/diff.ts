import { normalizeRepoUrlForCompare } from './sanitizer.ts'
import type {
  CatalogDiffItem,
  LocalPluginRecord,
  LocalSnapshot,
  ManifestPluginEntry,
  PluginStateChangeItem,
  PluginUpdateDiffItem,
  SkippedUnsyncableItem,
  SyncDiffPlan,
  SyncManifest
} from './types.ts'

export interface ComputeDiffOptions {
  /** When true, all localOnlyPlugins (excluding bundled & local-path) are marked for uninstall. */
  prune?: boolean
  /** Optional explicit subset of localOnlyPlugins keys selected for uninstall (e.g. from UI checkboxes). */
  pruneKeys?: string[]
}

function catalogIdentity(url: string, ref: string): string {
  return `${normalizeRepoUrlForCompare(url)}#${(ref || 'main').trim()}`
}

function getSourceRef(source: ManifestPluginEntry['source']): string | null {
  if (source.kind === 'git') return source.ref ?? null
  if (source.kind === 'marketplace') return source.marketplaceRef ?? null
  return null
}

function getSourceCommit(source: ManifestPluginEntry['source']): string | null {
  if (source.kind === 'git') return source.resolvedCommit ?? null
  if (source.kind === 'marketplace') return source.resolvedCommit ?? null
  return null
}

export function computeSyncDiff(
  local: LocalSnapshot,
  remote: SyncManifest,
  options: ComputeDiffOptions = {}
): SyncDiffPlan {
  const localCatalogKeys = new Set(
    local.catalogs.map((c) => catalogIdentity(c.url, c.ref))
  )
  const remoteCatalogKeys = new Set(
    remote.catalogs.map((c) => catalogIdentity(c.url, c.ref))
  )

  const catalogsToAdd: CatalogDiffItem[] = []
  for (const rc of remote.catalogs) {
    if (!localCatalogKeys.has(catalogIdentity(rc.url, rc.ref))) {
      catalogsToAdd.push({
        url: rc.url,
        ref: rc.ref || 'main',
        name: rc.name ?? null,
        owner: rc.owner ?? null
      })
    }
  }

  let localExtraCustomCatalogs = 0
  for (const lc of local.catalogs) {
    if (!lc.official && !remoteCatalogKeys.has(catalogIdentity(lc.url, lc.ref))) {
      localExtraCustomCatalogs++
    }
  }

  const localByKey = new Map<string, LocalPluginRecord>()
  for (const lp of local.plugins) {
    localByKey.set(lp.pluginKey, lp)
  }

  const remoteByKey = new Map<string, ManifestPluginEntry>()
  for (const rp of remote.plugins) {
    remoteByKey.set(rp.pluginKey, rp)
  }

  const pluginsToInstall: ManifestPluginEntry[] = []
  const pluginsToUpdate: PluginUpdateDiffItem[] = []
  const pluginsToEnable: PluginStateChangeItem[] = []
  const pluginsToDisable: PluginStateChangeItem[] = []
  const skippedUnsyncable: SkippedUnsyncableItem[] = []
  const seenSkipped = new Set<string>()

  for (const rp of remote.plugins) {
    const lp = localByKey.get(rp.pluginKey)

    if (!rp.source.syncable || rp.source.kind === 'local-path') {
      seenSkipped.add(rp.pluginKey)
      skippedUnsyncable.push({
        pluginKey: rp.pluginKey,
        name: rp.name,
        version: rp.version,
        location: lp ? 'both' : 'remote',
        kind: 'local-path',
        reason:
          rp.source.kind === 'local-path'
            ? rp.source.note
            : 'Unsyncable plugin source skipped automatically.'
      })
      continue
    }

    if (lp && (lp.isDev || !lp.source.syncable || lp.localSourceKind === 'local-path')) {
      seenSkipped.add(rp.pluginKey)
      skippedUnsyncable.push({
        pluginKey: rp.pluginKey,
        name: lp.name,
        version: lp.version,
        location: 'both',
        kind: lp.isDev ? 'dev' : 'local-path',
        reason: lp.isDev
          ? 'Local plugin is loaded in dev mode; skipped to avoid clobbering development folder.'
          : 'Local copy was installed from a local-path; skipped to avoid overwriting local directory.'
      })
      continue
    }

    // Bundled plugins cannot be installed/uninstalled, only enabled/disabled
    if (rp.source.kind === 'bundled') {
      if (lp && lp.enabled !== rp.enabled) {
        const change: PluginStateChangeItem = {
          pluginKey: rp.pluginKey,
          name: rp.name,
          sourceKind: 'bundled',
          fromEnabled: lp.enabled,
          toEnabled: rp.enabled
        }
        if (rp.enabled) pluginsToEnable.push(change)
        else pluginsToDisable.push(change)
      }
      continue
    }

    // Not installed locally -> install (and disable afterwards if remote says disabled)
    if (!lp) {
      pluginsToInstall.push(rp)
      if (!rp.enabled) {
        pluginsToDisable.push({
          pluginKey: rp.pluginKey,
          name: rp.name,
          sourceKind: rp.source.kind,
          fromEnabled: true,
          toEnabled: false,
          afterInstall: true
        })
      }
      continue
    }

    // Installed locally -> check version / ref / commit drift
    const localRef = getSourceRef(lp.source)
    const remoteRef = getSourceRef(rp.source)
    const localCommit = getSourceCommit(lp.source)
    const remoteCommit = getSourceCommit(rp.source)

    let updateReason: PluginUpdateDiffItem['reason'] | null = null
    if (rp.version && lp.version && rp.version !== lp.version) {
      updateReason = 'version_changed'
    } else if (rp.source.kind === 'git' && remoteRef && localRef && remoteRef !== localRef) {
      updateReason = 'ref_changed'
    } else if (remoteCommit && localCommit && remoteCommit !== localCommit) {
      updateReason = 'commit_changed'
    }

    if (updateReason) {
      pluginsToUpdate.push({
        pluginKey: rp.pluginKey,
        name: rp.name,
        localVersion: lp.version,
        remoteVersion: rp.version,
        localRef,
        remoteRef,
        localCommit,
        remoteCommit,
        source: rp.source,
        reason: updateReason
      })
    }

    if (lp.enabled !== rp.enabled) {
      const change: PluginStateChangeItem = {
        pluginKey: rp.pluginKey,
        name: rp.name,
        sourceKind: rp.source.kind,
        fromEnabled: lp.enabled,
        toEnabled: rp.enabled
      }
      if (rp.enabled) pluginsToEnable.push(change)
      else pluginsToDisable.push(change)
    }
  }

  // Local plugins missing from remote
  const localOnlyPlugins: LocalPluginRecord[] = []
  for (const lp of local.plugins) {
    if (lp.localSourceKind === 'local-path' || lp.isDev) {
      if (!seenSkipped.has(lp.pluginKey)) {
        skippedUnsyncable.push({
          pluginKey: lp.pluginKey,
          name: lp.name,
          version: lp.version,
          location: 'local',
          kind: lp.isDev ? 'dev' : 'local-path',
          reason: lp.isDev
            ? 'Development plugin is kept local and never synced or pruned.'
            : 'Local-path plugin is kept local and never synced or pruned.'
        })
      }
      continue
    }

    if (!remoteByKey.has(lp.pluginKey)) {
      if (!lp.bundled) {
        localOnlyPlugins.push(lp)
      }
    }
  }

  // Prune policy: NEVER uninstall local-only plugins by default.
  // Only uninstall when explicit --prune or explicit pruneKeys are provided.
  const explicitKeySet = new Set(options.pruneKeys ?? [])
  const pluginsToUninstall: LocalPluginRecord[] = options.prune
    ? [...localOnlyPlugins]
    : localOnlyPlugins.filter((lp) => explicitKeySet.has(lp.pluginKey))

  const pullChangesCount =
    catalogsToAdd.length +
    pluginsToInstall.length +
    pluginsToUpdate.length +
    pluginsToEnable.length +
    pluginsToDisable.length +
    pluginsToUninstall.length

  // Count differences that a Push from this machine would publish
  const pushChangesCount =
    localOnlyPlugins.length +
    localExtraCustomCatalogs +
    pluginsToUpdate.length +
    pluginsToEnable.length +
    pluginsToDisable.filter((x) => !x.afterInstall).length

  const inSync =
    pullChangesCount === 0 &&
    localOnlyPlugins.length === 0 &&
    localExtraCustomCatalogs === 0

  return {
    catalogsToAdd,
    pluginsToInstall,
    pluginsToUpdate,
    pluginsToEnable,
    pluginsToDisable,
    localOnlyPlugins,
    pluginsToUninstall,
    skippedUnsyncable,
    summary: {
      pullChangesCount,
      pushChangesCount,
      localOnlyCount: localOnlyPlugins.length,
      uninstallCount: pluginsToUninstall.length,
      skippedCount: skippedUnsyncable.length,
      inSync
    }
  }
}
