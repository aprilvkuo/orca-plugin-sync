;(function () {
  'use strict'

  const REQUEST_TIMEOUT_MS = 60_000

  const ui = {
    state: null,
    loading: true,
    localError: null,
    toast: null,
    activeTab: 'diff', // 'diff' | 'inventory'
    confirmingApprovalId: null,
    selectedPruneKeys: new Set(),
    confirmPrune: false
  }

  function esc(val) {
    if (val === null || val === undefined) return ''
    return String(val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
  }

  function formatTime(iso) {
    if (!iso) return '—'
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return String(iso)
    return d.toLocaleString('zh-CN', {
      hour12: false,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
  }

  async function requestWorker(name, input) {
    if (!window.orca || !window.orca.plugin || typeof window.orca.plugin.request !== 'function') {
      throw new Error('Orca plugin bridge is unavailable in this frame.')
    }
    return window.orca.plugin.request(name, input, { timeoutMs: REQUEST_TIMEOUT_MS })
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text)
      } else {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        document.execCommand('copy')
        document.body.removeChild(ta)
      }
      showToast('已复制到剪贴板', true)
    } catch (err) {
      showToast('复制失败：' + (err && err.message ? err.message : String(err)), false)
    }
  }

  function showToast(text, ok) {
    ui.toast = { text, ok }
    render()
  }

  async function loadState(force) {
    ui.loading = !ui.state
    ui.localError = null
    render()
    try {
      const next = await requestWorker('sync.getState', { force: Boolean(force) })
      ui.state = next
    } catch (err) {
      ui.localError = err && err.message ? err.message : String(err)
    } finally {
      ui.loading = false
      render()
    }
  }

  async function runAction(method, payload) {
    ui.localError = null
    if (ui.state) ui.state = { ...ui.state, busy: true }
    render()
    try {
      const res = await requestWorker(method, payload)
      if (res && res.state) {
        ui.state = res.state
      } else if (res) {
        ui.state = res
      }
      ui.confirmingApprovalId = null
      ui.confirmPrune = false
      if (method === 'sync.pull') {
        ui.selectedPruneKeys.clear()
      }
      if (ui.state && ui.state.lastAction) {
        showToast(ui.state.lastAction.summary, ui.state.lastAction.ok)
      }
    } catch (err) {
      ui.localError = err && err.message ? err.message : String(err)
      if (ui.state) ui.state = { ...ui.state, busy: false }
      render()
    }
  }

  function sourcePill(kind, official) {
    if (official || kind === 'bundled') {
      return '<span class="pill pill-neutral">official / bundled</span>'
    }
    if (kind === 'marketplace') {
      return '<span class="pill pill-accent">marketplace</span>'
    }
    if (kind === 'git') {
      return '<span class="pill pill-success">git</span>'
    }
    return '<span class="pill pill-warning">' + esc(kind || 'local-path') + '</span>'
  }

  function renderPendingApprovals(items, busy) {
    if (!items || items.length === 0) return ''
    const rows = items
      .map((item) => {
        const isConfirming = ui.confirmingApprovalId === item.id
        const caps = (item.capabilities || [])
          .map(
            (c) =>
              '<li><code>' + esc(c.kind) + '</code> — ' + esc(c.description || c.kind) + '</li>'
          )
          .join('')
        const contribs = (item.contributions || [])
          .map((c) => esc(c.kind) + ':' + esc(c.name))
          .join(', ')
        const catGrants = (item.catalogGrants || [])
          .map((g) => '<li>' + esc(g) + '</li>')
          .join('')

        return `
          <div class="item-row">
            <div class="item-top">
              <div>
                <span class="pill pill-warning">${esc(item.kind === 'catalog' ? 'Catalog 授权' : item.action)}</span>
                <span class="item-name">${esc(item.displayName)}</span>
                ${item.version ? '<span class="pill pill-neutral">v' + esc(item.version) + '</span>' : ''}
                ${item.stale ? '<span class="pill pill-danger">指纹已更新</span>' : ''}
              </div>
              <span class="item-key">${esc(item.target)}</span>
            </div>
            ${
              item.execution
                ? '<div class="subtitle">执行级别：<strong>' +
                  esc(item.execution) +
                  '</strong>' +
                  (item.executionDescription ? ' — ' + esc(item.executionDescription) : '') +
                  '</div>'
                : ''
            }
            ${caps ? '<ul class="cap-list">' + caps + '</ul>' : ''}
            ${catGrants ? '<ul class="cap-list">' + catGrants + '</ul>' : ''}
            ${contribs ? '<div class="subtitle">贡献项：' + esc(contribs) + '</div>' : ''}
            ${item.why ? '<div class="subtitle">说明：' + esc(item.why) + '</div>' : ''}
            <div class="code-box">${esc(item.approveCommand)}</div>
            <div class="actions-bar">
              <button class="btn btn-sm" data-action="copy-approve" data-cmd="${esc(item.approveCommand)}">复制命令</button>
              ${
                isConfirming
                  ? ''
                  : '<button class="btn btn-sm btn-warning" data-action="start-confirm-approve" data-id="' +
                    esc(item.id) +
                    '" ' +
                    (busy ? 'disabled' : '') +
                    '>确认授权并执行</button>'
              }
              <button class="btn btn-sm" data-action="dismiss-approval" data-id="${esc(item.id)}" ${busy ? 'disabled' : ''}>暂忽略</button>
            </div>
            ${
              isConfirming
                ? `
              <div class="confirm-strip">
                <div><strong>二次确认：</strong>我已核对上述权限清单与指纹 <code>${esc(item.fingerprint)}</code>，确认授权 Orca 执行此操作？</div>
                <div class="confirm-actions">
                  <button class="btn btn-sm btn-danger" data-action="exec-approve" data-id="${esc(item.id)}" ${busy ? 'disabled' : ''}>确认执行 --approve</button>
                  <button class="btn btn-sm" data-action="cancel-confirm-approve">取消</button>
                </div>
              </div>
            `
                : ''
            }
          </div>
        `
      })
      .join('')

    return `
      <section class="card card-approval">
        <div class="section-title">
          <span>待安全审批授权（${items.length}）</span>
          <span class="pill pill-warning">不会自动批准</span>
        </div>
        <div class="subtitle" style="margin-bottom:8px;">
          以下插件或 Catalog 涉及代码执行/来源变更，Orca 返回退出码 3。请仔细核对权限明细后，手动复制命令执行或点击二次确认授权。
        </div>
        <div class="item-list">${rows}</div>
      </section>
    `
  }

  function renderDiffTab(status, busy) {
    if (!status) {
      return '<div class="empty-box">尚无同步状态数据，请点击「刷新差异」。</div>'
    }
    if (!status.ghAuthenticated && !status.repo) {
      return `
        <div class="empty-box">
          <div style="font-weight:650;color:var(--text);margin-bottom:6px;">尚未登录 GitHub CLI (gh)</div>
          <div style="margin-bottom:8px;">请在本机终端执行以下命令登录后，再点击「刷新差异」：</div>
          <div class="code-box" style="text-align:left;max-width:340px;margin:0 auto 10px auto;">gh auth login</div>
          <button class="btn btn-sm" data-action="copy-cmd" data-cmd="gh auth login">复制 gh auth login</button>
        </div>
      `
    }
    if (!status.repoExists || !status.remoteManifestExists) {
      return `
        <div class="empty-box">
          <div style="font-weight:650;color:var(--text);margin-bottom:6px;">
            ${!status.repoExists ? '尚未创建私有同步仓库' : '远端仓库尚未生成 manifest.json'}
          </div>
          <div style="margin-bottom:10px;">
            目标仓库：<code>${esc(status.repo || '<gh-login>/orca-plugins-sync')}</code>（私有仓库，自动包含 <code>manifest.json</code> 与 <code>orca-catalog.json</code> 骨架）
          </div>
          <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">
            <button class="btn btn-primary" data-action="init-repo" ${busy ? 'disabled' : ''}>一键初始化私有同步仓并推送</button>
            ${
              status.repoExists
                ? '<button class="btn" data-action="push" ' + (busy ? 'disabled' : '') + '>直接 Push 本机清单</button>'
                : ''
            }
          </div>
        </div>
      `
    }

    const diff = status.diff
    if (!diff) {
      return '<div class="empty-box">无法计算差异，请刷新重试。</div>'
    }

    const blocks = []

    if (diff.summary.inSync && diff.skippedUnsyncable.length === 0) {
      blocks.push(
        '<div class="empty-box" style="color:var(--success);border-color:var(--success);">✓ 本机插件、Catalog 与启停状态已与远端私有仓库完全一致。</div>'
      )
    }

    if (diff.catalogsToAdd.length > 0) {
      blocks.push(`
        <div class="group-block">
          <div class="group-header"><span>待添加自定义 Catalog（${diff.catalogsToAdd.length}）</span><span class="pill pill-accent">Pull 添加</span></div>
          <div class="item-list">
            ${diff.catalogsToAdd
              .map(
                (c) => `
              <div class="item-row">
                <div class="item-top">
                  <span class="item-name">${esc(c.name || c.url)}</span>
                  <span class="pill pill-neutral">ref: ${esc(c.ref)}</span>
                </div>
                <div class="item-key">${esc(c.url)}</div>
              </div>
            `
              )
              .join('')}
          </div>
        </div>
      `)
    }

    if (diff.pluginsToInstall.length > 0) {
      blocks.push(`
        <div class="group-block">
          <div class="group-header"><span>待安装插件（${diff.pluginsToInstall.length}）</span><span class="pill pill-accent">Pull 补齐</span></div>
          <div class="item-list">
            ${diff.pluginsToInstall
              .map(
                (p) => `
              <div class="item-row">
                <div class="item-top">
                  <span class="item-name">${esc(p.name)}</span>
                  <div class="item-meta">
                    ${sourcePill(p.source.kind, false)}
                    <span class="pill pill-neutral">v${esc(p.version)}</span>
                    <span class="pill ${p.enabled ? 'pill-success' : 'pill-neutral'}">${p.enabled ? '目标启用' : '目标禁用'}</span>
                  </div>
                </div>
                <div class="item-key">${esc(p.pluginKey)}</div>
              </div>
            `
              )
              .join('')}
          </div>
        </div>
      `)
    }

    if (diff.pluginsToUpdate.length > 0) {
      blocks.push(`
        <div class="group-block">
          <div class="group-header"><span>待版本对齐插件（${diff.pluginsToUpdate.length}）</span><span class="pill pill-accent">版本差异</span></div>
          <div class="item-list">
            ${diff.pluginsToUpdate
              .map(
                (u) => `
              <div class="item-row">
                <div class="item-top">
                  <span class="item-name">${esc(u.name)}</span>
                  <span class="pill pill-accent">v${esc(u.localVersion)} → v${esc(u.remoteVersion)}</span>
                </div>
                <div class="item-key">${esc(u.pluginKey)} (${esc(u.reason)})</div>
              </div>
            `
              )
              .join('')}
          </div>
        </div>
      `)
    }

    const stateChanges = [...diff.pluginsToEnable, ...diff.pluginsToDisable]
    if (stateChanges.length > 0) {
      blocks.push(`
        <div class="group-block">
          <div class="group-header"><span>启停状态对齐（${stateChanges.length}）</span></div>
          <div class="item-list">
            ${stateChanges
              .map(
                (c) => `
              <div class="item-row">
                <div class="item-top">
                  <span class="item-name">${esc(c.name)}</span>
                  <span class="pill ${c.toEnabled ? 'pill-success' : 'pill-neutral'}">
                    ${c.toEnabled ? '禁用 → 启用' : '启用 → 禁用'}${c.afterInstall ? '（安装后）' : ''}
                  </span>
                </div>
                <div class="item-key">${esc(c.pluginKey)}</div>
              </div>
            `
              )
              .join('')}
          </div>
        </div>
      `)
    }

    if (diff.localOnlyPlugins.length > 0) {
      const selectedCount = ui.selectedPruneKeys.size
      blocks.push(`
        <div class="group-block">
          <div class="group-header">
            <span>本机仅存插件（${diff.localOnlyPlugins.length} · 默认保留不卸载）</span>
            ${
              selectedCount > 0
                ? '<button class="btn btn-sm btn-danger" data-action="ask-prune" ' +
                  (busy ? 'disabled' : '') +
                  '>卸载已选 (' +
                  selectedCount +
                  ')</button>'
                : ''
            }
          </div>
          ${
            ui.confirmPrune && selectedCount > 0
              ? `
            <div class="confirm-strip" style="margin-bottom:8px;">
              <div>确认从本机卸载勾选的 <strong>${selectedCount}</strong> 个插件？此操作不可撤销（可随时重新安装）。</div>
              <div class="confirm-actions">
                <button class="btn btn-sm btn-danger" data-action="exec-prune" ${busy ? 'disabled' : ''}>确认卸载 (Prune)</button>
                <button class="btn btn-sm" data-action="cancel-prune">取消</button>
              </div>
            </div>
          `
              : ''
          }
          <div class="item-list">
            ${diff.localOnlyPlugins
              .map((lp) => {
                const checked = ui.selectedPruneKeys.has(lp.pluginKey)
                return `
                  <div class="item-row">
                    <div class="item-top">
                      <label class="checkbox-row">
                        <input type="checkbox" data-action="toggle-prune-key" data-key="${esc(lp.pluginKey)}" ${checked ? 'checked' : ''} />
                        <span class="item-name">${esc(lp.name)}</span>
                      </label>
                      <div class="item-meta">
                        ${sourcePill(lp.localSourceKind, lp.official)}
                        <span class="pill pill-neutral">v${esc(lp.version)}</span>
                      </div>
                    </div>
                    <div class="item-key">${esc(lp.pluginKey)}（可 Push 到远端，或勾选后手动卸载）</div>
                  </div>
                `
              })
              .join('')}
          </div>
        </div>
      `)
    }

    if (diff.skippedUnsyncable.length > 0) {
      blocks.push(`
        <div class="group-block">
          <div class="group-header"><span>已跳过不可跨机同步项（${diff.skippedUnsyncable.length}）</span><span class="pill pill-warning">自动保护</span></div>
          <div class="item-list">
            ${diff.skippedUnsyncable
              .map(
                (s) => `
              <div class="item-row">
                <div class="item-top">
                  <span class="item-name">${esc(s.name)}</span>
                  <span class="pill pill-warning">${esc(s.kind)} · ${esc(s.location)}</span>
                </div>
                <div class="item-key">${esc(s.pluginKey)} — ${esc(s.reason)}</div>
              </div>
            `
              )
              .join('')}
          </div>
        </div>
      `)
    }

    return blocks.join('')
  }

  function renderInventoryTab(status) {
    if (!status || !status.local) {
      return '<div class="empty-box">暂无本机插件清单。</div>'
    }
    const plugins = status.local.plugins || []
    const catalogs = status.local.catalogs || []

    return `
      <div class="group-block">
        <div class="group-header"><span>本机已安装插件（${plugins.length}）</span></div>
        <div class="item-list">
          ${plugins
            .map(
              (p) => `
            <div class="item-row">
              <div class="item-top">
                <span class="item-name">${esc(p.name)}</span>
                <div class="item-meta">
                  ${sourcePill(p.localSourceKind, p.official)}
                  <span class="pill pill-neutral">v${esc(p.version)}</span>
                  <span class="pill ${p.enabled ? 'pill-success' : 'pill-neutral'}">${esc(p.status)}</span>
                </div>
              </div>
              <div class="item-key">
                ${esc(p.pluginKey)} · execution: ${esc(p.execution)}
                ${p.source && p.source.kind === 'git' && p.source.ref ? ' · ref: ' + esc(p.source.ref) : ''}
              </div>
            </div>
          `
            )
            .join('')}
        </div>
      </div>
      <div class="group-block">
        <div class="group-header"><span>已注册 Catalog（${catalogs.length}）</span></div>
        <div class="item-list">
          ${catalogs
            .map(
              (c) => `
            <div class="item-row">
              <div class="item-top">
                <span class="item-name">${esc(c.name || c.url)}</span>
                <div class="item-meta">
                  <span class="pill ${c.official ? 'pill-neutral' : 'pill-accent'}">${c.official ? 'official' : 'custom'}</span>
                  <span class="pill pill-neutral">${esc(c.ref)}</span>
                </div>
              </div>
              <div class="item-key">${esc(c.url)}</div>
            </div>
          `
            )
            .join('')}
        </div>
      </div>
    `
  }

  function render() {
    const root = document.getElementById('app')
    if (!root) return

    if (ui.loading && !ui.state) {
      root.innerHTML =
        '<div class="boot-state"><div class="spinner"></div><span>正在检查 Orca 插件同步状态…</span></div>'
      return
    }

    const st = ui.state || {}
    const status = st.status || null
    const busy = Boolean(st.busy)
    const pending = st.pendingApprovals || []
    const errorMsg = ui.localError || st.error

    const repoBadge = !status
      ? '<span class="pill pill-neutral">未加载</span>'
      : !status.repoExists
        ? '<span class="pill pill-warning">未创建</span>'
        : status.repoIsPrivate === false
          ? '<span class="pill pill-danger">PUBLIC 警告</span>'
          : '<span class="pill pill-success">private</span>'

    const diffSummaryCount = status && status.diff ? status.diff.summary.pullChangesCount : 0

    root.innerHTML = `
      <header class="card">
        <div class="header-row">
          <div class="title-group">
            <h1>Orca 插件远程同步</h1>
            <div class="subtitle">
              <span>随 GitHub 账号私有仓同步 · 零密钥上传 · 严格审批保护</span>
            </div>
          </div>
          ${busy ? '<span class="pill pill-accent">执行中…</span>' : '<span class="pill pill-neutral">v0.1.0</span>'}
        </div>

        <div class="meta-grid">
          <div class="meta-tile">
            <div class="meta-label">GitHub 账号</div>
            <div class="meta-value">${status && status.ghAuthenticated ? '@' + esc(status.ghLogin) : '未登录 gh'}</div>
          </div>
          <div class="meta-tile">
            <div class="meta-label">同步仓库 ${repoBadge}</div>
            <div class="meta-value">${esc((status && status.repo) || '(待解析)')}</div>
          </div>
          <div class="meta-tile">
            <div class="meta-label">上次同步 / 远端更新</div>
            <div class="meta-value">${esc(formatTime(st.lastSyncAt || (status && status.remoteUpdatedAt)))}</div>
          </div>
        </div>

        <div class="actions-bar">
          <button class="btn" data-action="refresh" ${busy ? 'disabled' : ''}>刷新差异</button>
          <button class="btn btn-primary" data-action="push" ${busy || !status || !status.repoExists ? 'disabled' : ''}>Push 推送</button>
          <button class="btn btn-primary" data-action="pull" ${busy || !status || !status.remoteManifestExists ? 'disabled' : ''}>Pull 拉齐${diffSummaryCount > 0 ? ' (' + diffSummaryCount + ')' : ''}</button>
          <button class="btn" data-action="check-updates" ${busy ? 'disabled' : ''}>检查更新 (update --all)</button>
        </div>
      </header>

      ${
        ui.toast
          ? `
        <div class="notice-bar ${ui.toast.ok ? 'notice-ok' : 'notice-fail'}">
          <span>${esc(ui.toast.text)}</span>
          <button class="btn btn-sm" data-action="clear-toast">关闭</button>
        </div>
      `
          : ''
      }

      ${
        errorMsg
          ? `
        <div class="card card-error">
          <strong>操作出错：</strong> ${esc(errorMsg)}
        </div>
      `
          : ''
      }

      ${renderPendingApprovals(pending, busy)}

      <section class="card">
        <div class="tabs">
          <button class="tab-btn ${ui.activeTab === 'diff' ? 'active' : ''}" data-action="tab" data-tab="diff">
            同步计划与差异${diffSummaryCount > 0 ? ' (' + diffSummaryCount + ')' : ''}
          </button>
          <button class="tab-btn ${ui.activeTab === 'inventory' ? 'active' : ''}" data-action="tab" data-tab="inventory">
            已安装插件与 Catalog${status && status.local ? ' (' + status.local.plugins.length + ')' : ''}
          </button>
        </div>
        <div style="margin-top:10px;">
          ${ui.activeTab === 'diff' ? renderDiffTab(status, busy) : renderInventoryTab(status)}
        </div>
      </section>

      ${
        status && status.warnings && status.warnings.length > 0
          ? `
        <section class="card">
          <div class="section-title">提示与安全提醒</div>
          <ul class="warning-list">
            ${status.warnings.map((w) => '<li>' + esc(w) + '</li>').join('')}
          </ul>
        </section>
      `
          : ''
      }
    `
  }

  document.addEventListener('click', (ev) => {
    const target = ev.target && ev.target.closest ? ev.target.closest('[data-action]') : null
    if (!target) return
    const action = target.getAttribute('data-action')

    if (action === 'refresh') {
      void loadState(true)
    } else if (action === 'init-repo') {
      void runAction('sync.initRepo', {})
    } else if (action === 'push') {
      void runAction('sync.push', { force: false })
    } else if (action === 'pull') {
      void runAction('sync.pull', { prune: false })
    } else if (action === 'check-updates') {
      void runAction('sync.checkUpdates', { pushAfter: false })
    } else if (action === 'tab') {
      ui.activeTab = target.getAttribute('data-tab') || 'diff'
      render()
    } else if (action === 'copy-approve' || action === 'copy-cmd') {
      const cmd = target.getAttribute('data-cmd') || ''
      if (cmd) void copyText(cmd)
    } else if (action === 'start-confirm-approve') {
      ui.confirmingApprovalId = target.getAttribute('data-id')
      render()
    } else if (action === 'cancel-confirm-approve') {
      ui.confirmingApprovalId = null
      render()
    } else if (action === 'exec-approve') {
      const id = target.getAttribute('data-id')
      if (id) void runAction('sync.approve', { approvalId: id, confirmed: true })
    } else if (action === 'dismiss-approval') {
      const id = target.getAttribute('data-id')
      if (id) void runAction('sync.dismissApproval', { approvalId: id })
    } else if (action === 'ask-prune') {
      ui.confirmPrune = true
      render()
    } else if (action === 'cancel-prune') {
      ui.confirmPrune = false
      render()
    } else if (action === 'exec-prune') {
      const keys = Array.from(ui.selectedPruneKeys)
      if (keys.length > 0) {
        void runAction('sync.pull', { prune: false, pruneKeys: keys })
      }
    } else if (action === 'clear-toast') {
      ui.toast = null
      render()
    }
  })

  document.addEventListener('change', (ev) => {
    const target = ev.target
    if (!target || target.getAttribute('data-action') !== 'toggle-prune-key') return
    const key = target.getAttribute('data-key')
    if (!key) return
    if (target.checked) ui.selectedPruneKeys.add(key)
    else ui.selectedPruneKeys.delete(key)
    ui.confirmPrune = false
    render()
  })

  if (window.orca && window.orca.plugin && typeof window.orca.plugin.on === 'function') {
    window.orca.plugin.on('sync.stateUpdated', (nextState) => {
      if (nextState && typeof nextState === 'object') {
        ui.state = nextState
        ui.loading = false
        render()
      }
    })
    window.orca.plugin.on('sync.focus', () => {
      void loadState(true)
    })
  }

  if (window.orca && typeof window.orca.on === 'function') {
    window.orca.on('theme', (theme) => {
      if (theme && theme.colorScheme) {
        document.documentElement.classList.toggle('light', theme.colorScheme === 'light')
        document.documentElement.classList.toggle('dark', theme.colorScheme === 'dark')
      }
    })
  }

  void loadState(false)
})()
