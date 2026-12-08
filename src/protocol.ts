import type {
  ApproveExecutionResult,
  InitRepoResult,
  PendingApprovalItem,
  PullExecutionResult,
  PushResult,
  SyncStatusReport,
  UpdateAllResult
} from './core/types.ts'

export interface PluginSyncSettings {
  syncRepo: string
  autoCheckEnabled: boolean
  autoCheckIntervalMinutes: number
  autoUpdateSafePlugins: boolean
  orcaCliPath: string
  ghCliPath: string
  environment: string
}

export interface LastActionSummary {
  kind: 'refresh' | 'init' | 'push' | 'pull' | 'update' | 'approve'
  at: string
  ok: boolean
  summary: string
}

export interface SyncPanelState {
  status: SyncStatusReport | null
  settings: PluginSyncSettings
  pendingApprovals: PendingApprovalItem[]
  lastAction: LastActionSummary | null
  lastSyncAt: string | null
  lastUpdateResult: UpdateAllResult | null
  lastPullResult: PullExecutionResult | null
  error: string | null
  busy: boolean
}

export interface SyncGetStateInput {
  force?: boolean
}

export interface SyncPushInput {
  force?: boolean
  dryRun?: boolean
}

export interface SyncPullInput {
  dryRun?: boolean
  prune?: boolean
  pruneKeys?: string[]
}

export interface SyncCheckUpdatesInput {
  pushAfter?: boolean
}

export interface SyncApproveInput {
  approvalId: string
  confirmed: boolean
}

export interface SyncDismissApprovalInput {
  approvalId: string
}

export interface SyncActionResponse<T> {
  state: SyncPanelState
  result: T
}

export type SyncInitResponse = SyncActionResponse<InitRepoResult>
export type SyncPushResponse = SyncActionResponse<PushResult>
export type SyncPullResponse = SyncActionResponse<PullExecutionResult>
export type SyncCheckUpdatesResponse = SyncActionResponse<{
  update: UpdateAllResult
  push?: PushResult | null
}>
export type SyncApproveResponse = SyncActionResponse<ApproveExecutionResult>
