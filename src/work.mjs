import { DEFAULT_QUOTA_PER_UNIT, quotaToUsd } from "./client.mjs"

const DAY_MS = 86_400_000
const SHANGHAI_OFFSET_MS = 8 * 3_600_000
const RETRY_MS = 10 * 60_000

const DEFAULT_SHIFT_NAMES = {
  morning: "早班",
  evening: "晚班",
  night: "夜班",
}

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

export function shiftTypeLabel(shiftTypes = [], code = "") {
  const key = String(code ?? "").trim()
  if (!key) return ""
  const hit = (shiftTypes ?? []).find(s => s?.code === key)
  if (hit?.name) return String(hit.name)
  return DEFAULT_SHIFT_NAMES[key] ?? key
}

function isAlreadyCheckedInMessage(msg) {
  return /已签到|已经签到|already\s*checked\s*in/i.test(String(msg ?? ""))
}

export function effectiveStaminaCost(job, shiftType) {
  const baseCost = Math.max(0, Number(job?.stamina_cost ?? 0))
  const mult = Math.max(10_000, Number(shiftType?.stamina_multiplier_bps ?? 10_000))
  return Math.ceil((baseCost * mult) / 10_000)
}

export function estimateShiftNetQuota(job, shiftType, skillMap = new Map(), skillBonusBps = 300, taxBps = 500) {
  const durationSec = Number(job?.duration_sec ?? 0)
  if (!(durationSec > 0)) return 0
  const basePay = Math.max(0, Number(job?.base_pay ?? 0))
  const shiftMinutes = Number(job?.shift_minutes || 60)
  let rawPay = 0
  if (job?.pay_type === "piece") {
    const avgUnits = (Number(job.units_min || 0) + Number(job.units_max || 0)) / 2
    rawPay = basePay * Math.max(1, avgUnits)
  } else {
    rawPay = basePay * (shiftMinutes > 0 ? shiftMinutes / 60 : 1)
  }
  const level = Number(skillMap.get(job?.required_skill_type) ?? job?.skill_level ?? 0)
  const skillFactor = 1 + (Math.max(0, level) * Math.max(0, Number(skillBonusBps ?? 300))) / 10_000
  const shiftFactor = Math.max(0, Number(shiftType?.pay_multiplier_bps ?? 10_000)) / 10_000
  const bonus = Math.max(0, Number(shiftType?.bonus ?? 0))
  const gross = rawPay * skillFactor * shiftFactor + bonus
  return gross * (1 - Math.max(0, Math.min(10_000, Number(taxBps ?? 500))) / 10_000)
}

export function estimateShiftHourlyQuota(job, shiftType, skillMap = new Map(), skillBonusBps = 300, taxBps = 500) {
  const durationSec = Number(job?.duration_sec ?? 0)
  if (!(durationSec > 0)) return 0
  const net = estimateShiftNetQuota(job, shiftType, skillMap, skillBonusBps, taxBps)
  return (net / durationSec) * 3600
}

