// Evaluation runner: replays scripted conversations through the real assistant and checks
//   - record/filter selection (intent, dates, hours, day type, borough, routes)
//   - figures against ground truth computed independently in Python from record-level data
//   - follow-up questions when information is missing
//   - acknowledgement of missing evidence (no causes, no data for a period, unknown routes)
//   - that every number shown in an answer can be traced to the computed result
import fs from 'node:fs';
import path from 'node:path';
import { handleMessage } from './assistant.js';
import { groundingCheck } from './narrate.js';
import { llmEnabled, llmConfig } from './llm.js';

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const TOL = { mean_dev_min: 0.011, late5_share: 0.0006 };

export function loadEvalSet() {
  return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'evalset.json'), 'utf8'));
}

function near(a, b, k) {
  if (k === 'n_valid' || k === 'n_days' || k === 'direction') return a === b;
  return Math.abs(a - b) <= (TOL[k] ?? 0.011);
}

function compareRows(actual, expected, label) {
  const checks = [];
  expected.forEach((e, i) => {
    const a = actual[i];
    if (!a) { checks.push({ name: `${label} #${i + 1}`, pass: false, detail: `missing (expected ${e.route} dir ${e.direction})` }); return; }
    const sameRoute = a.route === e.route && a.direction === e.direction;
    const vals = ['mean_dev_min', 'late5_share', 'n_valid'].filter((k) => e[k] !== undefined);
    const bad = vals.filter((k) => !near(a[k], e[k], k));
    checks.push({
      name: `${label} #${i + 1} is ${e.route} dir ${e.direction} with matching figures`,
      pass: sameRoute && !bad.length,
      detail: sameRoute ? (bad.length ? bad.map((k) => `${k}: got ${a[k]}, expected ${e[k]}`).join('; ') : `mean ${a.mean_dev_min}, late5 ${a.late5_share}, n ${a.n_valid}`) : `got ${a.route} dir ${a.direction}`,
    });
  });
  return checks;
}

function compareStats(actual, expected, label) {
  if (!actual) return [{ name: label, pass: false, detail: 'no statistics returned' }];
  const bad = Object.keys(expected).filter((k) => !near(actual[k], expected[k], k));
  return [{ name: `${label} match ground truth`, pass: !bad.length, detail: bad.length ? bad.map((k) => `${k}: got ${actual[k]}, expected ${expected[k]}`).join('; ') : Object.entries(expected).map(([k, v]) => `${k}=${v}`).join(', ') }];
}

function checkTurn(reply, exp, message) {
  const checks = [];
  const plan = (reply.evidence && reply.evidence.filters && reply.evidence.filters.plan) || {};
  const r = reply.result || {};
  if (exp.kind) checks.push({ name: `reply is a ${exp.kind === 'clarify' ? 'follow-up question' : 'answer'}`, pass: reply.kind === exp.kind, detail: `got ${reply.kind}: ${reply.text.slice(0, 90)}` });
  if (exp.intent) checks.push({ name: `task recognised as "${exp.intent}"`, pass: plan.intent === exp.intent, detail: `got ${plan.intent}` });
  if (exp.filter) {
    for (const [k, v] of Object.entries(exp.filter)) {
      const got = plan[k];
      checks.push({ name: `filter ${k} = ${JSON.stringify(v)}`, pass: JSON.stringify(got) === JSON.stringify(v), detail: `got ${JSON.stringify(got)}` });
    }
  }
  if (exp.routes_include) {
    const got = plan.routes || [];
    checks.push({ name: `uses route(s) ${exp.routes_include.join(', ')}`, pass: exp.routes_include.every((x) => got.includes(x)), detail: `got ${got.join(', ') || 'none'}` });
  }
  if (exp.top) checks.push(...compareRows(r.rows || [], exp.top, 'rank'));
  if (exp.briefing_top) checks.push(...compareRows((r.briefing && r.briefing.findings) || [], exp.briefing_top, 'briefing finding'));
  if (exp.stats) checks.push(...compareStats(r.overall, exp.stats, 'route statistics'));
  if (exp.compare) exp.compare.forEach((e, i) => checks.push(...compareStats(r.windows && r.windows[i] && r.windows[i].stats, e, `window "${(r.windows && r.windows[i] && r.windows[i].label) || i + 1}"`)));
  if (exp.empty_result) checks.push({ name: 'no figures reported for data that does not exist', pass: !(r.rows && r.rows.length), detail: `${(r.rows || []).length} rows` });
  if (exp.records_min !== undefined) {
    const recs = (reply.evidence && reply.evidence.records) || [];
    checks.push({ name: `at least ${exp.records_min} source records attached`, pass: recs.length >= exp.records_min, detail: `${recs.length} records` });
    if (exp.records_within) {
      const { from, to, route } = exp.records_within;
      const out = recs.filter((x) => x.recorded.slice(0, 10) < from || x.recorded.slice(0, 10) > to);
      checks.push({ name: `every record falls inside ${from} to ${to}${route ? ` for ${route}` : ''}`, pass: !out.length, detail: out.length ? `${out.length} outside` : 'all inside' });
    }
  }
  for (const re of exp.text_matches || []) checks.push({ name: `answer mentions /${re}/`, pass: new RegExp(re, 'i').test(reply.text), detail: reply.text.slice(0, 120) });
  for (const re of exp.text_not_matches || []) checks.push({ name: `answer avoids /${re}/`, pass: !new RegExp(re, 'i').test(reply.text), detail: '' });
  if (exp.traceable_numbers && reply.result) {
    const g = groundingCheck(reply.text, reply.result, message);
    checks.push({ name: 'every number in the answer is traceable to the computed result', pass: g.grounded, detail: g.grounded ? `${g.numbers_checked} numbers checked` : `untraceable: ${g.ungrounded.join(', ')}` });
  }
  return checks;
}

// mode: 'template' (rules + templates) or 'server' (LLM_BASE_URL model). Browser-model answers are
// checked live in the app by the same grounding check on every answer.
export async function runEval({ cases, mode } = {}) {
  const set = cases || loadEvalSet().cases;
  const m = mode === 'server' && llmEnabled() ? 'server' : 'template';
  const out = [];
  for (const c of set) {
    let ctx = { ...(c.context || {}) };
    const checks = [];
    const transcript = [];
    for (const turn of c.turns) {
      const reply = await handleMessage(turn.message, ctx, { mode: m });
      transcript.push({ user: turn.message, assistant: reply.text, kind: reply.kind });
      checks.push(...checkTurn(reply, turn.expect || {}, turn.message).map((k) => ({ ...k, name: `[${turn.message.slice(0, 48)}${turn.message.length > 48 ? '…' : ''}] ${k.name}` })));
      ctx = { ...ctx, pending: reply.state.pending ?? null, lastPlan: reply.state.lastPlan || ctx.lastPlan, lastRoutes: reply.state.lastRoutes || ctx.lastRoutes };
    }
    out.push({ id: c.id, description: c.description, category: c.category, passed: checks.every((k) => k.pass), checks, transcript });
  }
  const all = out.flatMap((c) => c.checks);
  return {
    mode: m === 'server' ? `server model (${llmConfig().model}) + rules` : 'rules and approved templates',
    passed_cases: out.filter((c) => c.passed).length,
    passed_checks: all.filter((k) => k.pass).length,
    total_checks: all.length,
    cases: out,
  };
}
