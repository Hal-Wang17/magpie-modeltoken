# magpie-modeltoken

**模型Token小店**（`https://www.zdncp.com/`，API 端点 `https://www.zdncp.com/v1`）的 Magpie / Agent2API 通用脚本插件。

## 功能特性

- **多种登录方式**：
  1. **系统访问令牌登录（推荐）**：填入站点「个人设置 → 安全设置」生成的系统访问令牌（非 `sk-` 密钥），永不过期，稳定驱动签到、打工与多分组模型路由。
  2. **用户名 / 邮箱密码登录**：支持明文或站点 RSA-OAEP / AES-GCM 密码加密、2FA（TOTP），自动维护 `new_api_refresh` 会话续期。
  3. **浏览器网页登录**：弹出独立 Chrome / Edge 窗口完成登录（支持扫码、Passkey、验证码），自动遵循宿主直连 / 代理策略并在采集后清理浏览器 Cookie 副本避免轮换冲突。
  4. **网页 Refresh Cookie / 会话 JSON 登录** 与 **纯 API Key 登录**。
- **多分组密钥自动解析与模型路由**：
  - 自动通过 `POST /api/token/{id}/key` 取回账号下各启用分组（如 `赞赏用户`、`模型混池` 等）的完整 `sk-` 密钥，合并动态模型列表并在请求时按模型所属分组自动切换对应 Key（支持从 Gemini URL 路径提取模型 ID 进行分组路由）。
- **按模型家族原生协议（同时兼容 Magpie 与 Agent2API）**：
  - **优先尊重上游端点声明**（`supported_endpoint_types`）：站点声明为 `["openai"]` 的模型走 OpenAI Chat Completions（`@ai-sdk/openai-compatible`，`/v1/chat/completions`）；声明为 `["anthropic"]` 或 `["gemini"]` 且不含 `openai` 的走对应原生协议。
  - **未声明限制时按模型家族原生路由**：Claude → Anthropic Messages（`@ai-sdk/anthropic`，`/v1/messages`，带 `x-api-key` 与 `anthropic-version`）；Gemini → 原生 Gemini 流式（`@ai-sdk/google`，`/v1beta/models/{id}:streamGenerateContent?alt=sse`，带 `x-goog-api-key`）；GPT/Codex/o 系列 → OpenAI Responses（`@ai-sdk/openai`，`/v1/responses`）；DeepSeek / GLM / Kimi / Grok / Agnes / Hy 等 → OpenAI Chat Completions。
  - 纯生图模型（如 `gpt-image`、`*-image`、`grok-imagine` 等）继续自动过滤；模型条目同时写入 `api: { id, url, npm }` 与 `provider: { npm, api }`，loader 不返回 `baseURL`，确保两个宿主的 URL 拼接均落在正确的 `/v1` 或 `/v1beta` 前缀下。
- **每日自动签到 + 最大收益全自动打工（`v0.1.3`）**：
  - **全局最大收益组合选班**：综合计算单班税后净薪、夜班补贴、技能等级加成、3 班全勤奖（+$10）、日/周任务与成就里程碑边际奖励，并结合班次时长（含 `0 秒立即完成工种` 连刷支持）与体力恢复速率（支持高薪耗体班次与低耗回血班次零空窗组合）挑选赚最多钱的 `(岗位, 班次)` 组合。
  - **活期工资智能进修（永久解锁每周 +$5.00 技能周常 + 顺手解锁新工种）**：仅使用刚结算在银行活期里的打工收入（绝不动用原 API 钱包本金），在单位经验成本最低的课程中集中攻克同一技能（优先选择可顺带解锁新工种的技能，如 `体力` 顺手解锁 `外卖骑手`）直至达到周常 `3 级` 门槛，当场领走 `+$5.00` 周常奖并在此后每周永久白领 `+$5.00`；一旦达标立即停止买课。
  - **自动入职全部新工种**：自动检查所有 `can_apply` 的未入职岗位（含免面试直接入职与达标后的面试岗位），调用 `POST /api/work/jobs/{id}/apply` 自动入职。
  - **三通道无缝连续打工（进程内秒级续班定时器 + 签到滚动唤醒 + 余额刷新推进）**：
    1. **进程内秒级续班定时器**：利用 Agent2API Bun 脚本宿主的后台生命周期上下文，在每班 `ends_at + 2s` 准时唤醒结算、续班、提现（消除 10 分钟空闲等待与夜间时段空窗，单日班次吞吐量提升约 35%~40%）；
    2. **定时签到滚动唤醒**：`checkin` 返回带跨零点缓冲保护的 `until`，接入 Agent2API 每日签到计划的 `rolling` 调度；
    3. **余额刷新兜底推进**：后台刷新或手动点击刷新余额时幂等检测并自动结算、续班与提现。
  - **工资自动进入钱包**：所有落入「银行活期账户」的打工工资、全勤奖、任务奖与成就奖励均自动通过 `POST /api/bank/accounts/withdraw` 免手续费全额转入 API 钱包额度。
- **Agent2API 界面查看位置**：
  - **「账号」页 →「余额」列**：直接内联展示 `账户额度`、`打工状态`（含当前工种/班次、体力与实时结算倒计时）、`今日打工`（今日班次/全勤进度、今日净收入、每日任务进度与最高技能等级）与 `每日签到`；点开「额度详情」可查看完整预计时间。
  - **「签到中心 → 每日签到 / 签到记录 / 定时签到与自动任务」**：可查看滚动唤醒的「下次检查」时间及每次签到/结算/进修/入职/转入钱包的详细执行记录。

## 安装

在 Magpie 或 Agent2API 插件页通过 GitHub 仓库安装：

```text
github:Hal-Wang17/magpie-modeltoken
```

## 测试

```bash
npm test
```
