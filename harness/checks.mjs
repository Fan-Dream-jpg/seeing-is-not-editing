#!/usr/bin/env node
/**
 * checks.mjs —— 把 render.json 的原始信号变成 E0–E6 七项判定
 *
 * 分工：render.mjs 只负责"看"（截图 + 错误日志 + 页面事实），
 *       checks.mjs 只负责"判"（阈值 + 规则）。判分逻辑集中在这里，便于报告里逐条引用。
 *
 * 用法：
 *   node harness/checks.mjs --render results/smoke/render.json --target "cube|cube"
 *   node harness/checks.mjs --render results/x/render.json --prompt-id eval_01 --prompts prompts/eval.jsonl
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { decodePng, imageStats, diffRatio } from './png.mjs';

// ────────────── 阈值（改了要写进报告的 Evaluation 一节）──────────────
export const THRESHOLDS = {
  /** E3：非背景像素占比下限（2%）；空白画布 ≈0 */
  nonBackgroundMin: 0.02,
  /** E3：颜色数下限（纯色画布 =1） */
  uniqueColorsMin: 8,
  /** E5/E6：两帧像素差异比例下限（0.5%） */
  frameDiffMin: 0.005,
  /** 像素差异的单通道宽容度（抗锯齿） */
  pixelTolerance: 8,
};

// ─────────────────────────── CLI ───────────────────────────

function parseArgs(argv) {
  const o = { render: null, prompts: null, promptId: null, target: null, gen: null, html: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => argv[++i];
    if (a === '--render') o.render = next();
    else if (a === '--prompts') o.prompts = next();
    else if (a === '--prompt-id') o.promptId = next();
    else if (a === '--target') o.target = next();
    else if (a === '--gen') o.gen = next();
    else if (a === '--html') o.html = next();
    else if (a === '--out') o.out = next();
    else if (a === '--help' || a === '-h') {
      console.log('usage: node harness/checks.mjs --render <render.json> [--target "a|aliases;b|aliases"]');
      process.exit(0);
    } else { console.error(`unknown arg: ${a}`); process.exit(2); }
  }
  if (!o.render) { console.error('missing --render'); process.exit(2); }
  return o;
}

/** "pelican|pelican;bicycle|bicycle,bike" → [{name,aliases}] */
function parseTargetSpec(spec) {
  return spec.split(';').filter(Boolean).map((g) => {
    const [name, aliasStr] = g.split('|');
    return { name: name.trim(), aliases: (aliasStr || name).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) };
  });
}

function loadPromptTarget(promptsFile, promptId) {
  const lines = readFileSync(promptsFile, 'utf8').split('\n').filter((l) => l.trim());
  for (const line of lines) {
    const d = JSON.parse(line);
    if (d.id === promptId) return { target: d.target || null, prompt: d.prompt, split: d.split };
  }
  return { target: null, prompt: null, split: null };
}

// ─────────────────────── 单项检查的实现 ───────────────────────

/** E0 输出完整：优先用生成端 finish_reason；否则用 HTML 结构启发式 */
function checkE0(opts) {
  if (opts.gen && existsSync(opts.gen)) {
    const g = JSON.parse(readFileSync(opts.gen, 'utf8'));
    const fr = g.finish_reason ?? g.choices?.[0]?.finish_reason ?? null;
    const ok = fr !== 'length' && fr !== 'max_tokens';
    return { pass: ok, source: 'gen.finish_reason', detail: `finish_reason=${fr}` };
  }
  if (opts.html && existsSync(opts.html)) {
    const t = readFileSync(opts.html, 'utf8');
    const closed = /<\/html\s*>/i.test(t);
    const bigEnough = t.length > 500;
    // 文档必须"从文档开始"——开头夹带说明文字会被浏览器渲染进页面，污染截图与语义判分
    const startsAsDocument = /^\s*(<!doctype\s+html|<html[\s>])/i.test(t);
    return {
      pass: closed && bigEnough && startsAsDocument,
      source: 'html.heuristic',
      detail: { bytes: t.length, closedHtmlTag: closed, startsAsDocument, note: '无 gen.json 时的降级判断' },
    };
  }
  return { pass: null, source: 'missing', detail: '既无 --gen 也无 --html，E0 未判定' };
}

function checkE4(target, facts) {
  if (!target || !target.length) return { pass: null, source: 'missing', detail: '未提供 --target / --prompt-id' };
  const scene = facts?.scene;
  const objs = Array.isArray(scene?.objects) ? scene.objects.map((s) => String(s).toLowerCase()) : [];
  const haystack = (objs.length ? objs.join(' ') : JSON.stringify(scene ?? '')).toLowerCase();

  const perGroup = target.map((g) => ({
    name: g.name,
    matched: g.aliases.some((a) => haystack.includes(a)),
  }));
  const pass = perGroup.length > 0 && perGroup.every((x) => x.matched);
  return { pass, source: 'scene.objects', detail: { groups: perGroup, declared: scene ?? null } };
}

// ─────────────────────────── 主流程 ───────────────────────────

