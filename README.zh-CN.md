# sheepdog

[English README](./README.md)

`sheepdog` 是一个本地优先的 **Personal Agent 注意力与行动治理底座（Personal Attention & Governance Runtime）**。

它不内置新的大模型推理循环，而是架在你的聊天通道（Web、Slack、Telegram、飞书/Lark）与本机 AI Agent 宿主（Antigravity、Codex、MCP 客户端）之间，守住两条核心契约：

1. **事（Item）与义务（Obligation）账本**：记录需要处理的信号、谁欠谁什么、回应期与结果期双时钟（等待子任务或对方确认时自动停表）、阶梯催办，以及分三档的完成判定（适配器核到真证据 / 债权人确认 / 到期无异议默认）。
2. **最坏情况默认收紧的行动闸门（Fail-Closed Governance）**：以 9 个固定风险标签（`destructive`、`prod_write`、`prod_sensitive_read`、`spend`、`owner_credential`、`commit_for_owner`、`info_leaves_org`、`others_property`、`mass_reach`）裁决对外发消息与 Shell/工具调用。缺省或自称（`claimed`）字段一律按最坏情况判定，不能靠少填或自报放宽权限。

## 核心架构不变量

- **单写入者事件账 + 可物理擦除正文库**：所有状态变更经唯一常驻进程 `sd2d` 写入只追加的 SQLite WAL `log.db`（带防篡改触发器与 OS 写入锁）；消息正文独立存于 `bodies.db`（`journal_mode=DELETE` + `secure_delete=ON`），撤回或过保留期时从磁盘物理清除。
- **双进程凭据隔离**：`sd2 up` 托管两个隔离的子进程——`sd2d`（剥离全部 `SLACK_*` / `TELEGRAM_*` / `LARK_*` / `FEISHU_*` 环境变量的单写入核心）与 `sd2-channels`（通道适配与本地 Web 服务，仅通过 `stdin` 接收最小权限 `system:channel` token）。
- **内容绑定 Outbox 与即时审批卡**：对外发信绑定规范化载荷哈希与受众快照；超过 500 字符的外部内容会自动剥离外部聊天卡片上的“一键批准”按钮，强制回到本地 Web 工作台审阅全文后再批准。
- **仅限回环、无 Cookie 的本地 Web 工作台**：强制仅绑定 `127.0.0.1`，全路由校验 `Host` 头防御 DNS Rebinding，启用严格 CSP（`default-src 'none'`），采用一次性 `#code` 兑换 `sessionStorage` Bearer token，全程零 Cookie。
- **零外发的 `--shadow` 影子模式**：`sd2 up --shadow` 将外部通道替换为无网络能力的阻塞插件，所有外发消息落为 `shadow_suppressed` 预览记录，不会发出任何外部 API 请求。
- **引擎代码与个人规则分离**：个人名词表、分诊归并规则、长期授权表与判例存放在独立的私有 Profile 目录中，不混入开源仓库。

## 环境要求

- Node.js `>= 24.0.0`（使用内置 `node:sqlite`、`fetch` 与原生 `WebSocket`）
- pnpm `>= 11`

## 60 秒隔离体验（Shadow 模式 Web 工作台）

在独立的临时目录中启动完整的双进程 `--shadow` 演示环境（零外部网络请求，绝不触碰 `~/.config/sheepdog` 或 `~/.config/sheepdog2`）：

```bash
pnpm install
pnpm build
pnpm demo:shadow
```

用浏览器打开终端打印的 `http://127.0.0.1:<port>/#code=...` 链接，即可直接体验：
- **Approvals**：审批或拒绝待确认的外部消息（包含 1 条超过 500 字的外部报告，用于体验截断保护）。
- **Outbox**：查看通过 SSE 实时刷新的 Slack / 飞书 `SHADOW` 外发预览。
- **Items**：查看活跃事项，并切换浅色 / 深色主题。

按 `Ctrl+C` 即可有序停止双进程并彻底清理临时演示目录。

## 架构与 21 个核心包

所有包边界与纯函数约束由 `eslint.config.js` 静态强约束（核心包零 `node:*`、源码零 `any`、零类型断言、零 `z.record`，除 `@sheepdog/host-codex` 外全仓禁用 `ws`）。

