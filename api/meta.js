// GET /api/meta - dataset dictionary and coverage for the UI
import { publicMeta } from '../lib/data.js';
import { llmEnabled, llmConfig } from '../lib/llm.js';
import { send, wrap } from '../lib/http.js';

export default wrap(async (req, res) => {
  send(res, 200, {
    ...publicMeta(),
    model: {
      // in-browser Qwen3.5 (default model id can be overridden with BROWSER_MODEL_ID)
      browserModelId: process.env.BROWSER_MODEL_ID || 'onnx-community/Qwen3.5-2B-ONNX-OPT',
      // optional server endpoint: used by the evaluation CLI/API, not offered in the interface
      server: { enabled: llmEnabled(), name: llmEnabled() ? llmConfig().model : null },
    },
  });
});
