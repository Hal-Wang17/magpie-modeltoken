const LEAD_MS = 60_000

export function panelCredentialOf(auth) {
  if (!auth) return null
  const meta = auth.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
  const systemToken = typeof (auth.systemToken ?? meta.systemToken) === "string"
    ? String(auth.systemToken ?? meta.systemToken).trim()
    : ""
  const panelToken = typeof (auth.panelToken ?? meta.panelToken) === "string"
    ? String(auth.panelToken ?? meta.panelToken).trim()
    : ""
  const cookieJar = typeof (auth.cookieJar ?? meta.cookieJar) === "string"
    ? String(auth.cookieJar ?? meta.cookieJar)
    : ""
  const sid = typeof (auth.sid ?? meta.sid) === "string"
    ? String(auth.sid ?? meta.sid)
    : ""
  const webLogin = auth.webLogin ?? meta.webLogin
  const userId = String(meta.userId ?? auth.userId ?? "").trim()
  if (systemToken) {
    return { kind: "system", token: systemToken, userId }
  }
  if (panelToken || cookieJar || webLogin?.password) {
    return {
      kind: "session",
      token: panelToken,
      userId,
      expiresAt: Number(auth.panelExpiresAt ?? meta.panelExpiresAt ?? auth.expires ?? 0),
      cookieJar,
      sid,
    }
  }
  return null
}

