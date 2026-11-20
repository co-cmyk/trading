// Turns a user message (+ conversation context) into a validated analysis plan.
// Two layers:
//   1. ruleParse  - deterministic extraction of routes, dates, hours, intent (always runs)
//   2. llmParse   - Qwen3.5-2B returns JSON for paraphrases the rules miss (optional)
// The merged plan is validated against the dataset before any tool runs.
import { getMeta } from './data.js';
import { chatJSON, llmEnabled } from './llm.js';

const MONTHS = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11,
  november: 11, dec: 12, december: 12,
};
const MONTH_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
export const PERIOD_HOURS = {
  am_peak: { start: 6, end: 10, label: 'morning peak (06:00-10:00)' },
  midday: { start: 10, end: 16, label: 'midday (10:00-16:00)' },
  pm_peak: { start: 16, end: 20, label: 'evening peak (16:00-20:00)' },
  evening: { start: 20, end: 24, label: 'evening (20:00-24:00)' },
  night: { start: 0, end: 6, label: 'night / early morning (00:00-06:00)' },
  all: { start: 0, end: 24, label: 'all day' },
};
const BOROUGHS = [['staten island', 'Staten Island'], ['bronx', 'Bronx'], ['brooklyn', 'Brooklyn'], ['manhattan', 'Manhattan'], ['queens', 'Queens'], ['express', 'Express']];
const WORD_NUM = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, fifteen: 15, twenty: 20 };

const pad = (n) => String(n).padStart(2, '0');
const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

function monthNum(tok) {
  const t = tok.toLowerCase().replace(/\.$/, '');
  return MONTHS[t] || MONTHS[t.slice(0, 3)] || null;
}

function validDate(y, m, d) {
  return m >= 1 && m <= 12 && d >= 1 && d <= lastDay(y, m);
}

