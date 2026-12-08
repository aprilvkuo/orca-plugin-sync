import type { OrcaWorkerApi } from 'orca/worker'
import { defaultCommandRunner, type CommandRunner } from './core/command-runner.ts'
import { OrcaPluginSyncService } from './core/service.ts'
import type {
  PendingApprovalItem,
  PullExecutionResult,
  PushResult,
  SyncStatusReport,
  UpdateAllResult
} from './core/types.ts'

export const STATUS_BAR_ITEM_ID = 'orca-plugin-sync-status'
export const STORAGE_KEY_META = 'orca-plugin-sync.meta.v1'

export const DEFAULT_CHECK_INTERVAL_MINUTES = 60
export const MIN_CHECK_INTERVAL_MINUTES = 10
export const MAX_CHECK_INTERVAL_MINUTES = 1440

export type StatusBarMode = 'only-when-needed' | 'always' | 'hidden'

export interface PluginSyncSettings {
  syncRepo: string
  statusBarMode: StatusBarMode
  autoCheckEnabled: boolean
  autoCheckIntervalMinutes: number
  autoUpdateSafePlugins: boolean
  orcaCliPath: string
  ghCliPath: string
  environment: string
}

export interface WorkerDeps {
  runner?: CommandRunner
  lockFilePath?: string | null
  now?: () => Date
  hostName?: string
  disableTimers?: boolean
  initialCheckDelayMs?: number
  consoleInfo?: (message: string) => void
}

export interface StatusBarRender {
  visible: boolean
  text: string
  icon: 'cloud' | 'check' | 'download' | 'upload' | 'warning' | 'refresh'
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip: string
}

interface PersistedMeta {
  lastSyncAt?: string | null
  pendingApprovals?: PendingApprovalItem[]
  lastNotifiedApprovalSig?: string | null
}

let activeCleanup: (() => void) | null = null

export function clampCheckIntervalMinutes(raw: unknown): number {
  const n = Number.parseInt(String(raw ?? ''), 10)
  if (!Number.isFinite(n)) return DEFAULT_CHECK_INTERVAL_MINUTES
  return Math.max(MIN_CHECK_INTERVAL_MINUTES, Math.min(MAX_CHECK_INTERVAL_MINUTES, n))
}

export function normalizeStatusBarMode(raw: unknown): StatusBarMode {
  if (raw === 'always' || raw === 'hidden' || raw === 'only-when-needed') {
    return raw
  }
  return 'only-when-needed'
}

export async function readPluginSettings(orca: OrcaWorkerApi): Promise<PluginSyncSettings> {
  const safeGet = async (key: string): Promise<unknown> => {
    try {
      return await orca.settings.get(key)
    } catch {
      return undefined
    }
  }

  const [
    syncRepo,
    statusBarMode,
    autoCheckEnabled,
    autoCheckIntervalMinutes,
    autoUpdateSafePlugins,
    orcaCliPath,
    ghCliPath,
    environment
  ] = await Promise.all([
    safeGet('syncRepo'),
    safeGet('statusBarMode'),
    safeGet('autoCheckEnabled'),
    safeGet('autoCheckIntervalMinutes'),
    safeGet('autoUpdateSafePlugins'),
    safeGet('orcaCliPath'),
    safeGet('ghCliPath'),
    safeGet('environment')
  ])

  return {
    syncRepo: typeof syncRepo === 'string' ? syncRepo.trim() : '',
    statusBarMode: normalizeStatusBarMode(statusBarMode),
    autoCheckEnabled: typeof autoCheckEnabled === 'boolean' ? autoCheckEnabled : true,
    autoCheckIntervalMinutes: clampCheckIntervalMinutes(autoCheckIntervalMinutes),
    autoUpdateSafePlugins:
      typeof autoUpdateSafePlugins === 'boolean' ? autoUpdateSafePlugins : false,
    orcaCliPath: typeof orcaCliPath === 'string' ? orcaCliPath.trim() : '',
    ghCliPath: typeof ghCliPath === 'string' ? ghCliPath.trim() : '',
    environment: typeof environment === 'string' ? environment.trim() : ''
  }
}