export function estimateMilestoneContributionQuota({ netPayQuota = 0, job, tasks = [], settings = {}, jobs = [] }) {
  const activeTasks = (tasks ?? []).filter(t => t && t.enabled !== false && !t.claimed)
  const fullTarget = Math.max(0, Number(settings?.full_attendance_shifts ?? 3))
  const fullBonus = Math.max(0, Number(settings?.full_attendance_bonus ?? 0))

  const dailyShiftTask = (tasks ?? []).find(t => t?.period === "daily" && t?.metric === "shifts")
  const summedDailyCount = (jobs ?? []).reduce((acc, item) => acc + Math.max(0, Number(item?.daily_count || 0)), 0)
  const todayShifts = dailyShiftTask ? Math.max(0, Number(dailyShiftTask.progress || 0)) : summedDailyCount
  const fullTask = (tasks ?? []).find(t => t?.period === "daily" && t?.metric === "full_attendance")
  const fullAlreadyDone = Boolean(fullTask && (fullTask.claimed || fullTask.claimable || Number(fullTask.progress || 0) >= 1))

  let extra = 0
  if (fullBonus > 0 && fullTarget > 0 && todayShifts < fullTarget && !fullAlreadyDone) {
    extra += fullBonus / Math.max(1, fullTarget - todayShifts)
  }

  for (const task of activeTasks) {
    if (task.claimable) continue
    const reward = Math.max(0, Number(task.reward || 0))
    const target = Math.max(1, Number(task.target || 1))
    const progress = Math.max(0, Number(task.progress || 0))
    if (!(reward > 0) || progress >= target) continue

    if (task.metric === "shifts") {
      extra += reward / Math.max(1, target - progress)
    } else if (task.metric === "full_attendance" && fullTarget > 0 && todayShifts < fullTarget) {
      extra += reward / Math.max(1, fullTarget - todayShifts)
    } else if (task.metric === "earnings" && netPayQuota > 0) {
      extra += Math.min(1, netPayQuota / Math.max(1, target - progress)) * reward
    } else if (task.metric === "skill_level" && Number(job?.skill_exp || 0) > 0) {
      extra += Math.min(0.25, Number(job.skill_exp) / (target * 200)) * reward
    }
  }
  return extra
}

/**
 * 全局最大收益选班器：
 * 综合「单班税后净薪 + 夜班固定补贴 + 技能加成 + 每日全勤奖/日周任务里程碑边际奖励」与
 * 「班次时长 + 体力恢复速率 + 是否可由高产低耗班次无缝回血（零空窗）」计算真实等效时薪，挑选赚最多钱的 (岗位, 班次) 组合。
 */