// ------------------------------------------------------------------ dates
export function parseDates(text, ctx = {}) {
  let t = ` ${text} `;
  const out = { ranges: [], source: null, consumed: [] };
  const take = (re, fn) => {
    t = t.replace(re, (...m) => { const r = fn(...m); if (r !== false) { out.consumed.push(m[0]); return ' '; } return m[0]; });
  };
  const defaultYear = 2017;

  // explicit ISO dates
  const isoDates = [];
  take(/\b(20\d\d)-(\d{1,2})-(\d{1,2})\b/g, (m, y, mo, d) => { if (!validDate(+y, +mo, +d)) return false; isoDates.push(iso(+y, +mo, +d)); });
  if (isoDates.length >= 2) { out.ranges.push({ from: isoDates[0], to: isoDates[1] }); out.source = 'explicit'; }
  else if (isoDates.length === 1) {
    const isWeek = new RegExp('week\\s+(?:of|starting|beginning|commencing)\\s+' + isoDates[0]).test(text.toLowerCase());
    out.ranges.push(isWeek ? weekRange(isoDates[0]) : { from: isoDates[0], to: isoDates[0] });
    out.source = 'explicit';
  }

  // "Oct 2 to Oct 6, 2017" / "October 2-6 2017"
  take(new RegExp(`\\b${MONTH_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\s*(?:-|–|to|until|through|thru|and)\\s*(?:${MONTH_RE}\\.?\\s+)?(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s*(20\\d\\d))?\\b`, 'gi'),
    (m, m1, d1, m2, d2, y) => {
      const y0 = y ? +y : defaultYear, a = monthNum(m1), b = m2 ? monthNum(m2) : a;
      if (!validDate(y0, a, +d1) || !validDate(y0, b, +d2)) return false;
      out.ranges.push({ from: iso(y0, a, +d1), to: iso(y0, b, +d2) }); out.source = 'explicit';
    });
  // "2-6 October 2017" / "2 to 6 Oct"
  take(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s*(?:-|–|to|until|and)\\s*(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_RE}\\.?(?:,?\\s*(20\\d\\d))?\\b`, 'gi'),
    (m, d1, d2, mo, y) => {
      const y0 = y ? +y : defaultYear, a = monthNum(mo);
      if (!validDate(y0, a, +d1) || !validDate(y0, a, +d2)) return false;
      out.ranges.push({ from: iso(y0, a, +d1), to: iso(y0, a, +d2) }); out.source = 'explicit';
    });
  // single days: "week of October 2", "on Oct 5 2017", "5 October"
  take(new RegExp(`\\b(week\\s+(?:of|starting|beginning|commencing)\\s+)?${MONTH_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s*(20\\d\\d))?\\b`, 'gi'),
    (m, wk, mo, d, y) => {
      const y0 = y ? +y : defaultYear, a = monthNum(mo);
      if (/^may$/i.test(mo) && !y && !wk) return false;
      if (!validDate(y0, a, +d)) return false;
      const day = iso(y0, a, +d);
      out.ranges.push(wk ? weekRange(day) : { from: day, to: day }); out.source = 'explicit';
    });
  take(new RegExp(`\\b(week\\s+(?:of|starting|beginning|commencing)\\s+)?(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_RE}\\.?(?:,?\\s*(20\\d\\d))?\\b`, 'gi'),
    (m, wk, d, mo, y) => {
      const y0 = y ? +y : defaultYear, a = monthNum(mo);
      if (!validDate(y0, a, +d)) return false;
      const day = iso(y0, a, +d);
      out.ranges.push(wk ? weekRange(day) : { from: day, to: day }); out.source = 'explicit';
    });
  // month spans: "from June to October"
  take(new RegExp(`\\b(?:from|between)\\s+${MONTH_RE}\\s+(?:(20\\d\\d)\\s+)?(?:to|and|until|through|-)\\s+${MONTH_RE}(?:\\s+(20\\d\\d))?\\b`, 'gi'),
    (m, m1, y1, m2, y2) => {
      const a = monthNum(m1), b = monthNum(m2), ya = +(y1 || y2 || defaultYear), yb = +(y2 || y1 || defaultYear);
      out.ranges.push({ from: iso(ya, a, 1), to: iso(yb, b, lastDay(yb, b)) }); out.source = 'explicit';
    });
  // whole months: "October 2017", "in December"
  take(new RegExp(`\\b(in\\s+|during\\s+|for\\s+)?${MONTH_RE}\\b(?:\\s+(20\\d\\d))?`, 'gi'),
    (m, pre, mo, y) => {
      const low = mo.toLowerCase();
      if ((low === 'may' || low === 'march' || low === 'mar') && !pre && !y) return false; // common words
      const a = monthNum(mo), y0 = y ? +y : defaultYear;
      out.ranges.push({ from: iso(y0, a, 1), to: iso(y0, a, lastDay(y0, a)) }); out.source = 'explicit';
    });

  const low = t.toLowerCase();
  if (!out.ranges.length) {
    if (/\b(selected|chosen|current)\s+(week|dates?|period|range|days?|selection)\b|\bthe selection\b|\bthis week\b|\bthat week\b|\bsame (week|dates|period)\b/.test(low)) {
      if (ctx.selection && ctx.selection.from) { out.ranges.push({ from: ctx.selection.from, to: ctx.selection.to }); out.source = 'selected'; }
      else out.source = 'selected_missing';
    } else if (/\b(all|every|entire|whole|full)\s+(the\s+)?(available\s+)?(dates|days|data|dataset|months|period|record)\b|\ball available\b|\bacross the (whole |entire )?dataset\b|\boverall\b|\bany date\b/.test(low)) {
      out.source = 'all';
    } else if (/\b20(1[0-9]|2[0-9])\b/.test(low)) {
      const y = +low.match(/\b(20\d\d)\b/)[1];
      out.ranges.push({ from: iso(y, 1, 1), to: iso(y, 12, 31) }); out.source = 'explicit';
    }
  }
  out.rest = t;
  return out;
}

function weekRange(day) {
  const d = new Date(day + 'T00:00:00Z');
  const dow = (d.getUTCDay() + 6) % 7;
  const mon = new Date(d); mon.setUTCDate(d.getUTCDate() - dow);
  const sun = new Date(mon); sun.setUTCDate(mon.getUTCDate() + 6);
  return { from: mon.toISOString().slice(0, 10), to: sun.toISOString().slice(0, 10) };
}

// ------------------------------------------------------------------ hours
export function parseHours(text) {
  let t = ` ${text.toLowerCase()} `.replace(/a\.m\.?/g, 'am').replace(/p\.m\.?/g, 'pm').replace(/(\d)\s*o'?clock/g, '$1');
  const found = [];
  const ctxPM = /\b(evening|afternoon|pm|night)\b/.test(t);
  const hourish = /\b(hour|hours|am|pm|morning|evening|afternoon|peak|rush|between|from|o'clock)\b|\d:\d\d/.test(t);
  const re = /(between|from)?\s*\b(\d{1,2})(?::(\d{2}))?\s*(am|pm|h)?\s*(?:-|–|to|and|until|till)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm|h)?\b/g;
  let m;
  while ((m = re.exec(t))) {
    const [, pre, h1s, m1, s1, h2s, m2, s2] = m;
    let h1 = +h1s, h2 = +h2s;
    if (h1 > 24 || h2 > 24) continue;
    if (!(s1 || s2 || m1 || m2 || pre || hourish)) continue;
    const suf2 = s2 === 'h' ? null : s2, suf1 = s1 === 'h' ? (null) : s1;
    if (suf2 === 'pm' && h2 < 12) h2 += 12;
    if (suf2 === 'am' && h2 === 12) h2 = 0;
    if (suf1 === 'pm' && h1 < 12) h1 += 12;
    if (suf1 === 'am' && h1 === 12) h1 = 0;
    if (!suf1 && suf2 === 'pm' && h1 < 12 && h1 + 12 <= h2) h1 += 12;
    if (!suf1 && !suf2 && ctxPM && h1 < 12 && h2 <= 12 && h1 < h2 && !/morning|am peak/.test(t)) { h1 += 12; h2 += 12; }
    if (m2 && +m2 > 0) h2 += 1;
    if (h2 === 0) h2 = 24;
    if (h1 === h2) continue;
    found.push({ start: h1, end: Math.min(24, h2), source: 'explicit', text: m[0].trim() });
  }
  // single hour: "at 8am", "the 8am hour"
  if (!found.length) {
    const s = t.match(/\b(?:at|around|the)\s+(\d{1,2})\s*(am|pm)\b/);
    if (s) { let h = +s[1]; if (s[2] === 'pm' && h < 12) h += 12; if (s[2] === 'am' && h === 12) h = 0; found.push({ start: h, end: h + 1, source: 'explicit', text: s[0].trim() }); }
  }
  const periods = [];
  const P = (re, key, vague = false) => { if (re.test(t)) periods.push({ key, vague }); };
  P(/\b(morning|am)\s+(peak|rush(\s*hours?)?)\b|\bmorning commute\b|\bam\s+peak\b/, 'am_peak');
  P(/\b(evening|afternoon|pm)\s+(peak|rush(\s*hours?)?)\b|\bevening commute\b|\bpm\s+peak\b/, 'pm_peak');
  P(/\bmidday\b|\bmid-day\b|\boff[- ]peak\b/, 'midday');
  P(/\b(overnight|night|early morning|late night)\b/, 'night');
  P(/\blate evening\b/, 'evening');
  P(/\ball day\b|\bwhole day\b|\b24 hours\b|\bany time\b|\ball hours\b/, 'all');
  if (!periods.some((p) => p.key === 'am_peak') && /\bmornings?\b/.test(t) && !/early morning/.test(t)) periods.push({ key: 'am_peak', vague: true });
  if (!periods.some((p) => p.key === 'pm_peak') && /\b(evenings?|afternoons?)\b/.test(t) && !/late evening/.test(t)) periods.push({ key: 'pm_peak', vague: true });
  return { explicit: found, periods };
}

// ------------------------------------------------------------------ routes
export function parseRoutes(text) {
  const meta = getMeta();
  const routes = [];
  const re = /\b([a-z]{1,3})\s?(\d{1,3})([a-z]?)(?:\s*[- ]?\s*(sbs|select(?:\s+bus)?(?:\s+service)?))?\b/gi;
  let m;
  while ((m = re.exec(text))) {
    const base = `${m[1]}${m[2]}${m[3] || ''}`.toUpperCase();
    const cands = m[4] ? [`${base}-SBS`, base] : [base];
    for (const c of cands) {
      const r = meta.routeByName.get(c);
      if (r) { if (!routes.includes(r.name)) routes.push(r.name); break; }
    }
  }
  // tokens that look like routes but are not in the data (e.g. "Z99")
  const unknown = [];
  const re2 = /\b(?:route|bus|line)s?\s+([a-z]{1,3}\d{1,3}[a-z]?(?:-sbs)?)\b/gi;
  while ((m = re2.exec(text))) {
    const tok = m[1].toUpperCase();
    if (!meta.routeByName.get(tok) && !routes.includes(tok)) unknown.push(tok);
  }
  return { routes, unknown };
}

// ------------------------------------------------------------------ intent
export function detectIntent(text) {
  const t = text.toLowerCase();
  if (/\bbrief(ing)?\b|\breport\b|\bmemo\b|\bsummary for\b|\bwrite[- ]?up\b/.test(t)) return 'briefing';
  if (/\bevidence\b|\bsupport(s|ing)?\b|\bjustify\b|\bsource records?\b|\bshow (me )?(the )?(records|data|observations)\b/.test(t)) return 'evidence';
  if (/\bwhy\b|\bcause[sd]?\b|\breasons?\b|\bwhat (made|makes)\b|\bexplain (the )?delay/.test(t)) return 'cause';
  if (/\bcompare\b|\bcomparison\b|\bversus\b|\bvs\.?\b|\bdifference between\b|\bcompared (to|with)\b/.test(t)) return 'compare';
  if (/\b(what|which) (data|dates|months)\b|\bcoverage\b|\bdata quality\b|\bhow many (records|observations|rows)\b|\bdate range\b|\bwhat does the data\b|\bmissing data\b/.test(t)) return 'coverage';
  if (/\bwhich routes?\b|\brank(ing)?\b|\blargest\b|\bworst\b|\bhighest\b|\bmost\b|\btop\s*\d*\b|\binvestigate\b|\blongest\b|\bbiggest\b|\broutes? should\b|\blist (the )?routes\b|\bleast reliable\b/.test(t)) return 'rank';
  if (/\bhow (late|often|reliable|punctual|bad)\b|\bperformance\b|\bprofile\b|\bsummar(y|ise|ize)\b|\bstats?\b|\bstatistics\b|\bdeviation\b|\bdelays?\b/.test(t)) return 'route_summary';
  if (/^\s*(hi|hello|hey|help|what can you do)\b/.test(t)) return 'help';
  return null;
}

function parseTopN(text) {
  const t = text.toLowerCase();
  const m = t.match(/\btop\s+(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty)\b/) || t.match(/\b(\d{1,2}|three|five|ten|fifteen|twenty)\s+(?:worst\s+|most\s+\w+\s+)?routes\b/);
  if (!m) return null;
  const n = WORD_NUM[m[1]] || +m[1];
  return n >= 1 && n <= 30 ? n : null;
}

// ------------------------------------------------------------------ rule parse
export function ruleParse(text, ctx = {}) {
  const d = parseDates(text, ctx);
  const h = parseHours(d.rest);
  const r = parseRoutes(text);
  const t = text.toLowerCase();
  const plan = { intent: detectIntent(text), routes: r.routes, unknownRoutes: r.unknown };
  if (d.ranges.length) plan.ranges = d.ranges;
  plan.dateSource = d.source;
  if (h.explicit.length) { plan.hours = { start: h.explicit[0].start, end: h.explicit[0].end }; plan.hoursSource = 'explicit'; }
  else if (h.periods.length) {
    const p = h.periods[0];
    plan.hours = { start: PERIOD_HOURS[p.key].start, end: PERIOD_HOURS[p.key].end };
    plan.hoursSource = p.vague ? 'vague_period' : 'period';
    plan.periodKey = p.key;
  }
  plan.hourCandidates = h.explicit;
  plan.periodCandidates = h.periods;
  if (/\bweekdays?\b|\bmonday to friday\b|\bmon-fri\b|\bworking days?\b|\bschool days?\b/.test(t)) plan.dayType = 'weekday';
  else if (/\bweekends?\b|\bsaturdays? and sundays?\b/.test(t)) plan.dayType = 'weekend';
  if (/\b(exclud\w*|without|no) (public )?holidays?\b/.test(t)) plan.excludeHolidays = true;
  const dm = t.match(/\bdir(?:ection)?\s*([01])\b/);
  if (dm) plan.direction = +dm[1];
  if (/\bboth directions\b/.test(t)) plan.direction = null;
  for (const [k, v] of BOROUGHS) if (new RegExp(`\\b${k}\\b`).test(t)) { plan.borough = v; break; }
  if (/\bshare\b|\bpercent(age)?\b|\bproportion\b|\bhow often\b|\bmore than 5\b|\bover 5\b|\b5\+? ?min/.test(t)) plan.metric = 'late5';
  const n = parseTopN(text);
  if (n) plan.topN = n;
  if (/\b(these|those|this|that|same|the)\s+(routes?|buses|lines?)\b|\bthem\b|\bit\b/.test(t)) plan.refersToPrevious = true;
  if (/\bcombine directions\b|\bboth directions combined\b|\bper route\b/.test(t)) plan.combineDirections = true;

  // compare windows
  if (plan.intent === 'compare' || (/\band\b/.test(t) && plan.intent === null && (h.periods.length > 1 || h.explicit.length > 1))) {
    const w = compareWindowsFrom(text, plan, h, d);
    if (w) plan.compare = w;
  }
  return plan;
}

function compareWindowsFrom(text, plan, h, d) {
  const t = text.toLowerCase();
  if (h.explicit.length >= 2) {
    return [h.explicit[0], h.explicit[1]].map((x) => ({ label: `${pad(x.start)}:00-${pad(x.end)}:00`, hours: { start: x.start, end: x.end } }));
  }
  const keys = [...new Set(h.periods.map((p) => p.key))];
  if (keys.length >= 2) {
    const order = ['night', 'am_peak', 'midday', 'pm_peak', 'evening', 'all'];
    keys.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    return keys.slice(0, 2).map((k) => ({ label: cap(PERIOD_HOURS[k].label), hours: { start: PERIOD_HOURS[k].start, end: PERIOD_HOURS[k].end } }));
  }
  if (/\bweekdays?\b/.test(t) && /\bweekends?\b/.test(t)) {
    delete plan.dayType;
    return [{ label: 'Weekdays', dayType: 'weekday' }, { label: 'Weekends', dayType: 'weekend' }];
  }
  if (d.ranges.length >= 2) {
    const r = d.ranges.slice(0, 2);
    delete plan.ranges;
    return r.map((x) => ({ label: rangeName(x), ranges: [x] }));
  }
  if (plan.routes && plan.routes.length >= 2) return 'routes';
  return null;
}
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function rangeName(x) {
  const [y, m, d] = x.from.split('-').map(Number);
  const [y2, m2, d2] = x.to.split('-').map(Number);
  if (y === y2 && m === m2 && d === 1 && d2 === lastDay(y, m)) return `${MONTH_NAMES[m - 1]} ${y}`;
  return x.from === x.to ? x.from : `${x.from} to ${x.to}`;
}

// ------------------------------------------------------------------ LLM parse
const PARSE_SYSTEM = `You convert questions about New York City bus schedule deviation data into JSON. Reply with JSON only.
Keys:
"intent": one of "rank" (which routes are worst), "compare" (two time windows or two routes), "evidence" (support for reviewing a route), "route_summary" (stats for a route), "briefing" (report for a planner), "cause" (why delays happen), "coverage" (what data exists), "help".
"routes": list of bus route names mentioned, like "M15-SBS", "B44", "Bx12". Empty list if none.
"dates": "selected" if the user refers to the selected week/dates, "all" for all dates, a list of {"from":"YYYY-MM-DD","to":"YYYY-MM-DD"}, or null if not mentioned.
"hours": {"start":H,"end":H} using 24-hour clock, end exclusive (7 to 9 a.m. is {"start":7,"end":9}), or null.
"day_type": "weekday", "weekend" or "all".
"metric": "late5" if asking about share/how often more than 5 minutes late, else "mean".
"borough": "Bronx","Brooklyn","Manhattan","Queens","Staten Island","Express" or null.
"top_n": integer or null.`;

const PARSE_EXAMPLES = [
  ['Which routes looked worst on weekday mornings between 7 and 9 in December?', { intent: 'rank', routes: [], dates: [{ from: '2017-12-01', to: '2017-12-31' }], hours: { start: 7, end: 9 }, day_type: 'weekday', metric: 'mean', borough: null, top_n: null }],
  ['How punctual is the Q58 for the selected week?', { intent: 'route_summary', routes: ['Q58'], dates: 'selected', hours: null, day_type: 'all', metric: 'mean', borough: null, top_n: null }],
];

/** Messages asking the model to turn a question into a JSON plan (used by the server or browser model). */
export function parseMessages(text, ctx = {}) {
  const meta = getMeta();
  const cover = meta.months.map((m) => `${m.label} (${m.first} to ${m.last})`).join(', ');
  const sys = `${PARSE_SYSTEM}\nThe data covers: ${cover}.${ctx.selection ? ` The selected dates in the app are ${ctx.selection.from} to ${ctx.selection.to}.` : ''}`;
  const messages = [{ role: 'system', content: sys }];
  for (const [q, a] of PARSE_EXAMPLES) { messages.push({ role: 'user', content: q }); messages.push({ role: 'assistant', content: JSON.stringify(a) }); }
  messages.push({ role: 'user', content: text });
  return messages;
}

export async function llmParse(text, ctx = {}) {
  if (!llmEnabled()) return null;
  const res = await chatJSON(parseMessages(text, ctx), { maxTokens: 220 });
  if (!res || !res.json) return null;
  return { raw: res.json, ms: res.ms, model: res.model };
}

function sanitizeLLMPlan(j, ctx) {
  if (!j || typeof j !== 'object') return {};
  const meta = getMeta();
  const intents = ['rank', 'compare', 'evidence', 'route_summary', 'briefing', 'cause', 'coverage', 'help'];
  const p = {};
  if (intents.includes(j.intent)) p.intent = j.intent;
  if (Array.isArray(j.routes)) p.routes = j.routes.map((x) => String(x).toUpperCase().replace(/\s+/g, '')).filter((x) => meta.routeByName.has(x)).map((x) => meta.routeByName.get(x).name);
  if (j.dates === 'selected' && ctx.selection) { p.ranges = [{ from: ctx.selection.from, to: ctx.selection.to }]; p.dateSource = 'selected'; }
  else if (j.dates === 'all') p.dateSource = 'all';
  else if (Array.isArray(j.dates)) {
    const ok = j.dates.filter((r) => r && /^\d{4}-\d{2}-\d{2}$/.test(r.from) && /^\d{4}-\d{2}-\d{2}$/.test(r.to));
    if (ok.length) { p.ranges = ok.map((r) => ({ from: r.from, to: r.to })); p.dateSource = 'explicit'; }
  }
  if (j.hours && Number.isInteger(j.hours.start) && Number.isInteger(j.hours.end) && j.hours.start >= 0 && j.hours.end <= 24 && j.hours.start !== j.hours.end) {
    p.hours = { start: j.hours.start, end: j.hours.end }; p.hoursSource = 'explicit';
  }
  if (j.day_type === 'weekday' || j.day_type === 'weekend') p.dayType = j.day_type;
  if (j.metric === 'late5') p.metric = 'late5';
  if (BOROUGHS.some(([, v]) => v === j.borough)) p.borough = j.borough;
  if (Number.isInteger(j.top_n) && j.top_n > 0 && j.top_n <= 30) p.topN = j.top_n;
  return p;
}

// ------------------------------------------------------------------ merge + validate
const FILTER_KEYS = ['ranges', 'dateSource', 'hours', 'hoursSource', 'periodKey', 'dayType', 'excludeHolidays', 'direction', 'borough', 'metric', 'topN', 'combineDirections'];

// opts.mode: 'template' (rules only), 'server' (server model helps) or 'browser' (the browser model helps:
// the first call returns { needsParse, parseMessages }; the browser re-sends with opts.modelParse).
export async function buildPlan(text, ctx = {}, opts = {}) {
  const rule = ruleParse(text, ctx);
  const trace = { rule: summarizeRule(rule), llm: null, merged_from: {} };

  // Ask the model only when the rules could not determine the intent or found nothing useful.
  const nothingFound = !rule.ranges && !rule.hours && !rule.routes.length && !rule.dateSource && !rule.borough;
  const ruleWeak = (!rule.intent && !(ctx.pending && (rule.ranges || rule.hours || rule.dateSource))) ||
    (['rank', 'route_summary'].includes(rule.intent) && nothingFound && !ctx.pending && !ctx.lastPlan);
  let llm = {};
  if (ruleWeak) {
    if (opts.modelParse) {
      llm = sanitizeLLMPlan(opts.modelParse, ctx);
      trace.llm = { raw: opts.modelParse, used: llm, where: 'browser', model: opts.modelName || 'browser model', ms: opts.modelParseMs };
    } else if (opts.mode === 'server' && llmEnabled()) {
      try {
        const r = await llmParse(text, ctx);
        if (r) { llm = sanitizeLLMPlan(r.raw, ctx); trace.llm = { raw: r.raw, used: llm, where: 'server', ms: r.ms, model: r.model }; }
      } catch (e) { trace.llm = { error: String(e.message || e) }; }
    } else if (opts.mode === 'browser' && !opts.parseFailed) {
      return { needsParse: true, parseMessages: parseMessages(text, ctx), trace };
    }
  }

  const pending = ctx.pending || null;
  const answersPending = pending && (!rule.intent || rule.intent === pending.intent || ['route_summary'].includes(rule.intent) && !rule.routes.length);
  const plan = answersPending ? { ...pending, routes: [...(pending.routes || [])] } : { intent: null, routes: [] };
  if (answersPending) trace.merged_from.pending = true;
  if (!answersPending) plan.intent = rule.intent || llm.intent || (rule.routes.length ? 'route_summary' : null);

  for (const k of FILTER_KEYS) {
    if (rule[k] !== undefined && rule[k] !== null) { plan[k] = rule[k]; trace.merged_from[k] = 'rules'; }
    else if (llm[k] !== undefined && llm[k] !== null && plan[k] === undefined) { plan[k] = llm[k]; trace.merged_from[k] = 'model'; }
  }
  if (rule.routes.length) { plan.routes = rule.routes; trace.merged_from.routes = 'rules'; }
  else if (llm.routes && llm.routes.length && !(plan.routes && plan.routes.length)) { plan.routes = llm.routes; trace.merged_from.routes = 'model'; }
  if (rule.compare) plan.compare = rule.compare;
  plan.unknownRoutes = rule.unknownRoutes;

  // pronouns: "these routes", "this route", "them"
  if ((!plan.routes || !plan.routes.length) && ctx.lastRoutes && ctx.lastRoutes.length &&
      (rule.refersToPrevious || ['cause', 'evidence', 'compare'].includes(plan.intent))) {
    plan.routes = plan.intent === 'compare' || plan.intent === 'evidence' ? ctx.lastRoutes.slice(0, 1) : ctx.lastRoutes.slice(0, 5);
    plan.routesFromContext = true;
    trace.merged_from.routes = 'conversation';
  }
  // reuse previous filters for follow-ups such as "prepare a briefing" or "compare this route ..."
  if (ctx.lastPlan && !answersPending && ['briefing', 'evidence', 'cause', 'compare', 'route_summary'].includes(plan.intent)) {
    for (const k of ['ranges', 'dateSource', 'hours', 'hoursSource', 'dayType', 'excludeHolidays', 'borough', 'metric']) {
      if (plan[k] === undefined && ctx.lastPlan[k] !== undefined) {
        if (plan.intent === 'compare' && k === 'hours') continue;
        plan[k] = ctx.lastPlan[k]; trace.merged_from[k] = 'previous question';
      }
    }
  }
  if (plan.dateSource === 'selected' && !plan.ranges && ctx.selection) plan.ranges = [{ from: ctx.selection.from, to: ctx.selection.to }];
  plan.trace = trace;
  plan.clarify = clarification(plan, ctx);
  return plan;
}

function summarizeRule(r) {
  return { intent: r.intent, routes: r.routes, ranges: r.ranges || null, dateSource: r.dateSource, hours: r.hours || null, hoursSource: r.hoursSource || null, dayType: r.dayType || null, borough: r.borough || null, metric: r.metric || null };
}

export function clarification(plan, ctx = {}) {
  const meta = getMeta();
  const sel = ctx.selection && ctx.selection.from ? ctx.selection : { from: meta.defaults.selected_from, to: meta.defaults.selected_to };
  const selLabel = `${sel.from} to ${sel.to}`;
  const haveDates = !!(plan.ranges && plan.ranges.length) || plan.dateSource === 'all';
  if (!plan.intent) {
    return { question: 'I can rank routes, compare time windows, show the evidence for a route, or prepare a planner briefing. What would you like to look at?',
      options: ['Which routes had the largest expected delays in the morning peak?', 'Compare M15-SBS in the morning and evening peaks in October 2017', 'What data does this assistant use?'] };
  }
  if (plan.dateSource === 'selected_missing') {
    return { question: 'Which dates should I use? No dates are selected in the explorer yet.', options: [`Use ${selLabel}`, 'Use all of October 2017', 'Use all available dates'] };
  }
  if (plan.unknownRoutes && plan.unknownRoutes.length && !(plan.routes && plan.routes.length)) {
    return null; // answered directly with a "not found" message
  }
  if (['rank', 'briefing'].includes(plan.intent)) {
    const askHours = !plan.hours || plan.hoursSource === 'vague_period' || plan.hoursSource === 'period';
    if (!haveDates) {
      const hourText = !plan.hours ? ' and which hours' : plan.hoursSource === 'explicit' ? '' : ` and should "${(PERIOD_HOURS[plan.periodKey] || {}).label || 'that period'}" stay as defined or be narrowed (for example 07:00-09:00)`;
      const opts = [`Use the selected week (${selLabel})`];
      if (askHours) opts.push(`Use the selected week, between 7 and 9 a.m.`);
      opts.push('All of October 2017', 'All available dates');
      return { question: `Which dates should I use${hourText}? The data covers ${meta.months.map((m) => m.label).join(', ')}.`, options: opts };
    }
    if (!plan.hours) {
      return { question: 'Which hours should I use?', options: ['Morning peak (06:00-10:00)', 'Between 7 and 9 a.m.', 'Evening peak (16:00-20:00)', 'All day'] };
    }
  }
  if (['compare', 'evidence', 'route_summary'].includes(plan.intent) && !(plan.routes && plan.routes.length)) {
    if (plan.intent === 'compare' && plan.compare && plan.compare !== 'routes' && plan.borough) return null;
    return { question: 'Which route should I use?', options: ['M15-SBS', 'B44-SBS', 'Bx12-SBS', 'Q58'] };
  }
  if (plan.intent === 'compare' && !plan.compare) {
    return { question: 'What should I compare?', options: ['Morning peak vs evening peak', 'Weekdays vs weekends', 'October vs December 2017'] };
  }
  return null;
}

// Turns a plan into the filter object used by analytics.js
export function planToFilter(plan) {
  const f = {};
  if (plan.ranges && plan.ranges.length && plan.dateSource !== 'all') f.ranges = plan.ranges;
  if (plan.hours) f.hours = plan.hours;
  if (plan.dayType) f.dayType = plan.dayType;
  if (plan.excludeHolidays) f.excludeHolidays = true;
  if (plan.direction === 0 || plan.direction === 1) f.direction = plan.direction;
  if (plan.borough) f.borough = plan.borough;
  if (plan.metric) f.metric = plan.metric;
  if (plan.topN) f.topN = plan.topN;
  if (plan.combineDirections) f.combineDirections = true;
  if (plan.routes && plan.routes.length && plan.intent !== 'rank') f.routes = plan.routes;
  return f;
}
