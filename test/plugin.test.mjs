import assert from "node:assert/strict"
import { generateKeyPairSync } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { browserArgs, findBrowser, profileRoot, resolveBrowserProxy } from "../src/browser.mjs"
import { ensureSkPrefix, extractRefreshCookie, normalizeCookieJar, quotaToUsd } from "../src/client.mjs"
import { ModeltokenPlugin } from "../src/index.mjs"
import { enrichModel, isImageGenerationModel } from "../src/models.mjs"
import { pickBestShiftPlan, pickBestSkillCourseToTrain, runWorkAutomation, shanghaiDay } from "../src/work.mjs"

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

  // With stamina 2: waiting 160s for 1 stamina to run 乞讨·夜班 ($1.955 / 1760s = $4.00/hr)
  // beats immediately running 乞讨·早班 ($0.85 / 1600s = $1.91/hr) by >2x, so picker intentionally waits (returns null)!
  const best2 = pickBestShiftPlan({
    jobs,
    shiftTypes,
    profile: { stamina: 2, reputation: 100 },
    skills: [],
    settings: { stamina_max: 50, stamina_regen_seconds: 160, skill_bonus_bps: 300, tax_bps: 500 },
    nowSec,
  })
  assert.equal(best2, null)

  // Real-world zdncp dual-resource LP: 乞讨·夜班 (1600s, 3st, $1.955) + 流浪者·夜班 (60s, 14st, $0.85)
  // At stamina >= 17 (14 + 3): runs 流浪者·夜班 to burn surplus stamina while preserving >=3 stamina for 乞讨·夜班!
  // At stamina 16 (16 - 14 = 2 < 3): does NOT drop stamina below 3; switches to 乞讨·夜班 instead!
  // Also NEVER picks 0-pay 流浪者·早班 even when daily tasks are unclaimed!
  const zdncpJobs = [
    ...jobs.map(j => (j.id === 14 ? { ...j, hired: true, can_apply: false } : j)),
    {
      id: 27,
      name: "流浪者",
      pay_type: "hourly",
      base_pay: 0,
      shift_minutes: 60,
      stamina_cost: 10,
      duration_sec: 60,
      daily_limit: 0,
      daily_count: 0,
      min_reputation: 0,
      interview_required: false,
      hired: true,
      can_apply: false,
      enabled: true,
    },
  ]
  const unclaimedTasks = [
    { id: 1, period: "daily", metric: "shifts", target: 1, progress: 0, reward: 250_000, claimed: false, enabled: true },
    { id: 2, period: "daily", metric: "shifts", target: 3, progress: 0, reward: 1_000_000, claimed: false, enabled: true },
  ]
  const lpAt17 = pickBestShiftPlan({
    jobs: zdncpJobs,
    shiftTypes,
    profile: { stamina: 17, reputation: 97 },
    skills: [],
    settings: { stamina_max: 50, stamina_regen_seconds: 160, skill_bonus_bps: 300, tax_bps: 1500, full_attendance_bonus: 5_000_000, full_attendance_shifts: 3 },
    tasks: unclaimedTasks,
    nowSec,
  })
  assert.equal(lpAt17.job.id, 27)
  assert.equal(lpAt17.shift.code, "night")

  const lpAt16 = pickBestShiftPlan({
    jobs: zdncpJobs,
    shiftTypes,
    profile: { stamina: 16, reputation: 97 },
    skills: [],
    settings: { stamina_max: 50, stamina_regen_seconds: 160, skill_bonus_bps: 300, tax_bps: 1500, full_attendance_bonus: 5_000_000, full_attendance_shifts: 3 },
    tasks: unclaimedTasks,
    nowSec,
  })
  assert.equal(lpAt16.job.id, 14)
  assert.equal(lpAt16.shift.code, "night")

  const lpAt10 = pickBestShiftPlan({
    jobs: zdncpJobs,
    shiftTypes,
    profile: { stamina: 10, reputation: 97 },
    skills: [],
    settings: { stamina_max: 50, stamina_regen_seconds: 160, skill_bonus_bps: 300, tax_bps: 1500, full_attendance_bonus: 5_000_000, full_attendance_shifts: 3 },
    tasks: unclaimedTasks,
    nowSec,
  })
  // Never picks 0-pay 流浪者·早班 (cost 10, pay $0)! Picks 乞讨·夜班!
  assert.equal(lpAt10.job.id, 14)
  assert.equal(lpAt10.shift.code, "night")

  // High-pay high-stamina job + begging stamina-refill combination:
  // Suppose a newly hired job id=99 pays 4,000,000 base in 3600s costing 25 stamina (night cost 35 <= 50, net $10.83/hr > begging $4.92/hr):
  // At stamina 50 -> picks job 99 night; at stamina 20 (< 35) -> seamlessly runs begging night (+7 net stamina + $4.92/hr) to refill stamina!
  const comboJobs = [
    ...jobs.map(j => (j.id === 14 ? { ...j, hired: true, can_apply: false } : j)),
    {
      id: 99,
      name: "AI训练师",
      pay_type: "hourly",
      base_pay: 4_000_000,
      shift_minutes: 60,
      stamina_cost: 25,
      duration_sec: 3600,
      daily_limit: 5,
      daily_count: 0,
      min_reputation: 0,
      interview_required: true,
      hired: true,
      can_apply: false,
      enabled: true,
    },
  ]
  const comboHigh = pickBestShiftPlan({
    jobs: comboJobs,
    shiftTypes,
    profile: { stamina: 50, reputation: 100 },
    skills: [],
    settings: { stamina_max: 50, stamina_regen_seconds: 160, skill_bonus_bps: 300, tax_bps: 500 },
    nowSec,
  })
  assert.equal(comboHigh.job.id, 99)
  assert.equal(comboHigh.shift.code, "night")

  const comboRefill = pickBestShiftPlan({
    jobs: comboJobs,
    shiftTypes,
    profile: { stamina: 20, reputation: 100 },
    skills: [],
    settings: { stamina_max: 50, stamina_regen_seconds: 160, skill_bonus_bps: 300, tax_bps: 500 },
    nowSec,
  })
  assert.equal(comboRefill.job.id, 14)
  assert.equal(comboRefill.shift.code, "night")

  // Burst stamina trap guard when NO stamina-surplus job exists (all jobs consume net stamina > regen):
  // Job A: 900s, cost 45 stamina (regen = 45*160 = 7200s!), net = 1,900,000 -> true sustainable rate = 950k/hr
  // Job B: 3600s, cost 25 stamina (regen = 25*160 = 4000s > 3600s), net = 1,710,000 -> sustainable rate = 1.539M/hr!
  const trapJobs = [
    { id: 10, name: "短时透支工", pay_type: "hourly", base_pay: 2_000_000, shift_minutes: 60, stamina_cost: 45, duration_sec: 900, hired: true, enabled: true },
    { id: 11, name: "稳健高薪工", pay_type: "hourly", base_pay: 1_800_000, shift_minutes: 60, stamina_cost: 25, duration_sec: 3600, hired: true, enabled: true },
  ]
  const trapPick = pickBestShiftPlan({
    jobs: trapJobs,
    shiftTypes: [shiftTypes[0]],
    profile: { stamina: 45, reputation: 100 },
    skills: [],
    settings: { stamina_max: 50, stamina_regen_seconds: 160, skill_bonus_bps: 300, tax_bps: 500 },
    nowSec,
  })
  assert.equal(trapPick.job.id, 11)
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
  let coderHired = false
  let nextShiftSeq = 902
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
          skills: [{ skill_type: "technical", level: 6 }],
          tasks: [
            {
              id: 1,
              code: "daily_shifts_1",
              name: "每日打工 1 次",
              period: "daily",
              metric: "shifts",
              target: 1,
              progress: totalShifts,
              reward: 250_000,
              claimable: totalShifts >= 1 && !taskClaimed,
              claimed: taskClaimed,
              enabled: true,
            },
            {
              id: 3,
              code: "daily_earn_5",
              name: "每日工资 $5",
              period: "daily",
              metric: "earnings",
              target: 2_500_000,
              progress: totalEarned,
              reward: 500_000,
              claimable: false,
              claimed: false,
              enabled: true,
            },
          ],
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
              can_apply: !flyerHired,
              enabled: true,
            },
            {
              id: 25,
              code: "coder",
              name: "程序员",
              pay_type: "hourly",
              base_pay: 3_000_000,
              shift_minutes: 60,
              stamina_cost: 30,
              duration_sec: 34_000,
              daily_limit: 1,
              daily_count: 0,
              required_skill_type: "technical",
              required_skill_level: 6,
              min_reputation: 100,
              interview_required: true,
              hired: coderHired,
              can_apply: !coderHired,
              enabled: true,
            },
          ],
        },
      }))
    }
    if (url.pathname === "/api/work/jobs/1/apply" && req.method === "POST") {
      flyerHired = true
      return res.end(JSON.stringify({ success: true, data: { hired: true, message: "入职成功" } }))
    }
    if (url.pathname === "/api/work/jobs/25/apply" && req.method === "POST") {
      coderHired = true
      return res.end(JSON.stringify({ success: true, data: { hired: true, message: "面试通过，已录用" } }))
    }
    if (url.pathname === "/api/work/jobs/1/start" && req.method === "POST") {
      assert.equal(body.shift_type, "night")
      stamina -= 28
      const nowSec = Math.floor(Date.now() / 1000)
      activeShift = {
        id: nextShiftSeq++,
        job_id: 1,
        job_name: "发传单",
        shift_type: "night",
        status: "working",
        started_at: nowSec,
        ends_at: nowSec + 3600,
      }
      return res.end(JSON.stringify({ success: true, data: { shift: activeShift } }))
    }
    if (url.pathname === "/api/work/shifts/902/claim" && req.method === "POST") {
      const netPay = 1_710_000 // $3.42
      checkingQuota += netPay
      totalEarned += netPay
      totalShifts += 1
      activeShift = null
      return res.end(JSON.stringify({ success: true, data: { net_pay: netPay, gross_pay: 1_800_000, tax: 90_000 } }))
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
    { panelBaseUrl: origin, baseUrl: `${origin}/v1`, skipModelsDev: true, enableBackgroundTimer: false },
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
  // until should point to activeShift.ends_at * 1000 + 2000 so host wakes up right when shift 902 finishes!
  assert.ok(Math.abs(checkinRes.until - (activeShift.ends_at * 1000 + 2000)) < 2500)

  // 5. Usage card shows updated wallet balance, inline active work shift with countdown resetsAt, and daily work stats
  const usageRes = await plugin.auth.usage(async () => savedAuth)
  assert.equal(usageRes.balance, "5153.92 USD")
  assert.equal(flyerHired, true)
  assert.equal(coderHired, true) // interview_required new job was ALSO automatically applied & hired!
  assert.match(usageRes.windows.find(w => w.name === "每日签到").display, /今日已签到/)
  const workStateWin = usageRes.windows.find(w => w.name === "打工状态")
  assert.match(workStateWin.display, /发传单·夜班 · 体力/)
  assert.equal(workStateWin.aside, true)
  assert.ok(workStateWin.resetsAt > Date.now())
  const todayWorkWin = usageRes.windows.find(w => w.name === "今日打工")
  assert.match(todayWorkWin.display, /今日 1\/3 班 · 今日 \+\$3\.42 · 任务 1\/2/)
  assert.equal(todayWorkWin.aside, true)
  assert.ok(usageRes.actions.some(a => a.id === "work-cycle"))

  // 6. Second check-in call while shift 902 is still running -> outcome "done", credit 0, preserves shift wake time
  const secondRes = await plugin.auth.checkin(async () => savedAuth)
  assert.equal(secondRes.outcome, "done")
  assert.equal(secondRes.credit, 0)

  // 7. When shift 902 finishes and Agent2API polls usage() in the background (even without checkin()),
  // usage() automatically settles shift 902, withdraws +$3.42 to API wallet, and starts the next optimal shift!
  stamina = 50
  activeShift.ends_at = Math.floor(Date.now() / 1000) - 5
  const usageAfterShift = await plugin.auth.usage(async () => savedAuth)
  assert.equal(checkingQuota, 0)
  assert.equal(usageAfterShift.balance, "5157.34 USD")
  assert.ok(activeShift && activeShift.id === 903)
  assert.match(usageAfterShift.windows.find(w => w.name === "今日打工").display, /今日 2\/3 班 · 今日 \+\$6\.84/)
})

