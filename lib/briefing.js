// Builds a structured planner briefing from deterministic tool output.
import { rankRoutes, routeProfile, coverage, filterLabel } from './analytics.js';
import { factsFor, llmAnswer, narrateMessages, mins, pct, num, titleCase, LIMITATIONS, CAUSE_EVIDENCE_NEEDED } from './narrate.js';
import { llmEnabled } from './llm.js';
import { getMeta } from './data.js';

// mode: 'template' | 'browser' (returns b.narration for the browser model) | 'server' (LLM_BASE_URL)
export async function buildBriefing(filter, { question = 'Prepare a briefing for a transport planner.', topN = 8, detailRoutes = 3, mode = 'template' } = {}) {
  const meta = getMeta();
  const rank = rankRoutes({ ...filter, topN });
  const sections = [];
  for (const row of rank.rows.slice(0, detailRoutes)) {
    const p = routeProfile({ ...filter, routes: [row.route], direction: row.direction, topN: undefined, borough: undefined }, { evidenceLimit: 6 });
    const peak = [...p.hourly_profile].filter((h) => h.n_valid >= 30).sort((a, b) => b.mean_dev_min - a.mean_dev_min)[0];
    const highDays = p.daily.filter((d) => d.mean_dev_min !== null && d.mean_dev_min > 5).length;
    sections.push({
      route: row.route,
      direction: row.direction,
      towards: titleCase(row.towards),
      borough: row.borough,
      type: row.type,
      stats: p.overall,
      peak_hour: peak ? { hour: peak.hour, mean_dev_min: peak.mean_dev_min } : null,
      days_over_5_min: highDays,
      days_total: p.daily.length,
      worst_stops: p.worst_stops.slice(0, 3),
      distribution: { median: p.distribution.approx_median_min, p90: p.distribution.approx_p90_min },
      evidence_refs: p.records.map((r) => ({ id: r.id, recorded: r.recorded, next_stop: r.next_stop, dev_min: r.dev_min, kind: r.kind })),
    });
  }
  const cov = coverage(filter);
  const quality = [
    ...rank.coverage_notes,
    `${pct(rank.overall.missing_time_share)} of raw snapshots in this window lacked a predicted or scheduled time and were excluded.`,
    `${rank.n_insufficient} route-directions had fewer than ${rank.min_obs} valid observations and were not ranked.`,
    `${cov.routes_without_valid_records.length} routes have no valid records at all and cannot be ranked: all are MTA Bus Company routes (for example ${cov.routes_without_valid_records.slice(0, 4).join(', ')}), whose records carry no scheduled time.`,
  ];
  const questions = [];
  for (const s of sections) {
    const stop = s.worst_stops[0];
    if (stop) questions.push(`${s.route} (dir ${s.direction}): do AVL actual-arrival records confirm the deviation around ${titleCase(stop.stop)}${stop.seq === 0 ? ' (first stop - possibly a layover effect)' : ''}?`);
    if (s.days_total > 1) questions.push(`${s.route} (dir ${s.direction}): the daily mean exceeded 5 minutes on ${s.days_over_5_min} of ${s.days_total} days - is the pattern recurrent or tied to specific dates?`);
  }
  questions.push('What do traffic-speed, incident, roadworks and weather records show for these corridors and hours?');
  questions.push('Do ridership or boarding counts indicate dwell-time pressure on the shortlisted routes?');
  questions.push('Have the schedules or routings of these routes changed since 2017?');

  const top = rank.rows[0];
  let summary = top ? `For ${rank.filter_label}, ${rank.n_ranked} route-directions had enough observations to rank. ` +
    `The highest mean expected schedule deviation was on ${top.route} (dir ${top.direction}) at ${mins(top.mean_dev_min)}, with ${pct(top.late5_share)} of ${num(top.n_valid)} observations more than 5 minutes late. ` +
    `Across all routes the mean was ${mins(rank.overall.mean_dev_min)}. These figures compare predicted with scheduled arrivals and are a shortlist for human review, not confirmed delays.`
    : `No routes could be ranked for ${rank.filter_label}. ${rank.coverage_notes.join(' ')}`;
  let model = { used: false };
  let narration = null;
  const summaryQuestion = `${question} Write a 3-sentence executive summary.`;
  if (top && mode === 'server' && llmEnabled()) {
    model = await llmAnswer(summaryQuestion, factsFor('rank', rank), { mustMention: [top.route] });
    if (model.used && model.grounded) summary = model.text;
  } else if (top && mode === 'browser') {
    const facts = factsFor('rank', rank);
    narration = { messages: narrateMessages(summaryQuestion, facts), facts, mustMention: [top.route], question: summaryQuestion, maxNewTokens: 260 };
  }
  const b = {
    title: 'Route review briefing - expected schedule deviation',
    scope: rank.filter_label,
    generated: new Date().toISOString(),
    prepared_for: 'Transport planner - for human review',
    source: meta.source,
    summary,
    summary_source: model.used && model.grounded ? `model (${model.model}), grounding check passed` : (model.used ? 'template (model output failed the grounding check)' : 'template'),
    findings: rank.rows,
    ranked_by: rank.metric,
    min_obs: rank.min_obs,
    overall: rank.overall,
    sections,
    data_quality: quality,
    limitations: LIMITATIONS,
    questions,
    evidence_needed: CAUSE_EVIDENCE_NEEDED,
    methodology: [
      `Measure: ${meta.measure.formula}.`,
      `Valid records: ${meta.measure.valid_rule}.`,
      meta.measure.time_basis,
      'Means, shares and approximate 95% intervals (1.96 x standard error) are computed from additive hourly aggregates of every valid record.',
      'Medians/90th percentiles are approximate (1-minute histogram bins over the whole months and periods that overlap the selection).',
      'Evidence records are a sample: one random record per route, direction, day and period, plus the three largest deviations per route, direction and day.',
    ],
    model,
    narration,
  };
  b.markdown = toMarkdown(b);
  return b;
}

