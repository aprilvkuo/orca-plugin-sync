# Orca Plugin Sync (`orca-plugin-sync`)

随 GitHub 账号自动定位私有仓库的 **Orca 插件 & 自定义 Catalog 跨机同步工具**（`v0.2.0` Headless 轻量版），同时提供：

1. **无侧边栏面板（Headless）独立 Orca 插件**（`manifestVersion: 2`, `id: "plugin-sync"`, `pluginKey: "aprilvkuo.plugin-sync"`, `execution: "trusted-worker"`, `pluginApi: 1`）：**不占用右侧边栏图标**，所有配置位于 Orca 插件设置页，日常同步通过命令面板、按需降噪的底部状态栏与系统通知完成。
2. **内置零依赖 CLI**（`bin/orca-plugin-sync.mjs`）：与插件 100% 共享同一核心引擎（`src/core/`），适合新机首次 bootstrap、`--prune` 清理与交互式审批（`pull --interactive`）。

---

## 核心特性

- **无侧边栏零打扰**：
  - 移除独立侧边栏面板，不占用工作区视觉空间；
  - 底部状态栏默认采用 `statusBarMode: "only-when-needed"` 降噪策略——完全已同步且无待审批项时自动隐藏，仅在存在待拉取/待推送差异、待审批授权、未登录 `gh` 或同步异常时出现提醒（点击即触发差异检查与免审批更新）。
- **随账号自动定位私有仓库**：复用本机 `gh` 凭证自动推导 `<gh-login>/orca-plugins-sync`（GitHub Contents API + `sha` 乐观锁），无需在各机维护长期本地克隆目录，彻底规避脏工作区与 Git 合并冲突。
- **增量对齐、安全不误删**：`pull` 默认仅补齐缺失插件/Catalog、对齐版本与启停状态，**绝不自动卸载本机多出来的插件**；仅在 CLI 显式传 `--prune` 时才执行卸载。
- **精细来源处理**：
  - `bundled`：仅同步启停状态；
  - `marketplace`：记录 `marketplaceUrl` / `marketplaceRef` / `pluginKey` / `authorRepository`；
  - `git`：结合 `plugins.lock.json` 保留精确 `ref`（如 `v0.5.8`）与 `resolvedCommit`，自动剥离 URL 凭据；
  - `local-path` / `dev`：自动标记 `syncable: false` 并跳过，**绝不上传任何本机绝对路径**。
- **严格安全红线**：
  - **Push 前强制脱敏扫描**：拦截任何 Token（`ghp_` / `github_pat_` / `sk-` / `AKIA`）、URL 凭据、私钥头、本机用户目录绝对路径（`/Users/...`、`/home/...`、`C:\Users\...`）与敏感环境变量。
  - **绝不绕过 Orca 安全审批**：精确解析 Orca 退出码 `3`（`approval_required` / `approval_stale`），在日志（`orca plugin logs aprilvkuo.plugin-sync`）与 CLI 中输出每项待审批插件/Catalog 的权限明细与完整 `--approve <fingerprint>` 命令，继续完成其余无需审批的变更；后台定时任务绝不自动 `--approve`。

---

## 架构概览

```mermaid
flowchart LR
  subgraph Host["本机 / 新机 (Orca Host)"]
    Cmds["Orca 命令面板 & 状态栏\nPush / Pull / CheckUpdates + 桌面通知"]
    Worker["Orca Headless Worker\n(src/worker.ts, 无侧边栏面板)"]
    CLI["内置独立 CLI\n(bin/orca-plugin-sync.mjs)"]
    Core["共享核心引擎 (src/core/)\ncollector · sanitizer · diff · executor · github-store"]
    OrcaCLI["orca plugin CLI\n+ plugins.lock.json"]
    GHCLI["gh CLI (GitHub Auth)"]

    Cmds <--> Worker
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

## Orca 插件命令与设置

### 安装与平滑升级

```bash
# 首次安装预检（trusted-worker 插件会返回退出码 3 与精确权限/指纹）
orca plugin install aprilvkuo/orca-plugin-sync@v0.2.0 --json

# 核对权限明细后批准安装
orca plugin install aprilvkuo/orca-plugin-sync@v0.2.0 --approve <fingerprint>

# 已安装 v0.1.0 的机器可直接免审批平滑升级（零新增权限/命令）：
orca plugin update aprilvkuo.plugin-sync --json
```

### 命令面板（Command Palette）

| 命令 ID | 说明 |
| --- | --- |
| `orca-plugin-sync.pushNow` | 立即采集并推送本机脱敏清单到远端私有仓，通过通知汇总推送插件数/无变化跳过/跳过的 `local-path` |
| `orca-plugin-sync.pullNow` | 立即拉取并增量对齐（不卸载多余插件）；若有待审批项，将权限与完整 `--approve <fingerprint>` 写入插件日志并通知指引 |
| `orca-plugin-sync.checkUpdates` | 刷新远端差异并执行免审批 `orca plugin update --all --json`，在通知与日志中汇总同步状态、安全更新与待审批指引（点击状态栏亦触发此命令） |

查看待审批命令日志：

```bash
orca plugin logs aprilvkuo.plugin-sync
```

### 插件设置（Settings → Plugins → Orca Plugin Sync）

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| `syncRepo` | `""` | 自定义同步仓 `owner/repo`；留空自动推导 `<gh-login>/orca-plugins-sync` |
| `statusBarMode` | `"only-when-needed"` | 底部状态栏显示策略：`only-when-needed`（仅异常/差异/待审批时显示，已同步时隐藏）、`always`（始终显示）、`hidden`（始终隐藏） |
| `autoCheckEnabled` | `true` | 开启后台定时差异检查（只读） |
| `autoCheckIntervalMinutes` | `60` | 检查间隔（`10..1440` 分钟） |
| `autoUpdateSafePlugins` | `false` | 开启后定时附带执行 `orca plugin update --all --json`，仅应用免审批更新，绝不自动 `--approve` |
| `orcaCliPath` / `ghCliPath` | `""` | 可选 CLI 路径覆盖 |
| `environment` | `""` | 可选目标配对环境 |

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

## 安全模型

1. **零敏感数据落仓**：`sanitizer.ts` 在每次 `push` 之前强制递归校验整个 `manifest.json`，命中任何 Token、URL 凭据、私钥头或本机用户路径（`/Users/...`、`/home/...`）直接阻断报错，不会发起任何网络写请求。
2. **最小权限集**：插件仅申请 `settings:own`、`storage:own`、`notifications:show` 三项能力，无侧边栏 UI 注入。
3. **审批不可绕过**：
   - `approvePendingItem()` 在代码层面强制校验 `userConfirmed === true`；
   - 插件命令与定时任务永不静默执行 `--approve`，只将权限清单与 `--approve <fingerprint>` 打印到日志并发送通知，由用户通过终端命令或 CLI `--interactive` 显式确认。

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
