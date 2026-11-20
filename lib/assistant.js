// Orchestrates one conversational turn:
//   message -> plan (rules + Qwen) -> clarify? -> deterministic tools -> answer (Qwen, grounded) -> evidence
import { buildPlan, planToFilter, PERIOD_HOURS } from './planner.js';
import { rankRoutes, compareWindows, routeProfile, coverage, filterLabel } from './analytics.js';
import { factsFor, templateAnswer, causeAnswer, llmAnswer, narrateMessages, rejectionReason, LIMITATIONS, CAUSE_EVIDENCE_NEEDED } from './narrate.js';
import { buildBriefing } from './briefing.js';
import { getMeta } from './data.js';
import { llmEnabled, llmConfig } from './llm.js';

const STATE_KEYS = ['intent', 'routes', 'ranges', 'dateSource', 'hours', 'hoursSource', 'periodKey', 'dayType', 'excludeHolidays', 'direction', 'borough', 'metric', 'topN', 'compare', 'combineDirections'];
const slim = (plan) => Object.fromEntries(STATE_KEYS.filter((k) => plan[k] !== undefined).map((k) => [k, plan[k]]));

function calculationNotes(meta, extra = []) {
  return [
    `Expected schedule deviation = ${meta.measure.formula}.`,
    `Valid record rule: ${meta.measure.valid_rule}.`,
    'Mean = sum of deviations / valid observations. Share late = observations > 5 min / valid observations.',
    '95% interval = ±1.96 × SD / √n (approximate; snapshots of the same bus are correlated).',
    meta.measure.time_basis,
    ...extra,
  ];
}

function suggestRoutes(names) {
  const meta = getMeta();
  return names.map((n) => {
    const p = String(n).replace(/\d.*/, '').toUpperCase();
    const d = Number((String(n).match(/\d+/) || [0])[0]);
    const close = meta.routes.filter((r) => r.name.toUpperCase().startsWith(p) && r.n_valid > 0)
      .map((r) => ({ r, k: Math.abs(Number((r.name.match(/\d+/) || [999])[0]) - d) })).sort((a, b) => a.k - b.k).slice(0, 3).map((x) => x.r.name);
    return { name: n, suggestions: close };
  });
}

