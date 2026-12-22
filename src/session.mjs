const LEAD_MS = 60_000

export function panelCredentialOf(auth) {
  if (!auth) return null
  const systemToken = typeof auth.systemToken === "string" ? auth.systemToken.trim() : ""
  const panelToken = typeof auth.panelToken === "string" ? auth.panelToken.trim() : ""
  const userId = String(auth.metadata?.userId ?? auth.userId ?? "").trim()
  if (systemToken) {
    return { kind: "system", token: systemToken, userId }
  }
  if (panelToken || auth.cookieJar || auth.webLogin?.password) {
    return {
      kind: "session",
      token: panelToken,
      userId,
      expiresAt: Number(auth.panelExpiresAt ?? auth.expires ?? 0),
      cookieJar: typeof auth.cookieJar === "string" ? auth.cookieJar : "",
      sid: typeof auth.sid === "string" ? auth.sid : "",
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
    return cachedAuth.get(k) ? { ...auth, ...cachedAuth.get(k) } : auth
  }

  async function persist(auth, patch) {
    const merged = { ...latest(auth), ...patch }
    cachedAuth.set(scopeKey(merged), merged)
    await client?.auth?.set?.({ path: { id: provider }, body: merged }).catch(() => {})
    return merged
  }

  async function renewSession(auth, signal, { allowPassword = true } = {}) {
    const current = latest(auth)
    const key = scopeKey(current)
    if (inflight.has(key)) return inflight.get(key)

    const task = (async () => {
      if (current.cookieJar) {
        try {
          const refreshed = await api.refreshSession(
            { cookieJar: current.cookieJar, sid: current.sid || "" },
            signal,
          )
          const expectedUid = String(current.metadata?.userId ?? current.userId ?? "")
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
          })
          return { token: updated.panelToken, userId: String(updated.metadata?.userId ?? refreshed.userId ?? ""), auth: updated }
        } catch (err) {
          if (!allowPassword || !current.webLogin?.username || !current.webLogin?.password) throw err
        }
      }

      if (allowPassword && current.webLogin?.username && current.webLogin?.password) {
        const loggedIn = await api.loginWithPassword(
          { username: current.webLogin.username, password: current.webLogin.password },
          signal,
        )
        const expectedUid = String(current.metadata?.userId ?? current.userId ?? "")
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
    if (current?.systemToken) return undefined
    if (!current?.cookieJar && !current?.webLogin?.password) return undefined
    const renewed = await renewSession(current, AbortSignal.timeout(15_000), { allowPassword: Boolean(current?.webLogin?.password) })
    return renewed.auth
  }

  return { latest, persist, withPanel, refreshHook }
}