test("周常技能进修与 0 秒立即完成工种连刷：仅用活期进修解锁周常 +$5.00 与新工种，达标后停买并全额转入钱包", async () => {
  const courses = [
    { id: 1, code: "comm_basic", name: "沟通入门", skill_type: "communication", exp: 60, cost: 1_000_000, enabled: true },
    { id: 2, code: "comm_adv", name: "沟通进阶", skill_type: "communication", exp: 150, cost: 3_000_000, enabled: true },
    { id: 3, code: "phys_basic", name: "体能训练", skill_type: "physical", exp: 60, cost: 1_000_000, enabled: true },
    { id: 4, code: "tech_basic", name: "技术培训", skill_type: "technical", exp: 60, cost: 1_500_000, enabled: true },
  ]
  const jobs = [
    { id: 1, name: "发传单", pay_type: "hourly", base_pay: 1_000_000, shift_minutes: 60, stamina_cost: 20, duration_sec: 3600, required_skill_type: "communication", required_skill_level: 0, hired: true, enabled: true },
    { id: 3, name: "外卖骑手", pay_type: "piece", base_pay: 260_000, units_min: 10, units_max: 20, stamina_cost: 40, duration_sec: 24_000, required_skill_type: "physical", required_skill_level: 1, min_reputation: 0, hired: false, can_apply: false, enabled: true },
    { id: 14, name: "乞讨", pay_type: "hourly", base_pay: 500_000, shift_minutes: 60, stamina_cost: 2, duration_sec: 1600, hired: true, enabled: true },
  ]
  const tasks = [
    { id: 7, code: "weekly_skill_3", name: "每周技能 3 级", period: "weekly", metric: "skill_level", target: 3, progress: 0, reward: 2_500_000, claimable: false, claimed: false, enabled: true },
  ]

  // Picks physical (phys_basic $2 / 60 EXP) because it ties for cheapest $/EXP AND unlocks 外卖骑手 at Lv.1!
  const picked = pickBestSkillCourseToTrain({
    courses,
    skills: [],
    tasks,
    jobs,
    shiftTypes: [],
    profile: { stamina: 50, reputation: 100 },
    settings: { skill_max_level: 10 },
  })
  assert.equal(picked.course.id, 3)
  assert.equal(picked.skillType, "physical")

  // Once any skill reaches Lv.3, stops buying courses completely!
  const stopped = pickBestSkillCourseToTrain({
    courses,
    skills: [{ skill_type: "physical", level: 3, exp: 300 }],
    tasks,
    jobs: jobs.map(j => (j.id === 3 ? { ...j, hired: true } : j)),
    shiftTypes: [],
    profile: { stamina: 50, reputation: 100 },
    settings: { skill_max_level: 10 },
  })
  assert.equal(stopped, null)

  // Mock end-to-end runWorkAutomation with 2 instant (0-sec) shifts + auto-training to Lv.3 + claiming weekly_skill_3 + hiring 外卖骑手!
  let checking = 3_500_000 // $7.00 in checking from prior shifts
  let wallet = 0
  let physExp = 0
  let physLevel = 0
  let deliveryHired = false
  let weeklyClaimed = false
  let instantRemaining = 2
  let activeShift = null

  const mockApi = {
    async workOverview() {
      return {
        profile: { stamina: 50, reputation: 100, total_earned: 3_500_000, current_streak: 1 },
        settings: { stamina_max: 50, stamina_regen_seconds: 160, full_attendance_shifts: 3, tax_bps: 500 },
        shift_types: [{ code: "night", name: "夜班", pay_multiplier_bps: 13_000, stamina_multiplier_bps: 14_000, bonus: 500_000, enabled: true }],
        skills: physExp > 0 ? [{ skill_type: "physical", level: physLevel, exp: physExp }] : [],
        tasks: [
          {
            id: 7,
            code: "weekly_skill_3",
            period: "weekly",
            metric: "skill_level",
            target: 3,
            progress: physLevel,
            reward: 2_500_000,
            claimable: physLevel >= 3 && !weeklyClaimed,
            claimed: weeklyClaimed,
            enabled: true,
          },
        ],
        active_shift: activeShift,
      }
    },
    async workTasks() {
      return (await this.workOverview()).tasks
    },
    async workClaimTask(t, u, id) {
      assert.equal(id, 7)
      weeklyClaimed = true
      checking += 2_500_000
      return { reward: 2_500_000 }
    },
    async workCourses() {
      return courses
    },
    async workTrain(t, u, cid) {
      assert.equal(cid, 3)
      checking -= 1_000_000
      physExp += 100
      physLevel = Math.floor(physExp / 100)
      return { ok: true }
    },
    async workJobs() {
      return [
        {
          id: 88,
          name: "闪电兼职",
          pay_type: "hourly",
          base_pay: 500_000,
          shift_minutes: 60,
          stamina_cost: 1,
          duration_sec: 0,
          daily_limit: 2,
          daily_count: 2 - instantRemaining,
          hired: true,
          enabled: true,
        },
        {
          id: 3,
          name: "外卖骑手",
          pay_type: "piece",
          base_pay: 260_000,
          units_min: 10,
          units_max: 20,
          stamina_cost: 40,
          duration_sec: 24_000,
          required_skill_type: "physical",
          required_skill_level: 1,
          hired: deliveryHired,
          can_apply: physLevel >= 1 && !deliveryHired,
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
          hired: true,
          enabled: true,
        },
      ]
    },
    async workApply(t, u, jid) {
      if (jid === 3) deliveryHired = true
      return { hired: true }
    },
    async workStart(t, u, jid, shiftCode) {
      const nowSec = Math.floor(Date.now() / 1000)
      if (jid === 88) {
        instantRemaining -= 1
        activeShift = { id: 500 + instantRemaining, job_id: 88, job_name: "闪电兼职", shift_type: shiftCode, started_at: nowSec, ends_at: nowSec }
      } else {
        activeShift = { id: 600, job_id: jid, job_name: "乞讨", shift_type: shiftCode, started_at: nowSec, ends_at: nowSec + 1600 }
      }
      return { shift: activeShift }
    },
    async workClaimShift() {
      activeShift = null
      checking += 1_000_000
      return { net_pay: 1_000_000 }
    },
    async bankOverview() {
      return { accounts: [{ account_type: "checking", status: "active", balance: checking, frozen: 0 }] }
    },
    async bankWithdraw(t, u, amt) {
      checking -= amt
      wallet += amt
      return { amount: amt }
    },
  }

  const res = await runWorkAutomation({ api: mockApi, token: "t", userId: "188" })
  assert.equal(physLevel, 3) // Trained physical Lv.0 -> Lv.3!
  assert.equal(res.trainedCoursesCount, 3) // Stopped immediately at Lv.3!
  assert.equal(weeklyClaimed, true) // Claimed +$5.00 weekly_skill_3!
  assert.equal(deliveryHired, true) // Unlocked & auto-hired 外卖骑手!
  assert.equal(instantRemaining, 0) // Both 0-sec instant shifts ran & settled in the same cycle!
  assert.equal(res.activeShift?.jobName, "乞讨") // Ended on ongoing 乞讨·夜班!
  assert.equal(checking, 0) // 100% remaining checking swept into API wallet!
  // Wallet = initial $7.00 - $6.00 (3 courses) + $5.00 (weekly_skill_3) + $4.00 (2 instant shifts) = $10.00 (5,000,000 quota)!
  assert.equal(wallet, 5_000_000)
})