// opts.mode: 'template' (default, no model), 'browser' (Qwen3.5 runs in the visitor's browser) or
// 'server' (OpenAI-compatible endpoint from LLM_BASE_URL; used by the evaluation CLI/API).
// In browser mode the reply carries prompts instead of model text:
//   kind 'needs_parse'  -> run reply.parseMessages in the browser, then call again with opts.modelParse
//   reply.narration     -> run narration.messages in the browser, check with checkNarration(), else keep reply.text
export async function handleMessage(text, ctx = {}, opts = {}) {
  const meta = getMeta();
  const t0 = Date.now();
  const mode = opts.mode === 'server' && llmEnabled() ? 'server' : opts.mode === 'browser' ? 'browser' : 'template';
  const plan = await buildPlan(text, ctx, { ...opts, mode });
  if (plan.needsParse) {
    return finish({ kind: 'needs_parse', parseMessages: plan.parseMessages, text: '', state: {}, evidence: { model: { mode } } }, t0);
  }
  const filter = planToFilter(plan);
  const modelInfo = { mode, enabled: mode !== 'template', model: mode === 'server' ? llmConfig().model : mode === 'browser' ? (opts.modelName || 'browser model') : null, parse: plan.trace.llm, answer: null };
  const evidence = {
    filters: { label: filterLabel(filter), plan: slim(plan), sources: plan.trace.merged_from, rule_parse: plan.trace.rule },
    calculation: calculationNotes(meta),
    records: [],
    quality: [],
    model: modelInfo,
  };
  const reply = { kind: 'answer', text: '', options: [], followups: [], result: null, evidence, state: {} };

  if (plan.clarify) {
    reply.kind = 'clarify';
    reply.text = plan.clarify.question;
    reply.options = plan.clarify.options;
    reply.state = { pending: slim(plan) };
    evidence.quality.push('Waiting for clarification before running any calculation.');
    return finish(reply, t0);
  }
  if (plan.unknownRoutes && plan.unknownRoutes.length && !(plan.routes && plan.routes.length)) {
    const s = suggestRoutes(plan.unknownRoutes);
    reply.text = s.map((x) => `Route **${x.name}** is not in the dataset${x.suggestions.length ? `. Did you mean ${x.suggestions.join(', ')}?` : '.'}`).join('\n');
    reply.options = s.flatMap((x) => x.suggestions).slice(0, 3).map((r) => text.replace(new RegExp(plan.unknownRoutes[0], 'i'), r));
    evidence.quality.push(`${meta.routes.length} routes are in the dataset; ${meta.routes_without_valid_records.length} of them have no valid records.`);
    return finish(reply, t0);
  }

  let result = null;
  let facts = null;
  let answer = '';
  let lastRoutes = ctx.lastRoutes || [];

  switch (plan.intent) {
    case 'help': {
      answer = [
        'I answer questions about expected schedule deviation on NYC buses (MTA Bus Time, June, August, October and December 2017). For example:',
        '- Which routes had the largest expected delays during the morning peak?',
        '- Compare M15-SBS in the morning and evening peaks in October 2017',
        '- What evidence supports reviewing B44-SBS?',
        '- Prepare a briefing for a transport planner',
        'Every figure comes from a calculation over the data, and the evidence panel shows the filters, formulas and source records behind it.',
      ].join('\n');
      reply.followups = ['Which routes had the largest expected delays during the morning peak?', 'What data does this assistant use?'];
      break;
    }
    case 'coverage': {
      result = coverage(filter);
      facts = factsFor('coverage', result);
      answer = templateAnswer('coverage', result);
      evidence.quality.push(...result.coverage_notes, `Routes with no valid records: ${result.routes_without_valid_records.join(', ')}.`);
      reply.followups = ['Which routes had the largest expected delays during the morning peak?'];
      break;
    }
    case 'rank': {
      result = rankRoutes({ ...filter, routes: undefined });
      facts = factsFor('rank', result);
      answer = templateAnswer('rank', result);
      lastRoutes = [...new Set(result.rows.map((r) => r.route))];
      evidence.calculation.push(`Ranking unit: route × direction with at least ${result.min_obs} valid observations; ${result.n_insufficient} route-directions had fewer and were not ranked.`);
      evidence.quality.push(...result.coverage_notes, `${Math.round((result.overall.missing_time_share || 0) * 100)}% of raw snapshots in this window lacked a predicted or scheduled time.`);
      if (result.rows[0]) {
        const p = routeProfile({ ...filter, routes: [result.rows[0].route], direction: result.rows[0].direction }, { evidenceLimit: 8 });
        evidence.records = p.records || [];
        evidence.records_note = `Sampled source records for the top-ranked route (${result.rows[0].route}, dir ${result.rows[0].direction}) matching the filters.`;
        const top = result.rows[0].route;
        reply.followups = [`What evidence supports reviewing ${top}?`, `Compare ${top} in the morning and evening peaks`, 'Prepare a briefing for a transport planner', 'Why were these buses delayed?'];
      }
      break;
    }
    case 'compare': {
      let base = { ...filter };
      let windows;
      if (plan.compare === 'routes') {
        delete base.routes;
        windows = plan.routes.slice(0, 2).map((r) => ({ label: r, routes: [r] }));
      } else {
        windows = plan.compare;
        if (windows.some((w) => w.hours)) delete base.hours;
        if (windows.some((w) => w.dayType)) delete base.dayType;
        if (windows.some((w) => w.ranges)) delete base.ranges;
      }
      result = compareWindows(base, windows);
      facts = factsFor('compare', result);
      answer = templateAnswer('compare', result);
      if (!filter.ranges && !windows.some((w) => w.ranges)) evidence.quality.push('No dates were given, so all available dates were used.');
      evidence.quality.push(...result.windows.flatMap((w) => w.coverage_notes));
      const r0 = (plan.routes || [])[0];
      if (r0) {
        const p = routeProfile({ ...base, ...(windows[1].hours ? { hours: windows[1].hours } : {}), routes: [r0] }, { evidenceLimit: 8 });
        evidence.records = p.records || [];
        evidence.records_note = `Sampled source records for ${r0} in the "${windows[1].label}" window.`;
        lastRoutes = [r0];
        reply.followups = [`What evidence supports reviewing ${r0}?`, `Compare ${r0} on weekdays and weekends`, 'Why were these buses delayed?'];
      }
      break;
    }
    case 'evidence':
    case 'route_summary': {
      const others = (plan.routes || []).slice(1);
      result = routeProfile(filter, { evidenceLimit: plan.intent === 'evidence' ? 14 : 10 });
      facts = factsFor(plan.intent, result);
      answer = templateAnswer(plan.intent, result);
      if (others.length) answer += `\n(I summarised ${result.route}; ask again for ${others.join(', ')}.)`;
      if (!result.error) {
        evidence.records = result.records;
        evidence.records_note = `${result.records.length} records shown from a pool of ${result.record_pool.random} random and ${result.record_pool.largest} largest-deviation sampled records matching the filters. IDs point to <file>.csv#row<parsed row index>.`;
        evidence.calculation.push(result.distribution.note);
        evidence.quality.push(...result.coverage_notes, `${Math.round((result.overall.missing_time_share || 0) * 100)}% of raw snapshots for this route and window lacked a predicted or scheduled time.`);
        if (!filter.ranges) evidence.quality.push('No dates were given, so all available dates were used.');
        lastRoutes = [result.route];
        reply.followups = ['Why were these buses delayed?', `Compare ${result.route} in the morning and evening peaks`, 'Prepare a briefing for a transport planner'];
      }
      break;
    }
    case 'cause': {
      const routes = (plan.routes && plan.routes.length ? plan.routes : lastRoutes).slice(0, 3);
      const profiles = routes.map((r) => routeProfile({ ...filter, routes: [r] }, { evidenceLimit: 4 }));
      result = { tool: 'cause_explainer', routes, profiles: profiles.map((p) => ({ route: p.route, overall: p.overall, worst_stops: p.worst_stops, hourly_profile: p.hourly_profile, error: p.error })) };
      answer = causeAnswer(profiles);
      evidence.records = profiles.flatMap((p) => p.records || []).slice(0, 8);
      evidence.records_note = routes.length ? `Sampled records for ${routes.join(', ')}. They show timing only, not causes.` : '';
      evidence.quality.push('No causal variables (traffic, incidents, weather, passenger loads) are present in this dataset.');
      reply.followups = ['Prepare a briefing for a transport planner', 'What data does this assistant use?'];
      break;
    }
    case 'briefing': {
      const b = await buildBriefing({ ...filter, routes: undefined }, { question: text, mode });
      result = { tool: 'briefing', briefing: b };
      answer = `I prepared a briefing for **${b.scope}**: ${b.findings.length} shortlisted route-directions, detail on the top ${b.sections.length}, evidence references, data-quality notes and open questions. Open it to review, print or save as PDF, or download it as Markdown.\n\n${b.summary}`;
      modelInfo.answer = b.model;
      lastRoutes = [...new Set(b.findings.map((r) => r.route))];
      evidence.records = b.sections.flatMap((s) => s.evidence_refs).slice(0, 12);
      evidence.records_note = 'Evidence references cited in the briefing.';
      evidence.quality.push(...b.data_quality);
      reply.followups = ['Why were these buses delayed?', `What evidence supports reviewing ${b.findings[0] ? b.findings[0].route : 'B44-SBS'}?`];
      break;
    }
    default:
      answer = "I'm not sure what to calculate. Try asking which routes had the largest expected delays, or to compare a route at two times of day.";
  }

  // Let the model phrase the answer from the facts (never for empty/no-data results).
  const narrate = ['rank', 'compare', 'evidence', 'route_summary'].includes(plan.intent);
  reply.text = answer;
  if (narrate && facts && mode !== 'template' && hasData(result)) {
    const mustMention = result.tool === 'rank_routes' ? [result.rows[0].route] : result.tool === 'route_profile' ? [result.route] : (plan.routes || []).slice(0, 1);
    if (mode === 'browser') {
      reply.narration = { messages: narrateMessages(text, facts), facts, mustMention, question: text, maxNewTokens: 260 };
      reply.pendingBrowser = true;
    } else {
      const m = await llmAnswer(text, facts, { mustMention });
      modelInfo.answer = m;
      if (m.used && m.grounded) {
        reply.text = m.text;
        reply.template_text = answer;
      } else if (m.used) {
        evidence.quality.push(`Model answer rejected by the grounding check (${rejectionReason(m)}); showing the template answer.`);
      }
    }
  }
  reply.result = result;
  evidence.quality.push(...LIMITATIONS.slice(0, plan.intent === 'cause' ? 4 : 3));
  if (plan.intent === 'cause') evidence.evidence_needed = CAUSE_EVIDENCE_NEEDED;
  const keep = slim(plan);
  if (plan.intent === 'compare') { delete keep.hours; delete keep.hoursSource; delete keep.periodKey; if (Array.isArray(plan.compare) && plan.compare.some((w) => w.dayType)) delete keep.dayType; }
  reply.state = { pending: null, lastPlan: keep, lastRoutes };
  return finish(reply, t0);
}

function hasData(result) {
  if (!result) return false;
  if (result.tool === 'rank_routes') return result.rows.length > 0;
  if (result.tool === 'compare_windows') return !!result.difference_b_minus_a;
  if (result.tool === 'route_profile') return !result.error && result.overall.n_valid > 0;
  return true;
}

function finish(reply, t0) {
  reply.ms = Date.now() - t0;
  return reply;
}
