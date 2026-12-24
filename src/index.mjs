import { readFileSync } from "node:fs"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { openBrowserSession } from "./browser.mjs"
import {
  credentialHash,
  DEFAULT_QUOTA_PER_UNIT,
  ensureSkPrefix,
  parseCookieInput,
  quotaToUsd,
  siteClient,
} from "./client.mjs"
import { buildModelCatalog, enrichModel, MODELS_DEV_BASE_URL, PRICING_FALLBACK, protocolBaseUrl } from "./models.mjs"
import { createPanelSessions, panelCredentialOf } from "./session.mjs"
import {
  buildWorkUsageWindows,
  runFullCheckinAndWork,
  runWorkAutomation,
  shanghaiDay,
  shouldAdvanceWorkOnUsage,
} from "./work.mjs"

const PROVIDER = "modeltoken"
const DISPLAY_NAME = "模型Token小店"
const PANEL_SITE = "https://www.zdncp.com"
const API_SITE = "https://www.zdncp.com/v1"
const ICON = `data:image/png;base64,${readFileSync(new URL("../assets/logo.png", import.meta.url)).toString("base64")}`

const apiKeyOf = auth => ensureSkPrefix(auth?.key ?? auth?.access ?? "")

async function fetchModelsDevCatalog(signal) {
  try {
    const res = await fetch(`${MODELS_DEV_BASE_URL}/api.json`, {
      headers: { accept: "application/json" },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
    })
    if (!res.ok) return new Map()
    const payload = await res.json()
    return buildModelCatalog(payload?.models ?? payload, payload)
  } catch {
    return new Map()
  }
}

