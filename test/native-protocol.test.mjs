import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import test from "node:test"
import * as entryModule from "../src/index.mjs"
import { ModeltokenPlugin } from "../src/index.mjs"
import { enrichModel, inferModelProtocol, protocolBaseUrl, wireModelId } from "../src/models.mjs"

test("入口只导出插件工厂、default 与 _internal 对象，不暴露新的顶层辅助函数", () => {
  const fnExports = Object.entries(entryModule).filter(([, v]) => typeof v === "function").map(([k]) => k).sort()
  assert.deepEqual(fnExports, ["ModeltokenPlugin", "default"])
  assert.ok(entryModule._internal && typeof entryModule._internal === "object")
})

test("modeltoken 协议映射：尊重上游 supported_endpoint_types，未限制时按家族原生路由", () => {
  // Live zdncp.com models all declare ["openai"] -> Chat Completions.
  assert.equal(inferModelProtocol("deepseek-v4.1-flash", ["openai"]), "@ai-sdk/openai-compatible")
  assert.equal(inferModelProtocol("grok-4.6", ["openai"]), "@ai-sdk/openai-compatible")
  assert.equal(inferModelProtocol("hy4flash", ["openai"]), "@ai-sdk/openai-compatible")
  assert.equal(inferModelProtocol("claude-sonnet-4-6", ["anthropic"]), "@ai-sdk/anthropic")
  assert.equal(inferModelProtocol("gemini-3-flash", ["gemini"]), "@ai-sdk/google")

  // Unrestricted models fall back to family-native protocols.
  assert.equal(inferModelProtocol("claude-sonnet-4-6", []), "@ai-sdk/anthropic")
  assert.equal(inferModelProtocol("anthropic/claude-opus-4-6", []), "@ai-sdk/anthropic")
  assert.equal(inferModelProtocol("gemini-3.5-pro", []), "@ai-sdk/google")
  assert.equal(inferModelProtocol("models/gemini-2.5-flash", []), "@ai-sdk/google")
  assert.equal(inferModelProtocol("gpt-5.5", []), "@ai-sdk/openai")
  assert.equal(inferModelProtocol("deepseek-v4.1-flash", []), "@ai-sdk/openai-compatible")

  assert.equal(protocolBaseUrl("@ai-sdk/anthropic", "https://www.zdncp.com/v1"), "https://www.zdncp.com/v1")
  assert.equal(protocolBaseUrl("@ai-sdk/google", "https://www.zdncp.com/v1"), "https://www.zdncp.com/v1beta")
  assert.equal(protocolBaseUrl("@ai-sdk/openai-compatible", "https://www.zdncp.com/v1"), "https://www.zdncp.com/v1")

  assert.equal(wireModelId("@ai-sdk/google", "models/gemini-3-flash"), "gemini-3-flash")
  assert.equal(wireModelId("@ai-sdk/google", "google/gemini-3-flash"), "gemini-3-flash")
  assert.equal(wireModelId("@ai-sdk/anthropic", "anthropic/claude-sonnet-4-6"), "claude-sonnet-4-6")

  const e = enrichModel({ id: "claude-sonnet-4-6" }, { supported_endpoint_types: ["anthropic"] }, new Map(), "https://www.zdncp.com/v1")
  assert.equal(e.api.npm, "@ai-sdk/anthropic")
  assert.equal(e.api.url, "https://www.zdncp.com/v1")
  assert.equal(e.provider.npm, e.api.npm)
  assert.equal(e.provider.api, e.api.url)

  const img = enrichModel({ id: "gpt-image-2" }, { supported_endpoint_types: ["openai"] })
  assert.equal(img, null)
})

