// 使用独立的临时浏览器会话登录模型Token小店（zdncp.com），通过 CDP 注入/捕获同源登录凭据并在结束后只清理本次 profile。
import { execFile, spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync } from "node:fs"
import { rm } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)
const CHILD_PROXY_PROBE =
  "process.stdout.write(JSON.stringify({https:process.env.HTTPS_PROXY||process.env.https_proxy||'',http:process.env.HTTP_PROXY||process.env.http_proxy||'',all:process.env.ALL_PROXY||process.env.all_proxy||'',no:process.env.NO_PROXY||process.env.no_proxy||''}))"

const CAPTURE_HOOK = `(() => {
  if (window.__magpieModeltokenHooked) return true;
  window.__magpieModeltokenHooked = true;
  const saveBundle = payload => {
    try {
      const data = payload && payload.success === true && payload.data && typeof payload.data === "object" ? payload.data : null;
      if (data && typeof data.access_token === "string" && data.access_token && data.user && data.user.id) {
        window.__magpieModeltokenBundle = {
          access_token: data.access_token,
          access_expires_at: Number(data.access_expires_at || 0),
          user_id: String(data.user.id),
          username: String(data.user.username || data.user.display_name || ""),
          sid: String(data.session?.sid || ""),
          hard_expires_at: Number(data.session?.expires_at || 0),
        };
      }
    } catch {}
  };
  const origFetch = window.fetch?.bind(window);
  if (origFetch) {
    window.fetch = async (...args) => {
      const res = await origFetch(...args);
      try {
        const u = String(args[0] instanceof Request ? args[0].url : args[0] || "");
        if (/\\/api\\/user\\/(?:login|auth\\/refresh)/.test(u)) {
          res.clone().json().then(saveBundle).catch(() => {});
        }
      } catch {}
      return res;
    };
  }
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function(method, url, ...rest) {
    this.__magpieUrl = String(url || "");
    return origOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function(...args) {
    if (/\\/api\\/user\\/(?:login|auth\\/refresh)/.test(this.__magpieUrl || "")) {
      this.addEventListener("load", () => {
        try { saveBundle(JSON.parse(this.responseText)); } catch {}
      });
    }
    return origSend.apply(this, args);
  };
  return true;
})()`

const POLL_SESSION_EXPR = `(async () => {
  if (window.__magpieModeltokenBundle?.access_token) return window.__magpieModeltokenBundle;
  if (location.pathname === "/sign-in" || location.pathname === "/login" || location.pathname === "/otp") return null;
  if (window.__magpieRefreshCheckedAt && Date.now() - window.__magpieRefreshCheckedAt < 2500) return null;
  window.__magpieRefreshCheckedAt = Date.now();
  try {
    const r = await fetch("/api/user/auth/refresh", { method: "POST", credentials: "include", headers: { accept: "application/json" } });
    if (!r.ok) return null;
    const j = await r.json();
    const d = j?.success === true ? j.data : null;
    if (d?.access_token && d?.user?.id) {
      window.__magpieModeltokenBundle = {
        access_token: d.access_token,
        access_expires_at: Number(d.access_expires_at || 0),
        user_id: String(d.user.id),
        username: String(d.user.username || d.user.display_name || ""),
        sid: String(d.session?.sid || ""),
        hard_expires_at: Number(d.session?.expires_at || 0),
      };
      return window.__magpieModeltokenBundle;
    }
  } catch {}
  return null;
})()`

const browsers = new Set()
process.once("exit", () => {
  for (const browser of browsers) browser.kill("SIGKILL")
})

export function profileRoot(env = process.env, platform = process.platform) {
  if (env.MODELTOKEN_PROFILE) return env.MODELTOKEN_PROFILE
  if (platform === "win32") return join(env.LOCALAPPDATA || env.APPDATA || tmpdir(), "magpie", "modeltoken-browser")
  return join(env.XDG_CONFIG_HOME || join(env.HOME || tmpdir(), ".config"), "magpie", "modeltoken-browser")
}

