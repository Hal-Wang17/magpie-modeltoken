import { DEFAULT_QUOTA_PER_UNIT, quotaToUsd } from "./client.mjs"

const DAY_MS = 86_400_000
const SHANGHAI_OFFSET_MS = 8 * 3_600_000
const RETRY_MS = 10 * 60_000

export function shanghaiDay(ms = Date.now()) {
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS)
  const y = shifted.getUTCFullYear()
  const m = shifted.getUTCMonth()
  const d = shifted.getUTCDate()
  const start = Date.UTC(y, m, d) - SHANGHAI_OFFSET_MS
  const pad = v => String(v).padStart(2, "0")
  return {
    date: `${y}-${pad(m + 1)}-${pad(d)}`,
    month: `${y}-${pad(m + 1)}`,
    start,
    resetsAt: start + DAY_MS,
  }
}

function isAlreadyCheckedInMessage(msg) {
  return /已签到|已经签到|already\s*checked\s*in/i.test(String(msg ?? ""))
}

export function estimateShiftHourlyQuota(job, shiftType, skillMap = new Map(), skillBonusBps = 300, taxBps = 500) {
  const durationSec = Number(job?.duration_sec ?? 0)
  if (!(durationSec > 0)) return 0
  const basePay = Number(job?.base_pay ?? 0)
  const shiftMinutes = Number(job?.shift_minutes || 60)
  let rawPay = 0
  if (job?.pay_type === "piece") {
    const avgUnits = (Number(job.units_min || 0) + Number(job.units_max || 0)) / 2
    rawPay = basePay * Math.max(1, avgUnits)
  } else {
    rawPay = basePay * (shiftMinutes > 0 ? shiftMinutes / 60 : 1)
  }
  const level = Number(skillMap.get(job?.required_skill_type) ?? job?.skill_level ?? 0)
  const skillFactor = 1 + (Math.max(0, level) * Math.max(0, Number(skillBonusBps || 0))) / 10_000
  const shiftFactor = Math.max(0, Number(shiftType?.pay_multiplier_bps ?? 10_000)) / 10_000
  const bonus = Math.max(0, Number(shiftType?.bonus ?? 0))
  const gross = rawPay * skillFactor * shiftFactor + bonus
  const net = gross * (1 - Math.max(0, Math.min(10_000, Number(taxBps || 0))) / 10_000)
  return (net / durationSec) * 3600
}

export function effectiveStaminaCost(job, shiftType) {
  const baseCost = Math.max(0, Number(job?.stamina_cost ?? 0))
  const mult = Math.max(10_000, Number(shiftType?.stamina_multiplier_bps ?? 10_000))
  return Math.ceil((baseCost * mult) / 10_000)
}

export function pickBestShiftPlan({ jobs = [], shiftTypes = [], profile = {}, skills = [], settings = {}, nowSec }) {
  const stamina = Number(profile?.stamina ?? 0)
  const reputation = Number(profile?.reputation ?? 0)
  const skillMap = new Map((skills ?? []).map(s => [s.skill_type, Number(s.level ?? 0)]))
  const enabledShifts = (shiftTypes ?? []).filter(s => s && s.enabled !== false)
  const shiftsToTry = enabledShifts.length
    ? enabledShifts
    : [{ code: "morning", name: "早班", pay_multiplier_bps: 10_000, stamina_multiplier_bps: 10_000, bonus: 0 }]

  let best = null
  for (const job of jobs ?? []) {
    if (!job || job.enabled === false) continue
    if (!job.hired && !(job.can_apply && !job.interview_required)) continue
    if (Number(job.min_reputation || 0) > reputation) continue
    const reqSkill = job.required_skill_type
    const reqLevel = Number(job.required_skill_level || 0)
    const userLevel = reqSkill ? Number(skillMap.get(reqSkill) ?? job.skill_level ?? 0) : 0
    if (reqSkill && userLevel < reqLevel) continue
    if (Number(job.daily_limit || 0) > 0 && Number(job.daily_count || 0) >= Number(job.daily_limit)) continue
    if (Number(job.cooldown_until || 0) > nowSec) continue

    for (const shift of shiftsToTry) {
      const cost = effectiveStaminaCost(job, shift)
      if (stamina < cost) continue
      const score = estimateShiftHourlyQuota(job, shift, skillMap, settings?.skill_bonus_bps, settings?.tax_bps)
      if (!best || score > best.score || (score === best.score && Number(job.duration_sec) < Number(best.job.duration_sec))) {
        best = { job, shift, cost, score, needsApply: !job.hired }
      }
    }
  }
  return best
}