test("辅助函数校验：sk- 前缀与 Cookie 规范化", () => {
  assert.equal(ensureSkPrefix("abc"), "sk-abc")
  assert.equal(ensureSkPrefix("sk-abc"), "sk-abc")
  assert.equal(normalizeCookieJar("new_api_refresh=s1.t1"), "new_api_refresh=s1.t1; new_api_has_session=1")
  const h = new Headers({ "set-cookie": "new_api_refresh=s1.t2; Path=/; HttpOnly" })
  assert.equal(extractRefreshCookie(h, "s1")?.cookieJar, "new_api_refresh=s1.t2; new_api_has_session=1")
})

test("Agent2API 宿主选项契约：所有 auth.options[].key 均为小写规范，默认启用自动打工，关闭时不显示午夜误导倒计时", async t => {
  const OPTION_KEY_RE = /^[a-z0-9_-]{1,40}$/
  let hostValues = {}
  let defs = []
  const magpieHost = {
    options: () => Object.fromEntries(defs.map(o => [o.key, typeof hostValues[o.key] === "boolean" ? hostValues[o.key] : o.default === true])),
    option: (id, key) => magpieHost.options(id)[key] === true,
  }

  let checking = 928_660 // $1.85732
  let wallet = 5_000_000
  let startedCount = 0
  let activeShift = null

  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
    const url = new URL(req.url, "http://127.0.0.1")
    res.setHeader("content-type", "application/json")

    if (url.pathname === "/api/user/self") {
      return res.end(JSON.stringify({
        success: true,
        data: { id: 188, username: "tester", group: "赞赏用户", role: 1, qq_verified_at: 1797000000, quota: wallet, used_quota: 0 },
      }))
    }
    if (url.pathname === "/api/user/checkin" && req.method === "GET") {
      return res.end(JSON.stringify({
        success: true,
        data: { enabled: true, stats: { checked_in_today: true, total_checkins: 1, records: [{ checkin_date: shanghaiDay().date, quota_awarded: 75_000_000 }] } },
      }))
    }
    if (url.pathname === "/api/work/overview") {
      return res.end(JSON.stringify({
        success: true,
        data: {
          profile: { id: 1, user_id: 188, stamina: activeShift ? 36 : 50, reputation: 100, total_earned: 0, current_streak: 1 },
          settings: { stamina_max: 50, stamina_regen_seconds: 160, full_attendance_shifts: 3, tax_bps: 500 },
          shift_types: [{ code: "night", name: "夜班", pay_multiplier_bps: 13_000, stamina_multiplier_bps: 14_000, bonus: 500_000, enabled: true }],
          skills: [{ skill_type: "physical", level: 3, exp: 300 }],
          tasks: [],
          active_shift: activeShift,
        },
      }))
    }
    if (url.pathname === "/api/work/jobs") {
      return res.end(JSON.stringify({
        success: true,
        data: {
          items: [
            { id: 27, name: "流浪者", pay_type: "hourly", base_pay: 1_000_000, shift_minutes: 60, stamina_cost: 10, duration_sec: 60, hired: true, enabled: true },
          ],
        },
      }))
    }
    if (url.pathname === "/api/work/jobs/27/start" && req.method === "POST") {
      startedCount += 1
      const nowSec = Math.floor(Date.now() / 1000)
      activeShift = { id: 700 + startedCount, job_id: 27, job_name: "流浪者", shift_type: body.shift_type || "night", started_at: nowSec, ends_at: nowSec + 60 }
      return res.end(JSON.stringify({ success: true, data: { shift: activeShift } }))
    }
    if (url.pathname === "/api/work/tasks") {
      return res.end(JSON.stringify({ success: true, data: { items: [] } }))
    }
    if (url.pathname === "/api/bank/overview") {
      return res.end(JSON.stringify({
        success: true,
        data: { accounts: [{ account_type: "checking", status: "active", balance: checking, frozen: 0 }], assets: { checking, net: checking } },
      }))
    }
    if (url.pathname === "/api/bank/accounts/withdraw" && req.method === "POST") {
      wallet += Number(body.amount)
      checking -= Number(body.amount)
      return res.end(JSON.stringify({ success: true, data: { amount: Number(body.amount) } }))
    }
    res.statusCode = 404
    res.end(JSON.stringify({ success: false, message: url.pathname }))
  })

  await new Promise(r => server.listen(0, "127.0.0.1", r))
  t.after(() => { server.closeAllConnections(); server.close() })
  const origin = `http://127.0.0.1:${server.address().port}`

  const plugin = await ModeltokenPlugin(
    { magpie: magpieHost },
    { panelBaseUrl: origin, baseUrl: `${origin}/v1`, skipModelsDev: true, enableBackgroundTimer: false },
  )

  // Verify every declared option passes Agent2API host's strict optionDefinitions filter
  assert.ok(Array.isArray(plugin.auth.options) && plugin.auth.options.length === 4)
  for (const opt of plugin.auth.options) {
    assert.match(opt.key, OPTION_KEY_RE, `option key "${opt.key}" must match Agent2API /^[a-z0-9_-]{1,40}$/`)
    assert.ok(typeof opt.label === "string" && opt.label.length > 0 && opt.label.length <= 60)
  }
  defs = plugin.auth.options.filter(o => OPTION_KEY_RE.test(o.key))
  assert.equal(defs.length, plugin.auth.options.length)

  const auth = { key: "sk-test", access: "sk-test", systemToken: "sys-tok-188", metadata: { userId: "188" } }

  // 1. With auto_work explicitly disabled: checkin returns midnight until, but usage does NOT show a misleading countdown on 打工状态
  hostValues = { auto_work: false, auto_withdraw_work_to_wallet: false }
  const ckDisabled = await plugin.auth.checkin(async () => auth)
  assert.equal(ckDisabled.outcome, "done")
  assert.equal(ckDisabled.workWakeMs, undefined)
  assert.equal(startedCount, 0)
  const usageDisabled = await plugin.auth.usage(async () => auth)
  const winDisabled = usageDisabled.windows.find(w => w.name === "打工状态")
  assert.match(winDisabled.display, /自动打工已关闭 · 体力 50\/50/)
  assert.equal(winDisabled.resetsAt, undefined)

  // 2. With default Agent2API host options (all true): usage automatically starts shift & withdraws checking balance!
  hostValues = {}
  const usageEnabled = await plugin.auth.usage(async () => auth)
  assert.equal(startedCount, 1)
  assert.equal(checking, 0)
  const winEnabled = usageEnabled.windows.find(w => w.name === "打工状态")
  assert.match(winEnabled.display, /流浪者·夜班 · 体力 36\/50/)
  assert.ok(winEnabled.resetsAt > Date.now() && winEnabled.resetsAt <= Date.now() + 90_000)

  // 3. Simulate Magpie host stripping top-level systemToken (only keeping { type: "api", key, metadata })
  const magpieStrippedAuth = {
    type: "api",
    key: "sk-test",
    metadata: { userId: "188", systemToken: "sys-tok-188" },
  }
  const usageMagpie = await plugin.auth.usage(async () => magpieStrippedAuth)
  assert.equal(usageMagpie.error, undefined)
  assert.ok(usageMagpie.windows.some(w => w.name === "每日签到"))
  assert.ok(usageMagpie.windows.some(w => w.name === "打工状态"))
})