export function findBrowser(env = process.env, platform = process.platform) {
  if (env.MODELTOKEN_BROWSER && existsSync(env.MODELTOKEN_BROWSER)) return env.MODELTOKEN_BROWSER
  const home = env.HOME || ""
  const candidates = platform === "win32"
    ? [
        join(env.PROGRAMFILES || "", "Google/Chrome/Application/chrome.exe"),
        join(env["PROGRAMFILES(X86)"] || "", "Google/Chrome/Application/chrome.exe"),
        join(env.LOCALAPPDATA || "", "Google/Chrome/Application/chrome.exe"),
        join(env.PROGRAMFILES || "", "Microsoft/Edge/Application/msedge.exe"),
        join(env["PROGRAMFILES(X86)"] || "", "Microsoft/Edge/Application/msedge.exe"),
      ]
    : platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          join(home, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        ]
      : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"]
  return candidates.find(path => path && existsSync(path)) ?? ""
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port
      server.close(() => resolvePort(port))
    })
  })
}

async function pageTarget(port, origin) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) })
    if (!response.ok) return undefined
    return (await response.json()).find(target => target.type === "page" && target.webSocketDebuggerUrl && new URL(target.url).origin === origin)
  } catch {
    return undefined
  }
}

function cdpSession(webSocketUrl) {
  return new Promise((resolveSession, reject) => {
    const socket = new WebSocket(webSocketUrl)
    let nextId = 1
    const pending = new Map()
    const timer = setTimeout(() => {
      socket.close()
      reject(new Error("模型Token小店浏览器连接超时"))
    }, 4000)

    const failAll = err => {
      for (const { rejectCall, callTimer } of pending.values()) {
        clearTimeout(callTimer)
        rejectCall(err)
      }
      pending.clear()
    }

    socket.onopen = () => {
      clearTimeout(timer)
      resolveSession({
        call(method, params = {}, timeout = 4000) {
          const id = nextId++
          return new Promise((resolveCall, rejectCall) => {
            const callTimer = setTimeout(() => {
              pending.delete(id)
              rejectCall(new Error(`CDP ${method} 超时`))
            }, timeout)
            pending.set(id, { resolveCall, rejectCall, callTimer })
            socket.send(JSON.stringify({ id, method, params }))
          })
        },
        close() {
          failAll(new Error("CDP 连接已关闭"))
          try { socket.close() } catch {}
        },
      })
    }
    socket.onerror = () => {
      clearTimeout(timer)
      failAll(new Error("CDP WebSocket 错误"))
      reject(new Error("无法连接浏览器调试端口"))
    }
    socket.onclose = () => {
      failAll(new Error("CDP 连接已断开"))
    }
    socket.onmessage = event => {
      let msg
      try { msg = JSON.parse(String(event.data)) } catch { return }
      if (!msg.id || !pending.has(msg.id)) return
      const { resolveCall, rejectCall, callTimer } = pending.get(msg.id)
      pending.delete(msg.id)
      clearTimeout(callTimer)
      if (msg.error) rejectCall(new Error(msg.error.message || "CDP 调用失败"))
      else resolveCall(msg.result)
    }
  })
}

function readEnvVar(env, name) {
  if (!env) return ""
  const direct = env[name] ?? env[name.toLowerCase()]
  if (typeof direct === "string" && direct.trim()) return direct.trim()
  const matched = Object.keys(env).find(key => key.toUpperCase() === name)
  const value = matched ? env[matched] : ""
  return typeof value === "string" ? value.trim() : ""
}

function isLoopbackHost(hostname) {
  const host = String(hostname ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "")
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host)
}

export function isMagpieHost(env = process.env, globals = globalThis) {
  return Boolean(
    globals?.[Symbol.for("magpie.spawnedBy")] ||
      globals?.[Symbol.for("magpie.opens")] ||
      Object.keys(env ?? {}).some(key => key.toUpperCase().startsWith("MAGPIE_")),
  )
}

