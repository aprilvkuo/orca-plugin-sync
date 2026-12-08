import {
  defaultCommandRunner,
  formatShellCommand,
  parseJsonSafe,
  resolveBinaryPath,
  withEnvironmentArgs,
  type CommandResult,
  type CommandRunner
} from './command-runner.ts'
import type {
  ApprovalCapability,
  ApprovalContribution,
  ApproveExecutionResult,
  ExecutedActionRecord,
  FailedActionRecord,
  ManifestPluginEntry,
  PendingApprovalItem,
  PullExecutionResult,
  SyncDiffPlan,
  UpdateAllResult
} from './types.ts'

export interface ExecutorOptions {
  orcaBin?: string
  environment?: string
  runner?: CommandRunner
  now?: () => Date
}

interface RawApprovalData {
  kind?: string
  pluginKey?: string
  name?: string
  version?: string
  action?: string
  approvalFingerprint?: string
  fingerprint?: string
  why?: string
  command?: string
  approveFlag?: string
  repository?: string
  publisher?: string
  catalog?: {
    url?: string
    ref?: string
    owner?: string
    repository?: string
  }
  grants?:
    | string[]
    | {
        execution?: string
        executionDescription?: string
        capabilities?: Array<{ kind?: string; description?: string }>
        contributions?: Array<{ kind?: string; name?: string }>
      }
}

interface RawOrcaJsonResponse {
  ok?: boolean
  result?: Record<string, unknown>
  error?: {
    code?: string
    message?: string
    data?: Record<string, unknown>
  }
}

function normalizeCapabilities(raw: unknown): ApprovalCapability[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => {
      if (typeof item === 'string') return { kind: item, description: item }
      if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>
        return {
          kind: String(obj.kind ?? ''),
          description: String(obj.description ?? obj.kind ?? '')
        }
      }
      return null
    })
    .filter((x): x is ApprovalCapability => Boolean(x && x.kind))
}

function normalizeContributions(raw: unknown): ApprovalContribution[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => {
      if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>
        return {
          kind: String(obj.kind ?? ''),
          name: String(obj.name ?? '')
        }
      }
      return null
    })
    .filter((x): x is ApprovalContribution => Boolean(x && (x.kind || x.name)))
}

function appendApproveArgs(baseArgs: string[], fingerprint: string): string[] {
  const cleaned: string[] = []
  for (let i = 0; i < baseArgs.length; i++) {
    if (baseArgs[i] === '--approve') {
      i++
      continue
    }
    cleaned.push(baseArgs[i])
  }
  return [...cleaned, '--approve', fingerprint]
}

export function extractPendingApprovalFromData(params: {
  data: RawApprovalData
  errorCode: string
  action: PendingApprovalItem['action']
  fallbackTarget: string
  fallbackDisplayName: string
  baseArgs: string[]
  ref?: string | null
}): PendingApprovalItem | null {
  const fp = String(params.data.approvalFingerprint ?? params.data.fingerprint ?? '').trim()
  if (!fp) return null

  const isCatalog = params.action === 'catalog_add' || params.data.kind === 'catalog'
  const target = isCatalog
    ? String(params.data.catalog?.url ?? params.fallbackTarget)
    : String(params.data.pluginKey ?? params.fallbackTarget)
  const displayName = isCatalog
    ? String(params.data.catalog?.repository ?? params.fallbackDisplayName ?? target)
    : String(params.data.name ?? params.fallbackDisplayName ?? target)

  const approveArgs = appendApproveArgs(params.baseArgs, fp)
  const approveCommand =
    typeof params.data.command === 'string' && params.data.command.includes(fp)
      ? params.data.command
      : formatShellCommand('orca', approveArgs)

  const rawGrants = params.data.grants
  let execution: string | null = null
  let executionDescription: string | null = null
  let capabilities: ApprovalCapability[] = []
  let contributions: ApprovalContribution[] = []
  let catalogGrants: string[] | undefined

  if (Array.isArray(rawGrants)) {
    catalogGrants = rawGrants.map((g) => String(g))
  } else if (rawGrants && typeof rawGrants === 'object') {
    execution = rawGrants.execution ? String(rawGrants.execution) : null
    executionDescription = rawGrants.executionDescription
      ? String(rawGrants.executionDescription)
      : null
    capabilities = normalizeCapabilities(rawGrants.capabilities)
    contributions = normalizeContributions(rawGrants.contributions)
  }

  return {
    id: `${isCatalog ? 'catalog' : 'plugin'}:${params.action}:${target}`,
    kind: isCatalog ? 'catalog' : 'plugin',
    action: params.action,
    target,
    displayName,
    version: params.data.version ? String(params.data.version) : null,
    ref: params.data.catalog?.ref ?? params.ref ?? null,
    execution,
    executionDescription,
    capabilities,
    contributions,
    ...(catalogGrants ? { catalogGrants } : {}),
    why: params.data.why ? String(params.data.why) : null,
    fingerprint: fp,
    approveCommand,
    approveArgs,
    repository: params.data.repository ?? params.data.catalog?.url ?? null,
    publisher: params.data.publisher ?? params.data.catalog?.owner ?? null,
    stale: params.errorCode === 'approval_stale'
  }
}

