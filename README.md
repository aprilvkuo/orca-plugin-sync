# Orca Plugin Sync (`orca-plugin-sync`)

随 GitHub 账号自动定位私有仓库的 **Orca 插件 & 自定义 Catalog 跨机同步工具**，同时提供：

1. **独立 Orca 插件**（`manifestVersion: 2`, `id: "plugin-sync"`, `pluginKey: "aprilvkuo.plugin-sync"`, `execution: "trusted-worker"`, `pluginApi: 1`）：右侧边栏同步面板 + 底部状态栏实时提醒 + 4 个快捷命令 + 后台定时检查（可选免审批安全更新）。
2. **内置零依赖 CLI**（`bin/orca-plugin-sync.mjs`）：与插件 100% 共享同一核心引擎（`src/core/`），方便新机首次 bootstrap、脚本巡检与交互式审批。

---

## 核心特性

- **随账号自动定位私有仓库**：复用本机 `gh` 凭证自动推导 `<gh-login>/orca-plugins-sync`（GitHub Contents API + `sha` 乐观锁），无需在各机维护长期本地克隆目录，彻底规避脏工作区与 Git 合并冲突。
- **增量对齐、安全不误删**：`pull` 默认仅补齐缺失插件/Catalog、对齐版本与启停状态，**绝不自动卸载本机多出来的插件**；仅在显式传 `--prune` 或在 UI 中勾选二次确认时才执行卸载。
- **精细来源处理**：
  - `bundled`：仅同步启停状态；
  - `marketplace`：记录 `marketplaceUrl` / `marketplaceRef` / `pluginKey` / `authorRepository`；
  - `git`：结合 `plugins.lock.json` 保留精确 `ref`（如 `v0.5.8`）与 `resolvedCommit`，自动剥离 URL 凭据；
  - `local-path` / `dev`：自动标记 `syncable: false` 并跳过，**绝不上传任何本机绝对路径**。
- **严格安全红线**：
  - **Push 前强制脱敏扫描**：拦截任何 Token（`ghp_` / `github_pat_` / `sk-` / `AKIA`）、URL 凭据、私钥头、本机用户目录绝对路径（`/Users/...`、`/home/...`、`C:\Users\...`）与敏感环境变量。
  - **绝不绕过 Orca 安全审批**：精确解析 Orca 退出码 `3`（`approval_required` / `approval_stale`），汇总权限能力清单、贡献项与 `--approve <fingerprint>` 命令，继续完成其余无需审批的变更，并仅在用户明确交互确认（CLI `--interactive` 输入 `y` 或 UI 二次确认）后才执行单条授权。后台定时任务绝不自动 `--approve`。

---

## 架构概览

```mermaid
flowchart LR
  subgraph Host["本机 / 新机 (Orca Host)"]
    Panel["Orca 侧边栏 Panel\n(panel/index.html + app.js)"]
    Worker["Orca Trusted Worker\n(src/worker.ts)"]
    CLI["内置独立 CLI\n(bin/orca-plugin-sync.mjs)"]
    Core["共享核心引擎 (src/core/)\ncollector · sanitizer · diff · executor · github-store"]
    OrcaCLI["orca plugin CLI\n+ plugins.lock.json"]
    GHCLI["gh CLI (GitHub Auth)"]

    Panel <-->|"orca.plugin.request / post"| Worker
    Worker --> Core
    CLI --> Core
    Core --> OrcaCLI
    Core --> GHCLI
  end

  subgraph GitHub["GitHub Private Sync Repo (<login>/orca-plugins-sync)"]
    Manifest["manifest.json\n(schemaVersion: 1, 已脱敏)"]
    Catalog["orca-catalog.json\n(可选自定义 v2 Catalog 骨架)"]
  end

  GHCLI <-->|"Contents API + SHA 乐观锁"| Manifest
  GHCLI -.->|"init 骨架"| Catalog
```

---

## CLI 命令手册

运行前提：Node.js `>= 22.18`、已安装 `orca` CLI 与已登录 `gh` CLI（`gh auth login`）。