export async function probeChildProxyEnv(signal) {
  const { stdout } = await execFileAsync(process.execPath, ["-e", CHILD_PROXY_PROBE], {
    windowsHide: true,
    timeout: 3000,
    maxBuffer: 16384,
    signal,
  })
  const parsed = JSON.parse(String(stdout ?? "{}").trim() || "{}")
  return {
    https: typeof parsed.https === "string" ? parsed.https.trim() : "",
    http: typeof parsed.http === "string" ? parsed.http.trim() : "",
    all: typeof parsed.all === "string" ? parsed.all.trim() : "",
    no: typeof parsed.no === "string" ? parsed.no.trim() : "",
  }
}

export function parseChromiumProxy(rawProxy) {
  const text = String(rawProxy ?? "").trim()
  if (!text) return null
  let parsed
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`)
  } catch {
    return null
  }
  const rawProtocol = parsed.protocol.toLowerCase()
  const protocol = rawProtocol === "socks5h:" ? "socks5:" : rawProtocol === "socks4a:" ? "socks4:" : rawProtocol
  if (!["http:", "https:", "socks5:", "socks4:"].includes(protocol) || !parsed.host) return null
  return {
    server: `${protocol}//${parsed.host}`,
    username: parsed.username ? decodeURIComponent(parsed.username) : "",
    password: parsed.password ? decodeURIComponent(parsed.password) : "",
  }
}

export async function resolveBrowserProxy(
  url,
  { env = process.env, globals = globalThis, probe = probeChildProxyEnv, signal } = {},
) {
  let target
  try { target = new URL(url) } catch { target = null }
  const magpieHost = isMagpieHost(env, globals)
  if (target && isLoopbackHost(target.hostname)) {
    return magpieHost ? { mode: "direct", args: ["--no-proxy-server"] } : { mode: "system", args: [] }
  }

  let values = {
    https: readEnvVar(env, "HTTPS_PROXY"),
    http: readEnvVar(env, "HTTP_PROXY"),
    all: readEnvVar(env, "ALL_PROXY"),
    no: readEnvVar(env, "NO_PROXY"),
  }
  if (magpieHost && !values.https && !values.http && !values.all) {
    try {
      values = await probe(signal)
    } catch (error) {
      if (error?.name === "AbortError" || signal?.aborted) throw error
    }
  }

  const bypassRules = String(values.no ?? "")
    .split(",")
    .map(item => item.trim())
    .filter(Boolean)
    .map(item => (item === "::1" ? "[::1]" : item))
  if (bypassRules.includes("*")) return { mode: "direct", args: ["--no-proxy-server"] }

  const rawProxy = target?.protocol === "http:"
    ? values.http || values.all || values.https
    : values.https || values.all || values.http
  if (!rawProxy) {
    return magpieHost ? { mode: "direct", args: ["--no-proxy-server"] } : { mode: "system", args: [] }
  }

  const parsed = parseChromiumProxy(rawProxy)
  if (!parsed) {
    return magpieHost ? { mode: "direct", args: ["--no-proxy-server"] } : { mode: "system", args: [] }
  }
  const bypass = bypassRules.join(";")
  return {
    mode: "proxy",
    server: parsed.server,
    username: parsed.username,
    password: parsed.password,
    bypass,
    args: [`--proxy-server=${parsed.server}`, ...(bypass ? [`--proxy-bypass-list=${bypass}`] : [])],
  }
}

export function browserArgs(directory, port, url, { headless = false, proxyArgs = [] } = {}) {
  return [
    `--user-data-dir=${directory}`,
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-background-mode",
    ...(headless ? ["--headless=new", "--disable-gpu"] : []),
    ...proxyArgs,
    "--new-window",
    url,
  ]
}