test("config 钩子保持远端 lowercase options 键并写入模型级 api/provider 协议字段", async () => {
  const plugin = await ModeltokenPlugin({}, { skipModelsDev: true })
  assert.deepEqual(plugin.auth.options.map(o => o.key), [
    "auto_work", "auto_train_weekly_skill", "auto_withdraw_work_to_wallet", "create_keys_on_login",
  ])
  const cfg = {}
  await plugin.config(cfg)
  const models = cfg.provider.modeltoken.models
  for (const m of Object.values(models)) {
    assert.ok(m.api && m.provider)
    assert.equal(m.provider.npm, m.api.npm)
    assert.equal(m.provider.api, m.api.url)
  }
})

test("loader 在本地 mock 服务上走原生 URL 拼接并发送各协议鉴权头、支持 Gemini 路径分组 Key 路由", async t => {
  const hits = []
  const server = createServer((req, res) => {
    let body = ""
    req.on("data", chunk => { body += chunk })
    req.on("end", () => {
      hits.push({ url: req.url, method: req.method, headers: req.headers, body })
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = `http://127.0.0.1:${server.address().port}`

  const key = "sk-" + "fakemainkey".repeat(2)
  const groupKey = "sk-" + "fakegroupkey".repeat(2)
  const plugin = await ModeltokenPlugin({ directory: undefined }, { baseUrl: `${origin}/v1`, skipModelsDev: true })
  const auth = {
    key,
    metadata: {
      modelGroups: { "claude-sonnet-4-6": "claude组", "gemini-3-flash": "gemini组", "deepseek-v4.1-flash": "default" },
      groupKeys: { "claude组": groupKey, "gemini组": groupKey, default: key },
    },
  }
  const loader = await plugin.auth.loader(async () => auth)
  assert.equal(loader.baseURL, undefined, "loader 不应设置 baseURL 以让每个模型 api.url 生效")

  // Simulate Magpie pluginFetch: base = model.api.url, strip leading /v1 when rest starts with /v1/
  const composeMagpie = (base, rest) => base + (rest.startsWith("/v1/") ? rest.slice(3) : rest)
  const claudeBase = protocolBaseUrl("@ai-sdk/anthropic", `${origin}/v1`)
  await loader.fetch(composeMagpie(claudeBase, "/v1/messages"), {
    method: "POST", body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(hits[0].url, "/v1/messages")
  assert.equal(hits[0].headers["x-api-key"], groupKey)
  assert.equal(hits[0].headers.authorization, `Bearer ${groupKey}`)
  assert.equal(hits[0].headers["anthropic-version"], "2023-06-01")

  // Simulate Agent2API gemini URL formula: origin (from model.api.url /v1beta) + "models/<id>:streamGenerateContent?alt=sse"
  const gemBase = protocolBaseUrl("@ai-sdk/google", `${origin}/v1`)
  await loader.fetch(`${gemBase}/models/gemini-3-flash:streamGenerateContent?alt=sse`, {
    method: "POST", body: JSON.stringify({ contents: [] }),
  })
  assert.equal(hits[1].url, "/v1beta/models/gemini-3-flash:streamGenerateContent?alt=sse")
  assert.equal(hits[1].headers["x-goog-api-key"], groupKey)
  assert.equal(hits[1].headers.accept, "text/event-stream")

  // Chat completions
  await loader.fetch(composeMagpie(protocolBaseUrl("@ai-sdk/openai-compatible", `${origin}/v1`), "/v1/chat/completions"), {
    method: "POST", body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [] }),
  })
  assert.equal(hits[2].url, "/v1/chat/completions")
  assert.equal(hits[2].headers.authorization, `Bearer ${key}`)

  // Fallback path rewrite /v1/models -> /v1beta/models and /messages -> /v1/messages
  await loader.fetch(`${origin}/v1/models/gemini-3-flash:streamGenerateContent?alt=sse`, {
    body: JSON.stringify({ contents: [] }),
  })
  assert.equal(hits[3].url, "/v1beta/models/gemini-3-flash:streamGenerateContent?alt=sse")
  assert.equal(hits[3].method, "POST")

  await loader.fetch(`${origin}/messages`, { body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [] }) })
  assert.equal(hits[4].url, "/v1/messages")
})
