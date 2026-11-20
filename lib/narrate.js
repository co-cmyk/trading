// Turns tool output into an answer.
// - factsFor(): compact, pre-formatted facts (the only numbers the model may use)
// - templateAnswer(): deterministic answer, always available (offline mode / fallback)
// - llmAnswer(): Qwen3.5-2B writes the summary from the facts; a grounding check rejects
//   any number that does not appear in the facts, falling back to the template.
import { chat, llmEnabled } from './llm.js';
import { getMeta } from './data.js';

export const mins = (x) => (x === null || x === undefined ? 'n/a' : `${x > 0 ? '+' : ''}${x.toFixed(1)} min`);
export const pct = (x) => (x === null || x === undefined ? 'n/a' : `${Math.round(x * 100)}%`);
export const num = (x) => (x === null || x === undefined ? 'n/a' : Number(x).toLocaleString('en-US'));
const dirText = (r) => (r.direction === 'both' ? 'both directions' : `dir ${r.direction}${r.towards ? ` towards ${titleCase(r.towards)}` : ''}`);
export function titleCase(s) {
  return String(s || '').toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase()).replace(/\bSbs\b/g, 'SBS').replace(/\bVia\b/g, 'via');
}

export const LIMITATIONS = [
  'ExpectedArrivalTime is an MTA prediction, so figures are expected schedule deviations, not confirmed observed delays.',
  'Snapshots are taken roughly every 10 minutes per bus, so each bus trip contributes only a few observations, and observations from the same bus are correlated (confidence intervals are optimistic).',
  'The data has no information on causes (traffic, incidents, weather, roadworks, boarding volumes, operator or vehicle issues) and no ridership, so it cannot show who is affected.',
  'Only NYC Transit routes can be measured: the 92 MTA Bus Company routes (vehicle IDs MTABC_*, mostly Queens locals and express services) have no scheduled arrival times in this data, so they never appear in rankings.',
  'Terminal and layover stops can show inflated deviations when a bus waits for its scheduled departure.',
  'The data is from 2017 (June, August, October, December) and may not reflect current schedules or routes.',
];

export const CAUSE_EVIDENCE_NEEDED = [
  'Automatic vehicle location (AVL) records with actual arrival and departure times at every stop, to confirm observed delay',
  'Traffic speeds or congestion data for the same corridors and hours',
  'Incident, roadworks, detour and weather logs for the same dates',
  'Automatic passenger counter (APC) or fare-card data, to test whether boarding volumes explain dwell time',
  'Operator and vehicle assignment records (missed trips, bunching, breakdowns)',
  'Planner or operator notes and resident feedback for the corridors concerned',
];

// ------------------------------------------------------------------ facts
export function factsFor(intent, result, extra = {}) {
  const meta = getMeta();
  const base = { measure: 'expected schedule deviation = predicted arrival minus scheduled arrival (minutes, positive = later than schedule)' };
  if (result.tool === 'rank_routes') {
    return {
      ...base,
      filters: result.filter_label,
      ranked_by: result.metric === 'late5_share' ? 'share of observations expected more than 5 minutes late' : 'mean expected schedule deviation',
      minimum_observations: result.min_obs,
      routes_ranked: result.n_ranked,
      top_routes: result.rows.map((r) => ({ rank: r.rank, route: r.route, direction: dirText(r), mean_deviation: mins(r.mean_dev_min), share_over_5_min_late: pct(r.late5_share), observations: num(r.n_valid), days: r.n_days })),
      all_routes_mean_deviation: mins(result.overall.mean_dev_min),
      all_routes_share_over_5_min_late: pct(result.overall.late5_share),
      notes: result.coverage_notes,
    };
  }
  if (result.tool === 'compare_windows') {
    const d = result.difference_b_minus_a;
    return {
      ...base,
      routes: (result.base_filter.routes || []).join(', ') || 'selected routes',
      windows: result.windows.map((w) => ({ label: w.label, filters: w.filter_label, mean_deviation: mins(w.stats.mean_dev_min), share_over_5_min_late: pct(w.stats.late5_share), observations: num(w.stats.n_valid), days: w.stats.n_days })),
      difference: d ? { mean_deviation: mins(d.mean_deviation_min ?? d.mean_dev_min), share_over_5_min_late_points: `${d.late5_share_pts > 0 ? '+' : ''}${d.late5_share_pts} percentage points`, higher: d.direction } : 'not available (no observations in one window)',
      notes: result.windows.flatMap((w) => w.coverage_notes),
    };
  }
  if (result.tool === 'route_profile') {
    if (result.error) return { ...base, error: result.error };
    const peak = [...result.hourly_profile].filter((h) => h.n_valid >= 30).sort((a, b) => b.mean_dev_min - a.mean_dev_min)[0];
    return {
      ...base,
      route: result.route,
      filters: result.filter_label,
      mean_deviation: mins(result.overall.mean_dev_min),
      share_over_5_min_late: pct(result.overall.late5_share),
      observations: num(result.overall.n_valid),
      days_with_data: result.overall.n_days,
      vehicle_days: num(result.vehicle_days),
      by_direction: result.by_direction.map((r) => ({ direction: dirText(r), mean_deviation: mins(r.mean_dev_min), share_over_5_min_late: pct(r.late5_share), observations: num(r.n_valid) })),
      hour_with_highest_mean_deviation: peak ? `${String(peak.hour).padStart(2, '0')}:00 (${mins(peak.mean_dev_min)})` : 'n/a',
      stops_with_highest_mean_deviation: result.worst_stops.slice(0, 3).map((s) => `${titleCase(s.stop)} (dir ${s.direction}, ${mins(s.mean_dev_min)})`),
      records_shown: result.records.length,
      records_missing_times: pct(result.overall.missing_time_share),
      notes: result.coverage_notes,
      ...extra,
    };
  }
  if (result.tool === 'coverage') {
    return {
      months: result.months.map((m) => `${m.label}: ${m.first} to ${m.last} (${m.n_days} days)`),
      total_days: result.n_days,
      total_records: num(result.rows_total),
      valid_share: pct(result.status_shares.valid),
      missing_times_share: pct(result.status_shares.missing_time),
      routes: result.routes_total,
      routes_without_valid_records: result.routes_without_valid_records.length,
      notes: result.coverage_notes,
    };
  }
  return { ...base, ...extra };
}

