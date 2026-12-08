import { createInterface } from 'node:readline/promises'
import type { CommandRunner } from './core/command-runner.ts'
import { OrcaPluginSyncService } from './core/service.ts'
import type {
  ApproveExecutionResult,
  PendingApprovalItem,
  PullExecutionResult,
  SyncDiffPlan,
  SyncStatusReport,
  UpdateAllResult
} from './core/types.ts'

export interface ParsedCliArgs {
  command: 'status' | 'init' | 'push' | 'pull' | 'update' | 'help'
  repo?: string
  environment?: string
  orcaBin?: string
  ghBin?: string
  json: boolean
  dryRun: boolean
  force: boolean
  prune: boolean
  interactive: boolean
  pushAfter: boolean
  help: boolean
}

export interface CliIO {
  stdout: (text: string) => void
  stderr: (text: string) => void
  confirm?: (question: string) => Promise<boolean>
  runner?: CommandRunner
  lockFilePath?: string | null
  now?: () => Date
  hostName?: string
}

const USAGE_TEXT = `orca-plugin-sync — Account-bound remote sync for Orca plugins & catalogs

Usage:
  orca-plugin-sync <command> [options]

Commands:
  status      Show GitHub account, private sync repo state, and local/remote diff
  init        Check/create private GitHub sync repo (<login>/orca-plugins-sync) & skeleton files
  push        Collect sanitized local manifest and push to private GitHub repo
  pull        Pull remote manifest and incrementally align catalogs, plugins & enable state
  update      Run \`orca plugin update --all --json\`, summarize updates & pending approvals

Options:
  --repo <owner/repo>         Override sync repository (default: <gh-login>/orca-plugins-sync)
  --environment <selector>    Target paired Orca environment (passed through to orca CLI)
  --orca-bin <path>           Override orca CLI executable path
  --gh-bin <path>             Override gh CLI executable path
  --dry-run                   Preview push/pull actions without mutating anything
  --force                     Push even if manifest content has no semantic changes
  --prune                     (pull only) Explicitly uninstall local-only plugins absent from remote
  --interactive               (pull only) Prompt to confirm and execute pending --approve items one by one
  --push                      (update only) Push updated manifest to remote repo after updating
  --json                      Output machine-readable JSON
  -h, --help                  Show this help message

Exit codes:
  0  Success
  1  Error or failed action
  3  Pending Orca security approvals remain (run the printed --approve command or --interactive)
`

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const result: ParsedCliArgs = {
    command: 'help',
    json: false,
    dryRun: false,
    force: false,
    prune: false,
    interactive: false,
    pushAfter: false,
    help: false
  }

  const positionals: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const nextValue = (): string => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for option ${arg}`)
      }
      i++
      return argv[i]
    }

    if (arg === '-h' || arg === '--help') {
      result.help = true
    } else if (arg === '--json') {
      result.json = true
    } else if (arg === '--dry-run') {
      result.dryRun = true
    } else if (arg === '--force') {
      result.force = true
    } else if (arg === '--prune') {
      result.prune = true
    } else if (arg === '--interactive' || arg === '-i') {
      result.interactive = true
    } else if (arg === '--push') {
      result.pushAfter = true
    } else if (arg === '--repo') {
      result.repo = nextValue()
    } else if (arg.startsWith('--repo=')) {
      result.repo = arg.slice('--repo='.length)
    } else if (arg === '--environment') {
      result.environment = nextValue()
    } else if (arg.startsWith('--environment=')) {
      result.environment = arg.slice('--environment='.length)
    } else if (arg === '--orca-bin') {
      result.orcaBin = nextValue()
    } else if (arg.startsWith('--orca-bin=')) {
      result.orcaBin = arg.slice('--orca-bin='.length)
    } else if (arg === '--gh-bin') {
      result.ghBin = nextValue()
    } else if (arg.startsWith('--gh-bin=')) {
      result.ghBin = arg.slice('--gh-bin='.length)
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`)
    } else {
      positionals.push(arg)
    }
  }

  const cmd = positionals[0]
  if (!cmd || result.help) {
    result.command = 'help'
    return result
  }

  if (cmd === 'status' || cmd === 'init' || cmd === 'push' || cmd === 'pull' || cmd === 'update') {
    result.command = cmd
    return result
  }
  throw new Error(`Unknown command: ${cmd}`)
}

