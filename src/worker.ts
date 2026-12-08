import type { OrcaWorkerApi } from 'orca/worker'
import {
  defaultCommandRunner,
  parseJsonSafe,
  resolveBinaryPath,
  type CommandRunner
} from './core/command-runner.ts'
import { OrcaPluginSyncService } from './core/service.ts'
import type {
  PendingApprovalItem,
  PullExecutionResult,
  SyncStatusReport,
  UpdateAllResult
} from './core/types.ts'
import type {
  LastActionSummary,
  PluginSyncSettings,
  SyncApproveInput,
  SyncCheckUpdatesInput,
  SyncDismissApprovalInput,
  SyncGetStateInput,
  SyncPanelState,
  SyncPullInput,
  SyncPushInput
} from './protocol.ts'

export const PANEL_ID = 'orca-plugin-sync'
export const STATUS_BAR_ITEM_ID = 'orca-plugin-sync-status'
export const STORAGE_KEY_META = 'orca-plugin-sync.meta.v1'

export const DEFAULT_CHECK_INTERVAL_MINUTES = 60
export const MIN_CHECK_INTERVAL_MINUTES = 10
export const MAX_CHECK_INTERVAL_MINUTES = 1440

export interface WorkerDeps {
  runner?: CommandRunner
  lockFilePath?: string | null
  now?: () => Date
  hostName?: string
  disableTimers?: boolean
  initialCheckDelayMs?: number
}