// ------------------------------------------------------------------ templates
export function templateAnswer(intent, result, ctx = {}) {
  if (result.tool === 'rank_routes') {
    if (!result.rows.length) {
      return result.coverage_notes.length ? `I could not rank any routes. ${result.coverage_notes.join(' ')}` :
        `No route-direction had at least ${result.min_obs} valid observations for ${result.filter_label}. Try a wider date range or more hours.`;
    }
    const by = result.metric === 'late5_share' ? 'share of observations expected more than 5 minutes late' : 'mean expected schedule deviation';
    const lines = result.rows.slice(0, 5).map((r) => `- **${r.route}** (${dirText(r)}): ${mins(r.mean_dev_min)} mean, ${pct(r.late5_share)} more than 5 min late, ${num(r.n_valid)} observations`);
    return [
      `Ranked by ${by} for **${result.filter_label}** (${result.n_ranked} route-directions with at least ${result.min_obs} observations):`,
      ...lines,
      `Across all routes in this window the mean was ${mins(result.overall.mean_dev_min)} and ${pct(result.overall.late5_share)} of observations were expected more than 5 minutes late.`,
      ...(result.coverage_notes.length ? [`Note: ${result.coverage_notes.join(' ')}`] : []),
      'These are predicted arrivals versus schedule, so treat them as a shortlist for review rather than confirmed delays.',
    ].join('\n');
  }
  if (result.tool === 'compare_windows') {
    const [a, b] = result.windows;
    const d = result.difference_b_minus_a;
    const routes = (result.base_filter.routes || []).join(', ');
    if (!d) return `I could not compare the two windows for ${routes}: ${[...a.coverage_notes, ...b.coverage_notes].join(' ') || 'one window has no valid observations.'}`;
    return [
      `**${routes}**: ${a.label} vs ${b.label} (${a.dates_label === b.dates_label ? a.dates_label : `${a.dates_label} vs ${b.dates_label}`}).`,
      `- ${a.label}: ${mins(a.stats.mean_dev_min)} mean, ${pct(a.stats.late5_share)} more than 5 min late (${num(a.stats.n_valid)} observations)`,
      `- ${b.label}: ${mins(b.stats.mean_dev_min)} mean, ${pct(b.stats.late5_share)} more than 5 min late (${num(b.stats.n_valid)} observations)`,
      `The ${b.label.toLowerCase()} is ${d.mean_dev_min >= 0 ? 'higher' : 'lower'} by ${Math.abs(d.mean_dev_min).toFixed(1)} min on average (±${d.ci95_min.toFixed(1)} min, approximate 95% interval) and the share more than 5 minutes late differs by ${d.late5_share_pts > 0 ? '+' : ''}${d.late5_share_pts} percentage points.`,
      'Both figures are expected schedule deviations from predicted arrival times.',
    ].join('\n');
  }
  if (result.tool === 'route_profile') {
    if (result.error) return result.error;
    const o = result.overall;
    if (!o.n_valid) return `There are no valid observations for ${result.route} with ${result.filter_label}. ${result.coverage_notes.join(' ')}`;
    const f = factsFor(intent, result);
    const lines = [
      `**${result.route}** (${result.borough}, ${result.type}) for **${result.filter_label}**:`,
      `- Mean expected schedule deviation ${mins(o.mean_dev_min)}; ${pct(o.late5_share)} of observations more than 5 min late`,
      `- Evidence base: ${num(o.n_valid)} valid observations on ${o.n_days} day(s), ${num(result.vehicle_days)} vehicle-days; ${pct(o.missing_time_share)} of raw snapshots lacked a predicted or scheduled time`,
      ...result.by_direction.map((r) => `- ${dirText(r)}: ${mins(r.mean_dev_min)} mean, ${pct(r.late5_share)} over 5 min late (${num(r.n_valid)} obs)`),
      `- Highest hourly mean: ${f.hour_with_highest_mean_deviation}`,
    ];
    if (result.worst_stops.length) lines.push(`- Stops with the highest mean: ${f.stops_with_highest_mean_deviation.join('; ')}`);
    if (intent === 'evidence') lines.push(`The evidence panel lists ${result.records.length} sampled source records with their row references, plus the filters and calculations used.`);
    if (result.coverage_notes.length) lines.push(`Note: ${result.coverage_notes.join(' ')}`);
    return lines.join('\n');
  }
  if (result.tool === 'coverage') {
    const f = factsFor(intent, result);
    return [
      `The assistant uses MTA Bus Time snapshots for ${f.months.join('; ')}.`,
      `- ${f.total_records} raw records; ${f.valid_share} are valid for the deviation measure, ${f.missing_times_share} lack a predicted or scheduled time`,
      `- ${f.routes} routes; ${f.routes_without_valid_records} have no valid records (all are MTA Bus Company routes, mostly in Queens, whose records have no scheduled time)`,
      `- Measure: ${result.measure.formula}. ${result.measure.caveat}`,
      ...(result.coverage_notes.length ? [`Note: ${result.coverage_notes.join(' ')}`] : []),
    ].join('\n');
  }
  return '';
}

