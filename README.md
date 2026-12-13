# Transit Route Evidence Assistant

Ask questions about NYC bus schedule deviation in plain language, see the evidence behind every figure, and export a briefing for a transport planner. A small open model (**Qwen3.5-2B**, Apache-2.0) runs **in the visitor's browser** to read questions and write answers. All figures come from deterministic calculations over 20.5 million MTA Bus Time observations from 2017.

## What it does

| You ask | The assistant |
|---|---|
| "Which routes had the largest expected delays during the morning peak?" | Asks which dates and hours to use, then ranks route-directions with supporting records |
| "Compare this route in the morning and evening." | Applies comparable filters to both windows and explains the difference |
| "What evidence supports reviewing this route?" | Shows records, dates, observation counts and limitations |
| "Prepare a briefing for a transport planner." | Builds a briefing with findings, evidence references and open questions (print to PDF or download Markdown) |
| "Why were these buses delayed?" | Explains what the data can establish and what extra evidence is needed |

The app has five parts:

1. **Explorer:** pick dates, hours, days, borough and direction, rank routes, and open route profiles.
2. **Conversation:** ask questions and follow up. Context carries over ("these routes", "the selected week").
3. **Evidence panel:** the filters used and where each came from, the formulas, sampled source records with row references, data-quality notes, and what the model did.
4. **Evaluation:** 11 scripted conversations (88 checks) compared with ground truth recomputed independently in Python from record-level data.
5. **Model choice:** approved template answers by default, or Qwen3.5 running in the visitor's browser.

## Architecture

```
Browser (public/)                                   Vercel functions (api/)
  app.js ── question ─────────────────────────────►  lib/planner.js    rules -> plan, or a follow-up question
         ◄─ parse prompt (only if rules can't read it)
  qwen-worker.js: Qwen3.5 (Transformers.js + WebGPU) ─ JSON plan ─►
                                                      lib/analytics.js  deterministic tools over data/ (no model)
         ◄─ approved template answer + facts + narration prompt
  qwen-worker.js writes the answer on the device
  shared/grounding.js checks it: every number must be in the facts, the key route must be named;
  otherwise the approved template answer is shown
```

## Who writes the answer?

The model runs in the visitor's browser, set up the same way as the Building Energy Evidence Assistant. Vercel functions have no GPU, 2 GB of memory on Hobby (4 GB on Pro) and a 250 MB bundle limit ([Vercel function limits](https://vercel.com/docs/functions/limitations)), so a 2B model can't run on Vercel's servers.

| Mode | Where the model runs | Cost | Set-up |
|---|---|---|---|
| **Approved template (default)** | No model; deterministic wording | Free | None. Always available as the fallback |
| **Qwen3.5 in this browser (select in the interface)** | The visitor's GPU via WebGPU (`onnx-community/Qwen3.5-2B-ONNX-OPT`, Transformers.js v4), or the CPU when no GPU is available (slow; 0.8B recommended) | Free | None. Click the model button in the header, choose *Qwen3.5 in this browser* and *Load model*. The first load downloads about 1.5-2 GB (2B), which the browser caches |
| **Server (API/CLI only)** | Any OpenAI-compatible endpoint: Ollama, vLLM, SGLang, or the Colab tunnel in notebook section 12 | Free (Colab) or paid GPU | Set `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`; used by `node scripts/run-eval.mjs` and `POST /api/chat` with `"mode":"server"`. Not shown in the interface |

## Data

`data/` holds a compact export built by the notebook from the Kaggle dataset [`stoney71/new-york-city-transport-statistics`](https://www.kaggle.com/datasets/stoney71/new-york-city-transport-statistics) (June, August 1-29, October and December 2017):

- `meta.json`: routes, dates, coverage, methodology
- `cells.bin.gz`: columnar binary, one row per route × direction × day × hour (1.1 million rows) with additive statistics
- `routes/r<i>.json.gz`: per-route stop profiles, 1-minute histograms and sampled source records
- `evalset.json`: evaluation cases with independently computed ground truth
