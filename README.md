# antidsh (`dsh-antidsh-mcp` + Antigravity Plugin)

让 **Antigravity（Neon）或 Codex 负责架构规划、任务拆解与验收**，驱动同进程运行在 **DeepSeek Harness（`dsh Desktop` / `dsh web`）** 里的 **DeepSeek（`deepseek-flash`）** 实际写代码与跑测试。

## 核心能力（v0.3.0）

1. **人机同屏热干预**：`dsh` 插件直接运行在 `dsh Desktop` / `dsh web` 同一个进程内（复用 `ctx.webServer` 与 `ctx.sessionController`），主控派活的同时，你可以直接在 `dsh` 界面实时观看思考与终端执行、随时点停止或亲手打字插话。
2. **零配置自动发现 + 热刷新**：
   - `dsh` 插件首次启动自动生成并持久化 32 字节 Bearer Token（`~/.dsh/antidsh-token`），并将监听地址、PID 与 Token 原子写入 `~/.dsh/antidsh-runtime.json`；
   - `antidsh-bridge.mjs` 自动发现端口变化并在 `dsh` 上线或重启时主动发送 `notifications/tools/list_changed` 刷新工具 Schema。
3. **真正事件驱动、零轮询唤醒**：
   - `dsh_wait` 支持单会话 `session_id` 与多会话 `session_ids`（`wait-any`）并发事件监听；
   - 配套零依赖后台唤醒入口 `antidsh-watch.cmd`（基于 `dsh_wait` 110s 自动切片续接，保留初始游标、支持重启断线退避重连），任意泳道完工或弹出审批时 `< 1s` 精确唤醒，等待期 0 token 消耗。
4. **模型、权限预设（含 `auto` 自动审查）与增量观测**：
   - `dsh_session` 新增 `catalog` 与 `configure`，并在 `create` / `configure` 中支持切换模型及 `permission_preset`（包括 `auto` 自动审查）；修复 `create(workspace_id)` 元数据返回，并对嵌套 worktree 目录给出防误建提示；`list` 支持 `workspace_id` / `running_only` 过滤。
   - `dsh_inspect(view="summary")` 支持 `after_seq` 增量过滤、输出 `permission_preset` 与 `pending_context`（直接透出卡住审批的工具名与参数）；`dsh_inspect(view="diff")` 支持 `cwd` 覆盖以适配 git worktree。

---

## 目录结构

```text
antidsh/
├── src/                                  # dsh 侧 Cordis 插件（纯 ESM .js，无编译步骤）
│   ├── index.js                          # 插件入口：Config / inject / apply / 路由与发现文件
│   ├── runtime.js                        # 自动生成持久化 Token 与 antidsh-runtime.json 管理
│   ├── http.js                           # Streamable HTTP 传输、鉴权、body 限制、断连取消
│   ├── protocol.js                       # JSON-RPC 2.0 与 MCP 方法分发、版本协商
│   ├── security.js                       # Bearer、Host、Origin、loopback peer 校验
│   ├── format.js                         # 渐进披露格式化、pending_context 与 TokenUsage 聚合
│   ├── git.js                            # 只读 git status/diff（execFile 参数数组，无 shell）
│   └── tools/                            # 五个高内聚 MCP 工具及参数校验
├── cordis.patch.yml                      # dsh.bundle.patch：向 profile 插入插件行
├── antigravity-plugin/                   # 客户端插件包（MCP 桥接 + 事件唤醒器 + dsh-worker Skill）
│   ├── plugin.json
│   ├── mcp_config.json
│   ├── bin/antidsh-watch.cmd             # 只读后台事件唤醒入口（供 Antigravity 授权放行）
│   ├── bridge/antidsh-bridge.mjs         # 零依赖自动发现 stdio-to-HTTP MCP 桥接
│   ├── bridge/antidsh-watch.mjs          # 多会话 wait-any 分段事件监听实现
│   └── skills/dsh-worker/SKILL.md        # 唯一真相源 Skill Playbook
├── scripts/manage-antigravity-plugin.ps1 # Antigravity 插件安装/卸载脚本
├── install-antigravity.bat               # Windows 一键安装 Antigravity 插件
├── uninstall-antigravity.bat             # Windows 一键卸载 Antigravity 插件
├── test/                                 # node --test 单测与一致性门禁
└── docs/                                 # 初版设计文档（v0.1 基准）与提示词记录
```

---

## 30 秒零配置安装（推荐：`dsh Desktop` + Antigravity）

### 第 1 步：在 `dsh Desktop` 中安装 / 升级 `dsh-antidsh-mcp`

- **方式 A（应用内图形界面，推荐）**：打开 `dsh Desktop` → 进入 **「插件」** 页面 → 安装或更新 `dsh-antidsh-mcp`（支持填本地目录路径或仓库地址），完成后重启一次 `dsh Desktop`。
- **方式 B（使用 Desktop 自带命令行）**：先在 Desktop 菜单 **「应用 → 管理 dsh 命令…」** 注册自带的 `dsh` 命令，**完全退出** `dsh Desktop` 后运行：
  ```powershell
  dsh plugin --profile desktop add <你的本地 antidsh 路径或 GitHub 地址>
  ```
  再重新打开 `dsh Desktop`。