test("magpie relogin preserves metadata.systemToken across stale routes and saveRouting persist", async t => {
  const directory = await mkdtemp(join(tmpdir(), "mt-relogin-"))
  t.after(() => rm(directory, { recursive: true, force: true }))

  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1")
    res.setHeader("content-type", "application/json")
    if (url.pathname === "/api/pricing") {
      return res.end(JSON.stringify({
        success: true,
        data: [{ model_name: "minimax-m4", quota_type: 0, model_ratio: 1, completion_ratio: 1, supported_endpoint_types: ["openai"] }],
      }))
    }
    if (url.pathname === "/v1/models") {
      return res.end(JSON.stringify({ data: [{ id: "minimax-m4" }] }))
    }
    if (req.headers.authorization !== "Bearer sys-tok-188") {
      res.statusCode = 401
      return res.end(JSON.stringify({ success: false, message: "Unauthorized" }))
    }
    if (url.pathname === "/api/user/self") {
      return res.end(JSON.stringify({
        success: true,
        data: { id: 188, username: "ecosphere4837", group: "赞赏用户", quota: 5_000_000, used_quota: 0, qq_verified_at: 1797000000 },
      }))
    }
    if (url.pathname === "/api/user/self/groups") {
      return res.end(JSON.stringify({ success: true, data: { "赞赏用户": { desc: "VIP", ratio: 1 } } }))
    }
    if (url.pathname === "/api/token/") {
      return res.end(JSON.stringify({
        success: true,
        data: { items: [{ id: 1, name: "default", status: 1, group: "赞赏用户", key: "full-key-vip", unlimited_quota: true, remain_quota: 0 }] },
      }))
    }
    if (url.pathname === "/api/token/1/key" && req.method === "POST") {
      return res.end(JSON.stringify({ success: true, data: { key: "sk-full-key-vip" } }))
    }
    if (url.pathname === "/api/user/checkin") {
      return res.end(JSON.stringify({ success: true, data: { stats: { checked_in_today: true, total_checkins: 1 } } }))
    }
    if (url.pathname === "/api/work/overview") {
      return res.end(JSON.stringify({
        success: true,
        data: {
          profile: { stamina: 50, stamina_max: 50, level: 1, reputation: 0 },
          settings: { enabled: true, stamina_max: 50, stamina_regen_seconds: 160, skill_bonus_bps: 300, tax_bps: 500 },
          active_shift: null,
          jobs: [],
          shift_types: [],
          skills: [],
        },
      }))
    }
    if (url.pathname === "/api/work/tasks") {
      return res.end(JSON.stringify({ success: true, data: { items: [] } }))
    }
    if (url.pathname === "/api/bank/overview") {
      return res.end(JSON.stringify({ success: true, data: { accounts: [], assets: { checking: 0, net: 0 } } }))
    }
    res.statusCode = 404
    res.end(JSON.stringify({ success: false, message: url.pathname }))
  })
  await new Promise(r => server.listen(0, "127.0.0.1", r))
  t.after(() => { server.closeAllConnections(); server.close() })
  const origin = `http://127.0.0.1:${server.address().port}`

  const persisted = []
  const client = {
    auth: {
      set: async ({ body }) => {
        // Simulate Magpie saving api-type auth: keeps only { type: "api", key, metadata }
        persisted.push({
          type: "api",
          key: body.key,
          metadata: body.metadata,
        })
      },
    },
  }
  const plugin = await ModeltokenPlugin(
    { client, directory },
    { panelBaseUrl: origin, baseUrl: `${origin}/v1`, skipModelsDev: true, enableBackgroundTimer: false },
  )

  // Step 1: Pre-relogin models() runs with an old Magpie auth lacking systemToken, populating in-memory routes
  const staleAuth = {
    type: "api",
    key: "sk-full-key-vip",
    metadata: {
      userId: "188",
      username: "ecosphere4837",
      primaryGroup: "赞赏用户",
      groups: ["赞赏用户"],
      groupKeys: { "赞赏用户": "sk-full-key-vip" },
    },
  }
  await plugin.provider.models({}, { auth: staleAuth })

  // Step 2: User re-logs in with systemToken; Magpie strips top-level fields and saves only { type: "api", key, metadata }
  const systemMethod = plugin.auth.methods[0]
  const rawLogin = await systemMethod.authorize({ systemToken: "sys-tok-188", userId: "188" })
  assert.equal(rawLogin.type, "success")
  assert.equal(rawLogin.metadata.systemToken, "sys-tok-188")
  const magpieSavedAfterLogin = {
    type: "api",
    key: rawLogin.key,
    metadata: rawLogin.metadata,
  }

  // Step 3: Magpie immediately calls models() after relogin -> saveRouting() calls client.auth.set()
  await plugin.provider.models({}, { auth: magpieSavedAfterLogin })
  assert.ok(persisted.length >= 1, "saveRouting should persist updated modelGroups")
  const latestSaved = persisted[persisted.length - 1]
  assert.equal(latestSaved.metadata?.systemToken, "sys-tok-188", "saveRouting must NOT wipe metadata.systemToken")
  assert.ok(latestSaved.metadata?.modelGroups?.["minimax-m4"], "modelGroups should still be saved")

  // Verify modeltoken-groups.json does not persist secret systemToken outside plugin-auth.json
  const groupsDisk = JSON.parse(await readFile(join(directory, "modeltoken-groups.json"), "utf8"))
  for (const entry of Object.values(groupsDisk)) {
    assert.equal(entry.systemToken, undefined)
  }

  // Step 4: usage() with the persisted record must still have systemToken and enable check-in/work
  const usageRes = await plugin.auth.usage(async () => latestSaved)
  assert.equal(usageRes.error, undefined)
  assert.ok(usageRes.windows.some(w => w.name === "每日签到"))
  assert.ok(usageRes.windows.some(w => w.name === "打工状态"))
})
