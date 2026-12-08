# Mac mini 与 MacBook Pro（新机）双端接入指南

本指南说明如何在主宿主机（**Mac mini**）与客户端/新机（**MacBook Pro**）之间，通过 **Headless 轻量版 `orca-plugin-sync`（v0.2.0）** 与私有仓库 `<gh-login>/orca-plugins-sync` 完成 Orca 插件和自定义 Catalog 的随账号同步。

> **架构说明（v0.2.0 无侧边栏轻量版）**：插件不占用 Orca 右侧边栏面板；所有配置在 **Settings → Plugins → Orca Plugin Sync** 中完成，日常同步走 **命令面板**、**按需降噪状态栏（有差异/待审批时才出现）**、**桌面通知** 与 **内置 CLI**。

---

## 前置条件（两台机器通用）

1. 已安装 Orca 桌面端与 `orca` CLI（确认 `orca plugin list --json` 可用）。
2. 已安装并登录 GitHub CLI（同一 GitHub 账号，例如 `aprilvkuo`）：
   ```bash
   gh auth status
   # 若未登录：
   gh auth login
   # 建议同步配置 git 凭据助手，方便 Orca 安装私有插件或自定义私有 Catalog：
   gh auth setup-git
   ```
3. Node.js `>= 22.18`（仅直接运行独立 CLI 时需要；Orca 插件内部使用 Orca 自带运行时）。

---

## 一、主宿主机（Mac mini）接入与推送

### 1. 安装或平滑升级 Orca 插件

- **全新安装**：
  ```bash
  # 第一步：预检安装，查看权限清单与审批指纹（退出码 3 为正常安全拦截）
  orca plugin install aprilvkuo/orca-plugin-sync@v0.2.0 --json

  # 第二步：核对权限（settings:own / storage:own / notifications:show）后执行批准
  orca plugin install aprilvkuo/orca-plugin-sync@v0.2.0 --approve <fingerprint>
  ```
- **已装 `v0.1.0` 免审批平滑升级**：
  ```bash
  orca plugin update aprilvkuo.plugin-sync --json
  ```

### 2. 日常一键 Push 与状态检查

- **在 Orca 内**：打开命令面板执行：
  - `Orca Plugin Sync: 立即推送清单 (Push)`（`orca-plugin-sync.pushNow`）
  - `Orca Plugin Sync: 检查插件更新 (update --all)`（`orca-plugin-sync.checkUpdates`，点击底部状态栏也会触发）
- **通过内置 CLI**（位于已安装插件目录或临时检出目录的 `bin/orca-plugin-sync.mjs`）：
  ```bash
  node ./bin/orca-plugin-sync.mjs init    # 首次初始化私有仓 <gh-login>/orca-plugins-sync
  node ./bin/orca-plugin-sync.mjs push    # 推送脱敏后的 manifest.json
  node ./bin/orca-plugin-sync.mjs status  # 核验同步状态
  ```

### 3. 状态栏降噪配置

在 **Settings → Plugins → Orca Plugin Sync** 中可配置 `statusBarMode`：
- `only-when-needed`（默认）：完全已同步且无待审批项时自动隐藏状态栏图标，仅在有待拉取/待推送差异、待审批项、未登录 `gh` 或异常时显示提醒；
- `always`：始终在底部状态栏显示；
- `hidden`：始终隐藏状态栏（纯靠命令面板与通知）。

---

## 二、MacBook Pro / 全新机器首次 Bootstrap

### 方式 A（推荐）：CLI 交互式一键 Bootstrap（含逐项审批引导）

```bash
# 1. 登录同一 GitHub 账号
gh auth login
gh auth setup-git

# 2. 临时拉取 CLI 并交互式拉齐全部插件
git clone --depth 1 --branch v0.2.0 https://github.com/aprilvkuo/orca-plugin-sync.git /tmp/orca-plugin-sync
cd /tmp/orca-plugin-sync

# 查看差异（只读）
node ./bin/orca-plugin-sync.mjs status

# 演练拉齐计划（不修改本机）
node ./bin/orca-plugin-sync.mjs pull --dry-run

# 交互式拉齐（免审批项自动完成；需审批项逐条展示权限清单，输入 y 确认后执行 --approve）
node ./bin/orca-plugin-sync.mjs pull --interactive
```

> **提示**：若上一步中新批准添加了第三方 Catalog（如 `Orca Community Plugins`），随后再次执行一次 `node ./bin/orca-plugin-sync.mjs pull --interactive` 即可补齐该 Catalog 下的插件。

### 方式 B：先装插件，在 Orca 命令面板触发 Pull

1. 在新机安装本插件（`orca plugin install aprilvkuo/orca-plugin-sync@v0.2.0 --json` 后核对指纹 `--approve`）。
2. 在 Orca 命令面板运行 `Orca Plugin Sync: 立即拉取对齐 (Pull)`。
3. 免审批项会自动完成；若弹出通知提示存在待审批项，运行：
   ```bash
   orca plugin logs aprilvkuo.plugin-sync
   ```
   即可看到每条待审批插件/Catalog 的权限明细与可直接复制执行的 `orca plugin ... --approve <fingerprint>` 命令。

---

## 三、日常双机协作与卸载（Prune）策略

- **增量默认不删**：`pull` 默认保留本机多出来的插件，绝不意外卸载。
- **把新机插件同步回云端**：在新机运行命令面板 `Push` 或 `node ./bin/orca-plugin-sync.mjs push`。
- **显式清理多余插件**：仅在确认要移除本机多余插件时运行 `node ./bin/orca-plugin-sync.mjs pull --prune`。
- **`local-path` 插件处理**：如本机通过本地目录安装的 `local.regia`，在两端都会显式标注跳过且绝不上传本机绝对路径，也不会被 `--prune` 误删。

---

## 四、使用私有仓自带的自定义 `orca-catalog.json`

`init` 命令已在 `<gh-login>/orca-plugins-sync` 中预置了符合 Orca v2 规范的 `orca-catalog.json` 骨架：

1. 在你的自研插件目录执行：
   ```bash
   orca plugin release-entry . --json
   ```
2. 将输出的 `releases` 条目填入 `<gh-login>/orca-plugins-sync` 的 `orca-catalog.json` 中，并校验格式：
   ```bash
   orca plugin validate ./orca-catalog.json
   ```
3. 在任一机器上注册该私有 Catalog（首次需 `--approve <cat1-fingerprint>`）：
   ```bash
   orca plugin catalog add https://github.com/<gh-login>/orca-plugins-sync.git --ref main
   ```
4. 执行一次 `Push`，其他机器在 `Pull` 时即会自动识别并引导添加该私有 Catalog。
