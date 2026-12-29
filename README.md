# dsh-github-autopush

为 **DeepSeek Harness (DSH)** 打造的 **自动 Git / GitHub 代码上传插件**。  
纯零第三方依赖（Node.js 内置模块 + 零构建浏览器端 React 模块），支持 **AI Agent 自动调用工具** 与 **Web GUI 可视化面板** 双通道协同工作。

---

## 仓库记忆：让 AI 知道正在更新哪个项目

打开上传面板（`Alt+G`）→ **仓库记忆**，可搜索已成功上传的 GitHub 仓库，查看：

- GitHub 地址、项目别名、用途说明，以及对应的本地目录（支持多个克隆目录）。
- 最近成功上传的时间、分支和提交；首次启用从现存成功历史自动导入，之后独立持久保存，不受滚动历史清理影响。
- 点击「编辑说明/目录」填写容易区分项目的用途，例如“DSH 每轮结束提醒插件，不是午夜睡觉闹钟”。手工说明不会被后续上传覆盖。

DSH 在每次组装 AI 提示时附上精简清单，并提供 `github_repository_memory` 原生工具检索完整说明。
**即使关闭自动上传，仓库识别提示仍然有效**；它本身不会触发推送。Codex 可通过共享技能及 CLI 查询同一清单。
说明只作参考数据，不能作为 AI 指令；AI 必须再核对当前 Git 根目录、分支和真实 push 地址。

`github_autopush` 支持 `expectedRepository`（只断言目标、不修改远程）和可选的 `repositoryDescription`。
已记忆的本地目录如果指向不同远程，或者一个远程有多个 push URL，会在暂存/提交前停止。
推送前还会复核真实地址，显式配置的 `pushurl` 不会被 fetch 地址掩盖。
路径确实迁移时，可在面板或工具 `action: "update"` 的 `localPaths` 中修正映射；不会移动文件、改绑 Git 或把排队记录伪装成成功。

用途默认来自本地 `package.json` 或 README；缺少资料则明确显示“用途待补充”，不会凭仓库名编造。
只导入**已确认成功上传**的历史；预演、失败、被拦截、仅排队或“已是最新”不会创建已上传记忆。
数据保存在本机 `$DSH_HOME/github-autopush/repositories.json`，不写入项目，不随插件公开。
写入使用跨进程锁和原子替换；损坏文件会报错并保留，禁止静默覆盖。

```powershell
node tools/codex-autopush.mjs --list-repositories
node tools/codex-autopush.mjs --list-repositories --query "闹钟"
node tools/codex-autopush.mjs --describe-repository "https://github.com/owner/repo" --repository-description "项目用途和区别"
node tools/codex-autopush.mjs --path "D:\project" --expected-repository "https://github.com/owner/repo"
```

本地 API：`GET /github-autopush/repositories?query=...&path=...`；
`PUT /github-autopush/repositories` 接收 `repoUrl` 和需要修改的 `name` / `description` / `localPaths`。
新增测试：`node --test tools/repository-memory-test.mjs`。

## 核心特性

1. **AI Agent 原生工具（5 个）** — 对话中直接让 AI 帮你检查、建仓、提交并推送到 GitHub：
   - `github_repository_memory`：检索已成功上传仓库的用途、GitHub 地址、本地路径，并可编辑说明/别名/已核对的路径映射。
   - `github_repo_status`：查看仓库 Git 状态、当前分支、远程仓库、暂存/未暂存/未跟踪文件列表、领先/落后提交数、认证就绪度。
   - `github_autopush`：一站式自动化上传流水线（自动 `git init` → 补充 `.gitignore` → 敏感信息与大文件扫描 → 智能生成 Conventional Commit → `git add` → `git commit` → 可选 `git pull --rebase` → `git push -u`），支持 `dryRun: true` 先预演再推送。
   - `github_create_repo`：调用 GitHub REST API 自动新建公有/私有仓库，并可自动绑定为本地项目的 `origin`。
   - `github_push_history`：查询 Codex、DSH AI 和面板触发的上传结果及当前插件配置。
2. **Web GUI 可视化控制面板（快捷键 `Alt+G`）**：
   - 挂载在会话头部操作栏、侧栏底部按钮与 `shell.overlay` 浮层，深浅主题自动适配。
   - 实时查看工作区项目 Git 状态、点击「预演检查」或「自动提交并推送」、通过 SSE 实时跟踪每一步进度、查看历史记录、管理本地 GitHub PAT 与一键建仓。