```bash
# 查看当前 GitHub 账号、私有同步仓状态与本机/远端差异
node ./bin/orca-plugin-sync.mjs status [--repo owner/repo] [--json]

# 检查或自动创建私有同步仓库 (<gh-login>/orca-plugins-sync) 并初始化骨架（含 orca-catalog.json）
node ./bin/orca-plugin-sync.mjs init [--repo owner/repo] [--json]

# 采集并推送脱敏后的 manifest.json（无实质变化自动跳过空提交）
node ./bin/orca-plugin-sync.mjs push [--repo owner/repo] [--dry-run] [--force] [--json]

# 拉取远端清单并增量拉齐（默认不卸载本机多余插件）
node ./bin/orca-plugin-sync.mjs pull [--repo owner/repo] [--dry-run] [--prune] [--interactive] [--json]

# 调用 orca plugin update --all --json 汇总更新与待审批项，可选同步 Push
node ./bin/orca-plugin-sync.mjs update [--push] [--repo owner/repo] [--json]
```

通用参数（所有子命令均支持）：

- `--repo <owner/repo>`：覆盖同步仓库（默认自动推导 `<gh-login>/orca-plugins-sync`）
- `--environment <selector>`：透传给 `orca` CLI 以操作已配对的远端 Orca 环境
- `--orca-bin <path>` / `--gh-bin <path>`：手动指定 `orca` / `gh` 可执行文件路径
- `--json`：输出机器可读 JSON

退出码约定：
- `0`：执行成功（含无变更跳过 / dry-run）
- `1`：发生错误或存在失败项
- `3`：存在待用户确认的 Orca 安全审批项（`approval_required` / `approval_stale`）

---

## Orca 插件安装与配置

```bash
# 1. 预检安装（trusted-worker 插件首次安装会返回退出码 3 与精确权限/指纹）
orca plugin install aprilvkuo/orca-plugin-sync@v0.1.0 --json

# 2. 核对权限明细后，使用上一步返回的精确指纹批准安装
orca plugin install aprilvkuo/orca-plugin-sync@v0.1.0 --approve <fingerprint>
```

插件设置项（Settings → Plugins → Orca Plugin Sync）：

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| `syncRepo` | `""` | 自定义同步仓 `owner/repo`；留空自动推导 `<gh-login>/orca-plugins-sync` |
| `autoCheckEnabled` | `true` | 开启状态栏后台定时差异检查（只读） |
| `autoCheckIntervalMinutes` | `60` | 检查间隔（`10..1440` 分钟） |
| `autoUpdateSafePlugins` | `false` | 开启后定时附带执行 `orca plugin update --all --json`，仅应用免审批更新，绝不自动 `--approve` |
| `orcaCliPath` / `ghCliPath` | `""` | 可选 CLI 路径覆盖 |
| `environment` | `""` | 可选目标配对环境 |

---

## 安全模型

1. **零敏感数据落仓**：`sanitizer.ts` 在每次 `push` 之前强制递归校验整个 `manifest.json`，命中任何 Token、URL 凭据、私钥头或本机用户路径（`/Users/...`、`/home/...`）直接阻断报错，不会发起任何网络写请求。
2. **最小权限集**：插件仅申请 `settings:own`、`storage:own`、`notifications:show` 三项能力。
3. **审批不可绕过**：
   - `approvePendingItem()` 在代码层面强制校验 `userConfirmed === true`；
   - Panel UI 采用两步显式确认（点击「确认授权并执行」→ 展示指纹与二次确认条 → 点击「确认执行 `--approve`」）；
   - 若上游变更导致 `approval_stale`，绝不静默重试，而是刷新最新指纹重新交由用户确认。

---

## 本地开发与测试

```bash
# 运行全部单元测试（零外部网络依赖）
npm test

# 在安装有 Orca CLI 的机器上执行官方合规检查
orca plugin validate .
orca plugin inspect .
orca plugin check .
orca plugin test .
```

详细多机接入指南请参阅 [docs/SETUP_MAC_MINI_MBP.md](./docs/SETUP_MAC_MINI_MBP.md)。
