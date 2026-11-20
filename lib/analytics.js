// Deterministic analytical tools. The language model never computes numbers:
// it only chooses which of these tools to run (via the planner) and describes the output.
import { getMeta, getCells, getRouteDetail } from './data.js';

export const LATE_MIN = 5;
export const DEFAULT_MIN_OBS = 50;

// ---------------------------------------------------------------- helpers
export function monthKeyForDate(date) {
  return `mta_${date.slice(2, 4)}${date.slice(5, 7)}`;
}

export function fmtDate(d) {
  const [y, m, day] = d.split('-').map(Number);
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1];
  return `${day} ${mon} ${y}`;
}

export function hoursLabel(h) {
  if (!h) return 'all day';
  const s = String(h.start).padStart(2, '0');
  const e = String(h.end).padStart(2, '0');
  if (h.start === 0 && h.end === 24) return 'all day (00:00-24:00)';
  return `${s}:00-${e}:00`;
}

const MONTH_FULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export function rangesLabel(ranges) {
  if (!ranges || !ranges.length) return 'all available dates';
  return ranges.map((r) => {
    if (r.from === r.to) return fmtDate(r.from);
    const [y1, m1, d1] = r.from.split('-').map(Number);
    const [y2, m2, d2] = r.to.split('-').map(Number);
    const last = new Date(Date.UTC(y2, m2, 0)).getUTCDate();
    if (y1 === y2 && m1 === m2 && d1 === 1 && d2 === last) return `${MONTH_FULL[m1 - 1]} ${y1}`;
    if (y1 === y2 && m1 === m2) return `${d1}-${d2} ${fmtDate(r.from).split(' ')[1]} ${y1}`;
    return `${fmtDate(r.from)} to ${fmtDate(r.to)}`;
  }).join(' and ');
}

export function filterLabel(f) {
  const parts = [rangesLabel(f.ranges), hoursLabel(f.hours)];
  if (f.dayType === 'weekday') parts.push('weekdays only');
  if (f.dayType === 'weekend') parts.push('weekends only');
  if (f.excludeHolidays) parts.push('public holidays excluded');
  if (f.direction === 0 || f.direction === 1) parts.push(`direction ${f.direction}`);
  if (f.borough) parts.push(f.borough === 'Express' ? 'express routes' : `${f.borough} routes`);
  if (f.routes && f.routes.length) parts.push(`routes ${f.routes.join(', ')}`);
  return parts.join(', ');
}

function newAcc() {
  return { n_obs: 0, n_missing: 0, n: 0, sum: 0, sumsq: 0, late5: 0, late10: 0, early1: 0, days: new Set() };
}

function addRow(a, c, i) {
  a.n_obs += c.n_obs[i];
  a.n_missing += c.n_missing[i];
  const n = c.n_valid[i];
  if (n) {
    a.n += n;
    a.sum += c.sum_dev[i];
    a.sumsq += c.sumsq[i];
    a.late5 += c.late5[i];
    a.late10 += c.late10[i];
    a.early1 += c.early1[i];
    a.days.add(c.dayi[i]);
  }
}

function merge(a, b) {
  a.n_obs += b.n_obs; a.n_missing += b.n_missing; a.n += b.n; a.sum += b.sum; a.sumsq += b.sumsq;
  a.late5 += b.late5; a.late10 += b.late10; a.early1 += b.early1;
  for (const d of b.days) a.days.add(d);
  return a;
}

export function finalize(a) {
  const n = a.n;
  const mean = n ? a.sum / n : null;
  const variance = n > 1 ? Math.max(0, (a.sumsq - n * mean * mean) / (n - 1)) : null;
  const sd = variance === null ? null : Math.sqrt(variance);
  const se = sd === null ? null : sd / Math.sqrt(n);
  return {
    n_valid: n,
    n_obs: a.n_obs,
    n_missing_time: a.n_missing,
    n_days: a.days.size,
    mean_dev_min: mean === null ? null : round(mean, 2),
    sd_min: sd === null ? null : round(sd, 2),
    ci95_min: se === null ? null : round(1.96 * se, 2),
    late5_share: n ? round(a.late5 / n, 4) : null,
    late10_share: n ? round(a.late10 / n, 4) : null,
    early1_share: n ? round(a.early1 / n, 4) : null,
    missing_time_share: a.n_obs ? round(a.n_missing / a.n_obs, 4) : null,
  };
}