export function buildStatusBarPayload(
  status: SyncStatusReport | null,
  pendingApprovals: PendingApprovalItem[],
  error: string | null,
  mode: StatusBarMode = 'only-when-needed'
): StatusBarRender {
  const hideAll = mode === 'hidden'
  const alwaysShow = mode === 'always'

  if (pendingApprovals.length > 0) {
    const names = pendingApprovals
      .slice(0, 3)
      .map((p) => p.displayName)
      .join('、')
    return {
      visible: !hideAll,
      text: `待审批 ${pendingApprovals.length}`,
      icon: 'warning',
      tone: 'warning',
      tooltip: `Orca 插件同步：有 ${pendingApprovals.length} 项安全授权待确认（${names}）。请运行 \`orca plugin logs aprilvkuo.plugin-sync\` 查看权限与 --approve 命令，或使用 CLI \`pull --interactive\`。`
    }
  }

  if (error) {
    return {
      visible: !hideAll,
      text: '同步异常',
      icon: 'warning',
      tone: 'danger',
      tooltip: `Orca 插件同步检查失败：${error}`
    }
  }

  if (!status) {
    return {
      visible: alwaysShow,
      text: '插件同步',
      icon: 'cloud',
      tone: 'neutral',
      tooltip: 'Orca 插件同步：正在检查同步状态…'
    }
  }

  if (!status.ghAuthenticated && !status.repo) {
    return {
      visible: !hideAll,
      text: '未登录 gh',
      icon: 'warning',
      tone: 'warning',
      tooltip: 'Orca 插件同步：请先在终端运行 `gh auth login` 登录 GitHub 账号'
    }
  }

  if (!status.repoExists || !status.remoteManifestExists) {
    return {
      visible: !hideAll,
      text: '待初始化',
      icon: 'cloud',
      tone: 'accent',
      tooltip: `Orca 插件同步：仓库 ${status.repo || ''} 尚未初始化或无 manifest.json，请运行 Push 命令或 CLI \`init\``
    }
  }

  if (status.diff) {
    if (status.diff.summary.pullChangesCount > 0) {
      return {
        visible: !hideAll,
        text: `待拉取 ${status.diff.summary.pullChangesCount}`,
        icon: 'download',
        tone: 'accent',
        tooltip: `Orca 插件同步 (${status.repo})：远端有 ${status.diff.summary.pullChangesCount} 项变更可拉取，点击检查或执行 Pull 命令`
      }
    }
    if (status.diff.summary.pushChangesCount > 0) {
      return {
        visible: !hideAll,
        text: `待推送 ${status.diff.summary.pushChangesCount}`,
        icon: 'upload',
        tone: 'accent',
        tooltip: `Orca 插件同步 (${status.repo})：本机有 ${status.diff.summary.pushChangesCount} 项未推送变更，点击检查或执行 Push 命令`
      }
    }
  }

  return {
    visible: alwaysShow,
    text: '插件已同步',
    icon: 'check',
    tone: 'success',
    tooltip: `Orca 插件同步 (${status.repo})：本机与远端已一致（最近更新：${status.remoteUpdatedByHost || 'unknown'}）`
  }
}

export function mergePendingApprovals(
  existing: PendingApprovalItem[],
  incoming: PendingApprovalItem[]
): PendingApprovalItem[] {
  const byId = new Map<string, PendingApprovalItem>()
  for (const item of existing) byId.set(item.id, item)
  for (const item of incoming) byId.set(item.id, item)
  return Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id))
}

