import { createHash, randomUUID } from "node:crypto"

export const DEFAULT_QUOTA_PER_UNIT = 500_000
const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36"

export class SiteError extends Error {
  constructor(message, status, code) {
    super(message)
    this.status = status
    this.code = code
  }
}

export const credentialHash = value => createHash("sha256").update(String(value ?? "")).digest("hex").slice(0, 24)
export const ensureSkPrefix = key => {
  const trimmed = String(key ?? "").trim()
  if (!trimmed) return ""
  return trimmed.startsWith("sk-") ? trimmed : `sk-${trimmed}`
}
export const requestId = (prefix = "work") => `${prefix}-${randomUUID()}`

export function quotaToUsd(quota, quotaPerUnit = DEFAULT_QUOTA_PER_UNIT) {
  const value = Number(quota)
  const unit = Number(quotaPerUnit) > 0 ? Number(quotaPerUnit) : DEFAULT_QUOTA_PER_UNIT
  if (!Number.isFinite(value)) return 0
  return value / unit
}

export function extractRefreshCookie(headers, previousSid = "") {
  const rawList = typeof headers?.getSetCookie === "function"
    ? headers.getSetCookie()
    : headers?.get?.("set-cookie") ? [headers.get("set-cookie")] : []
  const values = []
  for (const line of rawList) {
    const first = String(line ?? "").split(";", 1)[0].trim()
    const eq = first.indexOf("=")
    if (eq > 0 && first.slice(0, eq).trim() === "new_api_refresh") {
      values.push(first.slice(eq + 1).trim())
    }
  }
  if (!values.length) return null
  const refresh = values.at(-1)
  if (!refresh || /[\r\n,;"\\]/.test(refresh)) return null
  const sid = refresh.includes(".") ? refresh.split(".", 1)[0] : ""
  if (previousSid && sid && sid !== previousSid) return null
  return {
    sid,
    cookieJar: `new_api_refresh=${refresh}; new_api_has_session=1`,
  }
}

export function parseCookieInput(raw) {
  const text = String(raw ?? "").trim()
  if (!text) return null
  if (text.startsWith("{")) {
    let obj
    try { obj = JSON.parse(text) } catch { throw new Error("会话 JSON 格式无效") }
    const token = String(obj.access_token ?? obj.accessToken ?? "").trim()
    const uid = String(obj.user?.id ?? obj.user_id ?? obj.userId ?? "").trim()
    const cookie = String(obj.cookie ?? obj.cookieJar ?? obj.refresh_cookie ?? "").trim()
    const sid = String(obj.session?.sid ?? obj.sid ?? "").trim()
    return {
      accessToken: token,
      userId: uid,
      cookieJar: cookie ? normalizeCookieJar(cookie) : "",
      sid,
      accessExpiresAt: Number(obj.access_expires_at ?? obj.accessExpiresAt ?? 0) * (Number(obj.access_expires_at) > 1e11 ? 1 : 1000),
      hardExpiresAt: Number(obj.session?.expires_at ?? obj.hardExpiresAt ?? 0) * (Number(obj.session?.expires_at) > 1e11 ? 1 : 1000),
    }
  }
  if (text.includes("new_api_refresh=")) {
    const jar = normalizeCookieJar(text)
    const val = jar.split(";", 1)[0].split("=")[1] ?? ""
    return { accessToken: "", userId: "", cookieJar: jar, sid: val.includes(".") ? val.split(".", 1)[0] : "" }
  }
  return null
}

export function normalizeCookieJar(raw) {
  const text = String(raw ?? "").trim()
  let refresh = ""
  for (const part of text.split(";")) {
    const [k, ...rest] = part.trim().split("=")
    if (k === "new_api_refresh" && rest.length) refresh = rest.join("=").trim()
  }
  if (!refresh || /[\r\n,;"\\]/.test(refresh)) throw new Error("Refresh Cookie 缺少有效的 new_api_refresh")
  return `new_api_refresh=${refresh}; new_api_has_session=1`
}

async function encryptPasswordRsa(password, publicKeyPem, kid) {
  const b64 = publicKeyPem
    .replace("-----BEGIN PUBLIC KEY-----", "")
    .replace("-----END PUBLIC KEY-----", "")
    .replace(/\s+/g, "")
  const der = Buffer.from(b64, "base64")
  const rsaKey = await globalThis.crypto.subtle.importKey(
    "spki",
    der,
    { name: "RSA-OAEP", hash: "SHA-256" },
    false,
    ["encrypt"],
  )
  const encoded = new TextEncoder().encode(password)
  const modulusBytes = Math.floor((rsaKey.algorithm.modulusLength || 2048) / 8)
  if (encoded.byteLength > modulusBytes - 66) {
    const aesRaw = globalThis.crypto.getRandomValues(new Uint8Array(32))
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12))
    const aesKey = await globalThis.crypto.subtle.importKey("raw", aesRaw, "AES-GCM", false, ["encrypt"])
    const [encKey, encBody] = await Promise.all([
      globalThis.crypto.subtle.encrypt({ name: "RSA-OAEP", label: new TextEncoder().encode("password-v2") }, rsaKey, aesRaw),
      globalThis.crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(`password-v2:${kid}`) },
        aesKey,
        encoded,
      ),
    ])
    return ["v2", Buffer.from(encKey).toString("base64"), Buffer.from(iv).toString("base64"), Buffer.from(encBody).toString("base64")].join(".")
  }
  const encrypted = await globalThis.crypto.subtle.encrypt({ name: "RSA-OAEP" }, rsaKey, encoded)
  return Buffer.from(encrypted).toString("base64")
}

