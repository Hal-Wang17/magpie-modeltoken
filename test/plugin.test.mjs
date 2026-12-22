import assert from "node:assert/strict"
import { generateKeyPairSync } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { browserArgs, findBrowser, profileRoot, resolveBrowserProxy } from "../src/browser.mjs"
import { ensureSkPrefix, extractRefreshCookie, normalizeCookieJar, quotaToUsd } from "../src/client.mjs"
import { ModeltokenPlugin } from "../src/index.mjs"
import { enrichModel, isImageGenerationModel } from "../src/models.mjs"
import { pickBestShiftPlan, shanghaiDay } from "../src/work.mjs"

test("浏览器临时目录与 Magpie 宿主代理参数解析正确", async () => {
  assert.equal(profileRoot({ LOCALAPPDATA: "C:/Local" }, "win32"), join("C:/Local", "magpie", "modeltoken-browser"))
  assert.equal(findBrowser({ MODELTOKEN_BROWSER: "C:/Windows/System32/notepad.exe" }, "win32"), "C:/Windows/System32/notepad.exe")

  const magpieGlobals = { [Symbol.for("magpie.spawnedBy")]: () => "modeltoken" }
  const direct = await resolveBrowserProxy("https://www.zdncp.com/sign-in", {
    env: { MAGPIE_HTTPS_PROXY: "http://127.0.0.1:7897" },
    globals: magpieGlobals,
    probe: async () => ({ https: "", http: "", all: "", no: "" }),
  })
  assert.deepEqual(direct, { mode: "direct", args: ["--no-proxy-server"] })
  assert.ok(browserArgs("C:/tmp/p", 9222, "https://www.zdncp.com/sign-in", { proxyArgs: direct.args }).includes("--no-proxy-server"))
})

test("模型过滤与元数据富化：过滤生图模型、计算倍率价格并保留思维档位", () => {
  assert.equal(isImageGenerationModel("gpt-image-2"), true)
  assert.equal(isImageGenerationModel("agnes-image-2.5-flash"), true)
  assert.equal(isImageGenerationModel("deepseek-v4.1-flash"), false)

  const enriched = enrichModel(
    { id: "破-deepseek-v4.1-flash" },
    {
      model_name: "破-deepseek-v4.1-flash",
      description: "破甲多模态模型，文本+图像→文本",
      tags: "图像,文本",
      quota_type: 0,
      model_ratio: 1,
      completion_ratio: 4,
      supported_endpoint_types: ["openai"],
    },
    new Map([
      [
        "deepseek-v4.1-flash",
        {
          limit: { context: 1_000_000, output: 384_000 },
          reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
        },
      ],
    ]),
    "https://www.zdncp.com/v1",
  )
  assert.equal(enriched.id, "破-deepseek-v4.1-flash")
  assert.equal(enriched.api.npm, "@ai-sdk/openai-compatible")
  assert.equal(enriched.capabilities.input.image, true)
  assert.equal(enriched.capabilities.attachment, true)
  assert.deepEqual(enriched.cost, { input: 2, output: 8 })
  assert.deepEqual(Object.keys(enriched.variants), ["low", "high", "max"])
})

