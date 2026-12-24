#!/usr/bin/env node
/**
 * judge.mjs —— 语义判分（VLM 裁判）
 *
 * 输入：results/<run>/shots/<runId>_r<N>/t0.png 与 view_b.png（由 runs.csv 的 selected 行定位）
 * 输出：scoring/sem_scores.csv（每个 run 两个视角的 S1–S4 + 均值）
 *
 * 设计要点：
 *  1) 裁判**只看到图**和题目原文，不告诉它条件、轮次、检查结果（防提示泄漏）
 *  2) 结果按 (prompt, html_sha8) 缓存 → 重跑不重复花钱
 *  3) 硬约束：裁判模型必须与生成器**不同家族**；同家族必须显式 --allow-same-family
 *
 * 用法：
 *   set JUDGE_BASE_URL / JUDGE_MODEL / JUDGE_API_KEY
 *   node scoring/judge.mjs --run results/pilot_api --images 2 --limit 5
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// ─────────────── CLI ───────────────
const argv = process.argv.slice(2);
const arg = (name, def = null) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : def;
};
const has = (name) => argv.includes(name);
const runDir = path.resolve(ROOT, arg('--run', 'results/pilot_api'));
const limit = Number(arg('--limit', '0')) || 0;
const views = Number(arg('--images', '2'));
const allowSame = has('--allow-same-family');
const promptFiles = ['prompts/eval.jsonl', 'prompts/pilot.jsonl', 'prompts/transfer.jsonl'];

// ─────────────── 环境 ───────────────
const BASE = process.env.JUDGE_BASE_URL;
const MODEL = process.env.JUDGE_MODEL;
const KEY = process.env.JUDGE_API_KEY || process.env.A1_API_KEY;
if (!BASE || !MODEL) {
  console.error('需要 JUDGE_BASE_URL 与 JUDGE_MODEL（裁判模型，且必须与生成器不同家族）');
  process.exit(2);
}
const genModel = (process.env.A1_MODEL || 'deepseek-flash').toLowerCase();
const sameFamily = MODEL.toLowerCase().includes('deepseek') || genModel.split('-')[0] === MODEL.toLowerCase().split('-')[0];
if (sameFamily && !allowSame) {
  console.error(`裁判 "${MODEL}" 与生成器 "${genModel}" 同家族。加 --allow-same-family 才继续（并写进 limitations）。`);
  process.exit(2);
}

// ─────────────── 题面 ───────────────
const prompts = new Map();
for (const f of promptFiles) {
  const p = path.resolve(ROOT, f);
  if (!existsSync(p)) continue;
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const d = JSON.parse(line);
    prompts.set(d.id, d);
  }
}

// ─────────────── 选中行 ───────────────
const csvPath = path.join(runDir, 'runs.csv');
if (!existsSync(csvPath)) { console.error(`找不到 ${csvPath}`); process.exit(2); }
const rows = readFileSync(csvPath, 'utf8').trim().split('\n');
const head = rows[0].split(',');
const idx = (k) => head.indexOf(k);
const recs = rows.slice(1).map((l) => l.split(',')).filter((r) => r[idx('selected')] === '1');
const targets = limit ? recs.slice(0, limit) : recs;

mkdirSync(path.join(HERE, 'cache'), { recursive: true });
const cacheDir = path.join(HERE, 'cache');

const RUBRIC = (prompt, constraints) => {
  const cText = (constraints && constraints.length)
    ? `The instruction also required exactly these things (for S5, judge whether each is satisfied):\n${constraints.map((c, i) => `  ${i + 1}. ${c}`).join('\n')}\n\n`
    : '';
  return `You are shown two renders (front-side, top-side) of an interactive 3D scene generated from this instruction: "${prompt}".
${cText}Score each item 0, 1, or 2. Judge only what is visible.

S1 SUBJECT: Is the specified subject recognizable?
  0 = absent or unrecognizable
  1 = some animal/object, but not the specified one
  2 = clearly the specified subject
S2 PROP: Is the specified prop present?
  0 = absent
  1 = a similar but wrong object
  2 = clearly the specified prop
S3 RELATION: Is the spatial relationship correct (subject on/in/at the prop)?
  0 = separated / floating
  1 = touching but implausible
  2 = correct and plausible
S4 ACTION: Does the pose suggest the specified action?
  0 = static or unrelated pose
  1 = some pose, but not the action
  2 = pose matches the action
S5 CONSTRAINTS: Are the stated requirements satisfied?
  0 = more than half of the constraints are violated
  1 = some constraints met, others violated or missing
  2 = all constraints clearly satisfied

Return JSON only: {"S1":..,"S2":..,"S3":..,"S4":..,"S5":..,"why":"<=25 words"}`;
};

function dataUri(p) {
  const buf = readFileSync(p);
  const isJpg = buf[0] === 0xff && buf[1] === 0xd8;
  return `data:image/${isJpg ? 'jpeg' : 'png'};base64,${buf.toString('base64')}`;
}

async function judgeOne({ promptText, constraints, images, cacheKey }) {
  const cf = path.join(cacheDir, `${cacheKey}.json`);
  if (existsSync(cf)) return { ...JSON.parse(readFileSync(cf, 'utf8')), cached: true };

  const content = [{ type: 'text', text: RUBRIC(promptText, constraints) }];
  for (const img of images) content.push({ type: 'image_url', image_url: { url: dataUri(img) } });

  const base = {
    model: MODEL,
    messages: [{ role: 'user', content }],
    temperature: 0,
    max_tokens: 800,
    // 裁判也必须关思考：否则它会把"我来评估一下…"写进正文，JSON 解析全空
    thinking: { type: 'disabled' },
  };

  let j = null;
  let lastErr = null;
  // 先尝试强制 JSON 输出；若该参数不被支持（400），退回不强制
  for (const withFormat of [true, false]) {
    const body = withFormat ? { ...base, response_format: { type: 'json_object' } } : base;
    const res = await fetch(`${BASE.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(KEY ? { authorization: `Bearer ${KEY}` } : {}) },
      body: JSON.stringify(body),
    });
    const txt = await res.text();
    if (res.ok) { j = JSON.parse(txt); break; }
    lastErr = `judge ${res.status}: ${(txt || '').slice(0, 160)}`;
    if (res.status !== 400) throw new Error(lastErr);
  }
  if (!j) throw new Error(lastErr);

  const msg = j.choices?.[0]?.message ?? {};
  const raw = msg.content || '';
  const hay = raw || msg.reasoning_content || '';
  const m = hay.match(/\{[\s\S]*\}/);
  let parsed = { S1: null, S2: null, S3: null, S4: null, S5: null, why: 'unparsed: ' + String(hay).slice(0, 80) };
  if (m) {
    try { parsed = JSON.parse(m[0]); } catch { /* 保持 unparsed */ }
  }
  const out = { ...parsed, judge_model: j.model || MODEL, system_fingerprint: j.system_fingerprint ?? null, at: new Date().toISOString() };
  writeFileSync(cf, JSON.stringify(out, null, 2));
  return out;
}