export function formatPendingApprovalsLogLines(items: PendingApprovalItem[]): string[] {
  if (items.length === 0) return []
  const lines: string[] = [
    `[orca-plugin-sync] ${items.length} item(s) require explicit Orca security approval (never auto-approved):`
  ]
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const header = `  [${i + 1}] ${item.kind.toUpperCase()} ${item.action}: ${item.displayName} (${item.target})${item.version ? ` v${item.version}` : ''}`
    lines.push(header)
    if (item.execution) {
      lines.push(
        `      Execution  : ${item.execution}${item.executionDescription ? ` — ${item.executionDescription}` : ''}`
      )
    }
    if (item.capabilities.length > 0) {
      const caps = item.capabilities.map((c) => c.kind).join(', ')
      lines.push(`      Permissions: ${caps}`)
    }
    if (item.contributions.length > 0) {
      const contribs = item.contributions.map((c) => `${c.kind}:${c.name}`).join(', ')
      lines.push(`      Contributes: ${contribs}`)
    }
    if (item.catalogGrants && item.catalogGrants.length > 0) {
      lines.push(`      Catalog    : ${item.catalogGrants.join(' | ')}`)
    }
    lines.push(`      Fingerprint: ${item.fingerprint}`)
    lines.push(`      Approve cmd: ${item.approveCommand}`)
  }
  lines.push(
    '[orca-plugin-sync] Tip: run the printed --approve command(s) above, or run `orca-plugin-sync pull --interactive`.'
  )
  return lines
}

export function formatPushSummary(res: PushResult): string {
  const skippedLocalCount = res.manifest.plugins.filter(
    (p) => !p.source.syncable || p.source.kind === 'local-path'
  ).length
  const localNote =
    skippedLocalCount > 0 ? `（含 ${skippedLocalCount} 个 local-path 已脱敏跳过）` : ''
  if (res.pushed) {
    return `已推送 ${res.manifest.plugins.length} 个插件清单到 ${res.repo}（commit ${res.commitSha?.slice(0, 7) || 'ok'}）${localNote}`
  }
  if (res.skippedReason === 'no_changes') {
    return `远端 ${res.repo} 清单无实质变化，已跳过空提交${localNote}`
  }
  return `演练模式：将推送 ${res.manifest.plugins.length} 个插件到 ${res.repo}${localNote}`
}

export function formatPullSummary(res: PullExecutionResult): string {
  const parts: string[] = [`应用 ${res.applied.length} 项`]
  if (res.pendingApprovals.length > 0) parts.push(`待审批 ${res.pendingApprovals.length} 项`)
  if (res.failed.length > 0) parts.push(`失败 ${res.failed.length} 项`)
  if (res.skipped.length > 0) parts.push(`跳过 local-path ${res.skipped.length} 项`)
  if (res.pendingApprovals.length > 0) {
    return `Pull 完成（${parts.join('，')}）。请运行 \`orca plugin logs aprilvkuo.plugin-sync\` 查看权限与 --approve 命令，或执行 CLI \`pull --interactive\`。`
  }
  return `Pull 完成（${parts.join('，')}）。`
}

export function formatCheckUpdatesSummary(
  status: SyncStatusReport | null,
  update: UpdateAllResult
): string {
  let diffPart = '差异未知'
  if (status) {
    if (!status.ghAuthenticated && !status.repo) {
      diffPart = '未登录 gh'
    } else if (!status.repoExists || !status.remoteManifestExists) {
      diffPart = `同步仓 ${status.repo || ''} 待初始化`
    } else if (status.diff?.summary.inSync) {
      diffPart = '与远端已同步'
    } else if (status.diff) {
      const segments: string[] = []
      if (status.diff.summary.pullChangesCount > 0) {
        segments.push(`待拉取 ${status.diff.summary.pullChangesCount}`)
      }
      if (status.diff.summary.pushChangesCount > 0) {
        segments.push(`待推送 ${status.diff.summary.pushChangesCount}`)
      }
      diffPart = segments.join(' / ') || '与远端已同步'
    }
  }
  const updatePart = `安全更新 ${update.updated.length} 项，待审批 ${update.pendingApprovals.length} 项，失败 ${update.failed.length} 项`
  const guide =
    update.pendingApprovals.length > 0
      ? '；请查看 `orca plugin logs aprilvkuo.plugin-sync` 或运行 CLI `pull --interactive`'
      : ''
  return `${diffPart}；${updatePart}${guide}`
}