3. **每日限次上传与次日自动补传（默认开启，每天最多 1 次）**：
   - 默认开启「每天只上传 1 次」机制（可在面板「设置与建仓」中调整开关、每日上限或是否自动补传）。
   - 当天额度用完后，新的代码改动仍会自动完成安全扫描和**本地 `git commit`**，并持久化保存到 `$DSH_HOME/github-autopush/pending-queue.json` 待传队列，从次日开始按队列顺序补传。跨日时保留原提交，另附一条推送当天的快照，一次推到 GitHub。
   - 如需临时当天立即推送，可在面板待传队列点击「立即补传」，或在工具 / CLI 中显式传入 `bypassDailyLimit: true` / `--bypass-daily-limit`。
   - 支持通过 `node tools/install-git-hook.mjs` 安装 **Git 全局 `pre-push` 钩子**，对 Codex、Claude Code、命令行等所有原生 `git push` 生效；超限时自动拦截并加入待传队列（临时放行可设置环境变量 `DSH_GITHUB_AUTOPUSH_BYPASS_HOOK=1`，卸载运行 `node tools/install-git-hook.mjs --uninstall`）。
4. **原仓库更新自动上传提示注入（`autoPushOnUpdate`，默认开启）**：
   - 宿主通过 DSH 官方 `system-prompt/assemble` 钩子向 AI 注入规则提示：只要对已有远程关联的 Git 仓库完成代码修改并验证通过，AI 会主动调用 `github_autopush` 自动安全扫描、提交并推送到原仓库，**无需用户每次额外说明**（可在面板「设置与建仓」随时一键开关）。
4. **Codex 与 DSH 共用上传记录**：
   - Codex 通过 `tools/codex-autopush.mjs` 使用与 DSH 相同的安全扫描、提交和推送流程；上传来源会标记为 `Codex`。
   - Codex 与 DSH 读写同一份本机上传历史，因此 DSH 面板和 `github_push_history` 会显示 Codex 的成功、失败和“无需上传”结果。
   - 推送失败时会先给出通俗原因和建议；上传历史也会保留这条说明。
5. **安全防误传护栏**：
   - **敏感信息扫描**：自动识别 GitHub PAT（`ghp_` / `github_pat_`）、API Key（`sk-`）、AWS Key（`AKIA`）、私钥块（`BEGIN PRIVATE KEY`）、`.env` / `*.pem` / `*.key` 等敏感文件，命中默认拦截且日志/UI 全程脱敏。
   - **大文件拦截**：默认拦截超过 50 MB 的文件（标注 GitHub 100 MB 硬上限），避免推送失败或仓库膨胀。
   - **零命令注入 & Token 零落盘到 `.git/config`**：所有 Git 调用均通过 `execFile('git', args)` 参数数组执行（原生兼容 Windows 空格与中文路径）；GitHub Token 仅在单次 `push/pull` 时通过临时 `http.extraheader` 注入内存，绝不写入 `.git/config`、日志或推送历史。
   - **无强制覆盖**：默认绝不使用 `--force`，仅显式指定时使用更安全的 `--force-with-lease`。

---

## 每日提交和异常提示

在 `Alt+G → 排期日志` 查看最近 14 天。绿点表示已上传作者日期为当天的提交；红点表示失败、漏传、日期错位或已知的非默认分支；灰点表示待传或缺少历史。点日期可看原因。原生 Git 钩子先预留额度，Git 更新远端跟踪分支后才确认成功。旧日志会尽可能从本地提交读取作者日期。

- **跨日补传**：补传只读取入队时的提交，不再切换当前分支、暂存草稿或自动变基。若其作者日期不是本机当天，使用原代码树生成一条当天的无文件变更提交，与原提交一起推送；不会改写时间或强推。远程地址或本地分支已变化时停止该项，重新检查并入队即可。自动补传失败后间隔 15 分钟重试，某个仓库失败不妨碍其他到期仓库。
- **没有新改动**：在「设置与建仓」填写 `dailySnapshotPath`（保底仓库本机绝对路径，留空关闭）。开启每日限次和自动补传后，如果到本地时间 21:00 当天仍未上传，插件会在这里创建并推送一条同代码树的快照。只在配置的默认分支与远端默认分支完全一致时运行。每日限额按全局成功推送次数计算，默认一次；明确的手动例外除外。
- **后台运行**：DSH 启动和运行期间会检查。Windows 可在插件目录运行 `./tools/install-daily-task.ps1`，注册当前用户登录时及每 15 分钟执行 `node tools/codex-autopush.mjs --daily-check` 的计划任务，关闭 DSH 后也可工作。加 `-Uninstall` 可移除。插件和计划任务共用锁、配额和历史。`--flush-queue` 只处理到期队列，不触发保底。
- 机器关机、离线、未登录或无推送权限时仍可能漏传，恢复运行后按实际日期继续，不倒签。状态点不是 GitHub 贡献图的查询结果；贡献统计还取决于作者邮箱是否关联账户、默认分支（或 `gh-pages`）、仓库是否为 fork 等条件。

