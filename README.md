# magpie-modeltoken

**模型token小店**（`https://www.zdncp.com/`，API 端点 `https://www.zdncp.com/v1`）的 Magpie / Agent2API 通用脚本插件。

## 功能特性

- **多种登录方式**：
  1. **系统访问令牌登录（推荐）**：填入站点「个人设置 → 安全设置」生成的系统访问令牌（非 `sk-` 密钥），永不过期，稳定驱动签到、打工与多分组模型路由。
  2. **用户名 / 邮箱密码登录**：支持明文或站点 RSA-OAEP / AES-GCM 密码加密、2FA（TOTP），自动维护 `new_api_refresh` 会话续期。
  3. **浏览器网页登录**：弹出独立 Chrome / Edge 窗口完成登录（支持扫码、Passkey、验证码），自动遵循宿主直连 / 代理策略并在采集后清理浏览器 Cookie 副本避免轮换冲突。
  4. **网页 Refresh Cookie / 会话 JSON 登录** 与 **纯 API Key 登录**。
- **多分组密钥自动解析与模型路由**：
  - 自动通过 `POST /api/token/{id}/key` 取回账号下各启用分组（如 `赞赏用户`、`模型混池` 等）的完整 `sk-` 密钥，合并动态模型列表并在请求时按模型所属分组自动切换对应 `Bearer` Key。
- **每日自动签到 + 全自动打工循环**：
  - **每日签到**：自动检查 `GET /api/user/checkin?month=YYYY-MM` 并调用 `POST /api/user/checkin` 领取每日额度。
  - **全自动打工（`/api/work/*` + `/api/bank/*`）**：
    1. 若当前有已到期的进行中班次，自动调用 `POST /api/work/shifts/{id}/claim` 结算工资；
    2. 空闲时在体力、技能、信誉与冷却允许范围内，自动对免面试岗位入职（`POST /api/work/jobs/{id}/apply`）并挑选**预估净时薪最高**的岗位与班次（早班 / 晚班 / 夜班）开始打工（`POST /api/work/jobs/{id}/start`）；
    3. 自动领取已达标的每日 / 每周打工任务奖励（`POST /api/work/tasks/{id}/claim`）；
    4. 自动将发放到「银行活期账户」的工资与任务奖励免手续费提现回 API 钱包（`POST /api/bank/accounts/withdraw`），并通过 `until` 返回当前班次预计结束时间，便于宿主到期自动唤醒下一轮结算与续班。
  - **卡片快捷按钮**：在额度卡片上提供「立即打工 / 结算」与「提现活期」按钮，可随时手动触发。

## 安装

在 Magpie 或 Agent2API 插件页通过 GitHub 仓库安装：

```text
github:Hal-Wang17/magpie-modeltoken
```

## 测试

```bash
npm test
```