### 第 2 步：安装 Antigravity 插件

双击仓库根目录的 `install-antigravity.bat`，或在 PowerShell 运行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\manage-antigravity-plugin.ps1 -Action install
```

它会将插件安装到 `%USERPROFILE%\.gemini\config\plugins\antidsh`，自动写入桥接脚本绝对路径，并部署只读事件唤醒器 `bin\antidsh-watch.cmd`。

### 第 3 步：在 Antigravity 启用插件

在 Antigravity 的 **Plugins / Customizations** 面板中启用 **AntiDSH**（`antidsh`）。启用后，5 个 MCP 工具与 `dsh-worker` Skill 会自动生效，无需重启 Antigravity。

---

## Codex / 通用 stdio MCP 客户端配置

Codex CLI / Desktop 或任意支持 stdio MCP 的客户端可直接复用 `antidsh-bridge.mjs`，无需额外 Token 或端口配置。在 `~/.codex/config.toml` 加入：

```toml
[mcp_servers.antidsh]
command = "node"
args = ['C:\Users\<用户名>\.gemini\config\plugins\antidsh\bridge\antidsh-bridge.mjs']
startup_timeout_sec = 30
```

若尚未安装 Antigravity 插件，也可把 `args` 指向本仓库中的 `antigravity-plugin/bridge/antidsh-bridge.mjs`。

---

## 进阶：直连 Streamable HTTP（不使用桥接时）

1. 可选在 profile 的 `cordis.patch.yml` 固定 `webserver` 端口（Desktop 默认随机端口，注意 patch 不深合并需保留 `host`）：
   ```yaml
   - id: webserver
     config:
       host: 127.0.0.1
       port: 3081
   ```
2. Token 自动保存在 `~/.dsh/antidsh-token`（也可用 `ANTIDSH_MCP_TOKEN` 或 `config.token` 覆盖）。
3. 在客户端 `mcp_config.json` 中配置：
   ```json
   {
     "mcpServers": {
       "antidsh": {
         "url": "http://127.0.0.1:3081/antidsh/mcp",
         "headers": {
           "Authorization": "Bearer <你的 token>"
         },
         "timeoutSeconds": 180
       }
     }
   }
   ```

---

## 插件配置项（均可选，开箱即用）

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `path` | `/antidsh/mcp` | MCP 端点路径，必须是绝对路径、无尾部斜杠。 |
| `token` | `""` | 显式 Bearer Token；为空时依次回落到 `ANTIDSH_MCP_TOKEN` → `autoToken` 自动持久化密钥。 |
| `autoToken` | `true` | 未配置显式 Token 时，自动在 `<DSH_HOME>/antidsh-token` 生成并持久化 32 字节随机 Token。设为 `false` 恢复 503 fail-closed。 |
| `publishRuntimeFile` | `true` | 启动时原子写入 `<DSH_HOME>/antidsh-runtime.json`，供本地桥接与唤醒器自动发现端口、PID 与 Token；退出时自动清理。 |
| `allowUnauthenticatedLoopback` | `false` | 仅开发调试用；为 `true` 且无显式 token 时放行本机 loopback 请求。 |
| `defaultWaitMs` | `0` | `dsh_send` 省略 `wait_ms` 时的短等待默认值（`0` 或 `1000..25000`）；不影响 `dsh_wait` 默认 45000ms。 |

---

## 卸载 / 回滚

- **Antigravity 侧**：双击 `uninstall-antigravity.bat`（或运行 `.\scripts\manage-antigravity-plugin.ps1 -Action uninstall`）。
- **dsh Desktop 侧**：在 Desktop「插件」页直接移除，或完全退出 Desktop 后运行 `dsh plugin --profile desktop remove dsh-antidsh-mcp`。
- **dsh web 侧**：运行 `npx --yes @deepseek-ai/dsh plugin --profile web remove dsh-antidsh-mcp` 并重启。

---

## 安全模型与测试

- **鉴权与防重放**：Bearer Token 经 SHA-256 + `crypto.timingSafeEqual` 比较；本地桥接与 `antidsh-watch` 仅允许转发到 loopback `http(s)` URL，绝不把 Token 发往外部主机。
- **防跨站与 DNS Rebinding**：仅信任 loopback 与实际绑定 `Host`；存在 `Origin` 时仅放行 loopback 来源（拒绝 `Origin: null` 与 `Sec-Fetch-Site: cross-site`）。
- **断连取消**：客户端发送 `notifications/cancelled` 或断开连接时，桥接与服务端均会中止在途 `AbortSignal`，防止 `dsh_wait` 泄漏。
- **只读 Git 隔离**：`dsh_inspect(view="diff")` 仅使用 `execFile('git', [...])` 传参数组（禁用 shell、外部 diff driver、textconv 与可选锁），同时覆盖 staged 与 unstaged 改动。

运行单元测试（Node >= 20）：

```powershell
# 完整测试（含真实回环 socket 集成测试）：
npm test

# 沙箱安全单元测试（无需创建回环 TCP 连接）：
npm run test:unit
# 或
npm run check
```
