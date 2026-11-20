// node scripts/run-eval.mjs            -> uses the server model if LLM_BASE_URL is set, otherwise templates
// node scripts/run-eval.mjs --offline  -> rules and templates only
// node scripts/run-eval.mjs --json     -> full JSON report
import path from 'node:path';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
process.chdir(root);
if (process.argv.includes('--offline')) process.env.LLM_DISABLED = 'true';
const { runEval } = await import('../lib/evaluate.js');
const r = await runEval({ mode: process.argv.includes('--offline') ? 'template' : 'server' });
if (process.argv.includes('--json')) { console.log(JSON.stringify(r, null, 1)); process.exit(0); }
console.log(`Mode: ${r.mode}`);
for (const c of r.cases) {
  console.log(`\n${c.passed ? 'PASS' : 'FAIL'}  ${c.id}  ${c.description}`);
  for (const k of c.checks) if (!k.pass || process.argv.includes('--verbose')) console.log(`   ${k.pass ? 'ok  ' : 'FAIL'} ${k.name}  ${k.detail || ''}`);
}
console.log(`\n${r.passed_checks}/${r.total_checks} checks passed, ${r.passed_cases}/${r.cases.length} cases passed`);
process.exit(r.passed_cases === r.cases.length ? 0 : 1);
