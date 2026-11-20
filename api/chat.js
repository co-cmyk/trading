// POST /api/chat  { message, context: { selection, pending, lastPlan, lastRoutes }, mode, modelParse, modelName }
// mode: 'template' (default) | 'browser' (in-browser Qwen3.5 writes the text) | 'server' (LLM_BASE_URL endpoint)
import { handleMessage } from '../lib/assistant.js';
import { readJSON, send, wrap } from '../lib/http.js';

export default wrap(async (req, res) => {
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  const body = await readJSON(req);
  const message = String(body.message || '').slice(0, 1000).trim();
  if (!message) return send(res, 400, { error: 'message is required' });
  const modelParse = body.modelParse && typeof body.modelParse === 'object' ? body.modelParse : null;
  const reply = await handleMessage(message, body.context || {}, {
    mode: body.mode,
    modelParse,
    parseFailed: !!body.parseFailed,
    modelName: typeof body.modelName === 'string' ? body.modelName.slice(0, 80) : undefined,
    modelParseMs: Number(body.modelParseMs) || undefined,
  });
  send(res, 200, reply);
});