export async function openBrowserSession(
  url,
  {
    signal,
    root = profileRoot(),
    timeoutMs = 5 * 60 * 1000,
    headless = false,
    env = process.env,
    globals = globalThis,
    probe = probeChildProxyEnv,
  } = {},
) {
  signal?.throwIfAborted()
  const browserPath = findBrowser(env)
  if (!browserPath) throw new Error("未找到 Chrome 或 Edge。请设置 MODELTOKEN_BROWSER，或使用系统访问令牌 / 密码登录")

  const [port, resolvedProxy] = await Promise.all([
    freePort(),
    resolveBrowserProxy(url, { env, globals, probe, signal }),
  ])
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const absoluteRoot = resolve(root)
  const directory = mkdtempSync(join(absoluteRoot, "login-"))
  if (dirname(directory) !== absoluteRoot || !directory.startsWith(absoluteRoot + sep)) {
    throw new Error("临时浏览器目录不在设置的目录内")
  }

  const child = spawn(
    browserPath,
    browserArgs(directory, port, url, { headless, proxyArgs: resolvedProxy.args }),
    { stdio: "ignore", windowsHide: false },
  )
  browsers.add(child)
  let exited = false
  let spawnError
  child.once("error", error => { spawnError = error.message; exited = true })
  child.once("exit", () => { exited = true })

  let closing
  const close = () => {
    if (closing) return closing
    closing = (async () => {
      browsers.delete(child)
      signal?.removeEventListener("abort", abort)
      if (!exited && child.pid && process.platform === "win32") {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
      }
      if (!exited) child.kill("SIGTERM")
      await new Promise(resolveDone => {
        if (exited) return resolveDone()
        const timeout = setTimeout(resolveDone, 2000)
        child.once("exit", () => { clearTimeout(timeout); resolveDone() })
      })
      if (!exited) child.kill("SIGKILL")
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    })()
    return closing
  }
  const abort = () => { void close() }
  signal?.addEventListener("abort", abort, { once: true })
  if (signal?.aborted) abort()

  const hookedTargets = new Set()

  return {
    close,
    async session(callbackSignal = signal) {
      const origin = new URL(url).origin
      const expires = Date.now() + timeoutMs
      while (!exited && Date.now() < expires) {
        callbackSignal?.throwIfAborted()
        if (spawnError) throw new Error(`浏览器无法启动：${spawnError}`)
        let cdp
        try {
          const target = await pageTarget(port, origin)
          if (target) {
            cdp = await cdpSession(target.webSocketDebuggerUrl)
            if (!hookedTargets.has(target.id)) {
              await cdp.call("Page.enable").catch(() => {})
              await cdp.call("Page.addScriptToEvaluateOnNewDocument", { source: CAPTURE_HOOK }).catch(() => {})
              hookedTargets.add(target.id)
            }
            await cdp.call("Runtime.evaluate", { expression: CAPTURE_HOOK, returnByValue: true }).catch(() => {})
            const evalRes = await cdp.call("Runtime.evaluate", {
              expression: POLL_SESSION_EXPR,
              awaitPromise: true,
              returnByValue: true,
            })
            const bundle = evalRes?.result?.value
            if (bundle && typeof bundle.access_token === "string" && bundle.access_token && bundle.user_id) {
              const cookieRes = await cdp.call("Network.getCookies", { urls: [origin] }).catch(() => ({ cookies: [] }))
              const refreshCookie = (cookieRes?.cookies ?? []).find(c => c.name === "new_api_refresh")?.value ?? ""
              await cdp.call("Network.deleteCookies", { name: "new_api_refresh", url: origin }).catch(() => {})
              await cdp.call("Network.deleteCookies", { name: "new_api_has_session", url: origin }).catch(() => {})
              return {
                accessToken: bundle.access_token,
                accessExpiresAt: Number(bundle.access_expires_at || 0) * 1000,
                userId: String(bundle.user_id),
                username: bundle.username || "",
                sid: bundle.sid || (refreshCookie.includes(".") ? refreshCookie.split(".", 1)[0] : ""),
                hardExpiresAt: Number(bundle.hard_expires_at || 0) * 1000,
                cookieJar: refreshCookie ? `new_api_refresh=${refreshCookie}; new_api_has_session=1` : "",
              }
            }
          }
        } catch (error) {
          if (error?.name === "AbortError") throw error
        } finally {
          cdp?.close()
        }
        await new Promise(resolveDelay => setTimeout(resolveDelay, 800))
      }
      return null
    },
  }
}