export interface StatusBarRender {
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
    autoCheckEnabled,
    autoCheckIntervalMinutes,
    autoUpdateSafePlugins,
    orcaCliPath,
    ghCliPath,
    environment
  ] = await Promise.all([
    safeGet('syncRepo'),
    safeGet('autoCheckEnabled'),
    safeGet('autoCheckIntervalMinutes'),
    safeGet('autoUpdateSafePlugins'),
    safeGet('orcaCliPath'),
    safeGet('ghCliPath'),
    safeGet('environment')
  ])

  return {
    syncRepo: typeof syncRepo === 'string' ? syncRepo.trim() : '',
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
  error: string | null
): StatusBarRender {
  if (pendingApprovals.length > 0) {
    const names = pendingApprovals
      .slice(0, 3)
      .map((p) => p.displayName)
      .join('、')
    return {
      text: `待审批 ${pendingApprovals.length}`,
      icon: 'warning',
      tone: 'warning',
      tooltip: `Orca 插件同步：有 ${pendingApprovals.length} 项安全授权待确认（${names}），点击打开面板查看权限明细`
    }
  }

  if (error) {
    return {
      text: '同步异常',
      icon: 'warning',
      tone: 'danger',
      tooltip: `Orca 插件同步检查失败：${error}`
    }
  }

  if (!status) {
    return {
      text: '插件同步',
      icon: 'cloud',
      tone: 'neutral',
      tooltip: 'Orca 插件同步：正在检查同步状态…'
    }
  }

  if (!status.ghAuthenticated && !status.repo) {
    return {
      text: '未登录 gh',
      icon: 'warning',
      tone: 'warning',
      tooltip: 'Orca 插件同步：请先运行 `gh auth login` 登录 GitHub 账号'
    }
  }

  if (!status.repoExists || !status.remoteManifestExists) {
    return {
      text: '待初始化',
      icon: 'cloud',
      tone: 'accent',
      tooltip: `Orca 插件同步：仓库 ${status.repo || ''} 尚未初始化或无 manifest.json，点击打开面板初始化/推送`
    }
  }

  if (status.diff) {
    if (status.diff.summary.pullChangesCount > 0) {
      return {
        text: `待拉取 ${status.diff.summary.pullChangesCount}`,
        icon: 'download',
        tone: 'accent',
        tooltip: `Orca 插件同步 (${status.repo})：远端有 ${status.diff.summary.pullChangesCount} 项变更可拉取，点击查看差异`
      }
    }
    if (status.diff.summary.pushChangesCount > 0) {
      return {
        text: `待推送 ${status.diff.summary.pushChangesCount}`,
        icon: 'upload',
        tone: 'accent',
        tooltip: `Orca 插件同步 (${status.repo})：本机有 ${status.diff.summary.pushChangesCount} 项未推送变更，点击打开面板`
      }
    }
  }

  return {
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

  let currentState: SyncPanelState = {
    status: null,
    settings: {
      syncRepo: '',
      autoCheckEnabled: true,
      autoCheckIntervalMinutes: DEFAULT_CHECK_INTERVAL_MINUTES,
      autoUpdateSafePlugins: false,
      orcaCliPath: '',
      ghCliPath: '',
      environment: ''
    },
    pendingApprovals: [],
    lastAction: null,
    lastSyncAt: null,
    lastUpdateResult: null,
    lastPullResult: null,
    error: null,
    busy: false
  }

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

  const loadPersistedMeta = async (): Promise<void> => {
    try {
      const saved = (await orca.storage.get(STORAGE_KEY_META)) as PersistedMeta | null
      if (saved && typeof saved === 'object') {
        if (typeof saved.lastSyncAt === 'string') {
          currentState.lastSyncAt = saved.lastSyncAt
        }
        if (Array.isArray(saved.pendingApprovals)) {
          currentState.pendingApprovals = saved.pendingApprovals
        }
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
        lastSyncAt: currentState.lastSyncAt,
        pendingApprovals: currentState.pendingApprovals,
        lastNotifiedApprovalSig
      }
      await orca.storage.set(STORAGE_KEY_META, toJsonSafe(payload) as never)
    } catch {
      // ignore storage errors
    }
  }

  const broadcastState = () => {
    if (disposed) return
    try {
      orca.panels.post('sync.stateUpdated', toJsonSafe(currentState) as never)
    } catch {
      // no open panels
    }
  }

  const updateStatusBar = async () => {
    if (disposed) return
    if (typeof orca.host?.call !== 'function') return
    if (typeof orca.host.has === 'function' && !orca.host.has('statusBar.update')) return

    const payload = buildStatusBarPayload(
      currentState.status,
      currentState.pendingApprovals,
      currentState.error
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

    if (typeof orca.host?.call !== 'function') return
    if (typeof orca.host.has === 'function' && !orca.host.has('notifications.show')) return
    try {
      await orca.host.call('notifications.show', {
        title: `Orca 插件同步：${items.length} 项待安全审批`,
        body: `${items.map((i) => i.displayName).slice(0, 3).join('、')} 需要确认权限指纹后才能应用。请在「Orca 插件同步」面板中查看。`
      })
    } catch {
      // notification permission optional
    }
  }

  const setLastAction = (kind: LastActionSummary['kind'], ok: boolean, summary: string) => {
    currentState.lastAction = {
      kind,
      at: nowFn().toISOString(),
      ok,
      summary
    }
  }

  const refreshStatus = async (announceAction = false): Promise<SyncPanelState> => {
    const settings = await readPluginSettings(orca)
    currentState.settings = settings
    currentState.busy = true
    broadcastState()

    try {
      const service = createService(settings)
      const status = await service.getStatus()
      currentState.status = status
      currentState.error = null
      if (announceAction) {
        setLastAction('refresh', true, `已刷新状态（${status.local.plugins.length} 个本机插件）`)
      }
      log(`status refreshed: repo=${status.repo || 'none'}, plugins=${status.local.plugins.length}`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      currentState.error = msg
      if (announceAction) setLastAction('refresh', false, msg)
      log(`status refresh failed: ${msg}`)
    } finally {
      currentState.busy = false
      await updateStatusBar()
      broadcastState()
    }
    return toJsonSafe(currentState)
  }

  const runBackgroundCheck = async (): Promise<void> => {
    if (disposed) return
    const settings = await readPluginSettings(orca)
    currentState.settings = settings
    configureTimer(settings)
    if (!settings.autoCheckEnabled) {
      await updateStatusBar()
      return
    }

    // Optional safe background update (NEVER auto-approves!)
    if (settings.autoUpdateSafePlugins) {
      try {
        const service = createService(settings)
        const { update } = await service.updateAll({ pushAfter: false })
        currentState.lastUpdateResult = update
        if (update.pendingApprovals.length > 0) {
          currentState.pendingApprovals = mergePendingApprovals(
            currentState.pendingApprovals,
            update.pendingApprovals
          )
          await savePersistedMeta()
          await notifyPendingApprovalsIfNew(currentState.pendingApprovals)
        }
        log(
          `background safe update: updated=${update.updated.length}, pendingApprovals=${update.pendingApprovals.length}, failed=${update.failed.length}`
        )
      } catch (err) {
        log(`background safe update failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    await refreshStatus(false)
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

  // ---------------------------------------------------------------------------
  // Panel IPC handlers
  // ---------------------------------------------------------------------------

  orca.panels.handle('sync.getState', async (input?: unknown) => {
    const req = (input && typeof input === 'object' ? input : {}) as SyncGetStateInput
    if (req.force || !currentState.status) {
      return refreshStatus(Boolean(req.force))
    }
    currentState.settings = await readPluginSettings(orca)
    return toJsonSafe(currentState)
  })

  orca.panels.handle('sync.initRepo', async () => {
    const settings = await readPluginSettings(orca)
    currentState.settings = settings
    currentState.busy = true
    broadcastState()

    try {
      const service = createService(settings)
      const result = await service.init({ seedFromLocal: true })
      currentState.lastSyncAt = nowFn().toISOString()
      await savePersistedMeta()
      setLastAction(
        'init',
        true,
        `${result.createdRepo ? '已创建私有同步仓' : '已检查私有同步仓'} ${result.repo}`
      )
      const state = await refreshStatus(false)
      return toJsonSafe({ state, result })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      currentState.error = msg
      currentState.busy = false
      setLastAction('init', false, msg)
      await updateStatusBar()
      broadcastState()
      throw err
    }
  })

  orca.panels.handle('sync.push', async (input?: unknown) => {
    const req = (input && typeof input === 'object' ? input : {}) as SyncPushInput
    const settings = await readPluginSettings(orca)
    currentState.settings = settings
    currentState.busy = true
    broadcastState()

    try {
      const service = createService(settings)
      const result = await service.push({
        force: Boolean(req.force),
        dryRun: Boolean(req.dryRun)
      })
      if (result.pushed) {
        currentState.lastSyncAt = nowFn().toISOString()
        await savePersistedMeta()
      }
      const summary = result.pushed
        ? `已推送 ${result.manifest.plugins.length} 个插件清单到 ${result.repo}`
        : result.skippedReason === 'no_changes'
          ? `远端 ${result.repo} 清单无实质变化，已跳过空提交`
          : `演练模式：将推送 ${result.manifest.plugins.length} 个插件到 ${result.repo}`
      setLastAction('push', true, summary)
      const state = await refreshStatus(false)
      return toJsonSafe({ state, result })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      currentState.error = msg
      currentState.busy = false
      setLastAction('push', false, msg)
      await updateStatusBar()
      broadcastState()
      throw err
    }
  })

  orca.panels.handle('sync.pull', async (input?: unknown) => {
    const req = (input && typeof input === 'object' ? input : {}) as SyncPullInput
    const settings = await readPluginSettings(orca)
    currentState.settings = settings
    currentState.busy = true
    broadcastState()

    try {
      const service = createService(settings)
      const result: PullExecutionResult = await service.pull({
        dryRun: Boolean(req.dryRun),
        prune: Boolean(req.prune),
        pruneKeys: Array.isArray(req.pruneKeys) ? req.pruneKeys.map(String) : undefined
      })
      currentState.lastPullResult = result
      if (!result.dryRun) {
        currentState.lastSyncAt = nowFn().toISOString()
        if (result.pendingApprovals.length > 0) {
          currentState.pendingApprovals = mergePendingApprovals(
            currentState.pendingApprovals,
            result.pendingApprovals
          )
          await notifyPendingApprovalsIfNew(currentState.pendingApprovals)
        }
        await savePersistedMeta()
      }
      const summary = result.dryRun
        ? `预览 Pull：${result.plan.summary.pullChangesCount} 项变更`
        : `Pull 完成：应用 ${result.applied.length} 项，待审批 ${result.pendingApprovals.length} 项，失败 ${result.failed.length} 项`
      setLastAction('pull', result.failed.length === 0, summary)
      const state = await refreshStatus(false)
      return toJsonSafe({ state, result })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      currentState.error = msg
      currentState.busy = false
      setLastAction('pull', false, msg)
      await updateStatusBar()
      broadcastState()
      throw err
    }
  })

  orca.panels.handle('sync.checkUpdates', async (input?: unknown) => {
    const req = (input && typeof input === 'object' ? input : {}) as SyncCheckUpdatesInput
    const settings = await readPluginSettings(orca)
    currentState.settings = settings
    currentState.busy = true
    broadcastState()

    try {
      const service = createService(settings)
      const result = await service.updateAll({ pushAfter: Boolean(req.pushAfter) })
      currentState.lastUpdateResult = result.update
      if (result.update.pendingApprovals.length > 0) {
        currentState.pendingApprovals = mergePendingApprovals(
          currentState.pendingApprovals,
          result.update.pendingApprovals
        )
        await notifyPendingApprovalsIfNew(currentState.pendingApprovals)
      }
      await savePersistedMeta()
      const summary = `更新检查完成：已更新 ${result.update.updated.length}，待审批 ${result.update.pendingApprovals.length}，失败 ${result.update.failed.length}`
      setLastAction('update', result.update.failed.length === 0, summary)
      const state = await refreshStatus(false)
      return toJsonSafe({ state, result })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      currentState.error = msg
      currentState.busy = false
      setLastAction('update', false, msg)
      await updateStatusBar()
      broadcastState()
      throw err
    }
  })

  orca.panels.handle('sync.approve', async (input?: unknown) => {
    const req = (input && typeof input === 'object' ? input : {}) as SyncApproveInput
    if (req.confirmed !== true) {
      throw new Error('Explicit user confirmation is required before approving.')
    }
    const targetItem = currentState.pendingApprovals.find((p) => p.id === req.approvalId)
    if (!targetItem) {
      throw new Error(`Pending approval item not found: ${req.approvalId}`)
    }

    const settings = await readPluginSettings(orca)
    currentState.settings = settings
    currentState.busy = true
    broadcastState()

    try {
      const service = createService(settings)
      const result = await service.approveItem(targetItem, true)
      if (result.ok) {
        currentState.pendingApprovals = currentState.pendingApprovals.filter(
          (p) => p.id !== targetItem.id
        )
        currentState.lastSyncAt = nowFn().toISOString()
        setLastAction('approve', true, `已授权并执行：${targetItem.displayName} (${targetItem.action})`)
      } else if (result.refreshedApproval) {
        currentState.pendingApprovals = currentState.pendingApprovals.map((p) =>
          p.id === targetItem.id ? result.refreshedApproval! : p
        )
        setLastAction(
          'approve',
          false,
          `授权指纹已更新（approval_stale），请重新核对权限后再确认：${targetItem.displayName}`
        )
      } else {
        setLastAction('approve', false, result.message)
      }
      await savePersistedMeta()
      const state = await refreshStatus(false)
      return toJsonSafe({ state, result })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      currentState.error = msg
      currentState.busy = false
      setLastAction('approve', false, msg)
      await updateStatusBar()
      broadcastState()
      throw err
    }
  })

  orca.panels.handle('sync.dismissApproval', async (input?: unknown) => {
    const req = (input && typeof input === 'object' ? input : {}) as SyncDismissApprovalInput
    currentState.pendingApprovals = currentState.pendingApprovals.filter(
      (p) => p.id !== req.approvalId
    )
    await savePersistedMeta()
    await updateStatusBar()
    broadcastState()
    return toJsonSafe(currentState)
  })

  // ---------------------------------------------------------------------------
  // Commands
  // ---------------------------------------------------------------------------

  orca.commands.register('orca-plugin-sync.openPanel', async () => {
    const settings = await readPluginSettings(orca)
    const orcaBin = await resolveBinaryPath(settings.orcaCliPath || undefined, 'orca')
    for (const pluginKey of ['aprilvkuo.orca-plugin-sync', 'local.orca-plugin-sync']) {
      try {
        const res = await runner(
          orcaBin,
          ['plugin', 'open', pluginKey, '--panel', PANEL_ID, '--json'],
          { timeoutMs: 5000 }
        )
        const parsed = parseJsonSafe<{ ok?: boolean }>(res.stdout)
        if (res.exitCode === 0 && parsed?.ok !== false) {
          orca.panels.post('sync.focus', { ts: nowFn().getTime() } as never)
          return '已打开 Orca 插件同步面板'
        }
      } catch {
        // try next key
      }
    }
    orca.panels.post('sync.focus', { ts: nowFn().getTime() } as never)
    return '请在 Orca 右侧边栏打开「Orca 插件同步」面板'
  })

  orca.commands.register('orca-plugin-sync.pushNow', async () => {
    const settings = await readPluginSettings(orca)
    const service = createService(settings)
    const res = await service.push()
    if (res.pushed) {
      currentState.lastSyncAt = nowFn().toISOString()
      await savePersistedMeta()
    }
    await refreshStatus(false)
    return res.pushed
      ? `已推送 ${res.manifest.plugins.length} 个插件清单到 ${res.repo}`
      : `远端 ${res.repo} 无实质变化，已跳过空提交`
  })

  orca.commands.register('orca-plugin-sync.pullNow', async () => {
    const settings = await readPluginSettings(orca)
    const service = createService(settings)
    const res = await service.pull({ prune: false })
    currentState.lastPullResult = res
    if (res.pendingApprovals.length > 0) {
      currentState.pendingApprovals = mergePendingApprovals(
        currentState.pendingApprovals,
        res.pendingApprovals
      )
      await notifyPendingApprovalsIfNew(currentState.pendingApprovals)
    }
    currentState.lastSyncAt = nowFn().toISOString()
    await savePersistedMeta()
    await refreshStatus(false)
    return `Pull 完成：应用 ${res.applied.length} 项，待审批 ${res.pendingApprovals.length} 项，失败 ${res.failed.length} 项`
  })

  orca.commands.register('orca-plugin-sync.checkUpdates', async () => {
    const settings = await readPluginSettings(orca)
    const service = createService(settings)
    const { update } = await service.updateAll({ pushAfter: false })
    currentState.lastUpdateResult = update
    if (update.pendingApprovals.length > 0) {
      currentState.pendingApprovals = mergePendingApprovals(
        currentState.pendingApprovals,
        update.pendingApprovals
      )
      await notifyPendingApprovalsIfNew(currentState.pendingApprovals)
    }
    await savePersistedMeta()
    await refreshStatus(false)
    return `更新检查完成：已更新 ${update.updated.length} 项，待审批 ${update.pendingApprovals.length} 项，失败 ${update.failed.length} 项`
  })

  // ---------------------------------------------------------------------------
  // Lifecycle & Settings watcher
  // ---------------------------------------------------------------------------

  orca.settings.onDidChange(() => {
    void (async () => {
      const settings = await readPluginSettings(orca)
      currentState.settings = settings
      configureTimer(settings)
      await refreshStatus(false)
    })()
  })

  void (async () => {
    await loadPersistedMeta()
    const settings = await readPluginSettings(orca)
    currentState.settings = settings
    configureTimer(settings)
    if (!deps.disableTimers) {
      const delay = deps.initialCheckDelayMs ?? 300
      if (delay <= 0) {
        void refreshStatus(false)
      } else {
        initialTimer = setTimeout(() => {
          initialTimer = null
          if (!disposed) void refreshStatus(false)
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