export function createPanelSessions({ provider, client, api }) {
  const inflight = new Map()
  const cachedAuth = new Map()

  const scopeKey = auth => String(auth?.metadata?.userId ?? auth?.accountId ?? auth?.access ?? auth?.key ?? "default")

  const latest = auth => {
    const k = scopeKey(auth)
    const cached = cachedAuth.get(k)
    if (!cached) return auth
    const mergedMeta = (auth?.metadata || cached.metadata)
      ? { ...(cached.metadata ?? {}), ...(auth?.metadata ?? {}) }
      : undefined
    return {
      ...cached,
      ...auth,
      ...(mergedMeta ? { metadata: mergedMeta } : {}),
    }
  }

  function forget(keyOrAuth) {
    const k = typeof keyOrAuth === "string" ? keyOrAuth : scopeKey(keyOrAuth)
    cachedAuth.delete(k)
  }

  async function persist(auth, patch) {
    const base = latest(auth)
    const mergedMeta = (base?.metadata || patch?.metadata)
      ? { ...(base?.metadata ?? {}), ...(patch?.metadata ?? {}) }
      : undefined
    const merged = {
      ...base,
      ...patch,
      ...(mergedMeta ? { metadata: mergedMeta } : {}),
    }
    cachedAuth.set(scopeKey(merged), merged)
    await client?.auth?.set?.({ path: { id: provider }, body: merged }).catch(() => {})
    return merged
  }

  async function renewSession(auth, signal, { allowPassword = true } = {}) {
    const current = latest(auth)
    const key = scopeKey(current)
    if (inflight.has(key)) return inflight.get(key)

    const task = (async () => {
      const meta = current.metadata && typeof current.metadata === "object" ? current.metadata : {}
      const activeCookieJar = current.cookieJar || meta.cookieJar || ""
      const activeSid = current.sid || meta.sid || ""
      const activeWebLogin = current.webLogin || meta.webLogin

      if (activeCookieJar) {
        try {
          const refreshed = await api.refreshSession(
            { cookieJar: activeCookieJar, sid: activeSid },
            signal,
          )
          const expectedUid = String(meta.userId ?? current.userId ?? "")
          if (expectedUid && refreshed.userId && String(refreshed.userId) !== expectedUid) {
            throw new Error("刷新会话返回的用户 ID 与当前账号不一致")
          }
          const updated = await persist(current, {
            panelToken: refreshed.accessToken,
            panelExpiresAt: refreshed.accessExpiresAt,
            expires: refreshed.accessExpiresAt || current.expires,
            cookieJar: refreshed.cookieJar,
            sid: refreshed.sid,
            ...(refreshed.hardExpiresAt ? { hardExpiresAt: refreshed.hardExpiresAt } : {}),
            metadata: {
              ...meta,
              panelToken: refreshed.accessToken,
              panelExpiresAt: refreshed.accessExpiresAt,
              cookieJar: refreshed.cookieJar,
              sid: refreshed.sid,
              ...(refreshed.hardExpiresAt ? { hardExpiresAt: refreshed.hardExpiresAt } : {}),
            },
          })
          return { token: updated.panelToken, userId: String(updated.metadata?.userId ?? refreshed.userId ?? ""), auth: updated }
        } catch (err) {
          if (!allowPassword || !activeWebLogin?.username || !activeWebLogin?.password) throw err
        }
      }

      if (allowPassword && activeWebLogin?.username && activeWebLogin?.password) {
        const loggedIn = await api.loginWithPassword(
          { username: activeWebLogin.username, password: activeWebLogin.password },
          signal,
        )
        const expectedUid = String(meta.userId ?? current.userId ?? "")
        if (expectedUid && String(loggedIn.userId) !== expectedUid) {
          throw new Error("重新登录返回的用户 ID 与当前账号不一致")
        }
        const updated = await persist(current, {
          panelToken: loggedIn.accessToken,
          panelExpiresAt: loggedIn.accessExpiresAt,
          expires: loggedIn.accessExpiresAt || current.expires,
          cookieJar: loggedIn.cookieJar,
          sid: loggedIn.sid,
          ...(loggedIn.hardExpiresAt ? { hardExpiresAt: loggedIn.hardExpiresAt } : {}),
          metadata: {
            ...meta,
            panelToken: loggedIn.accessToken,
            panelExpiresAt: loggedIn.accessExpiresAt,
            cookieJar: loggedIn.cookieJar,
            sid: loggedIn.sid,
            ...(loggedIn.hardExpiresAt ? { hardExpiresAt: loggedIn.hardExpiresAt } : {}),
          },
        })
        return { token: updated.panelToken, userId: loggedIn.userId, auth: updated }
      }

      throw new Error("网页登录会话已过期，请重新登录或配置系统访问令牌")
    })()

    inflight.set(key, task)
    try {
      return await task
    } finally {
      if (inflight.get(key) === task) inflight.delete(key)
    }
  }

  async function withPanel(auth, action, signal, { allowPassword = true } = {}) {
    const current = latest(auth)
    const cred = panelCredentialOf(current)
    if (!cred) throw new Error("此账号仅配置了模型 API Key，未配置系统访问令牌或网页会话")

    if (cred.kind === "system") {
      let uid = cred.userId
      if (!uid) {
        const me = await api.self(cred.token, "", signal)
        uid = String(me.id)
      }
      return await action(cred.token, uid, current)
    }

    let token = cred.token
    let uid = cred.userId
    let activeAuth = current
    if (!token || (cred.expiresAt > 0 && cred.expiresAt <= Date.now() + LEAD_MS)) {
      const renewed = await renewSession(current, signal, { allowPassword })
      token = renewed.token
      uid = renewed.userId || uid
      activeAuth = renewed.auth
    }
    try {
      if (!uid) {
        const me = await api.self(token, "", signal)
        uid = String(me.id)
      }
      return await action(token, uid, activeAuth)
    } catch (error) {
      if (error?.status !== 401) throw error
      const renewed = await renewSession(activeAuth, signal, { allowPassword })
      return await action(renewed.token, renewed.userId || uid, renewed.auth)
    }
  }

  async function refreshHook(getAuth) {
    const current = latest(await getAuth())
    const cred = panelCredentialOf(current)
    if (!cred || cred.kind === "system") return undefined
    const meta = current?.metadata ?? {}
    const hasCookie = Boolean(current?.cookieJar || meta.cookieJar)
    const hasPassword = Boolean(current?.webLogin?.password || meta.webLogin?.password)
    if (!hasCookie && !hasPassword) return undefined
    const renewed = await renewSession(current, AbortSignal.timeout(15_000), { allowPassword: hasPassword })
    return renewed.auth
  }

  return { latest, forget, persist, withPanel, refreshHook }
}
