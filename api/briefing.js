// POST /api/briefing { filter, question, mode } -> structured briefing + markdown
// In browser mode the briefing carries `narration` so the in-browser model can write the summary.
import { buildBriefing } from '../lib/briefing.js';
import { readJSON, send, wrap } from '../lib/http.js';

export default wrap(async (req, res) => {
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  const body = await readJSON(req);
  const b = await buildBriefing(body.filter || {}, { question: body.question || 'Prepare a briefing for a transport planner.', mode: body.mode });
  send(res, 200, b);
});
