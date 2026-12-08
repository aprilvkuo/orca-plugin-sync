# Mac mini 与 MacBook Pro（新机）双端接入指南

本指南说明如何在主宿主机（**Mac mini**）与客户端/新机（**MacBook Pro**）之间通过私有仓库 `<gh-login>/orca-plugins-sync` 完成 Orca 插件与自定义 Catalog 的随账号同步。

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
3. Node.js `>= 22.18`（仅运行独立 CLI 时需要；Orca 插件内部使用 Orca 自带运行时）。

---

## 一、主宿主机（Mac mini）首次接入与推送

### 1. 安装 Orca 插件

```bash
# 第一步：预检安装，查看权限清单与审批指纹（退出码 3 为正常安全拦截）
orca plugin install aprilvkuo/orca-plugin-sync@v0.1.0 --json

# 第二步：核对权限（settings:own / storage:own / notifications:show）后执行批准
orca plugin install aprilvkuo/orca-plugin-sync@v0.1.0 --approve <fingerprint>
```

### 2. 初始化私有同步仓库并推送清单

可通过侧边栏 **「Orca 插件同步」** 面板一键完成，也可通过 CLI：

```bash
# 方式 A：在面板中点击「一键初始化私有同步仓并推送」或「Push 推送」

# 方式 B：使用独立 CLI
orca-plugin-sync init
orca-plugin-sync push
orca-plugin-sync status
```

推送后可以确认私有仓库 `<gh-login>/orca-plugins-sync` 中：
- 仓库可见性为 **Private**；
- `manifest.json` 仅包含脱敏后的 `catalogs` 与 `plugins`（`local-path` 插件自动标记 `syncable: false` 且不含 `/Users/...` 路径）；
- 若本机状态无实质变化，再次 `push` 会自动跳过空提交（除非显式 `--force`）。

---

## 二、MacBook Pro / 全新机器首次 Bootstrap

在一台刚装好 Orca 的新 MacBook Pro 上，只需两步即可对齐全部插件：

### 方式 A（推荐）：先装 `orca-plugin-sync` 插件，在图形面板一键 Pull

```bash
# 1. 登录同一个 GitHub 账号
gh auth login
gh auth setup-git

# 2. 安装 orca-plugin-sync 插件（预检 + 核对指纹确认）
orca plugin install aprilvkuo/orca-plugin-sync@v0.1.0 --json
orca plugin install aprilvkuo/orca-plugin-sync@v0.1.0 --approve <fingerprint>
```

安装完成后打开右侧边栏 **「Orca 插件同步」** 面板：
1. 面板自动识别当前 `gh` 登录账号并定位 `<gh-login>/orca-plugins-sync`；
2. 点击 **「Pull 拉齐」**，插件会自动完成所有免审批项（主题、启停状态等）；
3. 对于需要执行代码的插件或第三方 Catalog，面板顶部会高亮展示 **「待安全审批授权」** 卡片，列出每个插件的权限能力与指纹；
4. 逐项核对权限后，点击 **「确认授权并执行」→「确认执行 `--approve`」**（或复制命令在终端手动执行）。

### 方式 B：纯 CLI Bootstrap（无需先打开 UI）

```bash
# 临时拉取 CLI 或安装到本地工具目录后执行：
git clone --depth 1 https://github.com/aprilvkuo/orca-plugin-sync.git /tmp/orca-plugin-sync
cd /tmp/orca-plugin-sync

# 1. 查看差异（只读）
node ./bin/orca-plugin-sync.mjs status

# 2. 演练拉齐计划（不修改本机）
node ./bin/orca-plugin-sync.mjs pull --dry-run

# 3. 交互式拉齐（逐项展示权限清单，输入 y 确认后才执行 --approve）
node ./bin/orca-plugin-sync.mjs pull --interactive
```

> **提示**：如果第 3 步中新审批通过了某个第三方 Catalog（如 `Orca Community Plugins`），而来自该 Catalog 的插件在审批前因找不到 Catalog 而失败，只需在审批通过后再次运行 `pull --interactive` 即可补齐安装。

---

## 三、日常双机协作与卸载（Prune）策略

- **增量默认不删**：在 MBP 上新装了实验性插件，同步 Mac mini 清单时默认会保留 MBP 上多出来的插件，不会被意外卸载。
- **把新机插件同步回云端**：在 MBP 上点击 **「Push 推送」**（或 `orca-plugin-sync push`），即可更新远端 `manifest.json`。
- **显式清理多余插件**：
  - CLI：`orca-plugin-sync pull --prune`
  - UI：在「本机仅存插件」区块勾选要移除的插件，点击「卸载已选」并二次确认。
- **`local-path` 插件处理**：如本机通过本地目录安装的 `local.regia`，在两端都会被显式标注「已跳过（local-path）」，不阻断其他插件同步，也不会被 `--prune` 误删。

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
4. 执行一次 `orca-plugin-sync push`，其他机器在 `pull` 时即会自动识别并引导添加该私有 Catalog。