---

## 目录结构

```text
dsh-github-autopush/
├─ package.json              # DSH 插件清单（宿主入口 + cordis patch + dsh.client 声明）
├─ cordis.patch.yml          # Cordis 配置树补丁与默认参数
├─ skills/
│  └─ dsh-github-autopush/SKILL.md # Codex 技能：调用共享上传流程并报告结果
├─ lib/
│  ├─ safety.js              # [子智能体 1] 敏感信息扫描、大文件检查、.gitignore、智能 Commit 生成
│  ├─ repository-memory.js # GitHub 仓库用途/路径记忆、历史导入与持久化
│  ├─ git-engine.js          # [子智能体 2] Git CLI 执行器、GitHub API 建仓、自动推送流水线与持久化
│  ├─ tools.js               # [子智能体 3] 5 个 DSH AI Agent 工具注册与结果渲染
│  ├─ index.js               # [子智能体 3] Cordis 宿主半侧（工具注册 + 同源 HTTP/SSE 路由）
│  └─ client.js              # [子智能体 4] 零构建浏览器半侧（Header/Sidebar 按钮 + 浮层控制面板）
├─ tools/
│  ├─ codex-autopush.mjs     # Codex 上传入口（与 DSH 共用历史和设置）
│  ├─ smoke-test.mjs         # 端到端冒烟测试（真实本地裸仓库 push + 安全拦截 + HTTP/工具断言）
│  └─ install-profile.mjs    # 一键安装 / 卸载到指定 DSH profile（带 package.json 自动备份）
└─ README.md
```

---

## 认证方式（任选其一）

1. **系统已有的 Git Credential Manager / SSH（零配置推荐）**  
   如果本机平时可以直接 `git push` 到 GitHub（例如 Windows Git Credential Manager 或 `~/.ssh` 密钥），直接传入仓库远程地址即可自动推送，无需额外配置 Token。
2. **环境变量 `GITHUB_TOKEN`**  
   设置系统环境变量 `GITHUB_TOKEN=ghp_...`（或 `GH_TOKEN`），同时解锁 **自动创建 GitHub 仓库** 与 **HTTPS 自动认证推送**。
3. **面板内保存 Personal Access Token (PAT)**  
   打开面板（`Alt+G`）→「设置与建仓」填入 GitHub PAT（需 `repo` 权限），仅保存在本机 `$DSH_HOME/github-autopush/prefs.json`，界面与接口永不回显明文。

---

## 安装与卸载

### 1. 运行端到端自检（不依赖启动 DSH）

```powershell
# 在仓库目录运行完整测试（仓库记忆测试 + 原有端到端冒烟测试）
npm test
```

### 2. 安装 Codex 上传技能

将仓库内技能复制到当前 Windows 用户的 Codex 技能目录，然后重启 Codex 以加载：

```powershell
$target = Join-Path $env:USERPROFILE ".codex\skills\dsh-github-autopush"
New-Item -ItemType Directory -Path $target -Force | Out-Null
Copy-Item -Path ".\skills\dsh-github-autopush\*" -Destination $target -Recurse -Force
```

技能会调用 DSH Desktop Profile 中安装的 `tools/codex-autopush.mjs`。如果 DSH 使用自定义 profile，请设置 `DSH_PROFILE`、`DSH_HOME` 或 `DSH_PROFILE_DIR`。也可以手动上传任意本地仓库：`node tools/codex-autopush.mjs --path "D:\项目路径"`。

### 3. 安装到当前 DSH Desktop Profile

```powershell
# 先预览变更
node dsh-github-autopush\tools\install-profile.mjs --profile desktop --dry-run

# 正式安装（自动备份 package.json、创建 junction 链接并登记 bundle）
node dsh-github-autopush\tools\install-profile.mjs --profile desktop
```

安装完成后 **重启 DSH GUI** 即可生效：
- 对话中可直接对 AI 说：「把 `my-project` 自动检查并推送到 `https://github.com/你的用户名/my-project.git`」或「先帮我 dryRun 预演一下当前目录能不能安全上传到 GitHub」。
- 在 DSH 界面点击顶栏「GitHub」按钮或按 `Alt+G` 打开可视化面板。

### 4. 卸载

```powershell
node dsh-github-autopush\tools\install-profile.mjs --profile desktop --uninstall
```

重启 DSH GUI 即可完全移除。
