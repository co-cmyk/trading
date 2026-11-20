// POST /api/explore  { action: 'rank'|'route'|'compare'|'coverage', filter, windows }
// Direct access to the analytical tools for the explorer panel (no language model involved).
import { rankRoutes, routeProfile, compareWindows, coverage } from '../lib/analytics.js';
import { readJSON, send, wrap } from '../lib/http.js';

export default wrap(async (req, res) => {
  const body = req.method === 'POST' ? await readJSON(req) : {};
  const f = body.filter || {};
  switch (body.action) {
    case 'rank': return send(res, 200, rankRoutes(f));
    case 'route': return send(res, 200, routeProfile(f, { evidenceLimit: 16 }));
    case 'compare': return send(res, 200, compareWindows(f, body.windows || []));
    case 'coverage': return send(res, 200, coverage(f));
    default: return send(res, 400, { error: 'unknown action' });
  }
});