export function toMarkdown(b) {
  const L = [];
  L.push(`# ${b.title}`, '', `**Scope:** ${b.scope}  `, `**Prepared for:** ${b.prepared_for}  `, `**Generated:** ${b.generated}  `, `**Source:** ${b.source}`, '');
  L.push('## Summary', '', b.summary, '', `_Summary source: ${b.summary_source}_`, '');
  L.push('## Findings', '', '| Rank | Route | Direction | Mean deviation | > 5 min late | Observations | Days | 95% interval |', '|---|---|---|---|---|---|---|---|');
  for (const r of b.findings) L.push(`| ${r.rank} | ${r.route} | ${r.direction} (towards ${titleCase(r.towards || '')}) | ${mins(r.mean_dev_min)} | ${pct(r.late5_share)} | ${num(r.n_valid)} | ${r.n_days} | ±${r.ci95_min} min |`);
  L.push('');
  for (const s of b.sections) {
    L.push(`### ${s.route} - direction ${s.direction} (towards ${s.towards})`, '');
    L.push(`- Mean ${mins(s.stats.mean_dev_min)}, ${pct(s.stats.late5_share)} more than 5 min late, ${num(s.stats.n_valid)} observations on ${s.stats.n_days} days`);
    if (s.peak_hour) L.push(`- Highest hourly mean: ${String(s.peak_hour.hour).padStart(2, '0')}:00 (${mins(s.peak_hour.mean_dev_min)})`);
    if (s.worst_stops.length) L.push(`- Stops with highest mean: ${s.worst_stops.map((x) => `${titleCase(x.stop)} (${mins(x.mean_dev_min)}, n=${x.n_valid})`).join('; ')}`);
    L.push(`- Approximate median ${s.distribution.median ?? 'n/a'} min, 90th percentile ${s.distribution.p90 ?? 'n/a'} min`);
    L.push('- Evidence references:');
    for (const e of s.evidence_refs) L.push(`  - \`${e.id}\` ${e.recorded}, next stop ${titleCase(e.next_stop)}, ${mins(e.dev_min)} (${e.kind})`);
    L.push('');
  }
  L.push('## Data quality', '', ...b.data_quality.map((x) => `- ${x}`), '');
  L.push('## Limitations', '', ...b.limitations.map((x) => `- ${x}`), '');
  L.push('## Questions for further investigation', '', ...b.questions.map((x) => `- ${x}`), '');
  L.push('## Additional evidence needed', '', ...b.evidence_needed.map((x) => `- ${x}`), '');
  L.push('## Methodology', '', ...b.methodology.map((x) => `- ${x}`), '');
  return L.join('\n');
}