export function siteClient(siteOrigin, apiBase, userAgent = DEFAULT_UA) {
  const origin = siteOrigin.replace(/\/+$/, "")
  const v1 = apiBase.replace(/\/+$/, "")

  async function rawJson(
    url,
    { token, userId, cookieJar, extraHeaders, method = "GET", body, signal, timeoutMs = 20_000, retries = 1 } = {},
  ) {
    const headers = {
      accept: "application/json",
      "cache-control": "no-cache, no-store",
      "user-agent": userAgent,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(userId ? { "new-api-user": String(userId) } : {}),
      ...(cookieJar ? { cookie: cookieJar, origin, referer: `${origin}/` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(extraHeaders ?? {}),
    }
    const serialized = body === undefined ? undefined : JSON.stringify(body)
    const idempotent =
      method.toUpperCase() === "GET" ||
      Boolean(body && typeof body === "object" && body.request_id) ||
      /\/(?:claim|checkin|key)$/.test(url)
    const maxAttempts = idempotent ? Math.max(1, Number(retries) + 1) : 1

    let lastErr
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const response = await fetch(url, {
          method,
          headers,
          body: serialized,
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
          redirect: "manual",
        })
        if (attempt < maxAttempts && [502, 503, 504, 522, 524].includes(response.status)) {
          await new Promise(r => setTimeout(r, 600 * attempt))
          continue
        }
        let data
        try {
          data = await response.json()
        } catch {
          throw new SiteError(`模型token小店返回非 JSON 响应（HTTP ${response.status}）`, response.status)
        }
        return { response, data }
      } catch (err) {
        lastErr = err
        if (signal?.aborted || attempt >= maxAttempts || err instanceof SiteError) throw err
        await new Promise(r => setTimeout(r, 600 * attempt))
      }
    }
    throw lastErr
  }

  async function panel(path, options = {}) {
    const { response, data } = await rawJson(`${origin}${path}`, options)
    if (!response.ok || data?.success === false) {
      throw new SiteError(
        data?.message || data?.error?.message || `请求失败（HTTP ${response.status}）`,
        response.status,
        data?.code || data?.error?.code,
      )
    }
    return data?.data !== undefined ? data.data : data
  }

  return {
    origin,
    v1,
    rawJson,
    panel,

    async status(signal) {
      return await panel("/api/status", { signal })
    },

    async pricing(signal) {
      const { response, data } = await rawJson(`${origin}/api/pricing`, { signal })
      if (!response.ok || data?.success === false || !Array.isArray(data?.data)) return []
      return data.data
    },

    async loginWithPassword({ username, password, totpCode = "" }, signal) {
      const pub = await panel("/api/status", { signal })
      if (pub?.turnstile_check && pub?.turnstile_site_key) {
        throw new Error("站点当前开启了登录验证码，请改用「浏览器登录」或「系统访问令牌」方式登录")
      }
      if (pub?.password_login_enabled === false) {
        throw new Error("站点当前已关闭密码登录，请使用系统访问令牌或浏览器登录")
      }
      let passwordPayload = { password }
      if (pub?.password_login_encryption_enabled) {
        const encKey = await panel("/api/user/login/encryption-key", { signal })
        if (!encKey?.kid || !encKey?.public_key) throw new Error("无法读取登录加密公钥")
        passwordPayload = {
          password_encrypted: await encryptPasswordRsa(password, encKey.public_key, encKey.kid),
          encryption_key_id: encKey.kid,
        }
      }
      let { response, data } = await rawJson(`${origin}/api/user/login?turnstile=`, {
        method: "POST",
        body: { username, ...passwordPayload },
        extraHeaders: { origin, referer: `${origin}/sign-in` },
        signal,
      })
      if (!response.ok || data?.success === false) {
        throw new SiteError(data?.message || "账号或密码错误", response.status, data?.code)
      }
      let bundle = data?.data
      if (bundle?.flow_token && !bundle?.access_token) {
        const code = String(totpCode ?? "").trim()
        if (!code) throw new Error("该账号开启了两步验证，请填写 6 位两步验证码（TOTP）或使用浏览器登录")
        const verified = await rawJson(`${origin}/api/user/login/verify`, {
          method: "POST",
          body: { flow_token: bundle.flow_token, method: "2fa", code },
          extraHeaders: { origin, referer: `${origin}/otp` },
          signal,
        })
        if (!verified.response.ok || verified.data?.success === false) {
          throw new SiteError(verified.data?.message || "两步验证码错误", verified.response.status, verified.data?.code)
        }
        response = verified.response
        bundle = verified.data?.data
      }
      if (!bundle?.access_token || !bundle?.user?.id) {
        throw new Error("登录返回缺少会话访问令牌或用户 ID")
      }
      const rotated = extractRefreshCookie(response.headers)
      return {
        accessToken: String(bundle.access_token),
        accessExpiresAt: Number(bundle.access_expires_at || 0) * 1000,
        userId: String(bundle.user.id),
        username: String(bundle.user.username || bundle.user.display_name || username),
        sid: String(bundle.session?.sid || rotated?.sid || ""),
        hardExpiresAt: Number(bundle.session?.expires_at || 0) * 1000,
        cookieJar: rotated?.cookieJar ?? "",
        user: bundle.user,
      }
    },

    async refreshSession({ cookieJar, sid = "" }, signal) {
      const normalized = normalizeCookieJar(cookieJar)
      const { response, data } = await rawJson(`${origin}/api/user/auth/refresh`, {
        method: "POST",
        cookieJar: normalized,
        extraHeaders: sid ? { "X-Auth-Session": sid } : undefined,
        signal,
      })
      if (!response.ok || data?.success !== true || !data?.data?.access_token) {
        throw new SiteError(
          data?.message || `会话续期失败（HTTP ${response.status}）`,
          response.status,
          data?.code,
        )
      }
      const bundle = data.data
      const rotated = extractRefreshCookie(response.headers, sid)
      return {
        accessToken: String(bundle.access_token),
        accessExpiresAt: Number(bundle.access_expires_at || 0) * 1000,
        userId: String(bundle.user?.id ?? ""),
        username: String(bundle.user?.username || bundle.user?.display_name || ""),
        sid: String(bundle.session?.sid || rotated?.sid || sid),
        hardExpiresAt: Number(bundle.session?.expires_at || 0) * 1000,
        cookieJar: rotated?.cookieJar ?? normalized,
      }
    },

    async self(token, userId, signal) {
      const data = await panel("/api/user/self", { token, userId, signal })
      if (!Number.isSafeInteger(data?.id) || data.id <= 0) throw new Error("未返回有效的用户 ID")
      if (userId && String(data.id) !== String(userId)) throw new Error("返回的用户 ID 与配置不一致")
      return data
    },

    async groups(token, userId, signal) {
      const data = await panel("/api/user/self/groups", { token, userId, signal })
      if (!data || typeof data !== "object") return {}
      return data
    },

    async listTokens(token, userId, signal) {
      const collected = []
      for (let p = 1; p <= 10; p++) {
        const page = await panel(`/api/token/?p=${p}&size=100`, { token, userId, signal })
        const items = Array.isArray(page?.items) ? page.items : Array.isArray(page) ? page : []
        collected.push(...items)
        const total = Number(page?.total ?? items.length)
        if (!items.length || collected.length >= total) break
      }
      return collected
    },

    async fetchTokenKey(token, userId, id, signal) {
      const data = await panel(`/api/token/${id}/key`, { token, userId, method: "POST", body: {}, signal })
      if (typeof data?.key !== "string" || !data.key.trim()) throw new Error(`无法读取令牌 #${id} 的完整密钥`)
      return ensureSkPrefix(data.key)
    },

    async createToken(token, userId, { name, group = "" }, signal) {
      await panel("/api/token/", {
        token,
        userId,
        method: "POST",
        body: {
          name,
          remain_quota: 0,
          expired_time: -1,
          unlimited_quota: true,
          model_limits_enabled: false,
          model_limits: "",
          allow_ips: "",
          group,
          auto_groups: [],
          cross_group_retry: group === "auto",
        },
        signal,
      })
    },

    async models(apiKey, signal) {
      const key = ensureSkPrefix(apiKey)
      const { response, data } = await rawJson(`${v1}/models`, { token: key, signal })
      if (!response.ok || !Array.isArray(data?.data)) {
        throw new SiteError(data?.error?.message || `模型列表读取失败（HTTP ${response.status}）`, response.status, data?.error?.code)
      }
      return data.data.filter(m => typeof m?.id === "string" && m.id.trim())
    },

    async checkinStatus(token, userId, month, signal) {
      return await panel(`/api/user/checkin?month=${encodeURIComponent(month)}`, { token, userId, signal })
    },

    async checkinClaim(token, userId, signal) {
      return await rawJson(`${origin}/api/user/checkin`, { token, userId, method: "POST", body: {}, signal })
    },

    async workOverview(token, userId, signal) {
      return await panel("/api/work/overview", { token, userId, signal })
    },

    async workJobs(token, userId, signal) {
      const data = await panel("/api/work/jobs", { token, userId, signal })
      return Array.isArray(data?.items) ? data.items : []
    },

    async workTasks(token, userId, signal) {
      const data = await panel("/api/work/tasks", { token, userId, signal })
      return Array.isArray(data?.items) ? data.items : []
    },

    async workCourses(token, userId, signal) {
      const data = await panel("/api/work/courses", { token, userId, signal })
      return Array.isArray(data?.items) ? data.items : []
    },

    async workTrain(token, userId, courseId, signal) {
      return await panel("/api/work/train", {
        token,
        userId,
        method: "POST",
        body: { course_id: courseId, request_id: requestId("work-train") },
        signal,
      })
    },

    async workApply(token, userId, jobId, signal) {
      return await panel(`/api/work/jobs/${jobId}/apply`, { token, userId, method: "POST", body: {}, signal })
    },

    async workStart(token, userId, jobId, shiftType, signal) {
      return await panel(`/api/work/jobs/${jobId}/start`, {
        token,
        userId,
        method: "POST",
        body: { shift_type: shiftType, request_id: requestId("work-start") },
        signal,
      })
    },

    async workClaimShift(token, userId, shiftId, signal) {
      return await panel(`/api/work/shifts/${shiftId}/claim`, { token, userId, method: "POST", body: {}, signal })
    },

    async workClaimTask(token, userId, taskId, signal) {
      return await panel(`/api/work/tasks/${taskId}/claim`, { token, userId, method: "POST", body: {}, signal })
    },

    async bankOverview(token, userId, signal) {
      return await panel("/api/bank/overview", { token, userId, signal })
    },

    async bankWithdraw(token, userId, amountQuota, signal) {
      return await panel("/api/bank/accounts/withdraw", {
        token,
        userId,
        method: "POST",
        body: { amount: Math.floor(amountQuota), request_id: requestId("withdraw") },
        signal,
      })
    },
  }
}