test("打工选班算法：自动挑选体力足够、免面试或已入职且预估净时薪最高的岗位与班次", () => {
  const nowSec = 1_797_910_000
  const shiftTypes = [
    { code: "morning", name: "早班", pay_multiplier_bps: 10000, stamina_multiplier_bps: 10000, bonus: 0, enabled: true },
    { code: "evening", name: "晚班", pay_multiplier_bps: 11000, stamina_multiplier_bps: 11000, bonus: 0, enabled: true },
    { code: "night", name: "夜班", pay_multiplier_bps: 13000, stamina_multiplier_bps: 14000, bonus: 500000, enabled: true },
  ]
  const jobs = [
    {
      id: 1,
      name: "发传单",
      pay_type: "hourly",
      base_pay: 1_000_000,
      shift_minutes: 60,
      stamina_cost: 20,
      duration_sec: 3600,
      daily_limit: 5,
      daily_count: 0,
      required_skill_type: "communication",
      required_skill_level: 0,
      min_reputation: 0,
      interview_required: false,
      hired: false,
      can_apply: true,
      enabled: true,
    },
    {
      id: 14,
      name: "乞讨",
      pay_type: "hourly",
      base_pay: 500_000,
      shift_minutes: 60,
      stamina_cost: 2,
      duration_sec: 1600,
      daily_limit: 0,
      daily_count: 0,
      required_skill_type: "",
      required_skill_level: 0,
      min_reputation: 0,
      interview_required: false,
      hired: false,
      can_apply: true,
      enabled: true,
    },
    {
      id: 25,
      name: "程序员",
      pay_type: "hourly",
      base_pay: 3_000_000,
      shift_minutes: 60,
      stamina_cost: 30,
      duration_sec: 34000,
      required_skill_type: "technical",
      required_skill_level: 6,
      min_reputation: 200,
      interview_required: true,
      hired: false,
      can_apply: false,
      enabled: true,
    },
  ]

  // With stamina 50: flyer on night shift costs ceil(20 * 1.4) = 28 <= 50, gross = 1M*1.3 + 500k = 1.8M in 3600s -> 1.71M/hr
  // Begging on night shift costs ceil(2 * 1.4) = 3 <= 50, gross = 500k*1.3 + 500k = 1.15M in 1600s -> 2.5875M * 0.95 = 2.458M/hr!
  const best50 = pickBestShiftPlan({
    jobs,
    shiftTypes,
    profile: { stamina: 50, reputation: 100 },
    skills: [],
    settings: { skill_bonus_bps: 300, tax_bps: 500 },
    nowSec,
  })
  assert.equal(best50.job.id, 14)
  assert.equal(best50.shift.code, "night")
  assert.equal(best50.needsApply, true)

  // With stamina 2: even begging (cost 2 on morning, 3 on night) can only take morning/evening (ceil(2*1.1)=3 > 2 -> morning cost=2)!
  const best2 = pickBestShiftPlan({
    jobs,
    shiftTypes,
    profile: { stamina: 2, reputation: 100 },
    skills: [],
    settings: { skill_bonus_bps: 300, tax_bps: 500 },
    nowSec,
  })
  assert.equal(best2.job.id, 14)
  assert.equal(best2.shift.code, "morning")
  assert.equal(best2.cost, 2)
})