export async function runDailyCheckinOnly({ api, token, userId, nowMs = Date.now(), quotaPerUnit = DEFAULT_QUOTA_PER_UNIT, signal }) {
  const day = shanghaiDay(nowMs)
  let checkedInToday = false
  let checkinEnabled = true
  let totalCheckins = 0
  let todayAwardedQuota = 0

  const preSelf = await api.self(token, userId, signal)
  const beforeQuota = Number(preSelf.quota ?? 0)
  const qqVerified = (Number(preSelf.role ?? 0) >= 100) || Number(preSelf.qq_verified_at ?? 0) > 0

  try {
    const status = await api.checkinStatus(token, userId, day.month, signal)
    checkinEnabled = status?.enabled !== false
    checkedInToday = Boolean(status?.stats?.checked_in_today)
    totalCheckins = Number(status?.stats?.total_checkins ?? 0)
    const todayRec = (status?.stats?.records ?? []).find(r => r?.checkin_date === day.date)
    if (todayRec) todayAwardedQuota = Number(todayRec.quota_awarded ?? 0)
  } catch {
    // Fall back to direct POST /api/user/checkin if month status endpoint is unavailable
  }

  if (!checkinEnabled) {
    return { status: "disabled", creditUsd: 0, totalCheckins, user: preSelf, qqVerified, day }
  }
  if (checkedInToday) {
    return {
      status: "already",
      creditUsd: 0,
      todayAwardedUsd: quotaToUsd(todayAwardedQuota, quotaPerUnit),
      totalCheckins,
      user: preSelf,
      qqVerified,
      day,
    }
  }

  const { response, data } = await api.checkinClaim(token, userId, signal)
  const msg = String(data?.message ?? "")
  if (response.ok && data?.success === true) {
    const claimedQuota = Number(data?.data?.quota_awarded ?? 0)
    const postSelf = await api.self(token, userId, signal).catch(() => null)
    const deltaQuota = claimedQuota > 0
      ? claimedQuota
      : postSelf ? Math.max(0, Number(postSelf.quota ?? beforeQuota) - beforeQuota) : 0
    return {
      status: "claimed",
      creditUsd: quotaToUsd(deltaQuota, quotaPerUnit),
      totalCheckins: totalCheckins + 1,
      user: postSelf ?? preSelf,
      qqVerified,
      day,
    }
  }
  if (isAlreadyCheckedInMessage(msg)) {
    return { status: "already", creditUsd: 0, totalCheckins, user: preSelf, qqVerified, day }
  }
  throw new Error(msg || `每日签到失败（HTTP ${response.status}）`)
}

