// Minimal OpenAI-compatible chat client (no SDK, no dependencies).
// Works with: Ollama (/v1), vLLM, SGLang, llama.cpp server, `transformers serve`,
// Hugging Face Inference Endpoints, or any provider exposing /v1/chat/completions.
//
// Environment variables (set them in Vercel -> Project -> Settings -> Environment Variables):
//   LLM_BASE_URL   e.g. https://<your-tunnel>.trycloudflare.com/v1   (required to enable the model)
//   LLM_API_KEY    bearer token, if your endpoint needs one
//   LLM_MODEL      e.g. qwen3.5:2b (Ollama) or Qwen/Qwen3.5-2B (vLLM / SGLang / HF)
//   LLM_TIMEOUT_MS default 25000
//   LLM_EXTRA_BODY optional JSON merged into each request, e.g. {"chat_template_kwargs":{"enable_thinking":false}}

export function llmConfig() {
  return {
    baseUrl: (process.env.LLM_BASE_URL || '').replace(/\/+$/, ''),
    apiKey: process.env.LLM_API_KEY || '',
    model: process.env.LLM_MODEL || 'qwen3.5:2b',
    timeoutMs: Number(process.env.LLM_TIMEOUT_MS || 25000),
    extra: safeJSON(process.env.LLM_EXTRA_BODY) || {},
  };
}

export function llmEnabled() {
  return !!llmConfig().baseUrl && process.env.LLM_DISABLED !== 'true';
}

function safeJSON(s) {
  if (!s) return null;
  try { return JSON.parse(s); } catch { return null; }
}

export function stripThinking(text) {
  return String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^[\s\S]*<\/think>/i, '').trim();
}

export async function chat(messages, { maxTokens = 400, temperature = 0.2, json = false } = {}) {
  const cfg = llmConfig();
  if (!cfg.baseUrl) return null;
  const body = {
    model: cfg.model,
    messages,
    temperature,
    top_p: 0.8,
    max_tokens: maxTokens,
    stream: false,
    ...cfg.extra,
  };
  if (json) body.response_format = { type: 'json_object' };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
  const t0 = Date.now();
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
    let res = await fetch(`${cfg.baseUrl}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
    if (!res.ok && json && (res.status === 400 || res.status === 422)) {
      // some servers reject response_format: retry without it
      delete body.response_format;
      res = await fetch(`${cfg.baseUrl}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`model endpoint returned ${res.status}: ${txt.slice(0, 200)}`);
    }
    const data = await res.json();
    const msg = data.choices && data.choices[0] && data.choices[0].message;
    return { text: stripThinking(msg ? msg.content : ''), ms: Date.now() - t0, model: data.model || cfg.model, usage: data.usage || null };
  } finally {
    clearTimeout(timer);
  }
}

export function extractJSON(text) {
  if (!text) return null;
  const s = text.replace(/```(?:json)?/gi, '');
  const start = s.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}') { depth--; if (depth === 0) { try { return JSON.parse(s.slice(start, i + 1)); } catch { return null; } } }
  }
  return null;
}

export async function chatJSON(messages, opts = {}) {
  const r = await chat(messages, { ...opts, json: true, temperature: 0 });
  if (!r) return null;
  return { ...r, json: extractJSON(r.text) };
}

export async function health() {
  const cfg = llmConfig();
  if (!cfg.baseUrl) return { enabled: false, model: cfg.model, status: 'offline mode (LLM_BASE_URL not set)' };
  try {
    const r = await chat([{ role: 'user', content: 'Reply with the single word: ready' }], { maxTokens: 5, temperature: 0 });
    return { enabled: true, model: r.model, status: 'connected', reply: r.text, ms: r.ms };
  } catch (e) {
    return { enabled: true, model: cfg.model, status: 'unreachable', error: String(e.message || e) };
  }
}