test("端到端验证：系统令牌与加密密码登录、多分组密钥路由、每日签到、全自动打工结算/开班/领任务/银行提现", async t => {
  const directory = await mkdtemp(join(tmpdir(), "modeltoken-plugin-test-"))
  t.after(() => rm(directory, { recursive: true, force: true }))

  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString()

  let walletQuota = 2_500_000_000 // $5000.00
  let checkingQuota = 0
  let checkedInToday = false
  let stamina = 50
  let totalEarned = 0
  let totalShifts = 0
  let currentStreak = 1
  let flyerHired = false
  let activeShift = {
    id: 901,
    job_id: 1,
    job_name: "发传单",
    shift_type: "night",
    status: "working",
    started_at: Math.floor(Date.now() / 1000) - 4000,
    ends_at: Math.floor(Date.now() / 1000) - 10, // already finished -> ready to claim!
  }
  let taskClaimed = false
  const calls = []

  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const rawBody = Buffer.concat(chunks).toString()
    const body = rawBody ? JSON.parse(rawBody) : undefined
    const url = new URL(req.url, "http://127.0.0.1")
    calls.push({ method: req.method, path: url.pathname, search: url.search, headers: req.headers, body })
    res.setHeader("content-type", "application/json")

    // OpenAI /v1 gateway endpoints
    if (url.pathname === "/v1/models") {
      const auth = req.headers.authorization
      if (auth === "Bearer sk-full-key-vip") {
        return res.end(JSON.stringify({
          data: [
            { id: "minimax-m4" },
            { id: "deepseek-v4.1-flash" },
            { id: "gpt-image-2" }, // image model -> should be filtered
          ],
        }))
      }
      if (auth === "Bearer sk-full-key-pool") {
        return res.end(JSON.stringify({
          data: [
            { id: "deepseek-v4.1-flash" },
            { id: "grok-4.6" },
          ],
        }))
      }
      res.statusCode = 401
      return res.end(JSON.stringify({ error: { message: "Invalid token" } }))
    }
    if (url.pathname === "/v1/chat/completions") {
      return res.end(JSON.stringify({
        id: "chatcmpl-1",
        choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
      }))
    }

    // Public endpoints
    if (url.pathname === "/api/status") {
      return res.end(JSON.stringify({
        success: true,
        data: {
          system_name: "模型token小店",
          checkin_enabled: true,
          work_module_enabled: true,
          bank_module_enabled: true,
          turnstile_check: false,
          password_login_enabled: true,
          password_login_encryption_enabled: true,
          quota_per_unit: 500_000,
        },
      }))
    }
    if (url.pathname === "/api/pricing") {
      return res.end(JSON.stringify({
        success: true,
        data: [
          { model_name: "minimax-m4", quota_type: 0, model_ratio: 17.5, completion_ratio: 0.5714, supported_endpoint_types: ["openai"] },
          { model_name: "deepseek-v4.1-flash", quota_type: 0, model_ratio: 1, completion_ratio: 4, supported_endpoint_types: ["openai"] },
          { model_name: "grok-4.6", quota_type: 0, model_ratio: 1, completion_ratio: 3, supported_endpoint_types: ["openai"] },
          { model_name: "gpt-image-2", tags: "图片", quota_type: 1, model_price: 10, supported_endpoint_types: ["openai"] },
        ],
      }))
    }
    if (url.pathname === "/api/user/login/encryption-key") {
      return res.end(JSON.stringify({ success: true, data: { kid: "k1", public_key: publicKeyPem } }))
    }
    if (url.pathname === "/api/user/login") {
      assert.equal(body.username, "ecosphere4837")
      assert.equal(body.encryption_key_id, "k1")
      assert.ok(typeof body.password_encrypted === "string" && body.password_encrypted.length > 32)
      res.setHeader("set-cookie", "new_api_refresh=sid123.sec1; Path=/; HttpOnly")
      return res.end(JSON.stringify({
        success: true,
        data: {
          access_token: "panel-jwt-1",
          token_type: "Bearer",
          access_expires_at: Math.floor(Date.now() / 1000) + 900,
          user: { id: 188, username: "ecosphere4837", role: 1, group: "赞赏用户", qq_verified_at: 1797000000 },
          session: {
            sid: "sid123",
            current: true,
            login_method: "password",
            ip: "127.0.0.1",
            user_agent: "test",
            created_at: 1797900000,
            last_active_at: 1797900000,
            expires_at: Math.floor(Date.now() / 1000) + 86400 * 30,
          },
        },
      }))
    }
    if (url.pathname === "/api/user/auth/refresh") {
      res.setHeader("set-cookie", "new_api_refresh=sid123.sec2; Path=/; HttpOnly")
      return res.end(JSON.stringify({
        success: true,
        data: {
          access_token: "panel-jwt-2",
          token_type: "Bearer",
          access_expires_at: Math.floor(Date.now() / 1000) + 900,
          user: { id: 188, username: "ecosphere4837", role: 1, group: "赞赏用户", qq_verified_at: 1797000000 },
          session: { sid: "sid123", current: true, expires_at: Math.floor(Date.now() / 1000) + 86400 * 30 },
        },
      }))
    }

    // Authenticated panel endpoints
    const bearer = req.headers.authorization
    if (!["Bearer sys-tok-188", "Bearer panel-jwt-1", "Bearer panel-jwt-2"].includes(bearer)) {
      res.statusCode = 401
      return res.end(JSON.stringify({ success: false, message: "Unauthorized" }))
    }

    if (url.pathname === "/api/user/self") {
      return res.end(JSON.stringify({
        success: true,
        data: {
          id: 188,
          username: "ecosphere4837",
          display_name: "ecosphere4837",
          group: "赞赏用户",
          role: 1,
          qq_verified_at: 1797000000,
          quota: walletQuota,
          used_quota: 500_000_000,
        },
      }))
    }
    if (url.pathname === "/api/user/self/groups") {
      return res.end(JSON.stringify({
        success: true,
        data: {
          赞赏用户: { desc: "", ratio: 1 },
          模型混池: { desc: "", ratio: 1 },
        },
      }))
    }
    if (url.pathname === "/api/token/") {
      return res.end(JSON.stringify({
        success: true,
        data: {
          page: 1,
          page_size: 100,
          total: 2,
          items: [
            { id: 809, user_id: 188, key: "JMG************xyz", status: 1, name: "ds", unlimited_quota: true, remain_quota: -100, expired_time: -1, group: "赞赏用户" },
            { id: 637, user_id: 188, key: "UVF************abc", status: 1, name: "a", unlimited_quota: true, remain_quota: -50, expired_time: -1, group: "模型混池" },
          ],
        },
      }))
    }
    if (url.pathname === "/api/token/809/key" && req.method === "POST") {
      return res.end(JSON.stringify({ success: true, data: { key: "full-key-vip" } }))
    }
    if (url.pathname === "/api/token/637/key" && req.method === "POST") {
      return res.end(JSON.stringify({ success: true, data: { key: "full-key-pool" } }))
    }
    if (url.pathname === "/api/user/checkin" && req.method === "GET") {
      const day = shanghaiDay()
      return res.end(JSON.stringify({
        success: true,
        data: {
          enabled: true,
          min_quota: 75_000_000,
          max_quota: 75_000_000,
          stats: {
            checked_in_today: checkedInToday,
            total_checkins: checkedInToday ? 44 : 43,
            records: checkedInToday ? [{ checkin_date: day.date, quota_awarded: 75_000_000 }] : [],
          },
        },
      }))
    }
    if (url.pathname === "/api/user/checkin" && req.method === "POST") {
      if (checkedInToday) {
        return res.end(JSON.stringify({ success: false, message: "今天已经签到过了" }))
      }
      checkedInToday = true
      walletQuota += 75_000_000 // +$150.00
      return res.end(JSON.stringify({
        success: true,
        message: "签到成功",
        data: { quota_awarded: 75_000_000 },
      }))
    }

    // Work endpoints
    if (url.pathname === "/api/work/overview") {
      return res.end(JSON.stringify({
        success: true,
        data: {
          profile: {
            id: 53,
            user_id: 188,
            stamina,
            reputation: 100,
            total_earned: totalEarned,
            total_shifts: totalShifts,
            current_streak: currentStreak,
          },
          settings: {
            stamina_max: 50,
            stamina_regen_seconds: 160,
            skill_bonus_bps: 300,
            tax_bps: 500,
          },
          shift_types: [
            { code: "morning", name: "早班", pay_multiplier_bps: 10000, stamina_multiplier_bps: 10000, bonus: 0, enabled: true },
            { code: "night", name: "夜班", pay_multiplier_bps: 13000, stamina_multiplier_bps: 14000, bonus: 500_000, enabled: true },
          ],
          skills: [],
          active_shift: activeShift,
        },
      }))
    }
    if (url.pathname === "/api/work/shifts/901/claim" && req.method === "POST") {
      const netPay = 1_710_000 // $3.42
      checkingQuota += netPay
      totalEarned += netPay
      totalShifts += 1
      currentStreak = 2
      activeShift = null
      return res.end(JSON.stringify({ success: true, data: { net_pay: netPay, gross_pay: 1_800_000, tax: 90_000 } }))
    }
    if (url.pathname === "/api/work/jobs") {
      return res.end(JSON.stringify({
        success: true,
        data: {
          items: [
            {
              id: 1,
              code: "flyer",
              name: "发传单",
              pay_type: "hourly",
              base_pay: 1_000_000,
              shift_minutes: 60,
              stamina_cost: 20,
              duration_sec: 3600,
              daily_limit: 5,
              daily_count: 1,
              required_skill_type: "communication",
              required_skill_level: 0,
              min_reputation: 0,
              interview_required: false,
              hired: flyerHired,
              can_apply: true,
              enabled: true,
            },
          ],
        },
      }))
    }
    if (url.pathname === "/api/work/jobs/1/apply" && req.method === "POST") {
      flyerHired = true
      return res.end(JSON.stringify({ success: true, data: { message: "入职成功" } }))
    }
    if (url.pathname === "/api/work/jobs/1/start" && req.method === "POST") {
      assert.equal(body.shift_type, "night")
      stamina -= 28
      const nowSec = Math.floor(Date.now() / 1000)
      activeShift = {
        id: 902,
        job_id: 1,
        job_name: "发传单",
        shift_type: "night",
        status: "working",
        started_at: nowSec,
        ends_at: nowSec + 3600,
      }
      return res.end(JSON.stringify({ success: true, data: { shift: activeShift } }))
    }
    if (url.pathname === "/api/work/tasks") {
      return res.end(JSON.stringify({
        success: true,
        data: {
          items: [
            {
              id: 1,
              code: "daily_shifts_1",
              name: "每日打工 1 次",
              period: "daily",
              metric: "shifts",
              target: 1,
              progress: totalShifts,
              reward: 250_000, // $0.50
              claimable: totalShifts >= 1 && !taskClaimed,
              claimed: taskClaimed,
              enabled: true,
            },
          ],
        },
      }))
    }
    if (url.pathname === "/api/work/tasks/1/claim" && req.method === "POST") {
      taskClaimed = true
      checkingQuota += 250_000
      return res.end(JSON.stringify({ success: true, data: { reward: 250_000 } }))
    }

    // Bank endpoints
    if (url.pathname === "/api/bank/overview") {
      return res.end(JSON.stringify({
        success: true,
        data: {
          accounts: [
            { id: 202, user_id: 188, account_type: "checking", balance: checkingQuota, frozen: 0, status: "active" },
          ],
          assets: { checking: checkingQuota, net: checkingQuota },
        },
      }))
    }
    if (url.pathname === "/api/bank/accounts/withdraw" && req.method === "POST") {
      const amt = Number(body.amount)
      assert.ok(amt > 0 && amt <= checkingQuota)
      checkingQuota -= amt
      walletQuota += amt
      return res.end(JSON.stringify({ success: true, data: { amount: amt } }))
    }

    res.statusCode = 404
    res.end(JSON.stringify({ success: false, message: `not found: ${url.pathname}` }))
  })

  await new Promise(r => server.listen(0, "127.0.0.1", r))
  t.after(() => { server.closeAllConnections(); server.close() })
  const origin = `http://127.0.0.1:${server.address().port}`

  let savedAuth
  const plugin = await ModeltokenPlugin(
    { directory, client: { auth: { async set({ body }) { savedAuth = body } } } },
    { panelBaseUrl: origin, baseUrl: `${origin}/v1`, skipModelsDev: true },
  )

  // 1. Test encrypted password login method
  const pwdMethod = plugin.auth.methods.find(m => m.label.startsWith("用户名 / 邮箱密码登录"))
  const pwdRes = await pwdMethod.authorize({ username: "ecosphere4837", password: "secret-password-123" })
  assert.equal(pwdRes.type, "success", pwdRes.error)
  assert.equal(pwdRes.access, "sk-full-key-vip")
  assert.match(pwdRes.cookieJar, /^new_api_refresh=sid123\.sec1/)

  // 2. Test system token login method
  const sysMethod = plugin.auth.methods.find(m => m.label.startsWith("系统访问令牌登录"))
  const authRes = await sysMethod.authorize({ systemToken: "sys-tok-188", userId: "188" })
  assert.equal(authRes.type, "success", authRes.error)
  savedAuth = authRes

  // 3. Test multi-group model discovery and routing
  const catalog = await plugin.provider.models({ models: {} }, { auth: savedAuth })
  assert.deepEqual(Object.keys(catalog), ["minimax-m4", "deepseek-v4.1-flash", "grok-4.6"])
  assert.equal(catalog["gpt-image-2"], undefined)

  const loader = await plugin.auth.loader(async () => savedAuth)
  const rVip = await loader.fetch(`${origin}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "minimax-m4", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(rVip.status, 200)
  assert.equal(calls.at(-1).headers.authorization, "Bearer sk-full-key-vip")

  const rPool = await loader.fetch(`${origin}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "grok-4.6", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(rPool.status, 200)
  assert.equal(calls.at(-1).headers.authorization, "Bearer sk-full-key-pool")

  // 4. Test full automatic check-in + work settlement + auto-apply + start next shift + claim task + withdraw bank to wallet!
  const checkinRes = await plugin.auth.checkin(async () => savedAuth)
  assert.equal(checkinRes.outcome, "claimed", checkinRes.message)
  // $150 (checkin) + $3.42 (shift 901) + $0.50 (daily_shifts_1 task) = $153.92!
  assert.equal(checkinRes.credit, 153.92)
  assert.equal(checkinRes.streak, 2)
  assert.equal(checkingQuota, 0) // all withdrawn to API wallet!
  assert.equal(quotaToUsd(walletQuota), 5153.92)
  assert.ok(activeShift && activeShift.id === 902)
  // until should point to activeShift.ends_at * 1000 + 3000 so host wakes up when shift 902 finishes!
  assert.ok(Math.abs(checkinRes.until - (activeShift.ends_at * 1000 + 3000)) < 1000)

  // 5. Usage card shows updated wallet balance and active work shift
  const usageRes = await plugin.auth.usage(async () => savedAuth)
  assert.equal(usageRes.balance, "5153.92 USD")
  assert.match(usageRes.windows.find(w => w.name === "每日签到").display, /今日已签到/)
  assert.match(usageRes.windows.find(w => w.name === "打工中心").display, /发传单 进行中/)
  assert.ok(usageRes.actions.some(a => a.id === "work-cycle"))

  // 6. Second check-in call while shift 902 is still running -> outcome "done", credit 0, preserves shift wake time
  const secondRes = await plugin.auth.checkin(async () => savedAuth)
  assert.equal(secondRes.outcome, "done")
  assert.equal(secondRes.credit, 0)
})

test("辅助函数校验：sk- 前缀与 Cookie 规范化", () => {
  assert.equal(ensureSkPrefix("abc"), "sk-abc")
  assert.equal(ensureSkPrefix("sk-abc"), "sk-abc")
  assert.equal(normalizeCookieJar("new_api_refresh=s1.t1"), "new_api_refresh=s1.t1; new_api_has_session=1")
  const h = new Headers({ "set-cookie": "new_api_refresh=s1.t2; Path=/; HttpOnly" })
  assert.equal(extractRefreshCookie(h, "s1")?.cookieJar, "new_api_refresh=s1.t2; new_api_has_session=1")
})
