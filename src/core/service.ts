import { collectLocalSnapshot } from './collector.ts'
import type { CommandRunner } from './command-runner.ts'
import { computeSyncDiff } from './diff.ts'
import { approvePendingItem, executePullPlan, runPluginUpdateAll } from './executor.ts'
import { GitHubSyncStore } from './github-store.ts'
import type {
  ApproveExecutionResult,
  InitRepoResult,
  PendingApprovalItem,
  PullExecutionResult,
  PushResult,
  SyncRuntimeOptions,
  SyncStatusReport,
  UpdateAllResult
} from './types.ts'

export interface SyncServiceDeps extends SyncRuntimeOptions {
  runner?: CommandRunner
  now?: () => Date
  hostName?: string
}

export class OrcaPluginSyncService {
  private readonly deps: SyncServiceDeps
  private readonly store: GitHubSyncStore

  constructor(deps: SyncServiceDeps = {}) {
    this.deps = deps
    this.store = new GitHubSyncStore({
      ghBin: deps.ghBin,
      runner: deps.runner
    })
  }

  async getStatus(): Promise<SyncStatusReport> {
    const checkedAt = (this.deps.now ? this.deps.now() : new Date()).toISOString()
    const [local, auth] = await Promise.all([
      collectLocalSnapshot({
        orcaBin: this.deps.orcaBin,
        environment: this.deps.environment,
        lockFilePath: this.deps.lockFilePath,
        runner: this.deps.runner,
        now: this.deps.now,
        hostName: this.deps.hostName
      }),
      this.store.getAuthStatus()
    ])

    const warnings = [...local.warnings]

    if (!auth.authenticated && !this.deps.repo?.trim()) {
      return {
        checkedAt,
        ghAuthenticated: false,
        ghLogin: null,
        ghError: auth.error,
        repo: null,
        repoExists: false,
        repoIsPrivate: null,
        repoHtmlUrl: null,
        remoteManifestExists: false,
        remoteUpdatedAt: null,
        remoteUpdatedByHost: null,
        remoteSha: null,
        local,
        diff: null,
        warnings
      }
    }

    let repo: string | null = null
    try {
      if (this.deps.repo?.trim()) {
        const resolved = await this.store.resolveRepoSlug(this.deps.repo)
        repo = resolved.repo
      } else if (auth.authenticated && auth.login) {
        repo = `${auth.login}/orca-plugins-sync`
      } else {
        const resolved = await this.store.resolveRepoSlug(undefined)
        repo = resolved.repo
      }
    } catch (err) {
      return {
        checkedAt,
        ghAuthenticated: auth.authenticated,
        ghLogin: auth.login,
        ghError: err instanceof Error ? err.message : String(err),
        repo: null,
        repoExists: false,
        repoIsPrivate: null,
        repoHtmlUrl: null,
        remoteManifestExists: false,
        remoteUpdatedAt: null,
        remoteUpdatedByHost: null,
        remoteSha: null,
        local,
        diff: null,
        warnings
      }
    }

    const repoInfo = await this.store.getRepoInfo(repo)
    if (repoInfo.exists && repoInfo.isPrivate === false) {
      warnings.push(
        `Warning: Sync repository ${repo} is PUBLIC. Switch it to private to keep your plugin inventory private.`
      )
    }

    if (!repoInfo.exists) {
      return {
        checkedAt,
        ghAuthenticated: auth.authenticated,
        ghLogin: auth.login,
        ghError: auth.error,
        repo: repoInfo.repo,
        repoExists: false,
        repoIsPrivate: null,
        repoHtmlUrl: repoInfo.htmlUrl,
        remoteManifestExists: false,
        remoteUpdatedAt: null,
        remoteUpdatedByHost: null,
        remoteSha: null,
        local,
        diff: null,
        warnings
      }
    }

    const remote = await this.store.readManifest(repoInfo.repo)
    const diff = remote.exists && remote.manifest ? computeSyncDiff(local, remote.manifest) : null

    return {
      checkedAt,
      ghAuthenticated: auth.authenticated,
      ghLogin: auth.login,
      ghError: auth.error,
      repo: repoInfo.repo,
      repoExists: true,
      repoIsPrivate: repoInfo.isPrivate,
      repoHtmlUrl: repoInfo.htmlUrl,
      remoteManifestExists: remote.exists,
      remoteUpdatedAt: remote.manifest?.updatedAt ?? null,
      remoteUpdatedByHost: remote.manifest?.updatedByHost ?? null,
      remoteSha: remote.sha,
      local,
      diff,
      warnings
    }
  }