export function pickBestShiftPlan({
  jobs = [],
  shiftTypes = [],
  profile = {},
  skills = [],
  settings = {},
  tasks = [],
  nowSec = Math.floor(Date.now() / 1000),
  allowAutoApply = true,
}) {
  const stamina = Math.max(0, Number(profile?.stamina ?? 0))
  const staminaMax = Math.max(stamina, Number(settings?.stamina_max ?? 50))
  const regenSec = Math.max(0, Number(settings?.stamina_regen_seconds ?? 160))
  const reputation = Number(profile?.reputation ?? 0)
  const skillMap = new Map((skills ?? []).map(s => [s.skill_type, Number(s.level ?? 0)]))
  const enabledShifts = (shiftTypes ?? []).filter(s => s && s.enabled !== false)
  const shiftsToTry = enabledShifts.length
    ? enabledShifts
    : [{ code: "morning", name: "早班", pay_multiplier_bps: 10_000, stamina_multiplier_bps: 10_000, bonus: 0 }]

  const eligibleJobs = []
  for (const job of jobs ?? []) {
    if (!job || job.enabled === false) continue
    if (!job.hired && !(allowAutoApply && job.can_apply && !job.interview_required)) continue
    if (Number(job.min_reputation || 0) > reputation) continue
    const reqSkill = job.required_skill_type
    const reqLevel = Number(job.required_skill_level || 0)
    const userLevel = reqSkill ? Number(skillMap.get(reqSkill) ?? job.skill_level ?? 0) : 0
    if (reqSkill && userLevel < reqLevel) continue
    if (Number(job.daily_limit || 0) > 0 && Number(job.daily_count || 0) >= Number(job.daily_limit)) continue
    if (Number(job.cooldown_until || 0) > nowSec) continue
    if (!(Number(job.duration_sec) > 0)) continue
    eligibleJobs.push(job)
  }

  if (!eligibleJobs.length) return null

  let minSurplusStartCost = Number.POSITIVE_INFINITY
  for (const job of eligibleJobs) {
    const durationSec = Number(job.duration_sec)
    for (const shift of shiftsToTry) {
      const cost = effectiveStaminaCost(job, shift)
      const regenDuringShift = regenSec > 0 ? durationSec / regenSec : Number.POSITIVE_INFINITY
      if (cost <= regenDuringShift && cost < minSurplusStartCost) {
        minSurplusStartCost = cost
      }
    }
  }

  let best = null
  for (const job of eligibleJobs) {
    const durationSec = Number(job.duration_sec)
    const dailyLimit = Number(job.daily_limit || 0)
    const nextDailyCount = Number(job.daily_count || 0) + 1
    const stillAvailableAfter = !(dailyLimit > 0 && nextDailyCount >= dailyLimit) && !(Number(job.cooldown_sec || 0) > 0)

    let minNextCost = Number.POSITIVE_INFINITY
    for (const nextJob of eligibleJobs) {
      if (nextJob.id === job.id && !stillAvailableAfter) continue
      for (const nextShift of shiftsToTry) {
        const c = effectiveStaminaCost(nextJob, nextShift)
        if (c < minNextCost) minNextCost = c
      }
    }

    for (const shift of shiftsToTry) {
      const cost = effectiveStaminaCost(job, shift)
      if (stamina < cost) continue

      const netPay = estimateShiftNetQuota(job, shift, skillMap, settings?.skill_bonus_bps, settings?.tax_bps)
      const milestoneQuota = estimateMilestoneContributionQuota({
        netPayQuota: netPay,
        job,
        tasks,
        settings,
        jobs,
      })
      const totalExpectedQuota = netPay + milestoneQuota

      const regenDuringShift = regenSec > 0 ? durationSec / regenSec : 0
      const staminaAfter = regenSec > 0 ? Math.min(staminaMax, stamina - cost + regenDuringShift) : stamina - cost

      let effectiveCycleSec = durationSec
      if (regenSec > 0) {
        if (Number.isFinite(minSurplusStartCost)) {
          // 存在可边赚钱边回血的永续班次（如夜班低耗工种）：只要结算后体力足够衔接该班次即无空窗等待
          const deficitToSurplus = Math.max(0, minSurplusStartCost - staminaAfter)
          effectiveCycleSec = durationSec + deficitToSurplus * regenSec
        } else {
          // 所有可用班次均净消耗体力：兼顾下一班强制回体等待与稳态体力再生周期
          const deficitToNext = Number.isFinite(minNextCost) ? Math.max(0, minNextCost - staminaAfter) : 0
          effectiveCycleSec = Math.max(durationSec + deficitToNext * regenSec, cost * regenSec)
        }
      }

      const score = (totalExpectedQuota / effectiveCycleSec) * 3600
      const steadyHourlyQuota = (netPay / effectiveCycleSec) * 3600

      const better =
        !best ||
        score > best.score + 1e-6 ||
        (Math.abs(score - best.score) <= 1e-6 && steadyHourlyQuota > best.steadyHourlyQuota + 1e-6) ||
        (Math.abs(score - best.score) <= 1e-6 &&
          Math.abs(steadyHourlyQuota - best.steadyHourlyQuota) <= 1e-6 &&
          durationSec < Number(best.job.duration_sec)) ||
        (Math.abs(score - best.score) <= 1e-6 &&
          Math.abs(steadyHourlyQuota - best.steadyHourlyQuota) <= 1e-6 &&
          durationSec === Number(best.job.duration_sec) &&
          cost < best.cost)

      if (better) {
        best = {
          job,
          shift,
          cost,
          netPay,
          milestoneQuota,
          effectiveCycleSec,
          steadyHourlyQuota,
          score,
          needsApply: !job.hired,
        }
      }
    }
  }
  return best
}

/**
 * 自动申请/面试入职所有当前已满足条件的新工种（含免面试直接入职与达标后的面试岗位）。
 */