export function causeAnswer(profiles) {
  const lines = [
    "The data can't establish why these buses were delayed. It holds bus positions, predicted arrival times and scheduled times, but nothing on traffic, incidents, weather, roadworks, passenger boarding or operator and vehicle issues.",
  ];
  const ok = profiles.filter((p) => !p.error && p.overall.n_valid);
  if (ok.length) {
    lines.push('What it can show is when and where the expected deviation builds up:');
    for (const p of ok.slice(0, 3)) {
      const f = factsFor('cause', p);
      lines.push(`- **${p.route}**: highest hourly mean at ${f.hour_with_highest_mean_deviation}; highest stop means at ${f.stops_with_highest_mean_deviation.slice(0, 2).join('; ') || 'n/a'}`);
    }
  }
  lines.push('To investigate causes you would need:');
  for (const x of CAUSE_EVIDENCE_NEEDED.slice(0, 5)) lines.push(`- ${x}`);
  return lines.join('\n');
}

// ------------------------------------------------------------------ grounding (shared with the browser)
export { groundingCheck, checkNarration, rejectionReason } from '../public/shared/grounding.js';
import { checkNarration } from '../public/shared/grounding.js';

const NARRATE_SYSTEM = `You are the Transit Route Evidence Assistant. You help transport planners review bus routes.
Write a short answer (at most 110 words) to the planner's question using ONLY the FACTS JSON.
Rules:
- Copy numbers exactly as written in FACTS. Never calculate, round or invent numbers.
- Call the measure "expected schedule deviation" (predicted arrival minus scheduled time). Never call it a confirmed or observed delay.
- Do not guess causes.
- Mention the routes, time window and dates the figures refer to.
- End with one short sentence about a limitation of the evidence.
Plain text, no headings.`;

/** Messages that ask the model to phrase an answer from pre-computed facts (server or browser). */
export function narrateMessages(question, facts) {
  return [
    { role: 'system', content: NARRATE_SYSTEM },
    { role: 'user', content: `QUESTION: ${question}\nFACTS:\n${JSON.stringify(facts)}` },
  ];
}

/** Server-side model (OpenAI-compatible endpoint). Used for API/CLI evaluation and mode "server". */
export async function llmAnswer(question, facts, { mustMention = [] } = {}) {
  if (!llmEnabled()) return { used: false };
  try {
    const r = await chat(narrateMessages(question, facts), { maxTokens: 260, temperature: 0.2 });
    if (!r || !r.text) return { used: false, error: 'empty response' };
    const c = checkNarration(r.text, facts, question, mustMention);
    return { used: true, where: 'server', ms: r.ms, model: r.model, ...c };
  } catch (e) {
    return { used: false, error: String(e.message || e) };
  }
}