function formatDiffLines(diff: SyncDiffPlan): string[] {
  const lines: string[] = []
  if (diff.summary.inSync) {
    lines.push('  ✓ In sync (no pending pull/push changes)')
  }
  if (diff.catalogsToAdd.length > 0) {
    lines.push(`  + Catalogs to add (${diff.catalogsToAdd.length}):`)
    for (const c of diff.catalogsToAdd) {
      lines.push(`      - ${c.name || c.url} (${c.url} @ ${c.ref})`)
    }
  }
  if (diff.pluginsToInstall.length > 0) {
    lines.push(`  + Plugins to install (${diff.pluginsToInstall.length}):`)
    for (const p of diff.pluginsToInstall) {
      lines.push(`      - ${p.pluginKey} (${p.name} v${p.version}, ${p.source.kind}, enabled=${p.enabled})`)
    }
  }
  if (diff.pluginsToUpdate.length > 0) {
    lines.push(`  ↑ Plugins to update (${diff.pluginsToUpdate.length}):`)
    for (const u of diff.pluginsToUpdate) {
      lines.push(`      - ${u.pluginKey} (${u.localVersion} -> ${u.remoteVersion}, ${u.reason})`)
    }
  }
  if (diff.pluginsToEnable.length > 0) {
    lines.push(`  ● Plugins to enable (${diff.pluginsToEnable.length}):`)
    for (const e of diff.pluginsToEnable) {
      lines.push(`      - ${e.pluginKey} (${e.name})`)
    }
  }
  if (diff.pluginsToDisable.length > 0) {
    lines.push(`  ○ Plugins to disable (${diff.pluginsToDisable.length}):`)
    for (const d of diff.pluginsToDisable) {
      lines.push(`      - ${d.pluginKey} (${d.name})${d.afterInstall ? ' [after install]' : ''}`)
    }
  }
  if (diff.pluginsToUninstall.length > 0) {
    lines.push(`  - Plugins to uninstall (--prune) (${diff.pluginsToUninstall.length}):`)
    for (const u of diff.pluginsToUninstall) {
      lines.push(`      - ${u.pluginKey} (${u.name} v${u.version})`)
    }
  } else if (diff.localOnlyPlugins.length > 0) {
    lines.push(
      `  • Local-only plugins kept (${diff.localOnlyPlugins.length}; pass --prune to uninstall):`
    )
    for (const lp of diff.localOnlyPlugins) {
      lines.push(`      - ${lp.pluginKey} (${lp.name} v${lp.version})`)
    }
  }
  if (diff.skippedUnsyncable.length > 0) {
    lines.push(`  ! Skipped unsyncable plugins (${diff.skippedUnsyncable.length}):`)
    for (const s of diff.skippedUnsyncable) {
      lines.push(`      - ${s.pluginKey} (${s.name}, ${s.kind}): ${s.reason}`)
    }
  }
  return lines
}

function formatApprovalBlock(item: PendingApprovalItem, index: number): string[] {
  const lines: string[] = []
  lines.push(
    `  [${index + 1}] ${item.kind.toUpperCase()} ${item.action}: ${item.displayName} (${item.target})${item.version ? ` v${item.version}` : ''}`
  )
  if (item.execution) {
    lines.push(`      Execution: ${item.execution}${item.executionDescription ? ` — ${item.executionDescription}` : ''}`)
  }
  if (item.capabilities.length > 0) {
    lines.push('      Capabilities:')
    for (const cap of item.capabilities) {
      lines.push(`        • ${cap.kind}: ${cap.description}`)
    }
  }
  if (item.contributions.length > 0) {
    const contribSummary = item.contributions.map((c) => `${c.kind}:${c.name}`).join(', ')
    lines.push(`      Contributes: ${contribSummary}`)
  }
  if (item.catalogGrants && item.catalogGrants.length > 0) {
    lines.push('      Catalog permissions:')
    for (const g of item.catalogGrants) {
      lines.push(`        • ${g}`)
    }
  }
  if (item.why) {
    lines.push(`      Why: ${item.why}`)
  }
  lines.push(`      Fingerprint: ${item.fingerprint}`)
  lines.push(`      Approve cmd: ${item.approveCommand}`)
  return lines
}

function formatStatusText(report: SyncStatusReport): string {
  const lines: string[] = []
  lines.push('=== Orca Plugin Sync Status ===')
  lines.push(
    `GitHub account : ${report.ghAuthenticated ? `@${report.ghLogin}` : `NOT AUTHENTICATED (${report.ghError || 'run gh auth login'})`}`
  )
  lines.push(
    `Sync repository: ${report.repo || '(unresolved)'}${report.repoExists ? (report.repoIsPrivate ? ' [private]' : ' [PUBLIC - WARNING]') : ' [not created yet]'}`
  )
  if (report.ghError && report.ghAuthenticated) {
    lines.push(`Repo error     : ${report.ghError}`)
  }
  if (report.remoteManifestExists) {
    lines.push(
      `Remote manifest: updated ${report.remoteUpdatedAt || 'unknown'} by ${report.remoteUpdatedByHost || 'unknown'}`
    )
  } else if (report.repoExists) {
    lines.push('Remote manifest: missing (run `orca-plugin-sync push` to create)')
  }
  lines.push(
    `Local plugins  : ${report.local.plugins.length} total (${report.local.catalogs.filter((c) => !c.official).length} custom catalogs, lockFile=${report.local.lockFileUsed ? 'yes' : 'no'})`
  )
  if (report.diff) {
    lines.push('')
    lines.push('Diff (remote -> local):')
    lines.push(...formatDiffLines(report.diff))
  }
  if (report.warnings.length > 0) {
    lines.push('')
    lines.push('Warnings:')
    for (const w of report.warnings) lines.push(`  ! ${w}`)
  }
  return `${lines.join('\n')}\n`
}

