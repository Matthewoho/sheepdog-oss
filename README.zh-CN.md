# sheepdog

[English README](./README.md)

`sheepdog` 是一个本地优先的 **Personal Agent 注意力与行动治理底座（Personal Attention & Governance Runtime）**。

它不内置大模型推理循环，而是架在你的聊天通道与本机 AI Agent 宿主之间，负责两件事：

- **事（Item）与义务（Obligation）账本**：记录需要处理的信号、谁欠谁什么、回应期与结果期双时钟（等待子任务或对方确认时自动停表）、阶梯催办，以及分三档的完成判定（适配器核到真证据 / 债权人确认 / 到期无异议默认）。
- **意图（Intent）与授权（Grant）闸门**：以 9 个固定风险标签（`destructive`、`prod_write`、`prod_sensitive_read`、`spend`、`owner_credential`、`commit_for_owner`、`info_leaves_org`、`others_property`、`mass_reach`）裁决对外动作。缺省或自称（`claimed`）字段按最坏情况判定，不能靠少填或自报放宽权限。
- **单写入者事件账 + 可物理擦除正文库**：所有状态变更通过唯一常驻进程 `sd2d` 写入只追加的 SQLite `log.db`（带防篡改触发器与 OS 级写入锁）；消息正文单独存在 `bodies.db`（回滚日志模式 + `secure_delete=ON`），撤回或过保留期时从磁盘物理清除。
- **代码与个人规则分离**：个人名词表、分诊归并规则、长期授权表与判例放在独立的私有 Profile 目录中，不混入开源引擎代码。

## 环境要求

- Node.js `>= 24.0.0`（使用内置 `node:sqlite`）
- pnpm `>= 11`

## 模块与当前状态

| 包名 | 职责 | 状态 |
| --- | --- | --- |
| `@sheepdog/kernel` | 纯函数 `(state, command) -> events` 状态机、Zod 契约与查询函数 | 已完成 |
| `@sheepdog/store` | SQLite 只追加事件/命令账本、防改写触发器与快照 | 已完成 |
| `@sheepdog/client` | Unix Socket NDJSON 本机协议、客户端与离线 HMAC 命令队列 | 已完成 |
| `@sheepdog/daemon` | 单写入者 `sd2d` 常驻进程、凭据鉴权、`bodies.db` 正文库与只读 `verify` | 已完成 |
| `@sheepdog/intake` | `SourceAdapter` 信号摄入契约、游标跟读循环与对账报告 | 已完成 |
| `@sheepdog/profile` | Profile 格式校验、Shell 命令风险标签解析、分诊归并规划与内置 `starter-profile` | 规划中（规格 004） |
| `@sheepdog/mcp` 与适配器 | 标准 MCP 服务、调用前快照钩子、本地 Web 控制台、飞书/Telegram 通道、Antigravity/Codex 宿主与统一 CLI | 规划中（规格 005～006） |

## 本地构建与测试

```bash
pnpm install
pnpm build
pnpm -r typecheck
pnpm -r lint
pnpm -r test
```

## 开源协议

[Apache-2.0](./LICENSE)