export function isApprovalNeededResult(
  res: CommandResult,
  parsed: RawOrcaJsonResponse | null
): boolean {
  const code = parsed?.error?.code
  return res.exitCode === 3 || code === 'approval_required' || code === 'approval_stale'
}

export function buildInstallArgsForPlugin(
  plugin: ManifestPluginEntry,
  environment?: string
): string[] {
  let args: string[]
  if (plugin.source.kind === 'marketplace') {
    args = ['plugin', 'install', plugin.source.pluginKey]
    if (plugin.source.marketplaceUrl) {
      args.push('--catalog', plugin.source.marketplaceUrl)
    }
    args.push('--json')
  } else if (plugin.source.kind === 'git') {
    args = ['plugin', 'install', plugin.source.url]
    if (plugin.source.ref) {
      args.push('--ref', plugin.source.ref)
    }
    args.push('--json')
  } else {
    throw new Error(`Cannot build install command for non-installable plugin source: ${plugin.source.kind}`)
  }
  return withEnvironmentArgs(args, environment)
}

export async function executePullPlan(
  plan: SyncDiffPlan,
  options: ExecutorOptions & { dryRun?: boolean } = {}
): Promise<PullExecutionResult> {
  if (options.dryRun) {
    return {
      dryRun: true,
      plan,
      applied: [],
      pendingApprovals: [],
      failed: [],
      skipped: [...plan.skippedUnsyncable]
    }
  }

  const runner = options.runner ?? defaultCommandRunner
  const orcaBin = await resolveBinaryPath(options.orcaBin, 'orca')
  const applied: ExecutedActionRecord[] = []
  const pendingApprovals: PendingApprovalItem[] = []
  const failed: FailedActionRecord[] = []
  const pendingInstallOrCatalogKeys = new Set<string>()

  const handleStep = async (params: {
    action: ExecutedActionRecord['action']
    approvalAction?: PendingApprovalItem['action']
    target: string
    displayName: string
    args: string[]
    ref?: string | null
    detailOnSuccess?: string
  }) => {
    const res = await runner(orcaBin, params.args)
    const parsed = parseJsonSafe<RawOrcaJsonResponse>(res.stdout)

    if (res.exitCode === 0 && parsed?.ok !== false) {
      applied.push({
        action: params.action,
        target: params.target,
        displayName: params.displayName,
        detail: params.detailOnSuccess
      })
      return 'applied' as const
    }

    if (params.approvalAction && isApprovalNeededResult(res, parsed)) {
      const errCode = parsed?.error?.code || 'approval_required'
      const data = (parsed?.error?.data ?? {}) as RawApprovalData
      const pending = extractPendingApprovalFromData({
        data,
        errorCode: errCode,
        action: params.approvalAction,
        fallbackTarget: params.target,
        fallbackDisplayName: params.displayName,
        baseArgs: params.args,
        ref: params.ref
      })
      if (pending) {
        pendingApprovals.push(pending)
        pendingInstallOrCatalogKeys.add(params.target)
        return 'approval' as const
      }
    }

    failed.push({
      action: params.action,
      target: params.target,
      displayName: params.displayName,
      code: parsed?.error?.code || `exit_${res.exitCode}`,
      message:
        parsed?.error?.message ||
        (res.stderr || res.stdout).trim() ||
        `Command exited with code ${res.exitCode}`
    })
    return 'failed' as const
  }

  // 1. Add missing custom catalogs
  for (const cat of plan.catalogsToAdd) {
    const args = withEnvironmentArgs(
      ['plugin', 'catalog', 'add', cat.url, '--ref', cat.ref || 'main', '--json'],
      options.environment
    )
    await handleStep({
      action: 'catalog_add',
      approvalAction: 'catalog_add',
      target: cat.url,
      displayName: cat.name || cat.url,
      args,
      ref: cat.ref || 'main',
      detailOnSuccess: `Added catalog (${cat.ref || 'main'})`
    })
  }

  // 2. Install missing plugins
  for (const plugin of plan.pluginsToInstall) {
    const args = buildInstallArgsForPlugin(plugin, options.environment)
    const ref = plugin.source.kind === 'git' ? plugin.source.ref : null
    await handleStep({
      action: 'install',
      approvalAction: 'install',
      target: plugin.pluginKey,
      displayName: plugin.name,
      args,
      ref,
      detailOnSuccess: `Installed v${plugin.version}`
    })
  }

  // 3. Update outdated / ref-drifted plugins
  for (const upd of plan.pluginsToUpdate) {
    const args =
      upd.reason === 'ref_changed' && upd.source.kind === 'git'
        ? withEnvironmentArgs(
            [
              'plugin',
              'install',
              upd.source.url,
              ...(upd.source.ref ? ['--ref', upd.source.ref] : []),
              '--json'
            ],
            options.environment
          )
        : withEnvironmentArgs(['plugin', 'update', upd.pluginKey, '--json'], options.environment)

    await handleStep({
      action: 'update',
      approvalAction: 'update',
      target: upd.pluginKey,
      displayName: upd.name,
      args,
      ref: upd.remoteRef ?? null,
      detailOnSuccess: `${upd.localVersion} -> ${upd.remoteVersion}`
    })
  }

  // 4. Enable plugins
  for (const item of plan.pluginsToEnable) {
    const args = withEnvironmentArgs(['plugin', 'enable', item.pluginKey, '--json'], options.environment)
    await handleStep({
      action: 'enable',
      approvalAction: 'enable',
      target: item.pluginKey,
      displayName: item.name,
      args,
      detailOnSuccess: 'Enabled'
    })
  }

  // 5. Disable plugins (skip those whose install is still waiting on approval)
  for (const item of plan.pluginsToDisable) {
    if (item.afterInstall && pendingInstallOrCatalogKeys.has(item.pluginKey)) {
      continue
    }
    const args = withEnvironmentArgs(['plugin', 'disable', item.pluginKey, '--json'], options.environment)
    await handleStep({
      action: 'disable',
      target: item.pluginKey,
      displayName: item.name,
      args,
      detailOnSuccess: 'Disabled'
    })
  }

  // 6. Optional prune uninstall (only populated if caller explicitly opted in)
  for (const item of plan.pluginsToUninstall) {
    const args = withEnvironmentArgs(['plugin', 'uninstall', item.pluginKey, '--json'], options.environment)
    await handleStep({
      action: 'uninstall',
      target: item.pluginKey,
      displayName: item.name,
      args,
      detailOnSuccess: 'Uninstalled (prune)'
    })
  }

  return {
    dryRun: false,
    plan,
    applied,
    pendingApprovals,
    failed,
    skipped: [...plan.skippedUnsyncable]
  }
}