function formatPullText(
  pullRes: PullExecutionResult,
  approvalsExecuted: ApproveExecutionResult[]
): string {
  const lines: string[] = []
  lines.push(pullRes.dryRun ? '=== Orca Plugin Sync Pull (DRY RUN) ===' : '=== Orca Plugin Sync Pull ===')
  lines.push(...formatDiffLines(pullRes.plan))

  if (!pullRes.dryRun) {
    lines.push('')
    lines.push(`Applied actions: ${pullRes.applied.length}`)
    for (const a of pullRes.applied) {
      lines.push(`  ✓ [${a.action}] ${a.target} (${a.displayName})${a.detail ? ` — ${a.detail}` : ''}`)
    }
    if (approvalsExecuted.length > 0) {
      lines.push(`Interactive approvals attempted: ${approvalsExecuted.length}`)
      for (const ar of approvalsExecuted) {
        lines.push(`  ${ar.ok ? '✓' : '✗'} ${ar.item.target}: ${ar.message}`)
      }
    }
    if (pullRes.pendingApprovals.length > 0) {
      lines.push('')
      lines.push(`Pending security approvals (${pullRes.pendingApprovals.length}):`)
      pullRes.pendingApprovals.forEach((item, idx) => {
        lines.push(...formatApprovalBlock(item, idx))
      })
      lines.push('')
      lines.push('Run the printed `orca plugin ... --approve <fingerprint>` commands above, or re-run with `--interactive`.')
    }
    if (pullRes.failed.length > 0) {
      lines.push('')
      lines.push(`Failed actions (${pullRes.failed.length}):`)
      for (const f of pullRes.failed) {
        lines.push(`  ✗ [${f.action}] ${f.target} (${f.code}): ${f.message}`)
      }
    }
  }
  return `${lines.join('\n')}\n`
}

function formatUpdateText(updateRes: UpdateAllResult): string {
  const lines: string[] = []
  lines.push('=== Orca Plugin Update (--all) ===')
  lines.push(`Updated: ${updateRes.updated.length}, Up-to-date: ${updateRes.upToDateCount}, Pending approvals: ${updateRes.pendingApprovals.length}, Failed: ${updateRes.failed.length}`)
  for (const u of updateRes.updated) {
    lines.push(`  ✓ ${u.pluginKey}${u.fromVersion && u.toVersion ? ` (${u.fromVersion} -> ${u.toVersion})` : ''}`)
  }
  if (updateRes.pendingApprovals.length > 0) {
    lines.push('')
    lines.push('Pending approvals (never auto-approved):')
    updateRes.pendingApprovals.forEach((item, idx) => {
      lines.push(...formatApprovalBlock(item, idx))
    })
  }
  if (updateRes.failed.length > 0) {
    lines.push('')
    lines.push('Failed updates:')
    for (const f of updateRes.failed) {
      lines.push(`  ✗ ${f.target} (${f.code}): ${f.message}`)
    }
  }
  return `${lines.join('\n')}\n`
}

async function defaultPromptConfirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    return false
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    const answer = await rl.question(question)
    const trimmed = answer.trim().toLowerCase()
    return trimmed === 'y' || trimmed === 'yes'
  } finally {
    rl.close()
  }
}

