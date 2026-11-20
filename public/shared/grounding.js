// Grounding check shared by the server (lib/narrate.js) and the browser (in-browser Qwen answers).
// A model answer is accepted only if every number in it can be traced to the pre-computed facts
// (or the question), it mentions the key route(s), and it is reasonably short.

export function numbersIn(text) {
  const cleaned = String(text)
    .replace(/\b20\d\d-\d{2}-\d{2}\b/g, ' ')
    .replace(/\b\d{1,2}:\d{2}\b/g, ' ')
    .replace(/\b[A-Za-z]{1,3}\d{1,3}[A-Za-z]?(-SBS)?\b/g, ' ')
    .replace(/(\d),(\d{3})/g, '$1$2');
  return (cleaned.match(/[-+]?\d+(?:\.\d+)?/g) || []).map(Number);
}

export function groundingCheck(answer, facts, question = '') {
  const allowed = new Set([0, 1, 5, 95, 10, 2017]);
  const add = (v) => {
    if (!Number.isFinite(v)) return;
    for (const x of [v, Math.round(v * 10) / 10, Math.round(v)]) { allowed.add(x); allowed.add(Math.abs(x)); }
    if (Math.abs(v) <= 1) { allowed.add(Math.round(v * 100)); allowed.add(Math.round(v * 1000) / 10); allowed.add(Math.abs(Math.round(v * 100))); }
  };
  const walk = (x) => {
    if (x === null || x === undefined) return;
    if (typeof x === 'number') add(x);
    else if (typeof x === 'string') {
      numbersIn(x).forEach(add);
      (x.match(/\b\d{1,2}(?=:\d{2})/g) || []).forEach((h) => add(Number(h)));
      (x.match(/\b20\d\d-(\d{2})-(\d{2})\b/g) || []).forEach((d) => d.split('-').map(Number).forEach(add));
    } else if (Array.isArray(x)) x.forEach(walk);
    else if (typeof x === 'object') Object.values(x).forEach(walk);
  };
  walk(facts);
  numbersIn(question).forEach(add);
  const found = numbersIn(answer);
  const bad = found.filter((v) => ![...allowed].some((a) => Math.abs(a - v) < 0.051));
  return { grounded: bad.length === 0, numbers_checked: found.length, ungrounded: [...new Set(bad)] };
}

export function stripThinking(text) {
  return String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^[\s\S]*<\/think>/i, '').trim();
}

/** Full acceptance test for a model-written answer. */
export function checkNarration(text, facts, question = '', mustMention = []) {
  const clean = stripThinking(text);
  const g = groundingCheck(clean, facts, question);
  const missing = mustMention.filter((x) => x && !clean.toLowerCase().includes(String(x).toLowerCase()));
  const tooLong = clean.split(/\s+/).length > 220;
  const empty = clean.length < 10;
  return { ...g, text: clean, missing, too_long: tooLong, empty, grounded: g.grounded && !missing.length && !tooLong && !empty };
}

export function rejectionReason(c) {
  return [
    c.ungrounded && c.ungrounded.length ? `unsupported numbers: ${c.ungrounded.join(', ')}` : '',
    c.missing && c.missing.length ? `did not mention ${c.missing.join(', ')}` : '',
    c.too_long ? 'too long' : '',
    c.empty ? 'empty answer' : '',
  ].filter(Boolean).join('; ');
}

/** Pulls the first JSON object out of model output (for question parsing). */
export function extractJSON(text) {
  if (!text) return null;
  const s = stripThinking(text).replace(/```(?:json)?/gi, '');
  const start = s.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}') { depth--; if (depth === 0) { try { return JSON.parse(s.slice(start, i + 1)); } catch { return null; } } }
  }
  return null;
}