export function round(x, d = 2) {
  if (x === null || x === undefined || Number.isNaN(x)) return null;
  const p = 10 ** d;
  return Math.round(x * p) / p;
}

// ---------------------------------------------------------------- filters
// filter = { ranges:[{from,to}], hours:{start,end}, dayType:'all'|'weekday'|'weekend',
//            excludeHolidays, direction:null|0|1, routes:[names]|null, borough, minObs, metric, topN }
export function resolveFilter(f = {}) {
  const meta = getMeta();
  const dayMask = new Uint8Array(256);
  const ranges = f.ranges && f.ranges.length ? f.ranges : [{ from: meta.firstDate, to: meta.lastDate }];
  let requestedDays = 0;
  const covered = [];
  for (const r of ranges) {
    const from = r.from <= r.to ? r.from : r.to;
    const to = r.from <= r.to ? r.to : r.from;
    for (let d = new Date(from + 'T00:00:00Z'); d <= new Date(to + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) {
      const iso = d.toISOString().slice(0, 10);
      const dow = (d.getUTCDay() + 6) % 7; // 0 = Monday
      if (f.dayType === 'weekday' && dow > 4) continue;
      if (f.dayType === 'weekend' && dow < 5) continue;
      requestedDays++;
      const day = meta.dayByDate.get(iso);
      if (!day) continue;
      if (f.excludeHolidays && day.holiday) continue;
      dayMask[day.i] = 1;
      covered.push(day);
    }
  }
  const hourMask = new Uint8Array(24);
  const h = f.hours || { start: 0, end: 24 };
  if (h.start < h.end) for (let x = h.start; x < h.end; x++) hourMask[x] = 1;
  else { for (let x = h.start; x < 24; x++) hourMask[x] = 1; for (let x = 0; x < h.end; x++) hourMask[x] = 1; }

  let routeSet = null;
  const unknownRoutes = [];
  if (f.routes && f.routes.length) {
    routeSet = new Set();
    for (const name of f.routes) {
      const r = meta.routeByName.get(String(name).toUpperCase());
      if (r) routeSet.add(r.i); else unknownRoutes.push(name);
    }
  }
  const rds = [];
  meta.rd.forEach(([ri, dir], k) => {
    if (dir < 0) return; // direction unknown: excluded from route statistics
    if (routeSet && !routeSet.has(ri)) return;
    if ((f.direction === 0 || f.direction === 1) && dir !== f.direction) return;
    if (f.borough) {
      const r = meta.routes[ri];
      if (f.borough === 'Express' ? r.type !== 'Express' : r.borough !== f.borough) return;
    }
    rds.push(k);
  });
  return { dayMask, hourMask, rds, covered, requestedDays, unknownRoutes, hours: h, ranges };
}

function scan(rf, keyFn) {
  const c = getCells();
  const groups = new Map();
  const total = newAcc();
  for (const rd of rf.rds) {
    const s = c.rdStart[rd];
    if (s < 0) continue;
    const e = c.rdEnd[rd];
    for (let i = s; i < e; i++) {
      if (!rf.dayMask[c.dayi[i]] || !rf.hourMask[c.hour[i]]) continue;
      const k = keyFn(rd, i, c);
      let a = groups.get(k);
      if (!a) { a = newAcc(); groups.set(k, a); }
      addRow(a, c, i);
      addRow(total, c, i);
    }
  }
  return { groups, total };
}

export function rdLabel(rd) {
  const meta = getMeta();
  const [ri, dir] = meta.rd[rd];
  const r = meta.routes[ri];
  const d = r.dirs[String(dir)];
  return { route: r.name, direction: dir, borough: r.borough, type: r.type, towards: d ? d.dest : null, from: d ? d.origin : null };
}

export function coverageNote(rf) {
  const meta = getMeta();
  const notes = [];
  if (!rf.covered.length) {
    notes.push(`None of the requested dates are in the dataset. Available: ${meta.months.map((m) => `${m.label} (${fmtDate(m.first)} to ${fmtDate(m.last)})`).join(', ')}.`);
  } else if (rf.covered.length < rf.requestedDays) {
    notes.push(`${rf.requestedDays - rf.covered.length} of ${rf.requestedDays} requested days are not in the dataset and were skipped.`);
  }
  if (rf.unknownRoutes.length) notes.push(`Route(s) not found in the dataset: ${rf.unknownRoutes.join(', ')}.`);
  const hol = rf.covered.filter((d) => d.holiday);
  if (hol.length) notes.push(`Includes public holiday(s): ${hol.map((d) => `${fmtDate(d.date)} (${d.holiday})`).join(', ')}.`);
  return notes;
}

// ---------------------------------------------------------------- tools
export function rankRoutes(f) {
  const meta = getMeta();
  const rf = resolveFilter(f);
  const minObs = f.minObs ?? DEFAULT_MIN_OBS;
  const metric = f.metric === 'late5' ? 'late5_share' : 'mean_dev_min';
  const byRoute = !!f.combineDirections;
  const { groups, total } = scan(rf, (rd) => (byRoute ? meta.rd[rd][0] : rd));
  const rows = [];
  let insufficient = 0;
  for (const [k, a] of groups) {
    const s = finalize(a);
    if (s.n_valid < minObs) { insufficient++; continue; }
    const label = byRoute ? { route: meta.routes[k].name, direction: 'both', borough: meta.routes[k].borough, type: meta.routes[k].type } : rdLabel(k);
    rows.push({ ...label, ...s });
  }
  rows.sort((x, y) => (y[metric] - x[metric]) || (y.n_valid - x.n_valid));
  rows.forEach((r, i) => { r.rank = i + 1; });
  const topN = f.topN || 10;
  return {
    tool: 'rank_routes',
    filter: f,
    filter_label: filterLabel(f),
    metric,
    min_obs: minObs,
    rows: rows.slice(0, topN),
    n_ranked: rows.length,
    n_insufficient: insufficient,
    overall: finalize(total),
    days_covered: rf.covered.map((d) => d.date),
    coverage_notes: coverageNote(rf),
  };
}

export function routeStats(f) {
  const rf = resolveFilter(f);
  const { groups, total } = scan(rf, (rd) => rd);
  const byDir = [...groups.entries()].map(([rd, a]) => ({ ...rdLabel(rd), ...finalize(a) }))
    .sort((a, b) => a.direction - b.direction);
  return { rf, byDir, total: finalize(total) };
}

export function compareWindows(base, windows) {
  // windows: [{label, ...filterOverrides}] -> same route(s), different filters
  const out = windows.map((w) => {
    const f = { ...base, ...w, label: undefined };
    const { rf, byDir, total } = routeStats(f);
    return { label: w.label, filter_label: filterLabel(f), dates_label: rangesLabel(f.ranges), stats: total, by_direction: byDir, coverage_notes: coverageNote(rf) };
  });
  let diff = null;
  if (out.length === 2 && out[0].stats.n_valid && out[1].stats.n_valid) {
    const a = out[0].stats, b = out[1].stats;
    const seA = a.ci95_min / 1.96, seB = b.ci95_min / 1.96;
    diff = {
      mean_dev_min: round(b.mean_dev_min - a.mean_dev_min, 2),
      ci95_min: round(1.96 * Math.sqrt(seA * seA + seB * seB), 2),
      late5_share_pts: round((b.late5_share - a.late5_share) * 100, 1),
      direction: b.mean_dev_min > a.mean_dev_min ? `${out[1].label} higher` : `${out[0].label} higher`,
    };
  }
  return { tool: 'compare_windows', base_filter: base, windows: out, difference_b_minus_a: diff };
}

function periodsOverlapping(hours) {
  const meta = getMeta();
  const mask = new Uint8Array(24);
  if (hours.start < hours.end) for (let x = hours.start; x < hours.end; x++) mask[x] = 1;
  else { for (let x = hours.start; x < 24; x++) mask[x] = 1; for (let x = 0; x < hours.end; x++) mask[x] = 1; }
  return meta.periods.map((p, i) => ({ i, key: p.key, label: p.label, on: [...Array(p.end - p.start)].some((_, k) => mask[p.start + k]) })).filter((p) => p.on);
}

function histQuantile(counts, edges, q) {
  const total = counts.reduce((s, x) => s + x, 0);
  if (!total) return null;
  let cum = 0;
  for (let b = 0; b < counts.length; b++) {
    if (cum + counts[b] >= q * total) {
      const lo = edges[b] ?? edges[b + 1] - 1;
      const hi = edges[b + 1] ?? edges[b] + 1;
      const frac = counts[b] ? (q * total - cum) / counts[b] : 0;
      return round(lo + frac * (hi - lo), 1);
    }
    cum += counts[b];
  }
  return null;
}

export function routeProfile(f, { evidenceLimit = 12 } = {}) {
  const meta = getMeta();
  const routeName = f.routes && f.routes[0];
  const r = routeName ? meta.routeByName.get(String(routeName).toUpperCase()) : null;
  if (!r) return { tool: 'route_profile', error: `Route ${routeName || '(none)'} was not found in the dataset.`, filter: f };
  const fx = { ...f, routes: [r.name] };
  const { rf, byDir, total } = routeStats(fx);

  // hourly profile over all 24 hours for the same dates (context for the selected window)
  const rfAll = resolveFilter({ ...fx, hours: { start: 0, end: 24 } });
  const hourly = scan(rfAll, (rd, i, c) => c.hour[i]).groups;
  const hourlyProfile = [...Array(24)].map((_, h) => {
    const a = hourly.get(h);
    const s = a ? finalize(a) : null;
    return { hour: h, n_valid: s ? s.n_valid : 0, mean_dev_min: s ? s.mean_dev_min : null, late5_share: s ? s.late5_share : null, selected: !!rf.hourMask[h] };
  });
  const daily = scan(rf, (rd, i, c) => c.dayi[i]).groups;
  const dailySeries = [...daily.entries()].sort((a, b) => a[0] - b[0]).map(([di, a]) => {
    const s = finalize(a);
    return { date: meta.dayByIndex.get(di).date, n_valid: s.n_valid, mean_dev_min: s.mean_dev_min, late5_share: s.late5_share };
  });

  const detail = getRouteDetail(r.i);
  const months = [...new Set(rf.covered.map((d) => monthKeyForDate(d.date)))];
  const periods = periodsOverlapping(rf.hours);
  const dirOk = (d) => !(f.direction === 0 || f.direction === 1) || d === f.direction;

  // distribution (1-minute bins) for overlapping months x periods
  const edges = meta.hist_edges;
  const hist = new Array(edges.length - 1).fill(0);
  if (detail) for (const [d, byMonth] of Object.entries(detail.hist)) {
    if (!dirOk(Number(d))) continue;
    for (const mk of months) for (const p of periods) {
      const arr = byMonth[mk] && byMonth[mk][p.key];
      if (arr) arr.forEach((x, b) => { hist[b] += x; });
    }
  }

  // stop profile
  let stops = [];
  if (detail) {
    const acc = new Map();
    const monthSet = new Set(months), periodSet = new Set(periods.map((p) => p.i));
    for (const [si, mk, p, n, sd, l5] of detail.stop_stats.rows) {
      if (!monthSet.has(mk) || !periodSet.has(p)) continue;
      const s = detail.stops.rows[si];
      if (!dirOk(s[0])) continue;
      const a = acc.get(si) || { n: 0, sum: 0, late5: 0 };
      a.n += n; a.sum += sd; a.late5 += l5;
      acc.set(si, a);
    }
    stops = [...acc.entries()].map(([si, a]) => {
      const s = detail.stops.rows[si];
      return { direction: s[0], seq: s[1], stop: s[2], km_from_origin: s[5], n_valid: a.n, mean_dev_min: round(a.sum / a.n, 2), late5_share: round(a.late5 / a.n, 4) };
    });
  }
  const stopsReliable = stops.filter((s) => s.n_valid >= 20);
  const worstStops = [...stopsReliable].sort((a, b) => b.mean_dev_min - a.mean_dev_min).slice(0, 8);

  // sampled source records matching the filter
  let records = [];
  if (detail) {
    const cols = detail.evidence.cols;
    const ix = Object.fromEntries(cols.map((c, i) => [c, i]));
    const match = detail.evidence.rows.filter((e) => rf.dayMask[e[ix.dayi]] && rf.hourMask[e[ix.hour]] && dirOk(e[ix.dir]));
    const rand = match.filter((e) => e[ix.kind] === 'random');
    const largest = match.filter((e) => e[ix.kind] === 'largest').sort((a, b) => b[ix.dev_min] - a[ix.dev_min]);
    const pickEvenly = (arr, k) => (arr.length <= k ? arr : [...Array(k)].map((_, j) => arr[Math.floor((j * arr.length) / k)]));
    const half = Math.ceil(evidenceLimit / 2);
    records = [...pickEvenly(rand, half), ...largest.slice(0, evidenceLimit - Math.min(half, rand.length))]
      .map((e) => Object.fromEntries(cols.filter((c) => c !== 'dayi').map((c) => [c, e[ix[c]]])));
    records.sample_pool = { random: rand.length, largest: largest.length };
  }
  let vehicleDays = 0;
  if (detail) for (const [d, di, n] of detail.vehicle_days) if (dirOk(d) && rf.dayMask[di]) vehicleDays += n;

  return {
    tool: 'route_profile',
    route: r.name,
    borough: r.borough,
    type: r.type,
    directions: r.dirs,
    filter: fx,
    filter_label: filterLabel(fx),
    overall: total,
    by_direction: byDir,
    hourly_profile: hourlyProfile,
    daily: dailySeries,
    distribution: {
      edges, counts: hist, months: months.map((k) => (meta.months.find((m) => m.key === k) || { label: k }).label), periods: periods.map((p) => p.label),
      approx_median_min: histQuantile(hist, edges, 0.5), approx_p90_min: histQuantile(hist, edges, 0.9),
      note: 'Distribution and stop profile use whole months and whole periods that overlap the selection (1-minute bins).',
    },
    worst_stops: worstStops,
    stop_count: stops.length,
    records,
    record_pool: records.sample_pool || { random: 0, largest: 0 },
    vehicle_days: vehicleDays,
    days_covered: rf.covered.map((d) => d.date),
    coverage_notes: coverageNote(rf),
  };
}

export function coverage(f = {}) {
  const meta = getMeta();
  const rf = resolveFilter(f);
  const st = meta.status_total;
  const total = Object.values(st).reduce((s, x) => s + x, 0);
  return {
    tool: 'coverage',
    months: meta.months.map((m) => ({ label: m.label, first: m.first, last: m.last, n_days: m.n_days, rows: m.rows_parsed })),
    n_days: meta.days.length,
    rows_total: total,
    status_shares: Object.fromEntries(Object.entries(st).map(([k, v]) => [k, round(v / total, 4)])),
    status_counts: st,
    routes_total: meta.routes.length,
    routes_without_valid_records: meta.routes_without_valid_records,
    requested: f.ranges ? { requested_days: rf.requestedDays, covered_days: rf.covered.length } : null,
    coverage_notes: f.ranges ? coverageNote(rf) : [],
    measure: meta.measure,
  };
}
