export const MODELS_DEV_BASE_URL = "https://models.opencode.ai"

const PROVIDER_PRIORITY = [
  "deepseek", "zhipuai", "moonshotai", "minimax", "alibaba",
  "tencent", "xai", "openai", "anthropic", "google", "mistral",
]

function providerRank(provider) {
  const rank = PROVIDER_PRIORITY.indexOf(provider)
  return rank === -1 ? PROVIDER_PRIORITY.length : rank
}

export function buildModelCatalog(models, providers) {
  const catalog = new Map()
  const ranks = new Map()
  if (!models || typeof models !== "object") return catalog
  for (const [key, entry] of Object.entries(models)) {
    if (!entry || typeof entry !== "object") continue
    const slash = key.indexOf("/")
    if (slash < 1) continue
    const provider = key.slice(0, slash)
    const id = key.slice(slash + 1)
    if (!id) continue
    const modelID = id.toLowerCase()
    const rank = providerRank(provider)
    const previousRank = ranks.get(modelID)
    if (previousRank !== undefined && previousRank <= rank) continue
    ranks.set(modelID, rank)
    const fields = { ...entry }
    delete fields.id
    const reasoningOptions = providers?.[provider]?.models?.[id]?.reasoning_options
    catalog.set(modelID, {
      ...fields,
      ...(Array.isArray(reasoningOptions) && reasoningOptions.length
        ? { reasoning_options: reasoningOptions }
        : {}),
    })
  }
  return catalog
}

function variantsFromReasoning(meta) {
  const options = Array.isArray(meta?.reasoning_options) ? meta.reasoning_options : []
  const effort = options.find(x => x?.type === "effort" && Array.isArray(x.values))?.values
  if (!effort?.length) return undefined
  const variants = {}
  for (const value of effort) {
    const level = typeof value === "string" ? value.trim() : ""
    if (level && level !== "default") variants[level] = { reasoningEffort: level }
  }
  return Object.keys(variants).length ? variants : undefined
}