  async init(options: { seedFromLocal?: boolean } = {}): Promise<InitRepoResult> {
    const { repo } = await this.store.resolveRepoSlug(this.deps.repo)
    let initialManifest
    if (options.seedFromLocal) {
      const local = await collectLocalSnapshot({
        orcaBin: this.deps.orcaBin,
        environment: this.deps.environment,
        lockFilePath: this.deps.lockFilePath,
        runner: this.deps.runner,
        now: this.deps.now,
        hostName: this.deps.hostName
      })
      initialManifest = local.manifest
    }
    return this.store.initRepo(repo, { initialManifest })
  }

  async push(options: { dryRun?: boolean; force?: boolean } = {}): Promise<PushResult> {
    const { repo } = await this.store.resolveRepoSlug(this.deps.repo)
    const local = await collectLocalSnapshot({
      orcaBin: this.deps.orcaBin,
      environment: this.deps.environment,
      lockFilePath: this.deps.lockFilePath,
      runner: this.deps.runner,
      now: this.deps.now,
      hostName: this.deps.hostName
    })
    return this.store.writeManifest(repo, local.manifest, {
      dryRun: options.dryRun,
      force: options.force,
      warnings: local.warnings
    })
  }

  async pull(
    options: { dryRun?: boolean; prune?: boolean; pruneKeys?: string[] } = {}
  ): Promise<PullExecutionResult> {
    const { repo } = await this.store.resolveRepoSlug(this.deps.repo)
    const [local, remote] = await Promise.all([
      collectLocalSnapshot({
        orcaBin: this.deps.orcaBin,
        environment: this.deps.environment,
        lockFilePath: this.deps.lockFilePath,
        runner: this.deps.runner,
        now: this.deps.now,
        hostName: this.deps.hostName
      }),
      this.store.readManifest(repo)
    ])

    if (!remote.exists || !remote.manifest) {
      throw new Error(
        `No manifest.json found in ${repo}. Run \`orca-plugin-sync init\` or \`orca-plugin-sync push\` first.`
      )
    }

    const plan = computeSyncDiff(local, remote.manifest, {
      prune: options.prune,
      pruneKeys: options.pruneKeys
    })

    return executePullPlan(plan, {
      dryRun: options.dryRun,
      orcaBin: this.deps.orcaBin,
      environment: this.deps.environment,
      runner: this.deps.runner,
      now: this.deps.now
    })
  }

  async updateAll(
    options: { pushAfter?: boolean } = {}
  ): Promise<{ update: UpdateAllResult; push?: PushResult | null }> {
    const update = await runPluginUpdateAll({
      orcaBin: this.deps.orcaBin,
      environment: this.deps.environment,
      runner: this.deps.runner,
      now: this.deps.now
    })

    let push: PushResult | null = null
    if (options.pushAfter) {
      push = await this.push()
    }
    return { update, push }
  }

  async approveItem(
    item: PendingApprovalItem,
    userConfirmed: boolean
  ): Promise<ApproveExecutionResult> {
    return approvePendingItem(item, {
      orcaBin: this.deps.orcaBin,
      environment: this.deps.environment,
      runner: this.deps.runner,
      now: this.deps.now,
      userConfirmed
    })
  }
}