export async function runPluginUpdateAll(options: ExecutorOptions = {}): Promise<UpdateAllResult> {
  const runner = options.runner ?? defaultCommandRunner
  const orcaBin = await resolveBinaryPath(options.orcaBin, 'orca')
  const ranAt = (options.now ? options.now() : new Date()).toISOString()
  const args = withEnvironmentArgs(['plugin', 'update', '--all', '--json'], options.environment)

  const res = await runner(orcaBin, args)
  const parsed = parseJsonSafe<RawOrcaJsonResponse>(res.stdout)

  const updated: UpdateAllResult['updated'] = []
  const pendingApprovals: PendingApprovalItem[] = []
  const failed: FailedActionRecord[] = []
  let upToDateCount = 0

  const container = (parsed?.result ?? parsed?.error?.data ?? {}) as Record<string, unknown>

  // Parse updated array across possible Orca CLI output shapes
  const rawUpdated = container.updated
  if (Array.isArray(rawUpdated)) {
    for (const u of rawUpdated) {
      if (typeof u === 'string') {
        updated.push({ pluginKey: u })
      } else if (u && typeof u === 'object') {
        const obj = u as Record<string, unknown>
        const pluginKey = String(obj.pluginKey ?? obj.key ?? obj.id ?? '')
        if (pluginKey) {
          updated.push({
            pluginKey,
            name: obj.name ? String(obj.name) : undefined,
            fromVersion: obj.fromVersion ? String(obj.fromVersion) : obj.previousVersion ? String(obj.previousVersion) : null,
            toVersion: obj.toVersion ? String(obj.toVersion) : obj.version ? String(obj.version) : null
          })
        }
      }
    }
  }

  if (Array.isArray(container.upToDate)) {
    upToDateCount = container.upToDate.length
  } else if (typeof container.upToDateCount === 'number') {
    upToDateCount = container.upToDateCount
  }

  // Parse failed items
  const rawFailed = container.failed
  if (Array.isArray(rawFailed)) {
    for (const f of rawFailed) {
      if (f && typeof f === 'object') {
        const obj = f as Record<string, unknown>
        failed.push({
          action: 'update',
          target: String(obj.pluginKey ?? obj.target ?? 'unknown'),
          displayName: String(obj.name ?? obj.pluginKey ?? 'unknown'),
          code: String(obj.code ?? 'update_failed'),
          message: String(obj.message ?? 'Update failed')
        })
      }
    }
  }

  // Parse pending approvals (exit 3)
  if (isApprovalNeededResult(res, parsed)) {
    const errCode = parsed?.error?.code || 'approval_required'
    const candidateArrays = [
      container.approvals,
      container.pendingApprovals,
      container.needsApproval,
      container.items
    ].find((arr) => Array.isArray(arr)) as RawApprovalData[] | undefined

    if (candidateArrays && candidateArrays.length > 0) {
      for (const entry of candidateArrays) {
        const pluginKey = String(entry.pluginKey ?? 'unknown')
        const baseUpdateArgs = withEnvironmentArgs(
          ['plugin', 'update', pluginKey, '--json'],
          options.environment
        )
        const pending = extractPendingApprovalFromData({
          data: entry,
          errorCode: errCode,
          action: 'update',
          fallbackTarget: pluginKey,
          fallbackDisplayName: String(entry.name ?? pluginKey),
          baseArgs: baseUpdateArgs
        })
        if (pending) pendingApprovals.push(pending)
      }
    } else {
      const singleData = container as RawApprovalData
      const pluginKey = String(singleData.pluginKey ?? 'unknown')
      const baseUpdateArgs = withEnvironmentArgs(
        ['plugin', 'update', pluginKey, '--json'],
        options.environment
      )
      const pending = extractPendingApprovalFromData({
        data: singleData,
        errorCode: errCode,
        action: 'update',
        fallbackTarget: pluginKey,
        fallbackDisplayName: String(singleData.name ?? pluginKey),
        baseArgs: baseUpdateArgs
      })
      if (pending) pendingApprovals.push(pending)
    }
  } else if (res.exitCode !== 0 && failed.length === 0) {
    failed.push({
      action: 'update_all',
      target: '--all',
      displayName: 'orca plugin update --all',
      code: parsed?.error?.code || `exit_${res.exitCode}`,
      message:
        parsed?.error?.message ||
        (res.stderr || res.stdout).trim() ||
        `Command exited with code ${res.exitCode}`
    })
  }

  return {
    ranAt,
    updated,
    upToDateCount,
    pendingApprovals,
    failed,
    rawMessage: parsed?.error?.message ?? null
  }
}