// ─────────────── 主流程 ───────────────
const outRows = [['run_id', 'prompt_id', 'condition', 'S1', 'S2', 'S3', 'S4', 'S5', 'Q_sem', 'view', 'cached', 'why']];
for (const r of targets) {
  const get = (k) => r[idx(k)];
  const runId = get('run_id');
  const promptId = get('prompt_id');
  const cond = get('condition');
  const p = prompts.get(promptId);
  if (!p) { console.warn(`跳过（找不到题面）: ${runId}`); continue; }

  // selected 行的 shot 目录：results/.../shots/<runId>_r<round>/ 或 _k<index>/
  const round = get('round');
  const callIdx = get('call_index');
  const cand = [
    path.join(runDir, 'shots', `${runId}_r${round}`),
    path.join(runDir, 'shots', `${runId}_k${callIdx}`),
  ].find((d) => existsSync(path.join(d, 't0.png')));
  if (!cand) { console.warn(`跳过（找不到截图）: ${runId}`); continue; }

  const imgs = [path.join(cand, 't0.png'), ...(views > 1 ? [path.join(cand, 'view_b.png')] : [])].filter(existsSync);
  const cacheKey = createHash('sha256').update(`${promptId}|${get('html_sha8')}|${imgs.length}`).digest('hex').slice(0, 16);

  try {
    const s = await judgeOne({ promptText: p.prompt, constraints: p.constraints, images: imgs, cacheKey });
    const q = ['S1', 'S2', 'S3', 'S4', 'S5'].reduce((a, k) => a + (Number(s[k]) || 0), 0);
    outRows.push([runId, promptId, cond, s.S1, s.S2, s.S3, s.S4, s.S5, q, imgs.length, s.cached ? 1 : 0, String(s.why || '').replace(/[\n,]/g, ' ')]);
    process.stdout.write(`  ${runId} → Q_sem=${q}/10${s.cached ? ' (cached)' : ''}\n`);
  } catch (e) {
    console.error(`  ${runId} 失败: ${String(e.message).slice(0, 160)}`);
  }
}

const outPath = path.join(HERE, 'sem_scores.csv');
writeFileSync(outPath, outRows.map((r) => r.join(',')).join('\n') + '\n');
console.log(`\n写出 ${outPath}（${outRows.length - 1} 行）`);