export async function runWorkAutomation({
  api,
  token,
  userId,
  nowMs = Date.now(),
  quotaPerUnit = DEFAULT_QUOTA_PER_UNIT,
  autoStartShift = true,
  autoClaimTasks = true,
  autoWithdrawToWallet = true,
  qqVerified = true,
  signal,
}) {
  const nowSec = Math.floor(nowMs / 1000)
  const summary = {
    enabled: true,
    ineligibleReason: "",
    shiftClaimedQuota: 0,
    tasksClaimedQuota: 0,
    tasksClaimedCount: 0,
    withdrawnQuota: 0,
    startedShift: null,
    activeShift: null,
    nextWakeMs: 0,
    stamina: 0,
    staminaMax: 0,
    streak: 0,
    notes: [],
  }

  if (!qqVerified) {
    summary.enabled = false
    summary.ineligibleReason = "未绑定 QQ 群验证，无法使用打工中心"
    return summary
  }

  let overview
  try {
    overview = await api.workOverview(token, userId, signal)
  } catch (err) {
    summary.enabled = false
    summary.ineligibleReason = err?.message || "打工中心暂不可用"
    return summary
  }

  let active = overview?.active_shift ?? null

  // 1. Settle finished active shift
  if (active && Number(active.ends_at) > 0 && nowSec >= Number(active.ends_at)) {
    const claimed = await api.workClaimShift(token, userId, active.id, signal)
    const netPay = Math.max(0, Number(claimed?.net_pay ?? claimed?.shift?.net_pay ?? 0))
    summary.shiftClaimedQuota += netPay
    summary.notes.push(`结算「${active.job_name || "打工"}」+$${quotaToUsd(netPay, quotaPerUnit).toFixed(2)}`)
    overview = await api.workOverview(token, userId, signal)
    active = overview?.active_shift ?? null
  }

  // 2. Start next shift if idle and enabled
  if (!active && autoStartShift) {
    const jobs = await api.workJobs(token, userId, signal)
    const plan = pickBestShiftPlan({
      jobs,
      shiftTypes: overview?.shift_types ?? [],
      profile: overview?.profile ?? {},
      skills: overview?.skills ?? [],
      settings: overview?.settings ?? {},
      nowSec,
    })
    if (plan) {
      if (plan.needsApply) {
        await api.workApply(token, userId, plan.job.id, signal)
      }
      const started = await api.workStart(token, userId, plan.job.id, plan.shift.code, signal)
      const shiftObj = started?.shift ?? started?.active_shift ?? started
      overview = await api.workOverview(token, userId, signal)
      active = overview?.active_shift ?? (shiftObj?.ends_at ? shiftObj : null)
      summary.startedShift = {
        jobName: active?.job_name || plan.job.name,
        shiftName: plan.shift.name || plan.shift.code,
        endsAtMs: Number(active?.ends_at || 0) * 1000,
      }
      summary.notes.push(`开始「${plan.job.name}·${plan.shift.name || plan.shift.code}」`)
    } else {
      // Check when stamina regenerates enough for the cheapest hired/applicable job
      const applicable = jobs.filter(j => j?.enabled !== false && (j.hired || (j.can_apply && !j.interview_required)))
      const minCost = applicable.length ? Math.min(...applicable.map(j => Math.max(1, Number(j.stamina_cost || 0)))) : 0
      const curStamina = Number(overview?.profile?.stamina ?? 0)
      const regenSec = Number(overview?.settings?.stamina_regen_seconds ?? 0)
      if (minCost > curStamina && regenSec > 0) {
        summary.nextWakeMs = nowMs + (minCost - curStamina) * regenSec * 1000 + 5_000
      }
      const nextCooldownSec = applicable
        .map(j => Number(j.cooldown_until || 0))
        .filter(t => t > nowSec)
        .sort((a, b) => a - b)[0]
      if (nextCooldownSec) {
        const cdMs = nextCooldownSec * 1000 + 3_000
        summary.nextWakeMs = summary.nextWakeMs ? Math.min(summary.nextWakeMs, cdMs) : cdMs
      }
    }
  }

  if (active && Number(active.ends_at) > 0) {
    summary.activeShift = {
      id: active.id,
      jobName: active.job_name || "打工中",
      shiftType: active.shift_type || "",
      endsAtMs: Number(active.ends_at) * 1000,
    }
    summary.nextWakeMs = Math.max(nowMs + 5_000, Number(active.ends_at) * 1000 + 3_000)
  }

  // 3. Claim any completed daily/weekly work tasks
  if (autoClaimTasks) {
    const tasks = await api.workTasks(token, userId, signal).catch(() => [])
    for (const task of tasks) {
      if (task?.claimable && !task?.claimed && Number.isSafeInteger(task.id)) {
        try {
          const res = await api.workClaimTask(token, userId, task.id, signal)
          const reward = Math.max(0, Number(res?.reward ?? task.reward ?? 0))
          summary.tasksClaimedQuota += reward
          summary.tasksClaimedCount += 1
        } catch {}
      }
    }
    if (summary.tasksClaimedCount > 0) {
      summary.notes.push(`领任务奖 ${summary.tasksClaimedCount} 项 +$${quotaToUsd(summary.tasksClaimedQuota, quotaPerUnit).toFixed(2)}`)
    }
  }

  // 4. Withdraw bank checking balance (where work wages & task rewards land) to API wallet
  if (autoWithdrawToWallet) {
    try {
      const bank = await api.bankOverview(token, userId, signal)
      const checkingAcc = (bank?.accounts ?? []).find(a => a?.account_type === "checking" && a?.status === "active")
      const checkingBalance = Math.floor(
        Math.max(0, Number(checkingAcc ? checkingAcc.balance - (checkingAcc.frozen || 0) : bank?.assets?.checking ?? 0)),
      )
      if (checkingBalance > 0) {
        await api.bankWithdraw(token, userId, checkingBalance, signal)
        summary.withdrawnQuota = checkingBalance
        summary.notes.push(`银行活期提现至钱包 $${quotaToUsd(checkingBalance, quotaPerUnit).toFixed(2)}`)
      }
    } catch {}
  }

  summary.stamina = Number(overview?.profile?.stamina ?? 0)
  summary.staminaMax = Number(overview?.settings?.stamina_max ?? 0)
  summary.streak = Number(overview?.profile?.current_streak ?? 0)
  return summary
}