function toJsonSafe<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export default function activate(orca: OrcaWorkerApi, deps: WorkerDeps = {}): void {
  if (activeCleanup) {
    try {
      activeCleanup()
    } catch {
      // ignore previous cleanup errors
    }
    activeCleanup = null
  }

  const runner: CommandRunner = deps.runner ?? defaultCommandRunner
  const nowFn = deps.now ?? (() => new Date())
  const consoleInfoFn = deps.consoleInfo ?? ((line: string) => console.info(line))
  const log = (msg: string) => {
    try {
      orca.log(`[orca-plugin-sync] ${msg}`)
    } catch {
      // ignore
    }
  }

  let disposed = false
  let initialTimer: ReturnType<typeof setTimeout> | null = null
  let checkIntervalTimer: ReturnType<typeof setInterval> | null = null
  let activeIntervalMs = 0
  let lastStatusBarSig = ''
  let lastNotifiedApprovalSig: string | null = null

  let currentSettings: PluginSyncSettings = {
    syncRepo: '',
    statusBarMode: 'only-when-needed',
    autoCheckEnabled: true,
    autoCheckIntervalMinutes: DEFAULT_CHECK_INTERVAL_MINUTES,
    autoUpdateSafePlugins: false,
    orcaCliPath: '',
    ghCliPath: '',
    environment: ''
  }
  let currentStatus: SyncStatusReport | null = null
  let pendingApprovals: PendingApprovalItem[] = []
  let lastSyncAt: string | null = null
  let lastError: string | null = null

  const createService = (settings: PluginSyncSettings) =>
    new OrcaPluginSyncService({
      repo: settings.syncRepo || undefined,
      orcaBin: settings.orcaCliPath || undefined,
      ghBin: settings.ghCliPath || undefined,
      environment: settings.environment || undefined,
      lockFilePath: deps.lockFilePath,
      runner,
      now: nowFn,
      hostName: deps.hostName
    })

  const showNotification = async (title: string, body: string) => {
    if (disposed) return
    if (typeof orca.host?.call !== 'function') return
    if (typeof orca.host.has === 'function' && !orca.host.has('notifications.show')) return
    try {
      await orca.host.call('notifications.show', { title, body })
    } catch {
      // notification capability optional
    }
  }

  const logApprovalDetails = (items: PendingApprovalItem[]) => {
    const lines = formatPendingApprovalsLogLines(items)
    for (const line of lines) {
      consoleInfoFn(line)
      try {
        orca.log(line)
      } catch {
        // ignore
      }
    }
  }

  const loadPersistedMeta = async (): Promise<void> => {
    try {
      const saved = (await orca.storage.get(STORAGE_KEY_META)) as PersistedMeta | null
      if (saved && typeof saved === 'object') {
        if (typeof saved.lastSyncAt === 'string') lastSyncAt = saved.lastSyncAt
        if (Array.isArray(saved.pendingApprovals)) pendingApprovals = saved.pendingApprovals
        if (typeof saved.lastNotifiedApprovalSig === 'string') {
          lastNotifiedApprovalSig = saved.lastNotifiedApprovalSig
        }
      }
    } catch {
      // storage may be empty or unavailable in tests
    }
  }

  const savePersistedMeta = async (): Promise<void> => {
    try {
      const payload: PersistedMeta = {
        lastSyncAt,
        pendingApprovals,
        lastNotifiedApprovalSig
      }
      await orca.storage.set(STORAGE_KEY_META, toJsonSafe(payload) as never)
    } catch {
      // ignore storage errors
    }
  }

  const updateStatusBar = async () => {
    if (disposed) return
    if (typeof orca.host?.call !== 'function') return
    if (typeof orca.host.has === 'function' && !orca.host.has('statusBar.update')) return

    const payload = buildStatusBarPayload(
      currentStatus,
      pendingApprovals,
      lastError,
      currentSettings.statusBarMode
    )
    const sig = JSON.stringify(payload)
    if (sig === lastStatusBarSig) return
    lastStatusBarSig = sig

    try {
      await orca.host.call('statusBar.update', {
        id: STATUS_BAR_ITEM_ID,
        ...payload
      })
    } catch (err) {
      log(`statusBar.update failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const notifyPendingApprovalsIfNew = async (items: PendingApprovalItem[]) => {
    if (items.length === 0) return
    const sig = items
      .map((i) => `${i.id}:${i.fingerprint}`)
      .sort()
      .join('|')
    if (sig === lastNotifiedApprovalSig) return
    lastNotifiedApprovalSig = sig
    await savePersistedMeta()
    await showNotification(
      `Orca 插件同步：${items.length} 项待安全审批`,
      `${items.map((i) => i.displayName).slice(0, 3).join('、')} 需要确认权限指纹。请运行 \`orca plugin logs aprilvkuo.plugin-sync\` 查看完整 --approve 命令，或执行 CLI \`pull --interactive\`。`
    )
  }

  const refreshStatus = async (): Promise<SyncStatusReport | null> => {
    currentSettings = await readPluginSettings(orca)
    try {
      const service = createService(currentSettings)
      const status = await service.getStatus()
      currentStatus = status
      lastError = null
      // Clear resolved pending approvals automatically once fully in sync
      if (status.diff?.summary.inSync && pendingApprovals.length > 0) {
        const remaining = pendingApprovals.filter((p) => p.action === 'update')
        if (remaining.length !== pendingApprovals.length) {
          pendingApprovals = remaining
          await savePersistedMeta()
        }
      }
      log(`status refreshed: repo=${status.repo || 'none'}, plugins=${status.local.plugins.length}`)
      return status
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      lastError = msg
      log(`status refresh failed: ${msg}`)
      return null
    } finally {
      await updateStatusBar()
    }
  }

  const configureTimer = (settings: PluginSyncSettings) => {
    if (deps.disableTimers) return
    if (!settings.autoCheckEnabled) {
      if (checkIntervalTimer) {
        clearInterval(checkIntervalTimer)
        checkIntervalTimer = null
        activeIntervalMs = 0
      }
      return
    }
    const targetMs = clampCheckIntervalMinutes(settings.autoCheckIntervalMinutes) * 60_000
    if (checkIntervalTimer && activeIntervalMs === targetMs) return
    if (checkIntervalTimer) {
      clearInterval(checkIntervalTimer)
      checkIntervalTimer = null
    }
    activeIntervalMs = targetMs
    checkIntervalTimer = setInterval(() => {
      if (!disposed) void runBackgroundCheck()
    }, targetMs)
    checkIntervalTimer.unref?.()
  }

  const runBackgroundCheck = async (): Promise<void> => {
    if (disposed) return
    currentSettings = await readPluginSettings(orca)
    configureTimer(currentSettings)
    if (!currentSettings.autoCheckEnabled) {
      await updateStatusBar()
      return
    }

    // Optional safe background update (NEVER auto-approves!)
    if (currentSettings.autoUpdateSafePlugins) {
      try {
        const service = createService(currentSettings)
        const { update } = await service.updateAll({ pushAfter: false })
        if (update.pendingApprovals.length > 0) {
          pendingApprovals = mergePendingApprovals(pendingApprovals, update.pendingApprovals)
          logApprovalDetails(update.pendingApprovals)
          await savePersistedMeta()
          await notifyPendingApprovalsIfNew(pendingApprovals)
        }
        log(
          `background safe update: updated=${update.updated.length}, pendingApprovals=${update.pendingApprovals.length}, failed=${update.failed.length}`
        )
      } catch (err) {
        log(`background safe update failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    await refreshStatus()
  }

  // ---------------------------------------------------------------------------
  // Commands (3 preserved command IDs — zero new commands, zero new capabilities)
  // ---------------------------------------------------------------------------

  orca.commands.register('orca-plugin-sync.pushNow', async () => {
    currentSettings = await readPluginSettings(orca)
    try {
      const service = createService(currentSettings)
      const res = await service.push()
      if (res.pushed) {
        lastSyncAt = nowFn().toISOString()
        await savePersistedMeta()
      }
      lastError = null
      const summary = formatPushSummary(res)
      log(summary)
      await refreshStatus()
      await showNotification('Orca 插件同步 · Push', summary)
      return summary
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      lastError = msg
      log(`pushNow failed: ${msg}`)
      await updateStatusBar()
      await showNotification('Orca 插件同步 · Push 失败', msg)
      throw err
    }
  })

  orca.commands.register('orca-plugin-sync.pullNow', async () => {
    currentSettings = await readPluginSettings(orca)
    try {
      const service = createService(currentSettings)
      const res = await service.pull({ prune: false })
      lastSyncAt = nowFn().toISOString()
      lastError = null

      if (res.pendingApprovals.length > 0) {
        pendingApprovals = mergePendingApprovals(pendingApprovals, res.pendingApprovals)
        logApprovalDetails(res.pendingApprovals)
      } else if (res.failed.length === 0) {
        pendingApprovals = pendingApprovals.filter((p) => p.action === 'update')
      }
      await savePersistedMeta()

      const summary = formatPullSummary(res)
      log(summary)
      await refreshStatus()
      await showNotification(
        res.pendingApprovals.length > 0
          ? `Orca 插件同步 · Pull（${res.pendingApprovals.length} 项待审批）`
          : 'Orca 插件同步 · Pull',
        summary
      )
      return summary
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      lastError = msg
      log(`pullNow failed: ${msg}`)
      await updateStatusBar()
      await showNotification('Orca 插件同步 · Pull 失败', msg)
      throw err
    }
  })

  orca.commands.register('orca-plugin-sync.checkUpdates', async () => {
    currentSettings = await readPluginSettings(orca)
    try {
      const service = createService(currentSettings)
      const { update } = await service.updateAll({ pushAfter: false })
      lastError = null

      if (update.pendingApprovals.length > 0) {
        pendingApprovals = mergePendingApprovals(pendingApprovals, update.pendingApprovals)
        logApprovalDetails(update.pendingApprovals)
      } else {
        pendingApprovals = pendingApprovals.filter((p) => p.action !== 'update')
      }
      await savePersistedMeta()

      const status = await refreshStatus()
      const summary = formatCheckUpdatesSummary(status, update)
      log(summary)
      await showNotification(
        update.pendingApprovals.length > 0
          ? `Orca 插件同步 · 检查更新（${update.pendingApprovals.length} 项待审批）`
          : 'Orca 插件同步 · 检查差异与更新',
        summary
      )
      return summary
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      lastError = msg
      log(`checkUpdates failed: ${msg}`)
      await updateStatusBar()
      await showNotification('Orca 插件同步 · 检查更新失败', msg)
      throw err
    }
  })

  // ---------------------------------------------------------------------------
  // Lifecycle & Settings watcher
  // ---------------------------------------------------------------------------

  orca.settings.onDidChange(() => {
    void (async () => {
      currentSettings = await readPluginSettings(orca)
      configureTimer(currentSettings)
      lastStatusBarSig = ''
      await refreshStatus()
    })()
  })

  void (async () => {
    await loadPersistedMeta()
    currentSettings = await readPluginSettings(orca)
    configureTimer(currentSettings)
    if (!deps.disableTimers) {
      const delay = deps.initialCheckDelayMs ?? 300
      if (delay <= 0) {
        void refreshStatus()
      } else {
        initialTimer = setTimeout(() => {
          initialTimer = null
          if (!disposed) void refreshStatus()
        }, delay)
        initialTimer.unref?.()
      }
    }
  })()

  activeCleanup = () => {
    disposed = true
    if (initialTimer) {
      clearTimeout(initialTimer)
      initialTimer = null
    }
    if (checkIntervalTimer) {
      clearInterval(checkIntervalTimer)
      checkIntervalTimer = null
    }
    activeIntervalMs = 0
  }
}