const args = parseArgs(process.argv.slice(2));
const renderPath = path.resolve(args.render);
if (!existsSync(renderPath)) { console.error(`找不到 ${renderPath}`); process.exit(1); }
const R = JSON.parse(readFileSync(renderPath, 'utf8'));
const dir = path.dirname(renderPath);

// 目标实体
let target = null, promptText = null;
if (args.target) target = parseTargetSpec(args.target);
else if (args.promptId && args.prompts) {
  const p = loadPromptTarget(args.prompts, args.promptId);
  target = p.target; promptText = p.prompt;
}

// 像素
const load = (name) => {
  const f = R.shots?.[name]?.file;
  if (!f || !existsSync(f)) return null;
  const img = decodePng(readFileSync(f));
  return { img, stats: imageStats(img) };
};
const t0 = load('t0');
const t1000 = load('t1000');
const viewB = load('view_b');

const frames = {
  t0: t0?.stats ?? null,
  t1000: t1000?.stats ?? null,
  view_b: viewB?.stats ?? null,
};
const diffs = {
  t0_vs_t1000: t0 && t1000 ? diffRatio(t0.img, t1000.img, THRESHOLDS.pixelTolerance) : null,
  t0_vs_view_b: t0 && viewB ? diffRatio(t0.img, viewB.img, THRESHOLDS.pixelTolerance) : null,
};

// 七项判定
const E = {};

E.E0 = checkE0(args);

const loadErr = R.loadError ?? null;
E.E1 = { pass: !loadErr, source: 'render.loadError', detail: loadErr ? String(loadErr).slice(0, 200) : 'ok' };

const ce = R.errors?.console ?? [];
const pe = R.errors?.page ?? [];
const re = R.errors?.requests ?? [];
E.E2 = {
  pass: ce.length === 0 && pe.length === 0 && re.length === 0,
  source: 'render.errors',
  detail: {
    console: ce.length, page: pe.length, requestFailed: re.length,
    first: [...ce, ...pe, ...re].slice(0, 3),
  },
};

const s0 = frames.t0;
E.E3 = {
  pass: !!s0 && s0.nonBackgroundRatio >= THRESHOLDS.nonBackgroundMin && s0.uniqueColors >= THRESHOLDS.uniqueColorsMin,
  source: 'pixels.t0',
  detail: s0 ? { nonBackgroundRatio: s0.nonBackgroundRatio, uniqueColors: s0.uniqueColors, background: s0.background } : 'missing',
};

E.E4 = checkE4(target, R.facts);

E.E5 = {
  pass: diffs.t0_vs_view_b !== null && diffs.t0_vs_view_b >= THRESHOLDS.frameDiffMin,
  source: 'pixels.t0_vs_view_b',
  detail: { diffRatio: diffs.t0_vs_view_b, threshold: THRESHOLDS.frameDiffMin },
};

E.E6 = {
  pass: diffs.t0_vs_t1000 !== null && diffs.t0_vs_t1000 >= THRESHOLDS.frameDiffMin,
  source: 'pixels.t0_vs_t1000',
  detail: { diffRatio: diffs.t0_vs_t1000, threshold: THRESHOLDS.frameDiffMin },
};

const order = ['E0', 'E1', 'E2', 'E3', 'E4', 'E5', 'E6'];
const scored = order.filter((k) => E[k].pass !== null);
const Q_exec = order.filter((k) => E[k].pass === true).length;

const result = {
  render: renderPath,
  html: R.html,
  prompt: promptText,
  target,
  clock: R.clockMode,
  deterministic: R.deterministic ?? null,
  frames,
  diffs,
  checks: E,
  Q_exec,
  Q_exec_max: order.length,
  scored: scored.length,
  judged_only: scored.length < order.length ? order.filter((k) => E[k].pass === null) : [],
  thresholds: THRESHOLDS,
};

const outPath = args.out ? path.resolve(args.out) : path.join(dir, 'checks.json');
writeFileSync(outPath, JSON.stringify(result, null, 2));

// 打印
console.log('\n item | pass | source / detail');
console.log('------+------+--------------------------------------------');
for (const k of order) {
  const c = E[k];
  const mark = c.pass === true ? 'PASS' : c.pass === false ? 'FAIL' : ' -- ';
  const d = typeof c.detail === 'object' ? JSON.stringify(c.detail) : String(c.detail);
  console.log(` ${k}  | ${mark} | ${String(c.source).padEnd(22)} ${d.slice(0, 90)}`);
}
console.log('------+------+--------------------------------------------');
console.log(`Q_exec = ${Q_exec}/${order.length}` + (result.judged_only.length ? `  (未判定: ${result.judged_only.join(',')})` : ''));
console.log(`frames: t0_nonBg=${frames.t0?.nonBackgroundRatio} colors=${frames.t0?.uniqueColors} | diff(t0,t1000)=${diffs.t0_vs_t1000} diff(t0,view_b)=${diffs.t0_vs_view_b}`);
console.log(`\n写出: ${outPath}`);