export async function runCli(
  argv: string[],
  io: CliIO = {
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s)
  }
): Promise<number> {
  let parsed: ParsedCliArgs
  try {
    parsed = parseCliArgs(argv)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (argv.includes('--json')) {
      io.stdout(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`)
    } else {
      io.stderr(`Error: ${message}\n\n${USAGE_TEXT}`)
    }
    return 1
  }

  if (parsed.command === 'help') {
    io.stdout(USAGE_TEXT)
    return 0
  }

  const service = new OrcaPluginSyncService({
    repo: parsed.repo,
    environment: parsed.environment,
    orcaBin: parsed.orcaBin,
    ghBin: parsed.ghBin,
    runner: io.runner,
    lockFilePath: io.lockFilePath,
    now: io.now,
    hostName: io.hostName
  })

  try {
    if (parsed.command === 'status') {
      const report = await service.getStatus()
      if (parsed.json) {
        io.stdout(`${JSON.stringify({ ok: true, result: report }, null, 2)}\n`)
      } else {
        io.stdout(formatStatusText(report))
      }
      return report.ghAuthenticated ? 0 : 1
    }

    if (parsed.command === 'init') {
      const res = await service.init({ seedFromLocal: false })
      if (parsed.json) {
        io.stdout(`${JSON.stringify({ ok: true, result: res }, null, 2)}\n`)
      } else {
        io.stdout(
          [
            `Repository : ${res.repo} (${res.isPrivate ? 'private' : 'PUBLIC'})`,
            `Repo action: ${res.createdRepo ? 'created' : 'already existed'}`,
            `Created    : ${res.filesCreated.join(', ') || '(none)'}`,
            `Existing   : ${res.filesSkipped.join(', ') || '(none)'}`,
            `URL        : ${res.htmlUrl}`
          ].join('\n') + '\n'
        )
      }
      return 0
    }

    if (parsed.command === 'push') {
      const res = await service.push({ dryRun: parsed.dryRun, force: parsed.force })
      if (parsed.json) {
        io.stdout(`${JSON.stringify({ ok: true, result: res }, null, 2)}\n`)
      } else {
        const summary = res.pushed
          ? `Pushed manifest to ${res.repo} (${res.manifest.plugins.length} plugins, commit ${res.commitSha?.slice(0, 7) || 'ok'})`
          : res.skippedReason === 'no_changes'
            ? `No semantic changes to push to ${res.repo} (use --force to force update)`
            : `[DRY RUN] Would push manifest to ${res.repo} (${res.manifest.plugins.length} plugins, ${res.manifest.catalogs.length} custom catalogs)`
        io.stdout(`${summary}\n`)
        if (res.warnings.length > 0) {
          for (const w of res.warnings) io.stdout(`  ! ${w}\n`)
        }
      }
      return 0
    }

    if (parsed.command === 'pull') {
      const res = await service.pull({
        dryRun: parsed.dryRun,
        prune: parsed.prune
      })

      const approvalsExecuted: ApproveExecutionResult[] = []
      const remainingApprovals: PendingApprovalItem[] = []

      if (!parsed.dryRun && parsed.interactive && res.pendingApprovals.length > 0) {
        const confirmFn = io.confirm ?? defaultPromptConfirm
        for (let i = 0; i < res.pendingApprovals.length; i++) {
          const item = res.pendingApprovals[i]
          if (!parsed.json) {
            io.stderr(`${formatApprovalBlock(item, i).join('\n')}\n`)
          }
          const confirmed = await confirmFn(
            `Approve and execute ${item.action} for ${item.displayName} (${item.target})? [y/N] `
          )
          if (!confirmed) {
            remainingApprovals.push(item)
            continue
          }
          const execRes = await service.approveItem(item, true)
          approvalsExecuted.push(execRes)
          if (!execRes.ok) {
            if (execRes.refreshedApproval) {
              remainingApprovals.push(execRes.refreshedApproval)
            } else {
              res.failed.push({
                action: item.action,
                target: item.target,
                displayName: item.displayName,
                code: execRes.errorCode || 'approve_failed',
                message: execRes.message
              })
            }
          }
        }
        res.pendingApprovals = remainingApprovals
      }

      if (parsed.json) {
        io.stdout(
          `${JSON.stringify({ ok: res.failed.length === 0 && res.pendingApprovals.length === 0, result: res, approvalsExecuted }, null, 2)}\n`
        )
      } else {
        io.stdout(formatPullText(res, approvalsExecuted))
      }

      if (res.pendingApprovals.length > 0) return 3
      if (res.failed.length > 0) return 1
      return 0
    }

    if (parsed.command === 'update') {
      const { update, push } = await service.updateAll({ pushAfter: parsed.pushAfter })
      if (parsed.json) {
        io.stdout(
          `${JSON.stringify({ ok: update.failed.length === 0 && update.pendingApprovals.length === 0, result: { update, push } }, null, 2)}\n`
        )
      } else {
        io.stdout(formatUpdateText(update))
        if (push) {
          io.stdout(
            push.pushed
              ? `Pushed updated manifest to ${push.repo} (commit ${push.commitSha?.slice(0, 7) || 'ok'}).\n`
              : `Remote manifest in ${push.repo} had no semantic changes to push.\n`
          )
        }
      }
      if (update.pendingApprovals.length > 0) return 3
      if (update.failed.length > 0) return 1
      return 0
    }

    return 1
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (parsed.json) {
      io.stdout(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`)
    } else {
      io.stderr(`Error: ${message}\n`)
    }
    return 1
  }
}
