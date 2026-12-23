import { DEFAULT_QUOTA_PER_UNIT, quotaToUsd } from "./client.mjs"

const DAY_MS = 86_400_000
const SHANGHAI_OFFSET_MS = 8 * 3_600_000
const RETRY_MS = 10 * 60_000
const MIDNIGHT_BUFFER_MS = 5_000
const MIN_ROLLING_HOLD_MS = 15_000
const MAX_INSTANT_SHIFTS_PER_CYCLE = 5

const DEFAULT_SHIFT_NAMES = {
  morning: "早班",
  evening: "晚班",
  night: "夜班",
}

const SKILL_LABELS = {
  communication: "沟通",
  physical: "体力",
  technical: "技术",
  creative: "创意",
  service: "服务",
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

export function skillTypeLabel(code = "") {
  const key = String(code ?? "").trim()
  return SKILL_LABELS[key] ?? key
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
  const rawDuration = Number(job?.duration_sec ?? -1)
  if (!Number.isFinite(rawDuration) || rawDuration < 0) return 0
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
  const rawDuration = Number(job?.duration_sec ?? -1)
  if (!Number.isFinite(rawDuration) || rawDuration < 0) return 0
  const durationSec = Math.max(1, rawDuration)
  const net = estimateShiftNetQuota(job, shiftType, skillMap, skillBonusBps, taxBps)
  return (net / durationSec) * 3600
}

export function estimateMilestoneContributionQuota({
  netPayQuota = 0,
  job,
  tasks = [],
  achievements = [],
  settings = {},
  jobs = [],
}) {
  const activeTasks = (tasks ?? []).filter(t => t && t.enabled !== false && !t.claimed)
  const fullTarget = Math.max(0, Number(settings?.full_attendance_shifts ?? 3))
  const fullBonus = Math.max(0, Number(settings?.full_attendance_bonus ?? 0))

  const dailyShiftTask =
    (tasks ?? []).find(t => t?.period === "daily" && t?.metric === "shifts" && Number(t?.target) >= 3) ??
    (tasks ?? []).find(t => t?.period === "daily" && t?.metric === "shifts")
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

  for (const ach of achievements ?? []) {
    if (!ach || ach.enabled === false || ach.unlocked) continue
    const reward = Math.max(0, Number(ach.reward || 0))
    const target = Math.max(1, Number(ach.target || 1))
    const progress = Math.max(0, Number(ach.progress || 0))
    if (!(reward > 0) || progress >= target) continue

    if (ach.metric === "shifts") {
      extra += reward / Math.max(1, target - progress)
    } else if (ach.metric === "full_attendance" && fullTarget > 0 && todayShifts < fullTarget && !fullAlreadyDone) {
      extra += reward / (Math.max(1, target - progress) * Math.max(1, fullTarget - todayShifts))
    } else if (ach.metric === "earnings" && netPayQuota > 0) {
      extra += Math.min(1, netPayQuota / Math.max(1, target - progress)) * reward
    }
  }
  return extra
}

/**
 * 双资源（时间 + 体力）线性规划影子价格最优选班器：
 * 1. 先求「时间（86400s/天）+ 体力（86400/regenSec 点/天）」双约束下的全局稳态最优策略：
 *    - 要么单班循环，要么「高回血主班 A（净增体力 > 0）+ 短时高产副班 B（消耗富余体力）」两班最优配比；
 * 2. 保护体力安全线（保留 >= A.cost），绝不在副班把体力打穿后掉进低薪早班陷阱（如「乞讨·早班」）；
 * 3. 绝不因里程碑分摊去选 0 底薪且无补贴的亏本班次（如「流浪者·早班」）；
 * 4. 若当前体力略低于最优主班 A 所需体力，精确比较「短等几分钟回血后开 A」与「立刻开低薪班」的综合时薪，
 *    当等待回血更赚时主动短等（例如体力 2 等 160 秒开乞讨·夜班，时薪 $4.00/h 远超直接开乞讨·早班 $1.91/h）；
 * 5. 同时兼容 0 秒立即完成工种（按影子价格扣除体力成本后正收益即优先连刷）。
 */
export function pickBestShiftPlan({
  jobs = [],
  shiftTypes = [],
  profile = {},
  skills = [],
  settings = {},
  tasks = [],
  achievements = [],
  nowSec = Math.floor(Date.now() / 1000),
  allowAutoApply = true,
  assumedOverheadSec = 3,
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
    const rawDuration = Number(job.duration_sec ?? -1)
    if (!Number.isFinite(rawDuration) || rawDuration < 0) continue
    eligibleJobs.push(job)
  }

  if (!eligibleJobs.length) return null

  const overheadSec = Math.max(0, Number(assumedOverheadSec ?? 3))
  const allOptions = []
  for (const job of eligibleJobs) {
    const rawDuration = Math.max(0, Number(job.duration_sec || 0))
    const dur = Math.max(1, rawDuration + (rawDuration > 0 ? overheadSec : 0))
    const regenDuring = regenSec > 0 ? dur / regenSec : 0
    for (const shift of shiftsToTry) {
      const cost = effectiveStaminaCost(job, shift)
      if (cost > staminaMax) continue
      const netPay = estimateShiftNetQuota(job, shift, skillMap, settings?.skill_bonus_bps, settings?.tax_bps)
      const milestoneQuota = estimateMilestoneContributionQuota({
        netPayQuota: netPay,
        job,
        tasks,
        achievements,
        settings,
        jobs,
      })
      const netStaminaDelta = regenDuring - cost
      const cycleSec = regenSec > 0 ? Math.max(dur, cost * regenSec) : dur
      const steadyHourlyQuota = (netPay / cycleSec) * 3600
      const score = ((netPay + milestoneQuota) / cycleSec) * 3600
      allOptions.push({
        job,
        shift,
        cost,
        netPay,
        milestoneQuota,
        rawDuration,
        dur,
        netStaminaDelta,
        effectiveCycleSec: cycleSec,
        steadyHourlyQuota,
        score,
        needsApply: !job.hired,
      })
    }
  }
  if (!allOptions.length) return null

  // 1. Solve exact 2-resource steady-state LP (Time + Stamina) over all positive-pay options
  let bestRate = -1
  let bestPolicy = null
  for (const a of allOptions) {
    if (!(a.netPay > 0)) continue
    const rate = a.netPay / a.effectiveCycleSec
    if (
      rate > bestRate + 1e-6 ||
      (Math.abs(rate - bestRate) <= 1e-6 && bestPolicy?.type === "single" && a.cost < bestPolicy.a.cost)
    ) {
      bestRate = rate
      bestPolicy = { type: "single", a }
    }
  }

  if (regenSec > 0) {
    const surplusOpts = allOptions.filter(o => o.netStaminaDelta > 1e-6 && o.netPay > 0)
    const burnerOpts = allOptions.filter(o => o.netStaminaDelta < -1e-6 && o.netPay > 0)
    for (const a of surplusOpts) {
      for (const b of burnerOpts) {
        if (b.cost > staminaMax) continue
        const denom = a.netStaminaDelta - b.netStaminaDelta
        const wA = -b.netStaminaDelta / denom
        const wB = a.netStaminaDelta / denom
        const avgPay = wA * a.netPay + wB * b.netPay
        const avgDur = wA * a.dur + wB * b.dur
        const rate = avgPay / avgDur
        if (rate > bestRate + 1e-6) {
          bestRate = rate
          bestPolicy = { type: "pair", surplus: a, burner: b }
        }
      }
    }
  }

  // Compute shadow prices (λ_T in quota/sec, λ_S in quota/stamina) for evaluating 0-sec instant shifts
  let lamT = Math.max(0, bestRate)
  let lamS = 0
  if (bestPolicy?.type === "pair") {
    const { surplus: a, burner: b } = bestPolicy
    const det = a.dur * b.cost - b.dur * a.cost
    if (Math.abs(det) > 1e-6) {
      lamT = (a.netPay * b.cost - b.netPay * a.cost) / det
      lamS = (a.dur * b.netPay - b.dur * a.netPay) / det
    }
  }

  const paidAffordable = allOptions.filter(o => stamina >= o.cost && o.netPay > 0)
  if (!paidAffordable.length) {
    // If a paid shift exists in bestPolicy, wait for stamina rather than burning stamina on a 0-pay shift!
    if (bestPolicy) return null
    const unpaid = allOptions
      .filter(o => stamina >= o.cost && o.milestoneQuota > 0)
      .sort((x, y) => y.score - x.score || x.rawDuration - y.rawDuration)
    return unpaid[0] ?? null
  }

  // Always prioritize 0-sec instant paid shifts whose netPay beats their stamina shadow cost
  let bestInstant = null
  for (const c of paidAffordable) {
    if (c.rawDuration === 0) {
      const reduced = c.netPay - lamS * c.cost
      if (reduced > 0 && (!bestInstant || reduced > bestInstant.reduced)) {
        bestInstant = { opt: c, reduced }
      }
    }
  }
  if (bestInstant) return bestInstant.opt

  if (bestPolicy?.type === "pair") {
    const { surplus: a, burner: b } = bestPolicy
    // Reserve protection: keep stamina >= a.cost after running burner b so we NEVER drop into a low-pay morning shift!
    // Also burn if running surplus a would overflow stamina_max and waste regenerated stamina.
    const canBurnSafely = stamina >= b.cost + a.cost
    const wouldOverflow = stamina + a.netStaminaDelta > staminaMax + 0.5
    if (stamina >= b.cost && (canBurnSafely || wouldOverflow)) {
      return b
    }
    if (stamina >= a.cost) {
      return a
    }
    // stamina < a.cost: compare waiting for a.cost vs running best currently affordable paid shift
    if (regenSec > 0) {
      const waitSec = (a.cost - stamina) * regenSec
      const waitAndARate = a.netPay / (waitSec + a.dur)
      const bestNow = [...paidAffordable].sort((x, y) => (y.netPay / y.dur) - (x.netPay / x.dur))[0]
      if (!bestNow || waitAndARate > (bestNow.netPay / bestNow.dur) * 1.02) {
        return null // Short wait to recharge for surplus A beats running a low-pay fallback
      }
      return bestNow
    }
  }

  if (bestPolicy?.type === "single") {
    const target = bestPolicy.a
    if (stamina >= target.cost) return target
    if (regenSec > 0) {
      const waitSec = (target.cost - stamina) * regenSec
      const waitAndTargetRate = target.netPay / (waitSec + target.dur)
      const bestNow = [...paidAffordable].sort((x, y) => (y.netPay / y.dur) - (x.netPay / x.dur))[0]
      if (!bestNow || waitAndTargetRate > (bestNow.netPay / bestNow.dur) * 1.02) {
        return null
      }
      return bestNow
    }
  }

  return [...paidAffordable].sort((x, y) => y.steadyHourlyQuota - x.steadyHourlyQuota || x.cost - y.cost)[0]
}

/**
 * 判断并挑选值得用「银行活期打工收入」进修的最高性价比培训课程：
 * 1. 若存在「信誉已达标但仅差技能等级、且解锁后预估稳态净时薪高于当前最优班次」的高薪新岗位，优先定向进修该技能；
 * 2. 若存在未达标的周期性技能任务（如每周 `weekly_skill_3` 任意技能 3 级领 +$5.00/周），
 *    在单位经验价格最低的课程中，集中攻克同一个技能直至达标（同价优先选已投入经验最多、且能顺带解锁未入职新工种的技能，如 `体力` 顺手解锁外卖骑手）；
 * 3. 一旦达标立即停止进修，绝不为一次性低回报消耗额外工资，也绝不动用 API 钱包本金。
 */
export function pickBestSkillCourseToTrain({
  courses = [],
  skills = [],
  tasks = [],
  jobs = [],
  shiftTypes = [],
  profile = {},
  settings = {},
}) {
  const validCourses = (courses ?? []).filter(
    c => c && c.enabled !== false && Number.isSafeInteger(c.id) && Number(c.cost) > 0 && Number(c.exp) > 0 && c.skill_type,
  )
  if (!validCourses.length) return null

  const maxLevelCap = Math.max(1, Number(settings?.skill_max_level ?? 10))
  const skillState = new Map()
  for (const s of skills ?? []) {
    if (s?.skill_type) {
      skillState.set(s.skill_type, {
        level: Math.max(0, Number(s.level ?? 0)),
        exp: Math.max(0, Number(s.exp ?? 0)),
      })
    }
  }

  // Cheapest course per EXP for each skill_type (tie-break by smaller single-purchase cost)
  const bestCourseBySkill = new Map()
  for (const course of validCourses) {
    const unitCost = Number(course.cost) / Number(course.exp)
    const prev = bestCourseBySkill.get(course.skill_type)
    if (
      !prev ||
      unitCost < prev.unitCost - 1e-6 ||
      (Math.abs(unitCost - prev.unitCost) <= 1e-6 && Number(course.cost) < Number(prev.course.cost))
    ) {
      bestCourseBySkill.set(course.skill_type, { course, unitCost })
    }
  }

  const reputation = Number(profile?.reputation ?? 0)
  const currentBest = pickBestShiftPlan({
    jobs,
    shiftTypes,
    profile: { ...profile, stamina: Math.max(Number(profile?.stamina ?? 0), Number(settings?.stamina_max ?? 50)) },
    skills,
    settings,
  })
  const baselineSteadyRate = currentBest?.steadyHourlyQuota ?? 0

  // 1. Check if any locked job has strictly higher steady hourly pay once its skill requirement is trained
  let bestJobUnlock = null
  for (const job of jobs ?? []) {
    if (!job || job.enabled === false || job.hired) continue
    if (Number(job.min_reputation || 0) > reputation) continue
    const reqSkill = String(job.required_skill_type || "")
    const reqLevel = Math.min(maxLevelCap, Math.max(0, Number(job.required_skill_level || 0)))
    const curLevel = skillState.get(reqSkill)?.level ?? 0
    if (!reqSkill || curLevel >= reqLevel) continue
    const courseOption = bestCourseBySkill.get(reqSkill)
    if (!courseOption) continue

    const hypoSkills = [
      ...(skills ?? []).filter(s => s?.skill_type !== reqSkill),
      { skill_type: reqSkill, level: reqLevel },
    ]
    const hypoPlan = pickBestShiftPlan({
      jobs: [{ ...job, hired: true, can_apply: false }],
      shiftTypes,
      profile: { ...profile, stamina: Math.max(Number(profile?.stamina ?? 0), Number(settings?.stamina_max ?? 50)) },
      skills: hypoSkills,
      settings,
    })
    if (hypoPlan && hypoPlan.steadyHourlyQuota > baselineSteadyRate * 1.05) {
      if (!bestJobUnlock || hypoPlan.steadyHourlyQuota > bestJobUnlock.rate) {
        bestJobUnlock = {
          course: courseOption.course,
          skillType: reqSkill,
          currentLevel: curLevel,
          targetLevel: reqLevel,
          rate: hypoPlan.steadyHourlyQuota,
          reason: `解锁高薪工种「${job.name}」`,
        }
      }
    }
  }
  if (bestJobUnlock) return bestJobUnlock

  // 2. Check recurring skill_level tasks (e.g. weekly_skill_3: +$5.00/week passive bonus!)
  const recurringSkillTasks = (tasks ?? []).filter(
    t => t && t.enabled !== false && (t.period === "weekly" || t.period === "daily") && t.metric === "skill_level",
  )
  if (!recurringSkillTasks.length) return null

  const targetLevel = Math.min(
    maxLevelCap,
    Math.max(0, ...recurringSkillTasks.map(t => Number(t.target || 0))),
  )
  const currentMaxLevel = Math.max(0, ...[...skillState.values()].map(s => s.level))
  if (!(targetLevel > 0) || currentMaxLevel >= targetLevel) return null

  const candidates = []
  for (const [skillType, { course, unitCost }] of bestCourseBySkill.entries()) {
    const state = skillState.get(skillType) ?? { level: 0, exp: 0 }
    if (state.level >= targetLevel) continue

    const unlockedJobs = (jobs ?? []).filter(
      j =>
        j &&
        j.enabled !== false &&
        !j.hired &&
        j.required_skill_type === skillType &&
        Number(j.min_reputation || 0) <= reputation &&
        Number(j.required_skill_level || 0) > state.level &&
        Number(j.required_skill_level || 0) <= targetLevel,
    )
    const maxUnlockedJobPay = unlockedJobs.reduce(
      (max, j) => Math.max(max, estimateShiftNetQuota(j, { pay_multiplier_bps: 10_000, bonus: 0 })),
      0,
    )

    candidates.push({
      course,
      skillType,
      unitCost,
      investedScore: state.level * 100_000 + state.exp,
      unlockCount: unlockedJobs.length,
      maxUnlockedJobPay,
      currentLevel: state.level,
      targetLevel,
    })
  }
  if (!candidates.length) return null

  const minUnitCost = Math.min(...candidates.map(c => c.unitCost))
  // If user already started investing EXP/levels into a skill whose course cost is reasonable (<= 1.25x min), finish it first;
  // otherwise pick among the cheapest unitCost courses, preferring one that also unlocks unhired jobs!
  candidates.sort((a, b) => {
    const aCheap = a.unitCost <= minUnitCost * 1.02
    const bCheap = b.unitCost <= minUnitCost * 1.02
    if (a.investedScore > 0 || b.investedScore > 0) {
      const aReasonable = a.unitCost <= minUnitCost * 1.25
      const bReasonable = b.unitCost <= minUnitCost * 1.25
      if (aReasonable && bReasonable && a.investedScore !== b.investedScore) {
        return b.investedScore - a.investedScore
      }
    }
    if (aCheap !== bCheap) return aCheap ? -1 : 1
    if (a.investedScore !== b.investedScore) return b.investedScore - a.investedScore
    if (a.unlockCount !== b.unlockCount) return b.unlockCount - a.unlockCount
    if (a.maxUnlockedJobPay !== b.maxUnlockedJobPay) return b.maxUnlockedJobPay - a.maxUnlockedJobPay
    return Number(a.course.cost) - Number(b.course.cost)
  })

  const chosen = candidates[0]
  return {
    course: chosen.course,
    skillType: chosen.skillType,
    currentLevel: chosen.currentLevel,
    targetLevel: chosen.targetLevel,
    reason: `冲击周常 ${chosen.targetLevel} 级技能奖`,
  }
}

export function needsSkillTrainingCheck({ overview, jobs = [] }) {
  const skills = overview?.skills ?? []
  const tasks = overview?.tasks ?? []
  const maxSkillLevel = Math.max(0, ...skills.map(s => Number(s?.level ?? 0)))
  const hasUnmetSkillTask = tasks.some(
    t => t && t.enabled !== false && (t.period === "weekly" || t.period === "daily") && t.metric === "skill_level" && maxSkillLevel < Number(t.target || 0),
  )
  if (hasUnmetSkillTask) return true

  const reputation = Number(overview?.profile?.reputation ?? 0)
  const skillMap = new Map(skills.map(s => [s.skill_type, Number(s.level ?? 0)]))
  return (jobs ?? []).some(
    j =>
      j &&
      j.enabled !== false &&
      !j.hired &&
      Number(j.min_reputation || 0) <= reputation &&
      j.required_skill_type &&
      (skillMap.get(j.required_skill_type) ?? 0) < Number(j.required_skill_level || 0),
  )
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

async function claimAvailableTasks({ api, token, userId, fallbackTasks = [], signal }) {
  const tasks = await api.workTasks(token, userId, signal).catch(() => fallbackTasks)
  let claimedQuota = 0
  let claimedCount = 0
  for (const task of tasks ?? []) {
    if (task?.claimable && !task?.claimed && Number.isSafeInteger(task.id)) {
      try {
        const res = await api.workClaimTask(token, userId, task.id, signal)
        const reward = Math.max(0, Number(res?.reward ?? task.reward ?? 0))
        claimedQuota += reward
        claimedCount += 1
      } catch {}
    }
  }
  return { claimedQuota, claimedCount }
}

export function buildWorkUsageWindows({
  workInfo,
  qqVerified = true,
  autoWork = true,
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
  } else if (!autoWork) {
    windows.push({
      name: "打工状态",
      display: `自动打工已关闭 · 体力 ${staminaText}`,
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

  const topSkill = [...(workInfo.skills ?? [])]
    .filter(s => Number(s?.level) > 0 || Number(s?.exp) > 0)
    .sort((a, b) => Number(b.level || 0) - Number(a.level || 0) || Number(b.exp || 0) - Number(a.exp || 0))[0]
  if (topSkill && Number(topSkill.level) > 0) {
    parts.push(`${skillTypeLabel(topSkill.skill_type)} Lv.${topSkill.level}`)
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
  autoTrainSkills = true,
  autoWithdrawToWallet = true,
  qqVerified = true,
  signal,
}) {
  let nowSec = Math.floor(nowMs / 1000)
  const summary = {
    enabled: true,
    transientError: false,
    ineligibleReason: "",
    shiftClaimedQuota: 0,
    tasksClaimedQuota: 0,
    tasksClaimedCount: 0,
    trainedCoursesCount: 0,
    trainedSpentQuota: 0,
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
    summary.transientError = true
    summary.ineligibleReason = err?.message || "打工中心暂不可用"
    return summary
  }

  let active = overview?.active_shift ?? null

  async function settleActiveIfDue() {
    nowSec = Math.floor(Date.now() / 1000)
    if (!active || !(Number(active.ends_at) >= 0) || nowSec < Number(active.ends_at)) return false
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
    return true
  }

  // 1. Settle finished active shift
  await settleActiveIfDue()

  // 2. Claim any already-completed daily/weekly tasks so rewards enter Bank Checking first
  if (autoClaimTasks) {
    const firstClaim = await claimAvailableTasks({
      api,
      token,
      userId,
      fallbackTasks: overview?.tasks ?? [],
      signal,
    })
    summary.tasksClaimedQuota += firstClaim.claimedQuota
    summary.tasksClaimedCount += firstClaim.claimedCount
    if (firstClaim.claimedCount > 0) {
      overview = await api.workOverview(token, userId, signal).catch(() => overview)
    }
  }

  // Load jobs once if we need hiring, training evaluation, or starting shifts
  let jobs = null
  if (!active && (autoStartShift || autoHireJobs || autoTrainSkills)) {
    jobs = await api.workJobs(token, userId, signal)
  }

  // 3. Auto-train high-ROI skill from Bank Checking wages ONLY (never touches API Wallet)
  //    Unlocks weekly_skill_3 (+$5.00/week recurring!) and skill-gated jobs along the way
  if (autoTrainSkills && typeof api.workCourses === "function" && typeof api.workTrain === "function") {
    const checkJobs = jobs ?? []
    if (needsSkillTrainingCheck({ overview, jobs: checkJobs })) {
      try {
        const bank = await api.bankOverview(token, userId, signal)
        const checkingAcc = (bank?.accounts ?? []).find(a => a?.account_type === "checking" && a?.status === "active")
        let checkingAvailable = Math.floor(
          Math.max(0, Number(checkingAcc ? checkingAcc.balance - (checkingAcc.frozen || 0) : bank?.assets?.checking ?? 0)),
        )
        if (checkingAvailable > 0) {
          const courses = await api.workCourses(token, userId, signal).catch(() => [])
          let trainedSkill = ""
          let beforeLevel = 0
          for (let step = 0; step < 8 && checkingAvailable > 0; step++) {
            const trainPlan = pickBestSkillCourseToTrain({
              courses,
              skills: overview?.skills ?? [],
              tasks: overview?.tasks ?? [],
              jobs: checkJobs,
              shiftTypes: overview?.shift_types ?? [],
              profile: overview?.profile ?? {},
              settings: overview?.settings ?? {},
            })
            if (!trainPlan || checkingAvailable < Number(trainPlan.course.cost)) break
            if (!trainedSkill) {
              trainedSkill = trainPlan.skillType
              beforeLevel = trainPlan.currentLevel
            }
            await api.workTrain(token, userId, trainPlan.course.id, signal)
            const cost = Math.floor(Number(trainPlan.course.cost))
            checkingAvailable -= cost
            summary.trainedSpentQuota += cost
            summary.trainedCoursesCount += 1
            overview = await api.workOverview(token, userId, signal)
          }
          if (summary.trainedCoursesCount > 0) {
            const afterSkill = (overview?.skills ?? []).find(s => s?.skill_type === trainedSkill)
            const afterLevel = Number(afterSkill?.level ?? beforeLevel)
            const levelNote = afterLevel > beforeLevel ? ` (${skillTypeLabel(trainedSkill)} Lv.${beforeLevel}→Lv.${afterLevel})` : ""
            summary.notes.push(
              `活期进修 ×${summary.trainedCoursesCount} (-$${quotaToUsd(summary.trainedSpentQuota, quotaPerUnit).toFixed(2)})${levelNote}`,
            )
            // Refresh jobs in case new skill level unlocked a job (e.g. 外卖骑手 physical Lv.1)!
            if (jobs) jobs = await api.workJobs(token, userId, signal).catch(() => jobs)
            // Immediately claim newly unlocked weekly_skill_3 (+$5.00) if reached!
            if (autoClaimTasks) {
              const postTrainClaim = await claimAvailableTasks({
                api,
                token,
                userId,
                fallbackTasks: overview?.tasks ?? [],
                signal,
              })
              summary.tasksClaimedQuota += postTrainClaim.claimedQuota
              summary.tasksClaimedCount += postTrainClaim.claimedCount
              if (postTrainClaim.claimedCount > 0) {
                overview = await api.workOverview(token, userId, signal).catch(() => overview)
              }
            }
          }
        }
      } catch {}
    }
  }

  // 4. Auto-apply / interview into all newly unlocked jobs & start optimal shift (supports 0-sec instant shifts!)
  if (!active && (autoStartShift || autoHireJobs)) {
    if (!jobs) jobs = await api.workJobs(token, userId, signal)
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
      for (let loop = 0; loop < MAX_INSTANT_SHIFTS_PER_CYCLE && !active; loop++) {
        if (loop > 0) {
          jobs = await api.workJobs(token, userId, signal)
        }
        nowSec = Math.floor(Date.now() / 1000)
        const plan = pickBestShiftPlan({
          jobs,
          shiftTypes: overview?.shift_types ?? [],
          profile: overview?.profile ?? {},
          skills: overview?.skills ?? [],
          settings: overview?.settings ?? {},
          tasks: overview?.tasks ?? [],
          achievements: overview?.achievements ?? [],
          nowSec,
          allowAutoApply: true,
        })
        if (!plan) {
          // If stamina is currently below the optimal shift's required stamina, wake up as soon as stamina recovers!
          const curStamina = Number(overview?.profile?.stamina ?? 0)
          const regenSec = Number(overview?.settings?.stamina_regen_seconds ?? 0)
          const staminaMax = Number(overview?.settings?.stamina_max ?? 50)
          if (regenSec > 0 && curStamina < staminaMax) {
            const fullStaminaPlan = pickBestShiftPlan({
              jobs,
              shiftTypes: overview?.shift_types ?? [],
              profile: { ...(overview?.profile ?? {}), stamina: staminaMax },
              skills: overview?.skills ?? [],
              settings: overview?.settings ?? {},
              tasks: overview?.tasks ?? [],
              achievements: overview?.achievements ?? [],
              nowSec,
              allowAutoApply: true,
            })
            const targetCost = fullStaminaPlan?.cost ?? 0
            if (targetCost > curStamina) {
              summary.nextWakeMs = Date.now() + (targetCost - curStamina) * regenSec * 1000 + 3_000
            }
          }
          if (!summary.nextWakeMs) {
            const applicable = jobs.filter(j => j?.enabled !== false && (j.hired || (j.can_apply && !j.interview_required)))
            const minCost = applicable.length ? Math.min(...applicable.map(j => Math.max(1, Number(j.stamina_cost || 0)))) : 0
            if (minCost > curStamina && regenSec > 0) {
              summary.nextWakeMs = Date.now() + (minCost - curStamina) * regenSec * 1000 + 3_000
            }
          }
          const nextCooldownSec = jobs
            .filter(j => j?.enabled !== false && (j.hired || j.can_apply !== false))
            .map(j => Number(j.cooldown_until || 0))
            .filter(t => t > nowSec)
            .sort((a, b) => a - b)[0]
          if (nextCooldownSec) {
            const cdMs = nextCooldownSec * 1000 + 2_000
            summary.nextWakeMs = summary.nextWakeMs ? Math.min(summary.nextWakeMs, cdMs) : cdMs
          }
          break
        }

        if (plan.needsApply) {
          await api.workApply(token, userId, plan.job.id, signal)
        }
        const started = await api.workStart(token, userId, plan.job.id, plan.shift.code, signal)
        const shiftObj = started?.shift ?? started?.active_shift ?? started
        overview = await api.workOverview(token, userId, signal)
        active = overview?.active_shift ?? (shiftObj?.ends_at !== undefined ? shiftObj : null)
        const shiftName = plan.shift.name || shiftTypeLabel(overview?.shift_types, plan.shift.code) || plan.shift.code
        summary.startedShift = {
          jobName: active?.job_name || plan.job.name,
          shiftName,
          endsAtMs: Number(active?.ends_at || 0) * 1000,
        }

        // If this was an instant 0-second shift (ends_at <= now), settle it immediately and continue!
        if (active && Number(active.ends_at) <= Math.floor(Date.now() / 1000)) {
          await settleActiveIfDue()
          continue
        }

        summary.notes.push(`开启最优班次「${plan.job.name}·${shiftName}」`)
        break
      }
    }
  }

  // Claim any tasks unlocked by instant shifts
  if (autoClaimTasks && summary.shiftClaimedQuota > 0) {
    const finalClaim = await claimAvailableTasks({
      api,
      token,
      userId,
      fallbackTasks: overview?.tasks ?? [],
      signal,
    })
    summary.tasksClaimedQuota += finalClaim.claimedQuota
    summary.tasksClaimedCount += finalClaim.claimedCount
    if (finalClaim.claimedCount > 0) {
      overview = await api.workOverview(token, userId, signal).catch(() => overview)
    }
  }

  if (summary.tasksClaimedCount > 0) {
    summary.notes.push(`领任务奖 ${summary.tasksClaimedCount} 项 +$${quotaToUsd(summary.tasksClaimedQuota, quotaPerUnit).toFixed(2)}`)
  }

  if (active && Number(active.ends_at) > 0) {
    summary.activeShift = {
      id: active.id,
      jobName: active.job_name || "打工中",
      shiftType: active.shift_type || "",
      shiftLabel: shiftTypeLabel(overview?.shift_types, active.shift_type),
      endsAtMs: Number(active.ends_at) * 1000,
    }
    summary.nextWakeMs = Math.max(Date.now() + 2_000, Number(active.ends_at) * 1000 + 2_000)
  }

  // 5. Withdraw all remaining Bank Checking balance (wages, full-attendance bonus, task & achievement rewards) to API wallet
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
  autoTrainSkills = true,
  autoWithdrawToWallet = true,
  signal,
}) {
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
      nowMs: Date.now(),
      quotaPerUnit,
      autoStartShift: true,
      autoHireJobs: true,
      autoClaimTasks: true,
      autoTrainSkills,
      autoWithdrawToWallet,
      qqVerified,
      signal,
    })
  }

  const finishNowMs = Date.now()
  const finishDay = shanghaiDay(finishNowMs)
  const midnightWakeMs = finishDay.resetsAt + MIDNIGHT_BUFFER_MS

  if (checkinError && (!workResult || !workResult.enabled)) {
    return {
      outcome: "failed",
      until: finishNowMs + RETRY_MS,
      message: checkinError.message || "签到失败",
    }
  }

  const checkinUsd = Number(checkinResult?.creditUsd ?? 0)
  const workNetEarnedQuota = Math.max(
    0,
    Number(workResult?.shiftClaimedQuota ?? 0) +
      Number(workResult?.tasksClaimedQuota ?? 0) -
      Number(workResult?.trainedSpentQuota ?? 0),
  )
  const workUsd = autoWithdrawToWallet
    ? quotaToUsd(workResult?.withdrawnQuota ?? 0, quotaPerUnit)
    : quotaToUsd(workNetEarnedQuota, quotaPerUnit)
  const totalCredit = Number((checkinUsd + workUsd).toFixed(4))

  const parts = []
  if (checkinError) parts.push(`签到失败（${checkinError.message}）`)
  else if (checkinResult?.status === "claimed") parts.push(`签到 +$${checkinUsd.toFixed(2)}`)
  else if (checkinResult?.status === "already") parts.push("今日已签到")

  if (workResult) {
    if (workResult.notes.length) parts.push(...workResult.notes)
    else if (workResult.activeShift) {
      const minsLeft = Math.max(1, Math.ceil((workResult.activeShift.endsAtMs - finishNowMs) / 60_000))
      const title = workResult.activeShift.shiftLabel
        ? `${workResult.activeShift.jobName}·${workResult.activeShift.shiftLabel}`
        : workResult.activeShift.jobName
      parts.push(`打工进行中「${title}」（约剩 ${minsLeft} 分钟）`)
    } else if (workResult.ineligibleReason) {
      parts.push(workResult.ineligibleReason)
    }
  }

  let until = midnightWakeMs
  if (checkinError || workResult?.transientError) {
    until = finishNowMs + RETRY_MS
  } else if (workResult?.nextWakeMs && workResult.nextWakeMs > finishNowMs) {
    until = Math.min(midnightWakeMs, workResult.nextWakeMs)
  }
  until = Math.max(finishNowMs + MIN_ROLLING_HOLD_MS, until)

  const claimedAnything =
    checkinResult?.status === "claimed" ||
    totalCredit > 0 ||
    Boolean(workResult?.startedShift) ||
    Boolean(workResult?.hiredJobs?.length) ||
    Boolean(workResult?.trainedCoursesCount > 0)

  const streak = workResult?.streak || 0
  const workWakeMs = workResult?.nextWakeMs && workResult.nextWakeMs > finishNowMs
    ? workResult.nextWakeMs
    : 0
  return {
    outcome: checkinError && !claimedAnything ? "failed" : claimedAnything ? "claimed" : "done",
    credit: totalCredit,
    ...(streak > 0 ? { streak } : {}),
    until,
    workWakeMs,
    message: parts.join(" · ") || "已完成签到与打工检查",
  }
}
