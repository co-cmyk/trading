# Transit Route Evidence Assistant

Ask questions about NYC bus schedule deviation in plain language, see the evidence behind every figure, and export a briefing for a transport planner. A small open model (**Qwen3.5-2B**, Apache-2.0) runs **in the visitor's browser** to read questions and write answers. All figures come from deterministic calculations over 20.5 million MTA Bus Time observations from 2017.

> **Measurement note.** `ExpectedArrivalTime` is an MTA *prediction*. Comparing it with `ScheduledArrivalTime` gives an **expected schedule deviation**, not a confirmed observed delay.

## What it does

| You ask | The assistant |
|---|---|
| "Which routes had the largest expected delays during the morning peak?" | Asks which dates and hours to use, then ranks route-directions with supporting records |
| "Compare this route in the morning and evening." | Applies comparable filters to both windows and explains the difference |
| "What evidence supports reviewing this route?" | Shows records, dates, observation counts and limitations |
| "Prepare a briefing for a transport planner." | Builds a briefing with findings, evidence references and open questions (print to PDF or download Markdown) |
| "Why were these buses delayed?" | Explains what the data can establish and what extra evidence is needed |

The app has four parts:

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

In browser mode Qwen does two jobs. It turns questions the rules can't read into the same JSON plan the rules produce; the evidence panel marks those filters "(model)". It also writes each answer from the computed facts. The worker (`public/qwen-worker.js`) is the same one the ASHRAE app uses: it checks for a GPU adapter before downloading, tries the smallest file layouts first, and drops the model if the GPU is reset so the page can offer the 0.8B model or CPU.

Browser mode works best in desktop Chrome or Edge with WebGPU and a capable GPU. The 2B model can exhaust laptop GPU memory, so integrated GPUs start on 0.8B. If the GPU is reset twice on a site, Chrome blocks WebGPU for that site until it restarts; the app explains this and offers CPU mode.

## Deploy from GitHub

1. Create an empty GitHub repository and push this folder:
   ```bash
   git init && git add . && git commit -m "Transit Route Evidence Assistant"
   git branch -M main
   git remote add origin https://github.com/<you>/<repo>.git
   git push -u origin main
   ```
2. In Vercel: **Add New… > Project > Import** the repository. Keep *Framework Preset: Other*. No build command or install step is needed (there are no dependencies), and `vercel.json` already sets the output folder and bundles `data/` with the functions.
3. Deploy. Visitors can use the approved templates straight away, or load Qwen3.5 in their own browser. Nothing else to configure.
4. Optional, for the evaluation CLI/API: set `LLM_BASE_URL`, `LLM_API_KEY` and `LLM_MODEL` (see `.env.example`).

| Variable | Example | Notes |
|---|---|---|
| `BROWSER_MODEL_ID` | `onnx-community/Qwen3.5-2B-ONNX-OPT` | Optional: ONNX model offered as the larger in-browser option |
| `LLM_BASE_URL` | `https://abc-def.trycloudflare.com/v1` | Optional server endpoint (API/CLI only), ending in `/v1` |
| `LLM_API_KEY` | `x1y2z3…` | Bearer token, if the endpoint needs one |
| `LLM_MODEL` | `qwen3.5:2b` | `qwen3.5:2b` for Ollama, `Qwen/Qwen3.5-2B` for vLLM, SGLang or HF |
| `LLM_TIMEOUT_MS` | `25000` | Optional |

## Optional: a server endpoint for evaluation

To score Qwen3.5-2B across the whole evaluation set, point the CLI at any OpenAI-compatible server:

- **Google Colab:** run notebook sections 7 and 12. They start Ollama with Qwen3.5-2B behind a token-checking proxy and a Cloudflare tunnel, and print the three values.
- **Your own machine:** `ollama pull qwen3.5:2b`, then `LLM_BASE_URL=http://localhost:11434/v1 node scripts/run-eval.mjs`.

## Run locally

```bash
node scripts/dev-server.mjs              # http://localhost:3000 (template + in-browser Qwen)
node scripts/run-eval.mjs --offline      # evaluation, rules and templates only
cp .env.example .env                     # set LLM_BASE_URL etc. for a server model, then:
node scripts/run-eval.mjs --verbose      # evaluation using the server model
```

Node 20 or later. There's nothing to install.

## Data

`data/` holds a compact export built by the notebook from the Kaggle dataset [`stoney71/new-york-city-transport-statistics`](https://www.kaggle.com/datasets/stoney71/new-york-city-transport-statistics) (June, August 1-29, October and December 2017):

- `meta.json`: routes, dates, coverage, methodology
- `cells.bin.gz`: columnar binary, one row per route × direction × day × hour (1.1 million rows) with additive statistics
- `routes/r<i>.json.gz`: per-route stop profiles, 1-minute histograms and sampled source records
- `evalset.json`: evaluation cases with independently computed ground truth

A record is **valid** when both times are present, the prediction is short-horizon (`at stop`, `approaching` or `< 1 stop away`), the absolute deviation is at most 60 minutes, and it isn't a repeat snapshot of the same vehicle, stop and scheduled time. `ScheduledArrivalTime` is a time of day (it can exceed 24:00), so it is attached to the calendar day closest to the predicted arrival.

To rebuild the data, open `notebook/Transit_Route_Evidence_Assistant.ipynb` in Colab, run sections 1-4, 10 and 11, and unzip `app_data.zip` into `data/`.

## Limitations

- Figures are prediction-based. Confirming delays needs actual arrival (AVL) records.
- Snapshots are about 10 minutes apart per bus, and observations of the same bus are correlated, so confidence intervals are optimistic.
- **Only NYC Transit routes can be measured.** All 92 MTA Bus Company routes (vehicle IDs `MTABC_*`, mostly Queens locals and express services) have no scheduled times in this data, so they never appear in rankings and Queens is under-represented.
- There are no causal variables (traffic, incidents, weather, boarding) and no ridership. Claims about causes or underserved neighbourhoods need additional passenger-demand, resident-feedback or traffic evidence.
- Terminal stops can show inflated deviations caused by layovers.
- The data is from 2017.

## Project structure

```
api/          Vercel functions: chat, explore, briefing, meta, health, eval
lib/          planner, analytics, narration and grounding, briefing, model client, evaluation
public/       browser app (HTML, CSS, JS; no framework, no build step)
  qwen-worker.js    in-browser Qwen3.5 (Transformers.js + WebGPU/CPU), same worker as the ASHRAE app
  browser-llm.js    worker wrapper: GPU probe, load, streaming generation, error advice
  shared/grounding.js  grounding check used by both the browser and the server
data/         pre-aggregated data and evaluation set
scripts/      local dev server and evaluation runner
notebook/     Colab notebook: data pipeline, explorer, assistant, briefing PDF, evaluation, export, model serving
```