/**
 * Explicitly approves and executes ONE pending approval item.
 * SECURITY INVARIANT: Must ONLY be called after explicit user confirmation (`userConfirmed: true`).
 */
export async function approvePendingItem(
  item: PendingApprovalItem,
  options: ExecutorOptions & { userConfirmed: boolean }
): Promise<ApproveExecutionResult> {
  if (options.userConfirmed !== true) {
    throw new Error(
      'Refused to execute --approve without explicit user confirmation (userConfirmed must be true).'
    )
  }

  const runner = options.runner ?? defaultCommandRunner
  const orcaBin = await resolveBinaryPath(options.orcaBin, 'orca')
  const res = await runner(orcaBin, item.approveArgs)
  const parsed = parseJsonSafe<RawOrcaJsonResponse>(res.stdout)

  if (res.exitCode === 0 && parsed?.ok !== false) {
    return {
      ok: true,
      item,
      message: `Approved and applied ${item.action} for ${item.displayName} (${item.target}).`,
      refreshedApproval: null,
      errorCode: null
    }
  }

  // If fingerprint became stale, NEVER silently retry — surface refreshed approval to user
  if (isApprovalNeededResult(res, parsed)) {
    const errCode = parsed?.error?.code || 'approval_stale'
    const data = (parsed?.error?.data ?? {}) as RawApprovalData
    const refreshed = extractPendingApprovalFromData({
      data,
      errorCode: errCode,
      action: item.action,
      fallbackTarget: item.target,
      fallbackDisplayName: item.displayName,
      baseArgs: item.approveArgs,
      ref: item.ref ?? null
    })
    return {
      ok: false,
      item,
      message:
        parsed?.error?.message ||
        'Approval fingerprint is stale because the plugin or access changed. Please re-review and confirm again.',
      refreshedApproval: refreshed,
      errorCode: errCode
    }
  }

  return {
    ok: false,
    item,
    message:
      parsed?.error?.message ||
      (res.stderr || res.stdout).trim() ||
      `Approval command failed (exit ${res.exitCode})`,
    refreshedApproval: null,
    errorCode: parsed?.error?.code || `exit_${res.exitCode}`
  }
}