export async function runFullCheckinAndWork({
  api,
  token,
  userId,
  nowMs = Date.now(),
  quotaPerUnit = DEFAULT_QUOTA_PER_UNIT,
  enableWork = true,
  autoWithdrawToWallet = true,
  signal,
}) {
  const day = shanghaiDay(nowMs)
  let checkinResult
  let checkinError
  try {
    checkinResult = await runDailyCheckinOnly({ api, token, userId, nowMs, quotaPerUnit, signal })
  } catch (err) {
    checkinError = err
  }

  let qqVerified = checkinResult?.qqVerified
  if (qqVerified === undefined) {
    try {
      const me = await api.self(token, userId, signal)
      qqVerified = (Number(me.role ?? 0) >= 100) || Number(me.qq_verified_at ?? 0) > 0
    } catch {
      qqVerified = true
    }
  }

  let workResult = null
  if (enableWork) {
    workResult = await runWorkAutomation({
      api,
      token,
      userId,
      nowMs,
      quotaPerUnit,
      autoStartShift: true,
      autoClaimTasks: true,
      autoWithdrawToWallet,
      qqVerified,
      signal,
    })
  }

  if (checkinError && (!workResult || !workResult.enabled)) {
    return {
      outcome: "failed",
      until: nowMs + RETRY_MS,
      message: checkinError.message || "签到失败",
    }
  }

  const checkinUsd = Number(checkinResult?.creditUsd ?? 0)
  const workEarnedQuota = Number(workResult?.shiftClaimedQuota ?? 0) + Number(workResult?.tasksClaimedQuota ?? 0)
  const workUsd = workResult?.withdrawnQuota > 0
    ? quotaToUsd(workResult.withdrawnQuota, quotaPerUnit)
    : quotaToUsd(workEarnedQuota, quotaPerUnit)
  const totalCredit = Number((checkinUsd + workUsd).toFixed(4))

  const parts = []
  if (checkinError) parts.push(`签到失败（${checkinError.message}）`)
  else if (checkinResult?.status === "claimed") parts.push(`签到 +$${checkinUsd.toFixed(2)}`)
  else if (checkinResult?.status === "already") parts.push("今日已签到")

  if (workResult) {
    if (workResult.notes.length) parts.push(...workResult.notes)
    else if (workResult.activeShift) {
      const minsLeft = Math.max(1, Math.ceil((workResult.activeShift.endsAtMs - nowMs) / 60_000))
      parts.push(`打工进行中「${workResult.activeShift.jobName}」（约剩 ${minsLeft} 分钟）`)
    } else if (workResult.ineligibleReason) {
      parts.push(workResult.ineligibleReason)
    }
  }

  let until = day.resetsAt
  if (checkinError) {
    until = nowMs + RETRY_MS
  } else if (workResult?.nextWakeMs && workResult.nextWakeMs > nowMs) {
    until = Math.min(day.resetsAt, workResult.nextWakeMs)
  }

  const claimedAnything =
    checkinResult?.status === "claimed" ||
    totalCredit > 0 ||
    Boolean(workResult?.startedShift)

  const streak = workResult?.streak || 0
  return {
    outcome: checkinError && !claimedAnything ? "failed" : claimedAnything ? "claimed" : "done",
    credit: totalCredit,
    ...(streak > 0 ? { streak } : {}),
    until,
    message: parts.join(" · ") || "已完成签到与打工检查",
  }
}