export async function autoHireEligibleJobs({ api, token, userId, jobs = [], signal }) {
  const candidates = (jobs ?? []).filter(j => j && j.enabled !== false && !j.hired && j.can_apply && Number.isSafeInteger(j.id))
  if (!candidates.length) {
    return { jobs, hiredJobs: [], failedInterviews: [] }
  }

  const applyResults = new Map()
  for (const job of candidates) {
    try {
      const res = await api.workApply(token, userId, job.id, signal)
      applyResults.set(job.id, { ok: true, res })
    } catch (err) {
      applyResults.set(job.id, { ok: false, error: err })
    }
  }

  const refreshed = await api.workJobs(token, userId, signal).catch(() => jobs)
  const hiredJobs = []
  const failedInterviews = []
  for (const cand of candidates) {
    const updated = refreshed.find(item => item?.id === cand.id)
    const attempt = applyResults.get(cand.id)
    if (updated?.hired || (!cand.interview_required && attempt?.ok)) {
      hiredJobs.push(updated?.name || cand.name)
    } else if (cand.interview_required && attempt) {
      failedInterviews.push(updated?.name || cand.name)
    }
  }
  return { jobs: refreshed, hiredJobs, failedInterviews }
}

export function buildWorkUsageWindows({
  workInfo,
  qqVerified = true,
  quotaPerUnit = DEFAULT_QUOTA_PER_UNIT,
  nowMs = Date.now(),
  nextWakeMs = 0,
}) {
  if (!qqVerified) {
    return [{ name: "打工状态", display: "需先绑定 QQ 群验证", aside: true }]
  }
  if (!workInfo?.profile) return []

  const windows = []
  const staminaMax = Math.max(1, Number(workInfo.settings?.stamina_max ?? 50))
  const staminaText = `${Math.max(0, Number(workInfo.profile.stamina ?? 0))}/${staminaMax}`
  const active = workInfo.active_shift
  const shiftTypes = workInfo.shift_types ?? []

  if (active) {
    const sLabel = shiftTypeLabel(shiftTypes, active.shift_type)
    const jobTitle = sLabel ? `${active.job_name}·${sLabel}` : String(active.job_name || "打工")
    const endsAtMs = Number(active.ends_at || 0) * 1000
    const done = endsAtMs > 0 && nowMs >= endsAtMs
    windows.push({
      name: "打工状态",
      display: done ? `${jobTitle} 待结算 · 体力 ${staminaText}` : `${jobTitle} · 体力 ${staminaText}`,
      ...(!done && endsAtMs > nowMs ? { resetsAt: endsAtMs } : {}),
      aside: true,
    })
  } else {
    windows.push({
      name: "打工状态",
      display: `空闲待派班 · 体力 ${staminaText}`,
      ...(nextWakeMs > nowMs ? { resetsAt: nextWakeMs } : {}),
      aside: true,
    })
  }

  const tasks = Array.isArray(workInfo.tasks) ? workInfo.tasks : []
  const dailyTasks = tasks.filter(t => t?.period === "daily" && t?.enabled !== false)
  const dailyClaimed = dailyTasks.filter(t => t?.claimed).length
  const dailyClaimable = dailyTasks.filter(t => t?.claimable && !t?.claimed).length
  const shiftsTask =
    dailyTasks.find(t => t?.metric === "shifts" && Number(t?.target) >= 3) ??
    dailyTasks.find(t => t?.metric === "shifts")
  const earnTask = dailyTasks.find(t => t?.metric === "earnings")
  const fullTarget = Math.max(1, Number(workInfo.settings?.full_attendance_shifts ?? 3))
  const todayShifts = Math.max(0, Number(shiftsTask?.progress ?? 0))
  const todayEarnedQuota = Math.max(0, Number(earnTask?.progress ?? 0))
  const totalEarnedQuota = Math.max(0, Number(workInfo.profile?.total_earned ?? 0))

  const parts = [
    todayShifts >= fullTarget ? `全勤 ${todayShifts} 班` : `今日 ${todayShifts}/${fullTarget} 班`,
    todayEarnedQuota > 0
      ? `今日 +$${quotaToUsd(todayEarnedQuota, quotaPerUnit).toFixed(2)}`
      : `累计 $${quotaToUsd(totalEarnedQuota, quotaPerUnit).toFixed(2)}`,
  ]
  if (dailyTasks.length > 0) {
    parts.push(
      dailyClaimable > 0
        ? `任务 ${dailyClaimed}/${dailyTasks.length} (${dailyClaimable}待领)`
        : `任务 ${dailyClaimed}/${dailyTasks.length}`,
    )
  }

  windows.push({
    name: "今日打工",
    display: parts.join(" · "),
    aside: true,
  })

  return windows
}