| 分层 | 包名 | 职责 |
| --- | --- | --- |
| **核心与存储** | `@sheepdog/kernel` | 纯函数 `(state, command) -> events` 状态机（`v0.4.0`）、Zod 契约与确定性查询 |
| | `@sheepdog/store` | SQLite 只追加事件/命令账本、防改写触发器、批量事务与快照 |
| | `@sheepdog/client` | Unix Socket NDJSON 本机协议、RPC 客户端与离线 HMAC 命令队列 |
| | `@sheepdog/daemon` | 单写入者 `sd2d` 常驻进程、主体能力鉴权总闸、`bodies.db` 与只读 `verify` |
| | `@sheepdog/intake` | `SourceAdapter` 信号摄入契约、游标跟读循环、截断与对账报告 |
| **治理与画像** | `@sheepdog/shell` | 零依赖 Shell AST 解析器、管道/SQL 分析器与风险标签提取 |
| | `@sheepdog/profile` | Profile 格式校验与加载器、内置 `starter-profile` 与账本同步编译器 |
| | `@sheepdog/policy` | 纯函数最坏情况裁决器、长期授权匹配与路径/资源守门 |
| | `@sheepdog/triage` | 纯函数信号分诊、归并规划与义务路由 |
| **投递与宿主** | `@sheepdog/delivery` | 投递状态机、停止矩阵与宿主派发执行器 |
| | `@sheepdog/gate` | Daemon 治理扩展、Outbox v2、内容绑定即时审批账本与 Stop 循环熔断 |
| | `@sheepdog/hooks` | 极速热路径 `PreToolUse` / `Stop` 钩子二进制（零重依赖静态导入） |
| | `@sheepdog/mcp` | 标准 MCP 服务，向 Agent 宿主暴露治理工具与只读状态查询 |
| | `@sheepdog/host-antigravity` | Antigravity 宿主适配器（`ACP`/HTTP 控制面集成） |
| | `@sheepdog/host-codex` | Codex 宿主适配器（`codex exec` + app-server JSON-RPC / `ws` 传输） |
| **通道与 CLI** | `@sheepdog/channel` | 纯通道契约、能力矩阵、规范化频道 ID、本地入站 Spool、Outbox 派发器与凭据脱敏器 |
| | `@sheepdog/channel-web` | 本地 `127.0.0.1` HTTP + SSE 治理工作台（零 Cookie、严格 CSP、明暗主题） |
| | `@sheepdog/channel-slack` | Slack Socket Mode（原生 `WebSocket`）+ Block Kit 审批卡 + 竞争消费者防护 |
| | `@sheepdog/channel-telegram` | Telegram Bot 长轮询（`getUpdates`）+ 内联按钮回调 + `409` 冲突熔断 |
| | `@sheepdog/channel-lark` | 飞书/Lark WebSocket 长连接 + 交互式审批卡 + 50 分钟 `uuid` 幂等窗口 |
| | `@sheepdog/cli` | 统一 `sd2` CLI（`init` / `up` / `doctor` / `status` / `items` / `stop`）与双进程守护 |

## CLI 常用命令

```bash
# 初始化独立的 v2 目录（~/.config/sheepdog2 与 ~/.local/share/sheepdog2）
pnpm --filter @sheepdog/cli exec sd2 init

# 校验 Node 版本、目录权限（0700/0600）、v1 路径隔离与零明文密钥
pnpm --filter @sheepdog/cli exec sd2 doctor

# 以影子模式启动（开启本地 Web 工作台；所有外部通道只记录预览、绝不外发）
pnpm --filter @sheepdog/cli exec sd2 up --shadow

# 正式模式启动（需显式加 --enable-external-inbound 才接入外部聊天入站）
pnpm --filter @sheepdog/cli exec sd2 up --enable-external-inbound

# 查看运行状态、事项列表或紧急停止指定事项
pnpm --filter @sheepdog/cli exec sd2 status
pnpm --filter @sheepdog/cli exec sd2 items
pnpm --filter @sheepdog/cli exec sd2 stop <itemId>
```

> **安全说明**：CLI 刻意不提供 `sd2 approve` 命令。由于同机受托管的 Agent 与主人共享操作系统账户，所有审批必须通过本地 Web 工作台或带签名的平台卡片回调完成，避免出现命令行代理审批漏洞。

完整通道配置模板（仅使用 `env:VAR_NAME` 引用环境变量）见 [examples/config.yaml](./examples/config.yaml)；如需快速创建并实测 Slack Socket Mode 测试机器人，可直接导入 [examples/slack-app-manifest.yaml](./examples/slack-app-manifest.yaml) 并运行 `pnpm smoke:slack`。

## 本地校验与 T1 变异测试

```bash
pnpm build
pnpm typecheck
pnpm lint
pnpm test

# 可选：在干净 git archive 副本上运行 T1 源码变异验证（确认安全门禁在被破坏时必定报红）
node scripts/spec005-t1-mutations.mjs
node scripts/spec006-t1-mutations.mjs
```

## 安全与参与贡献

- 安全边界与漏洞报告方式：[SECURITY.md](./SECURITY.md)
- 开发规范、包边界规则与提交检查：[CONTRIBUTING.md](./CONTRIBUTING.md)

## 开源协议

[Apache-2.0](./LICENSE)
