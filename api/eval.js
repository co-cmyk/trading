// GET /api/eval?mode=template|server - runs the evaluation set through the live assistant
import { runEval } from '../lib/evaluate.js';
import { send, wrap } from '../lib/http.js';

export default wrap(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  send(res, 200, await runEval({ mode: url.searchParams.get('mode') || 'template' }));
});