// Pre-login fallback snapshot matching zdncp.com's public /api/pricing chat models.
export const PRICING_FALLBACK = [
  { model_name: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", supported_endpoint_types: ["openai"] },
  { model_name: "glm-5.3-flash", name: "GLM-5.3 Flash", supported_endpoint_types: ["openai"] },
  { model_name: "minimax-m4", name: "MiniMax-M4", supported_endpoint_types: ["openai"] },
  { model_name: "minimax-m3.1-flash", name: "MiniMax-M3.1 Flash", supported_endpoint_types: ["openai"] },
  { model_name: "grok-4.6", name: "Grok 4.6", supported_endpoint_types: ["openai"] },
  { model_name: "grok-4.5", name: "Grok 4.5", supported_endpoint_types: ["openai"] },
  { model_name: "hy4flash", name: "Hy4 Flash", supported_endpoint_types: ["openai"] },
  { model_name: "agnes-3.0-flash", name: "Agnes 3.0 Flash", supported_endpoint_types: ["openai"] },
]

export function isImageGenerationModel(id, pricing = {}) {
  const name = String(id ?? "").toLowerCase()
  if (!name) return false
  if (/(?:^|[-_])(?:image|imagine|flux|midjourney|mj|dall-e|sdxl)(?:[-_.]|$)/i.test(name)) return true
  const tags = String(pricing?.tags ?? "")
  if (/(?:生图|^图片$)/.test(tags) && !/文本|文字/.test(tags)) return true
  return false
}

const CANONICAL_ALIAS = id => {
  const lower = String(id ?? "").trim().toLowerCase()
  if (lower === "hy4flash") return "hy4-flash"
  if (lower.startsWith("破-")) return lower.slice(2)
  if (lower.endsWith("-sg")) return lower.slice(0, -3)
  return lower
}

const MODALITY_NAMES = ["text", "image", "audio", "video", "pdf"]

function modalityFlags(values) {
  if (!Array.isArray(values)) return undefined
  return Object.fromEntries(MODALITY_NAMES.map(name => [
    name,
    values.some(value => typeof value === "string" && (value === name || value.startsWith(`${name}/`))),
  ]))
}

function inferModalitiesFromTags(pricing) {
  const desc = `${pricing?.tags ?? ""} ${pricing?.description ?? ""}`
  if (!desc.trim()) return undefined
  const input = ["text"]
  if (/图像|图片|多模态|vision/i.test(desc)) input.push("image")
  if (/视频|video/i.test(desc)) input.push("video")
  if (/音频|语音|audio/i.test(desc)) input.push("audio")
  return { input, output: ["text"] }
}

export function inferModelProtocol(id, endpointTypes = [], model = {}, meta = {}) {
  const lower = String(id ?? "").trim().toLowerCase().replace(/^models\//, "")
  const bare = lower.split("/").at(-1)
  const declared = (Array.isArray(endpointTypes) ? endpointTypes : []).map(s => String(s).toLowerCase())
  const hasOpenAI = declared.includes("openai")
  const hasResponses = declared.includes("openai-response") || declared.includes("openai_responses") || declared.includes("responses")

  // Respect explicit upstream endpoint declarations when given.
  if (declared.length > 0) {
    if (declared.includes("anthropic") && !hasOpenAI) return "@ai-sdk/anthropic"
    if (declared.includes("gemini") && !hasOpenAI) return "@ai-sdk/google"
    if (hasOpenAI || declared.includes("openai-compatible") || declared.includes("openai_compatible")) {
      // New API `openai` endpoint type means Chat Completions unless `openai-response` is declared.
      return hasResponses && !declared.includes("anthropic") && /^gpt|^chatgpt|^o[134]|^codex/.test(bare)
        ? "@ai-sdk/openai"
        : "@ai-sdk/openai-compatible"
    }
  }

  // No explicit restriction: route each model family to its native protocol.
  if (bare.startsWith("claude") || lower.startsWith("anthropic/")) return "@ai-sdk/anthropic"
  if (bare.startsWith("gemini") || lower.startsWith("google/")) return "@ai-sdk/google"
  if (/^(?:gpt|chatgpt|codex)(?:[-_.0-9]|$)/.test(bare) || /^o[134](?:[-_.]|$)/.test(bare) || lower.startsWith("openai/")) {
    return "@ai-sdk/openai"
  }
  const declaredNpm = model?.provider?.npm ?? meta?.provider?.npm
  if (declaredNpm === "@ai-sdk/anthropic" || declaredNpm === "@ai-sdk/google" || declaredNpm === "@ai-sdk/openai") return declaredNpm
  // deepseek / glm / kimi / minimax / grok / agnes / hy4 etc. use OpenAI-compatible chat.
  return "@ai-sdk/openai-compatible"
}

export function protocolBaseUrl(npm, apiUrl = "https://www.zdncp.com/v1") {
  const raw = String(apiUrl ?? "https://www.zdncp.com/v1").replace(/\/+$/, "")
  const root = raw.replace(/\/v1(?:beta)?$/i, "")
  if (npm === "@ai-sdk/google" || npm === "@ai-sdk/google-vertex") return `${root}/v1beta`
  // Anthropic Messages, OpenAI Responses and Chat Completions all mount under /v1.
  return `${root}/v1`
}

export function wireModelId(npm, id) {
  const value = String(id ?? "").trim()
  if (npm === "@ai-sdk/google") return value.replace(/^(?:models|google)\//i, "")
  if (npm === "@ai-sdk/anthropic") return value.replace(/^anthropic\//i, "")
  return value
}

export function capabilityFlags(entry) {
  const modalities = entry?.modalities && typeof entry.modalities === "object" ? entry.modalities : {}
  const input = modalityFlags(modalities.input) ?? { text: true, image: false, audio: false, video: false, pdf: false }
  const output = modalityFlags(modalities.output) ?? { text: true, image: false, audio: false, video: false, pdf: false }
  const reasoning = typeof entry?.reasoning === "boolean" ? entry.reasoning : true
  const toolcall = typeof entry?.tool_call === "boolean" ? entry.tool_call : true
  const temperature = typeof entry?.temperature === "boolean" ? entry.temperature : true
  const attachment = typeof entry?.attachment === "boolean"
    ? entry.attachment
    : Object.entries(input).some(([kind, enabled]) => kind !== "text" && enabled)
  return { input, output, reasoning, toolcall, attachment, temperature }
}

export function enrichModel(model, pricing = {}, catalog = new Map(), apiUrl = "https://www.zdncp.com/v1") {
  const id = String(model?.id ?? model?.model_name ?? pricing?.model_name ?? "").trim()
  if (!id || isImageGenerationModel(id, pricing)) return null

  const alias = CANONICAL_ALIAS(id)
  const meta = catalog instanceof Map
    ? catalog.get(id.toLowerCase()) ?? catalog.get(alias) ?? {}
    : catalog?.[id] ?? catalog?.[alias] ?? {}

  const description = model?.description ?? pricing?.description ?? meta.description
  const modalities = model?.modalities ?? meta.modalities ?? inferModalitiesFromTags(pricing)
  const context = Number(model?.context_length ?? model?.context_window ?? meta.limit?.context ?? 128_000)
  const output = Number(model?.max_output_tokens ?? model?.max_tokens ?? meta.limit?.output ?? 65_536)
  const variants = variantsFromReasoning({
    ...meta,
    ...(Array.isArray(model?.reasoning_options) ? { reasoning_options: model.reasoning_options } : {}),
  })

  const endpointTypes = Array.isArray(pricing?.supported_endpoint_types) && pricing.supported_endpoint_types.length
    ? pricing.supported_endpoint_types
    : Array.isArray(model?.supported_endpoint_types) && model.supported_endpoint_types.length
      ? model.supported_endpoint_types
      : []
  const npm = inferModelProtocol(id, endpointTypes, model, meta)
  const targetUrl = protocolBaseUrl(npm, apiUrl)
  const wireId = wireModelId(npm, id)

  // Cost per 1M tokens in USD: in New API quota_type=0, 1M input tokens at model_ratio=1 costs $2.00 ($2 * model_ratio)
  let cost = meta.cost
  if (pricing && pricing.quota_type === 0 && typeof pricing.model_ratio === "number" && pricing.model_ratio >= 0) {
    const inputCost = Number((pricing.model_ratio * 2).toFixed(4))
    const compRatio = typeof pricing.completion_ratio === "number" && pricing.completion_ratio > 0 ? pricing.completion_ratio : 1
    const outputCost = Number((inputCost * compRatio).toFixed(4))
    cost = {
      input: inputCost,
      output: outputCost,
      ...(typeof pricing.cache_ratio === "number" ? { cache_read: Number((inputCost * pricing.cache_ratio).toFixed(4)) } : {}),
    }
  }

  const enriched = {
    ...meta,
    id,
    name: model?.name ?? model?.display_name ?? (id === alias ? meta.name : undefined) ?? id,
    ...(description ? { description } : {}),
    ...(modalities ? { modalities } : {}),
    limit: {
      ...(meta.limit ?? {}),
      ...(Number.isSafeInteger(context) && context > 0 ? { context } : {}),
      ...(Number.isSafeInteger(output) && output > 0 ? { output } : {}),
    },
    ...(cost ? { cost } : {}),
  }

  return {
    id,
    name: enriched.name,
    api: { id: wireId, url: targetUrl, npm },
    provider: { npm, api: targetUrl },
    ...(enriched.description ? { description: enriched.description } : {}),
    limit: enriched.limit,
    capabilities: capabilityFlags(enriched),
    ...(variants ? { variants } : {}),
    ...(enriched.cost ? { cost: enriched.cost } : {}),
    ...(typeof enriched.temperature === "boolean" ? { temperature: enriched.temperature } : {}),
    ...(enriched.release_date ? { release_date: enriched.release_date } : {}),
  }
}