export function shouldAdvanceWorkOnUsage({
  me,
  workInfo,
  bankInfo,
  autoWork = true,
  autoWithdrawToWallet = true,
  nowMs = Date.now(),
  idleRetryAfterMs = 0,
}) {
  const checkingAcc = (bankInfo?.accounts ?? []).find(a => a?.account_type === "checking" && a?.status === "active")
  const checkingAvailable = Math.floor(
    Math.max(0, Number(checkingAcc ? checkingAcc.balance - (checkingAcc.frozen || 0) : bankInfo?.assets?.checking ?? 0)),
  )
  if (autoWithdrawToWallet && checkingAvailable > 0) return true

  const qqVerified = (Number(me?.role ?? 0) >= 100) || Number(me?.qq_verified_at ?? 0) > 0
  if (!qqVerified || !autoWork || !workInfo?.profile) return false

  const nowSec = Math.floor(nowMs / 1000)
  const active = workInfo.active_shift
  if (active && Number(active.ends_at) > 0 && nowSec >= Number(active.ends_at)) return true
  if ((workInfo.tasks ?? []).some(t => t?.claimable && !t?.claimed)) return true
  if (!active && nowMs >= idleRetryAfterMs) return true
  return false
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
  autoHireJobs = true,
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
    hiredJobs: [],
    startedShift: null,
    activeShift: null,
    nextWakeMs: 0,
    stamina: 0,
    staminaMax: 0,
    streak: 0,
    overview: null,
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
    const prevTitle = shiftTypeLabel(overview?.shift_types, active.shift_type)
      ? `${active.job_name || "打工"}·${shiftTypeLabel(overview?.shift_types, active.shift_type)}`
      : (active.job_name || "打工")
    const claimed = await api.workClaimShift(token, userId, active.id, signal)
    const netPay = Math.max(0, Number(claimed?.net_pay ?? claimed?.shift?.net_pay ?? 0))
    const fullBonus = Math.max(0, Number(claimed?.full_attendance_bonus ?? claimed?.shift?.full_attendance_bonus ?? 0))
    summary.shiftClaimedQuota += netPay + fullBonus
    const bonusNote = fullBonus > 0 ? `（含全勤奖 +$${quotaToUsd(fullBonus, quotaPerUnit).toFixed(2)}）` : ""
    summary.notes.push(`结算「${prevTitle}」+$${quotaToUsd(netPay, quotaPerUnit).toFixed(2)}${bonusNote}`)
    overview = await api.workOverview(token, userId, signal)
    active = overview?.active_shift ?? null
  }

  // 2. Auto-apply / interview into all newly unlocked jobs & start optimal money-making shift
  if (!active && (autoStartShift || autoHireJobs)) {
    let jobs = await api.workJobs(token, userId, signal)
    if (autoHireJobs) {
      const hireOutcome = await autoHireEligibleJobs({ api, token, userId, jobs, signal })
      jobs = hireOutcome.jobs
      if (hireOutcome.hiredJobs.length) {
        summary.hiredJobs.push(...hireOutcome.hiredJobs)
        summary.notes.push(`新入职「${hireOutcome.hiredJobs.join("、")}」`)
      }
      if (hireOutcome.failedInterviews.length) {
        summary.notes.push(`面试未过「${hireOutcome.failedInterviews.join("、")}」`)
      }
    }

    if (autoStartShift) {
      const plan = pickBestShiftPlan({
        jobs,
        shiftTypes: overview?.shift_types ?? [],
        profile: overview?.profile ?? {},
        skills: overview?.skills ?? [],
        settings: overview?.settings ?? {},
        tasks: overview?.tasks ?? [],
        nowSec,
        allowAutoApply: true,
      })
      if (plan) {
        if (plan.needsApply) {
          await api.workApply(token, userId, plan.job.id, signal)
        }
        const started = await api.workStart(token, userId, plan.job.id, plan.shift.code, signal)
        const shiftObj = started?.shift ?? started?.active_shift ?? started
        overview = await api.workOverview(token, userId, signal)
        active = overview?.active_shift ?? (shiftObj?.ends_at ? shiftObj : null)
        const shiftName = plan.shift.name || shiftTypeLabel(overview?.shift_types, plan.shift.code) || plan.shift.code
        summary.startedShift = {
          jobName: active?.job_name || plan.job.name,
          shiftName,
          endsAtMs: Number(active?.ends_at || 0) * 1000,
        }
        summary.notes.push(`开启最优班次「${plan.job.name}·${shiftName}」`)
      } else {
        const applicable = jobs.filter(j => j?.enabled !== false && (j.hired || (j.can_apply && !j.interview_required)))
        const minCost = applicable.length ? Math.min(...applicable.map(j => Math.max(1, Number(j.stamina_cost || 0)))) : 0
        const curStamina = Number(overview?.profile?.stamina ?? 0)
        const regenSec = Number(overview?.settings?.stamina_regen_seconds ?? 0)
        if (minCost > curStamina && regenSec > 0) {
          summary.nextWakeMs = nowMs + (minCost - curStamina) * regenSec * 1000 + 5_000
        }
        const nextCooldownSec = jobs
          .filter(j => j?.enabled !== false && (j.hired || j.can_apply !== false))
          .map(j => Number(j.cooldown_until || 0))
          .filter(t => t > nowSec)
          .sort((a, b) => a - b)[0]
        if (nextCooldownSec) {
          const cdMs = nextCooldownSec * 1000 + 3_000
          summary.nextWakeMs = summary.nextWakeMs ? Math.min(summary.nextWakeMs, cdMs) : cdMs
        }
      }
    }
  }

  if (active && Number(active.ends_at) > 0) {
    summary.activeShift = {
      id: active.id,
      jobName: active.job_name || "打工中",
      shiftType: active.shift_type || "",
      shiftLabel: shiftTypeLabel(overview?.shift_types, active.shift_type),
      endsAtMs: Number(active.ends_at) * 1000,
    }
    summary.nextWakeMs = Math.max(nowMs + 5_000, Number(active.ends_at) * 1000 + 3_000)
  }

  // 3. Claim any completed daily/weekly work tasks
  if (autoClaimTasks) {
    const tasks = await api.workTasks(token, userId, signal).catch(() => overview?.tasks ?? [])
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
      overview = await api.workOverview(token, userId, signal).catch(() => overview)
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
        summary.notes.push(`工资自动转入钱包 +$${quotaToUsd(checkingBalance, quotaPerUnit).toFixed(2)}`)
      }
    } catch {}
  }

  summary.stamina = Number(overview?.profile?.stamina ?? 0)
  summary.staminaMax = Number(overview?.settings?.stamina_max ?? 0)
  summary.streak = Number(overview?.profile?.current_streak ?? 0)
  summary.overview = overview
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
      autoHireJobs: true,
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
      const title = workResult.activeShift.shiftLabel
        ? `${workResult.activeShift.jobName}·${workResult.activeShift.shiftLabel}`
        : workResult.activeShift.jobName
      parts.push(`打工进行中「${title}」（约剩 ${minsLeft} 分钟）`)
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
    Boolean(workResult?.startedShift) ||
    Boolean(workResult?.hiredJobs?.length)

  const streak = workResult?.streak || 0
  return {
    outcome: checkinError && !claimedAnything ? "failed" : claimedAnything ? "claimed" : "done",
    credit: totalCredit,
    ...(streak > 0 ? { streak } : {}),
    until,
    message: parts.join(" · ") || "已完成签到与打工检查",
  }
}