export const ModeltokenPlugin = async (input = {}, options = {}) => {
  const flag = (key, fallback, legacyKey) => {
    if (typeof options[key] === "boolean") return options[key]
    if (legacyKey && typeof options[legacyKey] === "boolean") return options[legacyKey]
    if (typeof input.magpie?.options === "function") {
      const all = input.magpie.options(PROVIDER)
      if (typeof all?.[key] === "boolean") return all[key]
    }
    if (typeof input.magpie?.option === "function") {
      return input.magpie.option(PROVIDER, key) === true
    }
    return fallback
  }

  const panelOrigin = new URL(options.panelBaseUrl ?? PANEL_SITE).origin
  const baseUrl = new URL(options.baseUrl ?? API_SITE).href.replace(/\/+$/, "")
  const quotaPerUnit = Number(options.quotaPerUnit) > 0 ? Number(options.quotaPerUnit) : DEFAULT_QUOTA_PER_UNIT
  const api = siteClient(panelOrigin, baseUrl, options.userAgent)
  const sessions = createPanelSessions({ provider: PROVIDER, client: input.client, api })

  const routes = new Map()
  const claims = new Map()
  const workLocks = new Map()
  const wakeTimers = new Map()
  const checkedDateByScope = new Map()
  const idleRetryAt = new Map()
  const nextWakeByScope = new Map()
  const signingIn = new Map()
  const catalogFile = input.directory ? join(input.directory, "modeltoken-groups.json") : undefined
  let catalogWrite = Promise.resolve()

  const scopeOf = auth => credentialHash(JSON.stringify([panelOrigin, auth?.metadata?.userId ?? apiKeyOf(auth)]))

  async function withWorkLock(scope, fn) {
    const prev = workLocks.get(scope) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    workLocks.set(scope, next)
    try {
      return await next
    } finally {
      if (workLocks.get(scope) === next) workLocks.delete(scope)
    }
  }

  function scheduleShiftWakeTimer(scope, getAuth, fallbackAuth, wakeAtMs) {
    if (options.enableBackgroundTimer === false || !flag("auto_work", true, "autoWork")) return
    if (!(Number(wakeAtMs) > Date.now())) return
    const prevTimer = wakeTimers.get(scope)
    if (prevTimer) clearTimeout(prevTimer)

    const delayMs = Math.max(2_000, Math.min(Number(wakeAtMs) - Date.now() + 1_500, 12 * 3_600_000))
    const timer = setTimeout(async () => {
      wakeTimers.delete(scope)
      if (!flag("auto_work", true, "autoWork")) return
      try {
        const liveAuth = typeof getAuth === "function" ? await getAuth().catch(() => null) : null
        const currentAuth = sessions.latest(liveAuth ?? fallbackAuth)
        if (!currentAuth || !panelCredentialOf(currentAuth)) return

        await withWorkLock(scope, () =>
          sessions.withPanel(
            currentAuth,
            async (token, uid) => {
              const today = shanghaiDay().date
              if (checkedDateByScope.get(scope) !== today) {
                const ck = await import("./work.mjs").then(m =>
                  m.runDailyCheckinOnly({ api, token, userId: uid, quotaPerUnit }),
                ).catch(() => null)
                if (ck && ["claimed", "already", "disabled"].includes(ck.status)) {
                  checkedDateByScope.set(scope, today)
                }
              }

              const me = await api.self(token, uid)
              const qqVerified = (Number(me?.role ?? 0) >= 100) || Number(me?.qq_verified_at ?? 0) > 0
              const res = await runWorkAutomation({
                api,
                token,
                userId: uid,
                nowMs: Date.now(),
                quotaPerUnit,
                autoStartShift: true,
                autoHireJobs: true,
                autoClaimTasks: true,
                autoTrainSkills: flag("auto_train_weekly_skill", true, "autoTrainWeeklySkill"),
                autoWithdrawToWallet: flag("auto_withdraw_work_to_wallet", true, "autoWithdrawWorkToWallet"),
                qqVerified,
              })
              if (res?.nextWakeMs > Date.now()) {
                nextWakeByScope.set(scope, res.nextWakeMs)
                idleRetryAt.delete(scope)
                scheduleShiftWakeTimer(scope, getAuth, currentAuth, res.nextWakeMs)
              } else {
                nextWakeByScope.delete(scope)
              }
            },
            undefined,
            { allowPassword: false },
          ),
        )
      } catch {
        // Transient network error or host busy: retry in 60s instead of stalling until next usage poll!
        scheduleShiftWakeTimer(scope, getAuth, fallbackAuth, Date.now() + 60_000)
      }
    }, delayMs)
    timer.unref?.()
    wakeTimers.set(scope, timer)
  }

  async function resolveAccountKeys(token, userId, explicitKey = "", provision = true, signal) {
    const normalizedExplicit = ensureSkPrefix(explicitKey)
    const [groupsMap, tokens] = await Promise.all([
      api.groups(token, userId, signal).catch(() => ({})),
      api.listTokens(token, userId, signal),
    ])

    const nowSec = Math.floor(Date.now() / 1000)
    const usable = tokens.filter(t =>
      t?.status === 1 &&
      (Number(t.expired_time) <= 0 || Number(t.expired_time) > nowSec) &&
      (t.unlimited_quota === true || Number(t.remain_quota) > 0),
    )

    const groupNames = Object.keys(groupsMap ?? {})
    const groupKeys = {}
    let matchedExplicitGroup = ""

    for (const item of usable) {
      const group = String(item.group || "default")
      if (groupKeys[group] && !normalizedExplicit) continue
      try {
        const fullKey = await api.fetchTokenKey(token, userId, item.id, signal)
        if (!groupKeys[group]) groupKeys[group] = fullKey
        if (normalizedExplicit && fullKey === normalizedExplicit) {
          groupKeys[group] = fullKey
          matchedExplicitGroup = group
        }
      } catch {}
    }

    if (provision && !Object.keys(groupKeys).length && !normalizedExplicit) {
      const preferredGroup = groupNames.includes("赞赏用户") ? "赞赏用户" : groupNames[0] ?? ""
      await api.createToken(token, userId, { name: "magpie-modeltoken", group: preferredGroup }, signal)
      const refreshedTokens = await api.listTokens(token, userId, signal)
      const created = refreshedTokens.find(t => t?.status === 1 && t?.name === "magpie-modeltoken") ?? refreshedTokens.find(t => t?.status === 1)
      if (created) {
        const fullKey = await api.fetchTokenKey(token, userId, created.id, signal)
        groupKeys[String(created.group || preferredGroup || "default")] = fullKey
      }
    }

    if (normalizedExplicit && !matchedExplicitGroup) {
      await api.models(normalizedExplicit, signal)
      groupKeys.__explicit__ = normalizedExplicit
      matchedExplicitGroup = "__explicit__"
    }

    const groups = Object.keys(groupKeys).map(name => ({
      name,
      ratio: Number(groupsMap?.[name]?.ratio ?? 1),
    }))
    const primaryGroup = matchedExplicitGroup ||
      (groupKeys["赞赏用户"] ? "赞赏用户" : groups[0]?.name ?? "")
    const primaryKey = normalizedExplicit || groupKeys[primaryGroup] || ""
    if (!primaryKey) {
      throw new Error("该账号下没有可用的 API 令牌，请先在网站「令牌管理」创建密钥或开启自动补建")
    }
    await api.models(primaryKey, signal)
    return { groups, groupKeys, primaryGroup, primaryKey }
  }

  async function finalizePanelLogin({
    user,
    systemToken = "",
    panelToken = "",
    panelExpiresAt = 0,
    cookieJar = "",
    sid = "",
    hardExpiresAt = 0,
    webLogin,
    explicitKey = "",
    signal,
  }) {
    const uid = String(user.id)
    const prev = signingIn.get(uid) ?? Promise.resolve()
    const work = prev.catch(() => {}).then(async () => {
      const activeToken = systemToken || panelToken
      const resolved = await resolveAccountKeys(
        activeToken,
        uid,
        explicitKey,
        !explicitKey && flag("create_keys_on_login", true, "createKeysOnLogin"),
        signal,
      )
      const displayUser = String(user.username || user.display_name || `uid-${uid}`)
      const nextMeta = {
        userId: uid,
        username: displayUser,
        userGroup: String(user.group || ""),
        primaryGroup: resolved.primaryGroup,
        groups: resolved.groups,
        groupKeys: resolved.groupKeys,
        // Also mirror panel credentials inside metadata so Magpie (which strips
        // unknown top-level fields on `type: "api"` auth records without `refresh`)
        // preserves systemToken/panelToken/cookieJar/webLogin cleanly!
        ...(systemToken ? { systemToken } : {}),
        ...(panelToken ? { panelToken } : {}),
        ...(panelExpiresAt > 0 ? { panelExpiresAt } : {}),
        ...(cookieJar ? { cookieJar } : {}),
        ...(sid ? { sid } : {}),
        ...(hardExpiresAt > 0 ? { hardExpiresAt } : {}),
        ...(webLogin ? { webLogin } : {}),
      }
      // Clear any stale pre-relogin routing/session cache for this user so a subsequent
      // models() call cannot overwrite the fresh credentials with stale metadata.
      routes.delete(scopeOf({ metadata: { userId: uid } }))
      sessions.forget(uid)
      return {
        type: "success",
        access: resolved.primaryKey,
        key: resolved.primaryKey,
        ...(cookieJar ? { refresh: cookieJar } : {}),
        ...(panelExpiresAt > 0 ? { expires: panelExpiresAt, panelExpiresAt } : {}),
        ...(systemToken ? { systemToken } : {}),
        ...(panelToken ? { panelToken } : {}),
        ...(cookieJar ? { cookieJar } : {}),
        ...(sid ? { sid } : {}),
        ...(hardExpiresAt > 0 ? { hardExpiresAt } : {}),
        ...(webLogin ? { webLogin } : {}),
        accountId: displayUser,
        metadata: nextMeta,
      }
    })
    signingIn.set(uid, work)
    try {
      return await work
    } finally {
      if (signingIn.get(uid) === work) signingIn.delete(uid)
    }
  }

  function routingOnlyMeta(meta) {
    if (!meta || typeof meta !== "object") return {}
    const {
      systemToken: _st,
      panelToken: _pt,
      panelExpiresAt: _pe,
      cookieJar: _cj,
      sid: _sid,
      hardExpiresAt: _he,
      webLogin: _wl,
      ...rest
    } = meta
    return rest
  }

  async function saveRouting(auth, metadata) {
    const routing = routingOnlyMeta(metadata)
    routes.set(scopeOf(auth), routing)
    if (panelCredentialOf(auth)) {
      await sessions.persist(auth, {
        metadata: {
          ...(auth?.metadata ?? {}),
          ...routing,
        },
      })
    }
    if (!catalogFile) return
    const pending = catalogWrite.catch(() => {}).then(async () => {
      let prior = {}
      try { prior = JSON.parse(await readFile(catalogFile, "utf8")) } catch {}
      prior[scopeOf(auth)] = routing
      await mkdir(input.directory, { recursive: true })
      const tmp = `${catalogFile}.${process.pid}.tmp`
      await writeFile(tmp, JSON.stringify(prior) + "\n", { mode: 0o600 })
      await rename(tmp, catalogFile)
    })
    catalogWrite = pending
    await pending.catch(() => {})
  }

  function declaredModels() {
    const out = {}
    for (const item of PRICING_FALLBACK) {
      const entry = enrichModel(item, item, new Map(), baseUrl)
      if (entry) out[entry.id] = entry
    }
    return out
  }

  async function models(provider, { auth, signal, refresh: refreshCatalog } = {}) {
    const key = apiKeyOf(auth)
    const [pricingList, devCatalog] = await Promise.all([
      api.pricing(signal),
      options.skipModelsDev ? Promise.resolve(new Map()) : fetchModelsDevCatalog(signal),
    ])
    const pricingMap = new Map(pricingList.filter(p => typeof p?.model_name === "string").map(p => [p.model_name, p]))

    if (!auth || !key) {
      const source = pricingList.length ? pricingList : PRICING_FALLBACK
      const out = {}
      for (const item of source) {
        const entry = enrichModel(item, pricingMap.get(item.model_name) ?? item, devCatalog, baseUrl)
        if (entry) out[entry.id] = entry
      }
      return out
    }

    const cachedRoute = routes.get(scopeOf(auth))
    let saved = (cachedRoute || auth.metadata)
      ? { ...(cachedRoute ?? {}), ...(auth.metadata ?? {}) }
      : undefined
    if (panelCredentialOf(auth) && (refreshCatalog || !saved?.groupKeys || !Object.keys(saved.groupKeys).length)) {
      try {
        const refreshed = await sessions.withPanel(
          auth,
          (tok, uid) => resolveAccountKeys(tok, uid, "", false, signal),
          signal,
          { allowPassword: false },
        )
        saved = { ...saved, ...refreshed }
      } catch {}
    }

    const groupKeys = saved?.groupKeys && Object.keys(saved.groupKeys).length ? saved.groupKeys : { default: key }
    const primaryGroup = saved?.primaryGroup ?? Object.keys(groupKeys)[0]
    const orderedGroups = Object.keys(groupKeys).sort((a, b) =>
      Number(b === primaryGroup) - Number(a === primaryGroup) ||
      Number(b === "赞赏用户") - Number(a === "赞赏用户"),
    )

    const modelGroups = {}
    const out = {}
    for (const group of orderedGroups) {
      const gKey = groupKeys[group]
      if (!gKey) continue
      let list = []
      try { list = await api.models(gKey, signal) } catch { continue }
      for (const item of list) {
        if (out[item.id]) continue
        const entry = enrichModel(item, pricingMap.get(item.id), devCatalog, baseUrl)
        if (!entry) continue
        out[item.id] = entry
        modelGroups[item.id] = group
      }
    }

    if (!Object.keys(out).length) {
      const fallbackList = await api.models(key, signal).catch(() => [])
      for (const item of fallbackList) {
        const entry = enrichModel(item, pricingMap.get(item.id), devCatalog, baseUrl)
        if (entry) out[item.id] = entry
      }
    }

    if (saved) {
      await saveRouting(auth, { ...saved, modelGroups })
    }
    return out
  }

  async function loader(getAuth) {
    const initial = await getAuth()
    if (!apiKeyOf(initial)) return {}
    const apiRoot = baseUrl.replace(/\/v1(?:beta)?\/?$/i, "")
    return {
      apiKey: apiKeyOf(initial),
      // Do not return baseURL: each model's api.url (https://host/v1 or /v1beta)
      // composes the exact native path in both Magpie and Agent2API hosts.
      async fetch(target, init = {}) {
        const request = target instanceof Request ? target : undefined
        const url = new URL(request?.url ?? String(target), `${apiRoot}/`)
        const headers = new Headers(init.headers ?? request?.headers)
        for (const h of ["authorization", "x-api-key", "x-goog-api-key", "cookie", "new-api-user"]) {
          headers.delete(h)
        }
        const method = (init.method ?? request?.method ?? (init.body !== undefined ? "POST" : "GET")).toUpperCase()
        if (url.origin !== new URL(baseUrl).origin) {
          headers.delete("content-length")
          return fetch(url.href, {
            ...init,
            method,
            body: method === "GET" || method === "HEAD" ? undefined : (init.body ?? (request?.body ? await request.clone().text() : undefined)),
            headers,
            signal: init.signal ?? request?.signal,
            redirect: "manual",
          })
        }

        const current = sessions.latest(await getAuth())
        const bodyRaw = method === "GET" || method === "HEAD"
          ? undefined
          : (init.body ?? (request?.body ? await request.clone().text() : undefined))
        let modelId = ""
        // Gemini native paths carry the model in the URL: /models/<id>:streamGenerateContent
        const geminiPathMatch = url.pathname.match(/\/models\/([^/:]+):[a-zA-Z]+$/)
        if (geminiPathMatch) modelId = decodeURIComponent(geminiPathMatch[1])
        if (!modelId && typeof bodyRaw === "string" || (bodyRaw instanceof Uint8Array || bodyRaw instanceof ArrayBuffer)) {
          if (bodyRaw && !headers.get("content-type")?.includes("multipart")) {
            try {
              const text = typeof bodyRaw === "string" ? bodyRaw : new TextDecoder().decode(bodyRaw)
              modelId = String(JSON.parse(text)?.model ?? modelId)
            } catch {}
          }
        }
        const routing = routes.get(scopeOf(current)) ?? current?.metadata
        const bareModelId = modelId.replace(/^(?:models|google|anthropic)\//i, "")
        const group = modelId
          ? (routing?.modelGroups?.[modelId] ?? routing?.modelGroups?.[bareModelId])
          : undefined
        const selectedKey = (group && routing?.groupKeys?.[group]) || apiKeyOf(current)
        if (!selectedKey) {
          throw new Error("尚未配置有效的模型 API Key，请重新登录模型Token小店或刷新模型列表")
        }

        // Path safety nets for native protocols regardless of host URL composition.
        if (/^\/models\/.+:/.test(url.pathname) || /^\/v1\/models\/.+:/.test(url.pathname)) {
          const suffix = url.pathname.replace(/^\/(?:v1\/)?models\//, "")
          url.pathname = `/v1beta/models/${suffix}`
        } else if (url.pathname === "/messages" || url.pathname === "/messages/") {
          url.pathname = "/v1/messages"
        } else if (url.pathname === "/responses") {
          url.pathname = "/v1/responses"
        } else if (url.pathname === "/chat/completions") {
          url.pathname = "/v1/chat/completions"
        }

        const isGemini = url.pathname.startsWith("/v1beta/models/") || /:streamGenerateContent$|:generateContent$|:countTokens$/.test(url.pathname)
        const isAnthropic = /\/v1\/messages\/?$/.test(url.pathname)
        if (isGemini) {
          headers.set("x-goog-api-key", selectedKey)
          headers.set("authorization", `Bearer ${selectedKey}`)
          if (url.searchParams.get("alt") === "sse") headers.set("accept", "text/event-stream")
        } else if (isAnthropic) {
          headers.set("x-api-key", selectedKey)
          headers.set("authorization", `Bearer ${selectedKey}`)
          if (!headers.get("anthropic-version")) headers.set("anthropic-version", "2023-06-01")
          const ua = headers.get("user-agent") ?? ""
          if (!ua.startsWith("claude-cli/")) headers.set("user-agent", "claude-cli/2.1.357 (external, cli)")
        } else {
          headers.set("authorization", `Bearer ${selectedKey}`)
        }
        headers.delete("content-length")
        return fetch(url.href, {
          ...init,
          method,
          body: bodyRaw,
          headers,
          signal: init.signal ?? request?.signal,
          redirect: "manual",
        })
      },
    }
  }

  async function usage(getAuth, _provider, context) {
    const auth = sessions.latest(await getAuth())
    if (!auth) return { error: "账号未登录", windows: [] }
    if (!panelCredentialOf(auth)) {
      return {
        plan: "仅 API Key",
        windows: [
          { name: "自动签到与打工", display: "需配置系统访问令牌或网页登录后启用", aside: true },
        ],
      }
    }

    const signal = context?.signal
    const scope = scopeOf(auth)
    try {
      return await sessions.withPanel(auth, async (token, uid) => {
        const nowMs = Date.now()
        const day = shanghaiDay(nowMs)
        let [me, checkinInfo, workInfo, bankInfo] = await Promise.all([
          api.self(token, uid, signal),
          api.checkinStatus(token, uid, day.month, signal).catch(() => null),
          api.workOverview(token, uid, signal).catch(() => null),
          api.bankOverview(token, uid, signal).catch(() => null),
        ])

        const autoWork = flag("auto_work", true, "autoWork")
        const autoTrain = flag("auto_train_weekly_skill", true, "autoTrainWeeklySkill")
        const autoWithdraw = flag("auto_withdraw_work_to_wallet", true, "autoWithdrawWorkToWallet")
        if (checkinInfo?.stats?.checked_in_today) {
          checkedDateByScope.set(scope, day.date)
        }

        if (
          shouldAdvanceWorkOnUsage({
            me,
            workInfo,
            bankInfo,
            autoWork,
            autoWithdrawToWallet: autoWithdraw,
            nowMs,
            idleRetryAfterMs: idleRetryAt.get(scope) ?? 0,
          })
        ) {
          const qqVerified = (Number(me?.role ?? 0) >= 100) || Number(me?.qq_verified_at ?? 0) > 0
          const workRes = await withWorkLock(scope, () =>
            runWorkAutomation({
              api,
              token,
              userId: uid,
              nowMs: Date.now(),
              quotaPerUnit,
              autoStartShift: autoWork,
              autoHireJobs: autoWork,
              autoClaimTasks: autoWork,
              autoTrainSkills: autoWork && autoTrain,
              autoWithdrawToWallet: autoWithdraw,
              qqVerified,
              signal,
            }),
          ).catch(() => null)

          if (workRes) {
            if (workRes.nextWakeMs > Date.now()) {
              nextWakeByScope.set(scope, workRes.nextWakeMs)
            } else {
              nextWakeByScope.delete(scope)
            }
            if (workRes.activeShift) {
              idleRetryAt.delete(scope)
            } else {
              const cooldownUntil = Math.min(workRes.nextWakeMs || Date.now() + 120_000, Date.now() + 300_000)
              idleRetryAt.set(scope, cooldownUntil)
            }
            if (workRes.overview) workInfo = workRes.overview
            const [freshMe, freshBank] = await Promise.all([
              api.self(token, uid, signal).catch(() => me),
              api.bankOverview(token, uid, signal).catch(() => bankInfo),
            ])
            me = freshMe
            bankInfo = freshBank
          }
        }

        const activeEndsMs = Number(workInfo?.active_shift?.ends_at || 0) * 1000
        const targetWakeMs = activeEndsMs > Date.now()
          ? activeEndsMs + 2_000
          : (autoWork ? (nextWakeByScope.get(scope) ?? 0) : 0)
        if (targetWakeMs > Date.now()) {
          scheduleShiftWakeTimer(scope, getAuth, auth, targetWakeMs)
        }

        const balanceUsd = quotaToUsd(me.quota, quotaPerUnit)
        const usedUsd = quotaToUsd(me.used_quota, quotaPerUnit)
        const limitUsd = balanceUsd + usedUsd
        const windows = [
          {
            name: "账户额度",
            balance: balanceUsd,
            amount: usedUsd,
            limit: limitUsd > 0 ? limitUsd : balanceUsd,
            unit: "USD",
          },
        ]

        const qqVerified = (Number(me.role ?? 0) >= 100) || Number(me.qq_verified_at ?? 0) > 0
        windows.push(
          ...buildWorkUsageWindows({
            workInfo,
            qqVerified,
            autoWork,
            quotaPerUnit,
            nowMs: Date.now(),
            nextWakeMs: autoWork ? (nextWakeByScope.get(scope) ?? 0) : 0,
          }),
        )

        if (checkinInfo) {
          const checked = Boolean(checkinInfo?.stats?.checked_in_today)
          const todayRec = (checkinInfo?.stats?.records ?? []).find(r => r?.checkin_date === day.date)
          const todayBonus = todayRec ? ` (+$${quotaToUsd(todayRec.quota_awarded, quotaPerUnit).toFixed(2)})` : ""
          windows.push({
            name: "每日签到",
            display: checked ? `今日已签到${todayBonus}` : "今日待签到",
            aside: true,
          })
        }

        const checkingAcc = (bankInfo?.accounts ?? []).find(a => a?.account_type === "checking")
        const checkingQuota = Number(checkingAcc?.balance ?? bankInfo?.assets?.checking ?? 0)
        const netBankQuota = Number(bankInfo?.assets?.net ?? checkingQuota)
        const checkingUsd = quotaToUsd(checkingQuota, quotaPerUnit)
        if (netBankQuota > 0 || checkingQuota > 0) {
          windows.push({
            name: "银行活期",
            balance: checkingUsd,
            unit: "USD",
            aside: true,
          })
        }

        const actions = []
        if (qqVerified && workInfo?.profile) {
          actions.push({
            id: "work-cycle",
            label: "立即打工 / 结算",
            labels: { zh: "立即打工 / 结算", en: "Run Work Shift" },
          })
        }
        if (checkingQuota > 0) {
          actions.push({
            id: "withdraw-bank",
            label: `提现活期 ($${checkingUsd.toFixed(2)})`,
            labels: { zh: `提现活期 ($${checkingUsd.toFixed(2)})`, en: `Withdraw $${checkingUsd.toFixed(2)}` },
          })
        }

        const username = String(me.username || me.display_name || auth.accountId || "").trim()
        return {
          ...(username ? { user: username } : {}),
          plan: me.group ? `钱包余额 · ${me.group}` : "钱包余额",
          balance: `${balanceUsd.toFixed(2)} USD`,
          windows,
          ...(actions.length ? { actions } : {}),
        }
      }, signal, { allowPassword: false })
    } catch (error) {
      return { error: error.message || "余额读取失败", windows: [] }
    }
  }

  async function checkin(getAuth, _provider, context) {
    const auth = sessions.latest(await getAuth())
    if (!auth || !panelCredentialOf(auth)) {
      return { outcome: "ineligible", message: "请使用系统访问令牌、账号密码或浏览器登录后启用自动签到与打工" }
    }
    const scope = scopeOf(auth)
    if (claims.has(scope)) return claims.get(scope)

    const task = withWorkLock(scope, () =>
      sessions.withPanel(
        auth,
        async (token, uid) => {
          const res = await runFullCheckinAndWork({
            api,
            token,
            userId: uid,
            quotaPerUnit,
            enableWork: flag("auto_work", true, "autoWork"),
            autoTrainSkills: flag("auto_train_weekly_skill", true, "autoTrainWeeklySkill"),
            autoWithdrawToWallet: flag("auto_withdraw_work_to_wallet", true, "autoWithdrawWorkToWallet"),
            signal: context?.signal,
          })
          if (res?.outcome === "claimed" || res?.outcome === "done") {
            checkedDateByScope.set(scope, shanghaiDay().date)
          }
          if (res?.workWakeMs > Date.now()) {
            nextWakeByScope.set(scope, res.workWakeMs)
            scheduleShiftWakeTimer(scope, getAuth, auth, res.workWakeMs)
          } else {
            nextWakeByScope.delete(scope)
          }
          idleRetryAt.delete(scope)
          const { workWakeMs: _workWakeMs, ...report } = res || {}
          return report
        },
        context?.signal,
        { allowPassword: true },
      ),
    )
    claims.set(scope, task)
    try {
      return await task
    } finally {
      if (claims.get(scope) === task) claims.delete(scope)
    }
  }

  async function action(getAuth, _provider, { id, signal } = {}) {
    const auth = sessions.latest(await getAuth())
    if (!auth || !panelCredentialOf(auth)) throw new Error("请先登录面板账号")
    const scope = scopeOf(auth)
    return await withWorkLock(scope, () =>
      sessions.withPanel(auth, async (token, uid) => {
        if (id === "work-cycle") {
          const me = await api.self(token, uid, signal)
          const qqVerified = (Number(me.role ?? 0) >= 100) || Number(me.qq_verified_at ?? 0) > 0
          const res = await runWorkAutomation({
            api,
            token,
            userId: uid,
            quotaPerUnit,
            autoStartShift: true,
            autoHireJobs: true,
            autoClaimTasks: true,
            autoTrainSkills: flag("auto_train_weekly_skill", true, "autoTrainWeeklySkill"),
            autoWithdrawToWallet: flag("auto_withdraw_work_to_wallet", true, "autoWithdrawWorkToWallet"),
            qqVerified,
            signal,
          })
          if (res?.nextWakeMs > Date.now()) {
            nextWakeByScope.set(scope, res.nextWakeMs)
            scheduleShiftWakeTimer(scope, getAuth, auth, res.nextWakeMs)
          }
          if (!res.enabled) throw new Error(res.ineligibleReason || "打工中心暂不可用")
          if (res.notes.length) return { message: res.notes.join(" · ") }
          if (res.activeShift) {
            const mins = Math.max(1, Math.ceil((res.activeShift.endsAtMs - Date.now()) / 60_000))
            return { message: `当前「${res.activeShift.jobName}」进行中，约 ${mins} 分钟后可结算` }
          }
          return { message: `当前无可用岗位或体力不足（体力 ${res.stamina}/${res.staminaMax}）` }
        }
        if (id === "withdraw-bank") {
          const bank = await api.bankOverview(token, uid, signal)
          const checkingAcc = (bank?.accounts ?? []).find(a => a?.account_type === "checking" && a?.status === "active")
          const available = Math.floor(Math.max(0, Number(checkingAcc ? checkingAcc.balance - (checkingAcc.frozen || 0) : bank?.assets?.checking ?? 0)))
          if (available <= 0) return { message: "银行活期账户当前没有可提现余额" }
          await api.bankWithdraw(token, uid, available, signal)
          return { message: `已从银行活期提现 $${quotaToUsd(available, quotaPerUnit).toFixed(2)} 到 API 钱包` }
        }
        throw new Error(`未知操作：${id}`)
      }, signal, { allowPassword: true }),
    )
  }

  return {
    async config(config) {
      config.provider ??= {}
      config.provider[PROVIDER] = {
        ...config.provider[PROVIDER],
        name: DISPLAY_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: protocolBaseUrl("@ai-sdk/openai-compatible", baseUrl),
        models: declaredModels(),
      }
    },
    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 4,
      refreshLead: 60_000,
      refresh: sessions.refreshHook,
      same(a, b) {
        const idA = a?.metadata?.userId
        const idB = b?.metadata?.userId
        if (idA && idB) return String(idA) === String(idB)
        return undefined
      },
      options: [
        {
          key: "auto_work",
          label: "全自动打工、秒级续班与入职新工种",
          description: "自动结算已完成班次、投递/入职所有已解锁新工种、按最大综合收益组合自动开班、领取任务奖，并在班次结束时进程内秒级自动唤醒续班。",
          default: true,
          placement: "top",
        },
        {
          key: "auto_train_weekly_skill",
          label: "自动用活期工资进修解锁周常技能奖",
          description: "仅用刚结算的银行活期打工收入（绝不动用原钱包余额）集中进修最低成本课程至 3 级，永久解锁每周 +$5.00 技能任务奖并顺带解锁新工种，达标后自动停止买课。",
          default: true,
          placement: "top",
        },
        {
          key: "auto_withdraw_work_to_wallet",
          label: "打工工资自动进入钱包",
          description: "结算工资或领取任务奖后，自动将银行活期余额全额免手续费转入 API 钱包额度。",
          default: true,
          placement: "top",
        },
        {
          key: "create_keys_on_login",
          label: "登录时若无密钥自动创建",
          description: "账号尚无可用 API 令牌时自动创建一个无限额令牌供模型调用。",
          default: true,
        },
      ],
      loader,
      usage,
      checkin,
      action,
      methods: [
        {
          type: "api",
          label: "系统访问令牌登录（推荐 · 长期稳定自动签到与打工）",
          prompts: [
            {
              type: "password",
              key: "systemToken",
              message: "系统访问令牌（个人设置 → 安全设置中生成，非 sk- 模型密钥）",
            },
            {
              type: "text",
              key: "userId",
              message: "用户 ID（数字，如 188；留空也可尝试自动识别）",
              optional: true,
            },
            {
              type: "password",
              key: "apiKey",
              message: "指定模型 API Key（可选，留空自动拉取账号下全部分组密钥）",
              placeholder: "sk-…",
              optional: true,
            },
          ],
          async authorize(values = {}, { signal } = {}) {
            try {
              const systemToken = String(values.systemToken ?? "").trim()
              if (!systemToken) throw new Error("请填写系统访问令牌")
              const uidInput = String(values.userId ?? "").trim()
              if (uidInput && !/^[1-9]\d{0,15}$/.test(uidInput)) throw new Error("用户 ID 须为正整数")
              const me = await api.self(systemToken, uidInput, signal)
              return await finalizePanelLogin({
                user: me,
                systemToken,
                explicitKey: String(values.apiKey ?? "").trim(),
                signal,
              })
            } catch (error) {
              return { type: "failed", error: error.message }
            }
          },
        },
        {
          type: "api",
          label: "用户名 / 邮箱密码登录（自动签到与打工）",
          prompts: [
            { type: "text", key: "username", message: "用户名或邮箱" },
            { type: "password", key: "password", message: "登录密码" },
            { type: "text", key: "totpCode", message: "两步验证码 TOTP（未开启可留空）", optional: true },
            { type: "password", key: "apiKey", message: "指定模型 API Key（可选，留空自动获取）", placeholder: "sk-…", optional: true },
          ],
          async authorize(values = {}, { signal } = {}) {
            try {
              const username = String(values.username ?? "").trim()
              const password = String(values.password ?? "")
              if (!username || !password) throw new Error("请填写用户名/邮箱和密码")
              const loggedIn = await api.loginWithPassword(
                { username, password, totpCode: String(values.totpCode ?? "").trim() },
                signal,
              )
              const me = await api.self(loggedIn.accessToken, loggedIn.userId, signal)
              return await finalizePanelLogin({
                user: me,
                panelToken: loggedIn.accessToken,
                panelExpiresAt: loggedIn.accessExpiresAt,
                cookieJar: loggedIn.cookieJar,
                sid: loggedIn.sid,
                hardExpiresAt: loggedIn.hardExpiresAt,
                webLogin: { username, password },
                explicitKey: String(values.apiKey ?? "").trim(),
                signal,
              })
            } catch (error) {
              return { type: "failed", error: error.message }
            }
          },
        },
        {
          type: "oauth",
          label: "浏览器网页登录（支持扫码 / 通行密钥 / 验证码）",
          prompts: [],
          async authorize(_values = {}, { signal } = {}) {
            try {
              const browser = await openBrowserSession(`${panelOrigin}/sign-in`, { signal })
              return {
                url: "",
                method: "auto",
                opened: true,
                instructions: "请在弹出的独立浏览器窗口登录模型Token小店（zdncp.com），登录成功后会自动完成接入。",
                async callback(_code, { signal: callbackSignal } = {}) {
                  try {
                    const activeSignal = callbackSignal ?? signal
                    const captured = await browser.session(activeSignal)
                    if (!captured) return { type: "failed", error: "未检测到模型Token小店登录会话" }
                    const me = await api.self(captured.accessToken, captured.userId, activeSignal)
                    return await finalizePanelLogin({
                      user: me,
                      panelToken: captured.accessToken,
                      panelExpiresAt: captured.accessExpiresAt,
                      cookieJar: captured.cookieJar,
                      sid: captured.sid,
                      hardExpiresAt: captured.hardExpiresAt,
                      signal: activeSignal,
                    })
                  } catch (error) {
                    return { type: "failed", error: error.message }
                  } finally {
                    await browser.close().catch(() => {})
                  }
                },
              }
            } catch (error) {
              return { type: "failed", error: error.message }
            }
          },
        },
        {
          type: "api",
          label: "网页 Refresh Cookie 或会话 JSON 登录",
          prompts: [
            {
              type: "password",
              key: "sessionInput",
              message: "new_api_refresh=... Cookie 或 /api/user/auth/refresh 返回 JSON",
              placeholder: "new_api_refresh=...; new_api_has_session=1",
            },
            { type: "password", key: "apiKey", message: "指定模型 API Key（可选）", placeholder: "sk-…", optional: true },
          ],
          async authorize(values = {}, { signal } = {}) {
            try {
              const parsed = parseCookieInput(values.sessionInput)
              if (!parsed) throw new Error("请填写 new_api_refresh=... Cookie 或完整会话 JSON")
              let refreshed = parsed
              if (parsed.cookieJar && !parsed.accessToken) {
                refreshed = await api.refreshSession({ cookieJar: parsed.cookieJar, sid: parsed.sid }, signal)
              }
              if (!refreshed.accessToken) throw new Error("缺少可用的网页会话令牌")
              const me = await api.self(refreshed.accessToken, refreshed.userId, signal)
              return await finalizePanelLogin({
                user: me,
                panelToken: refreshed.accessToken,
                panelExpiresAt: refreshed.accessExpiresAt,
                cookieJar: refreshed.cookieJar,
                sid: refreshed.sid,
                hardExpiresAt: refreshed.hardExpiresAt,
                explicitKey: String(values.apiKey ?? "").trim(),
                signal,
              })
            } catch (error) {
              return { type: "failed", error: error.message }
            }
          },
        },
        {
          type: "api",
          label: "仅模型 API Key（不含签到与打工）",
          prompts: [
            { type: "password", key: "apiKey", message: "模型 API Key", placeholder: "sk-…" },
          ],
          async authorize(values = {}, { signal } = {}) {
            try {
              const key = ensureSkPrefix(values.apiKey)
              if (!key) throw new Error("请填写 API Key")
              await api.models(key, signal)
              return {
                type: "success",
                key,
                access: key,
                metadata: { keyId: credentialHash(key) },
              }
            } catch (error) {
              return { type: "failed", error: error.message }
            }
          },
        },
      ],
    },
    provider: { id: PROVIDER, models },
  }
}

export default ModeltokenPlugin
export const _internal = { protocolBaseUrl }
