# Seeing Is Not Editing: What Browser Checks Measure in Three.js Code Repair

Yifan Wang · Natural Language Processing · The Chinese University of Hong Kong, Shenzhen

This repository accompanies the final report for Track A, project A1 of the [CUHK-Shenzhen NLP course](https://nlp-course-cuhksz.github.io/final-project.html). The research question is how browser feedback changes the execution and semantic quality of Three.js programs generated from one sentence.

Specific diagnostics raised the mean execution score from 5.95 to 6.75 out of seven relative to a generic retry. With a pair of rendered views and a template caption the mean reached 6.90. All 0.15 points of this last difference belong to the object declaration check. The images and caption were provided together, so their separate effects remain unknown.

## Results at a glance

Each strategy contributed 20 selected programs from ten prompts and two repetitions. The last column counts files passing every execution check.

| Strategy | Execution / 7 | Semantics / 10 | All seven |
| --- | ---: | ---: | ---: |
| C0 · Single attempt | 5.35 | 6.90 | 2/20 |
| C1 · Best of three | 6.25 | **8.10** | 6/20 |
| C1b · Placebo retry | 5.95 | 7.55 | 4/20 |
| C2 · Specific diagnostics | 6.75 | 7.65 | 15/20 |
| C3 · Diagnostics, images and caption | **6.90** | 7.95 | 18/20 |

### Three final scenes from C3

| Pelican | Frog | Giraffe |
| :---: | :---: | :---: |
| ![Pelican on a bicycle](results/main/shots/eval_01-C3-s1_r3/t0.png) | ![Frog with a drum](results/main/shots/eval_03-C3-s2_r3/t0.png) | ![Balloon with no visible giraffe](results/main/shots/eval_09-C3-s1_r3/t0.png) |
| Execution 7/7 · Semantics 9/10 | Execution 7/7 · Semantics 9/10 | Execution 7/7 · Semantics 3/10 |

The same hosted model generated the scenes and rated two views per selected file. No independent human ratings were collected. These results describe this small task set. The semantic ranking is uncertain.

[Task inputs](prompts/eval.jsonl) · [Generation settings](configs/main_api.yaml) · [Feedback rules](harness/feedback.mjs) · [Call records](results/main/runs.csv) · [Semantic scores](scoring/sem_scores.csv) · [Expected output](expected_results.txt)

## Reproduce the paper offline

Work from the repository root. Python 3.9 or later is sufficient. Run with assertions enabled (the default).

    python verify.py

The verifier uses the Python standard library. It reads the archived data, recreates the 100 selections, checks all 300 HTML hash prefixes and 900 image hashes, and compares each of the five semantic items with the 100 cached ratings. It does not launch HTML, contact a model or install packages. The captured output is in expected_results.txt. To compare the figure files with the manuscript source, supply both directories in this order.

    python verify.py . ../path-to-unpacked-overleaf-project

For a second check, use Node.js with Python to recalculate all 2,100 binary decisions from the HTML text, stored errors, object metadata and saved PNGs.

    python recheck.py

This calls the original harness/checks.mjs on all 300 render records. It writes only temporary results. No browser or API key is used. Rechecking the stored evidence cannot verify that a new render or a new judge request would give the same results.

## Read the data

- prompts/eval.jsonl contains the ten frozen evaluation instructions, object aliases and three supplementary constraints per task. prompts/pilot.jsonl contains the two development tasks. The synthetic task set has no separate redistribution license in this archive.
- results/main/runs.csv records all 300 calls. The primary comparison uses 260 eligible calls. C0 uses one call. C1 generates five candidates and selects the earliest maximum execution score among the first three. C1b, C2 and C3 return the last program after two revisions. Join the 100 rows with selected = 1 to scoring/sem_scores.csv using run_id. Seed values identify repetitions, and the archived client places them in generation requests. API behavior for that parameter is unverified.
- results/main/html/ contains 300 original candidate files. The matching results/main/shots/ folders contain the initial frame, one-second frame, post-drag view, render record and individual checks. The C1 suffix is _k followed by the sample number. Other suffixes use _r followed by the round number.
- results/main/run.log contains the 300 original per-call log entries in UTF-16 with the machine-specific trailer omitted. Local absolute paths in the render and check records were replaced by paths relative to the archive root. The Chrome executable field now records its version. The images, HTML, task data and score CSVs retain their original bytes.
- scoring/judge.mjs defines the operative five-item rubric and scores both views jointly. Its historical header describes an earlier version. scoring/cache/ contains the raw item ratings and model metadata. No human scoring was performed. The human sample field in the original configuration was a planning setting only.
- harness/feedback.mjs supplies the generation prompts and feedback templates. The C3 caption is a rule-based description using checks and target names. Feedback counts in the verifier reconstruct its branches. C2 and C3 use failure wording even if no items failed. The judge never guided repairs.

## Map the tables and figures to the output

- Table 1 and Figure 1 describe the original configuration, harness/run.mjs and harness/feedback.mjs.
- Table 2 uses population standard deviations across 20 selected runs per condition. The timing column uses the median across runs after adding generation seconds (rounded in the log) and render_ms / 1000 across eligible candidates. It omits semantic scoring and other overhead. The zero monetary costs in the raw logs reflect unset prices.
- Table 3 uses two-sided unadjusted sign-flip tests, 10,000 Monte Carlo draws on the 20 pairs (seed 11), and enumeration of 1,024 sign patterns on the ten within-prompt mean differences. The original percentile intervals resample the 20 pairs with replacement in 10,000 draws (seed 7). The supplementary Holm analysis uses the five planned contrasts across two outcomes. The C3 versus C1 contrast and the prompt-level analysis were added after the experiment.
- Figure 2 uses the original selected files. An additional analysis reselects C1 using the other six checks. It changes seven winners and increases the reduced score from 5.85 to 5.90. C3 feedback remains fixed and there are no new semantic ratings.
- Figure 3 uses t0.png from eval_01-C3-s1_r3, eval_03-C3-s2_r3 and eval_09-C3-s1_r3. The arrows show scores across the three rounds, not semantic trajectories.

## Optional regeneration

The published numerical analysis above needs no live model requests. A new run may incur charges and will execute generated code. Use a disposable, isolated environment without personal browser data. Keep the original measurements intact. Use a fresh working copy containing only package.json, configs/, prompts/, harness/ and scoring/judge.mjs. The judge writes to scoring/sem_scores.csv and can reuse any existing cache.

The archived experiment used Windows, Node.js 22, playwright-core 1.65.2, yaml 2.9.1, Chrome 156.0.8078.80 and SwiftShader at 800 by 600. Set CHROME_PATH to the local Chrome executable if needed. Generation reads A1_API_KEY. The judge reads JUDGE_BASE_URL, JUDGE_MODEL and JUDGE_API_KEY. The run used https://api.deepseek.com/v1 and deepseek-flash for both roles. Supply any credentials only via environment variables. The zero price fields do not enforce a real monetary ceiling.

    npm install --no-save playwright-core@1.65.2 yaml@2.9.1
    node harness/run.mjs --config configs/main_api.yaml --out-dir results/main --no-early-stop
    node scoring/judge.mjs --run results/main --images 2 --allow-same-family

The generator and judge use hosted models whose behavior may change. The offline verifier tests the archived experiment specifically. Its assertions and elapsed-time checks are not designed for newly generated samples.
