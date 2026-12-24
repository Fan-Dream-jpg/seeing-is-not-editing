#!/usr/bin/env node
/**
 * run.mjs —— 五条件流水线（编排器）
 *
 * 每个 (prompt, seed) 内：条件顺序按种子打乱（交错随机化），逐个跑。
 * 每个条件：生成 → 落 html → 渲染（子进程）→ 判分（子进程）→（如需要）拼反馈再修复。
 * 每次模型调用写一行 CSV。
 *
 * 用法：
 *   node harness/run.mjs --config configs/pilot.yaml            # 按配置跑（mock 时干跑也行）
 *   node harness/run.mjs --config configs/pilot.yaml --dry-run  # 只打印计划
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

import { createGenerator, seededShuffle, estimateUsd } from './generate.mjs';
import { buildInitialMessages, buildFeedback, SYSTEM_PROMPT } from './feedback.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const NODE = process.execPath;

// ─────────────────────────── CLI ───────────────────────────

function parseArgs(argv) {
  const o = { config: null, dryRun: null, only: null, limit: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => argv[++i];
    if (a === '--config') o.config = next();
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--only') o.only = next();      // 逗号分隔的条件，如 C0,C2
    else if (a === '--limit') o.limit = Number(next()); // 只跑前 N 个 prompt
    else if (a === '--out-dir') o.outDir = next();  // 覆盖 out_dir（G2 校准用，避免复制配置）
    else if (a === '--prompts') o.prompts = next();  // 覆盖 prompts 文件（跑 eval/transfer 用）
    else if (a === '--no-early-stop') o.noEarlyStop = true;  // 强制跑满 rounds（恢复严格等预算）
    else if (a === '--help' || a === '-h') {
      console.log('usage: node harness/run.mjs --config configs/pilot_api.yaml [--dry-run] [--only C0,C2] [--limit 1] [--out-dir results/x]');
      process.exit(0);
    } else { console.error(`unknown arg ${a}`); process.exit(2); }
  }
  if (!o.config) { console.error('missing --config'); process.exit(2); }
  return o;
}

const args = parseArgs(process.argv.slice(2));
const cfg = YAML.parse(readFileSync(path.resolve(args.config), 'utf8'));

const price = cfg.models?.generator?.price ?? { in: 0, out: 0 };
const outDir = args.outDir ? path.resolve(ROOT, args.outDir) : path.resolve(ROOT, cfg.run.out_dir);
const htmlDir = path.join(outDir, 'html');
const shotsDir = path.join(outDir, 'shots');
mkdirSync(htmlDir, { recursive: true });
mkdirSync(shotsDir, { recursive: true });

// ─────────────────────────── 材料 ───────────────────────────

const promptFile = path.resolve(ROOT, args.prompts || cfg.prompts.file);
const prompts = readFileSync(promptFile, 'utf8')
  .split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
  .slice(0, args.limit ?? undefined);

const conditionNames = Object.keys(cfg.conditions);
const onlySet = args.only ? new Set(args.only.split(',').map((s) => s.trim())) : null;
const activeConditions = conditionNames.filter((c) => !onlySet || onlySet.has(c));

const seeds = cfg.run.seed_list;
const dryRun = args.dryRun ?? !!cfg.run.dry_run;

// 预估调用数
const callsPerRun = activeConditions.reduce((s, c) => s + (c === 'C1' ? cfg.conditions.C1.calls : cfg.conditions[c].calls), 0);
const estimatedCalls = prompts.length * seeds.length * callsPerRun;

if (dryRun) {
  console.log('=== DRY RUN（不调用模型、不渲染）===');
  console.log(`config      : ${args.config}`);
  console.log(`prompts     : ${prompts.length} × seeds ${seeds.length}`);
  console.log(`conditions  : ${activeConditions.join(', ')}`);
  console.log(`每 (prompt,seed) 调用数 : ${callsPerRun}`);
  console.log(`预计总调用  : ${estimatedCalls}`);
  console.log(`预算护栏    : max_calls=${cfg.budget.max_calls}  max_usd=${cfg.budget.max_usd}`);
  console.log(`provider    : ${cfg.models.generator.provider} (${cfg.models.generator.name})`);
  console.log('\n每个条件怎么跑：');
  for (const c of activeConditions) {
    const d = cfg.conditions[c];
    console.log(`  ${c.padEnd(4)} ${String(d.kind).padEnd(9)} calls=${d.calls} feedback=${d.feedback}  ${d.label}`);
  }
  process.exit(0);
}

// ─────────────────────────── 工具 ───────────────────────────

const csvEscape = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const sha8 = (s) => createHash('sha256').update(s).digest('hex').slice(0, 8);

function targetSpec(target) {
  if (!target || !target.length) return null;
  return target.map((t) => `${t.name}|${(t.aliases || [t.name]).join(',')}`).join(';');
}

/**
 * 渲染：带超时 + 一次重试。
 * 实测教训：重页面偶尔会让渲染进程崩掉（三个 PNG 已落盘，但 render.json 没写出来），
 * 若不重试就会得到一整行空判分，看起来像"模型输出很差"，其实是我们仪器挂了。
 */
function callRender(htmlPath, shotDir) {
  const t0 = Date.now();
  const renderJson = path.join(shotDir, 'render.json');
  let lastErr = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = spawnSync(NODE, [path.join(HERE, 'render.mjs'), '--html', htmlPath, '--out', shotDir, '--quiet'], {
      encoding: 'utf8',
      timeout: 150000,
    });
    if (existsSync(renderJson)) {
      return { ok: true, ms: Date.now() - t0, renderJson, attempt, stderr: (r.stderr || '').slice(-300) };
    }
    lastErr = [r.error ? String(r.error.message) : '', (r.stderr || '').slice(-300), `status=${r.status}`].filter(Boolean).join(' | ');
  }
  return { ok: false, ms: Date.now() - t0, renderJson: null, attempt: 2, stderr: lastErr.slice(0, 300) };
}

function callChecks(renderJson, htmlPath, target) {
  const out = path.join(path.dirname(renderJson), 'checks.json');
  const spec = targetSpec(target);
  const argv = [path.join(HERE, 'checks.mjs'), '--render', renderJson, '--html', htmlPath, '--out', out];
  if (spec) argv.push('--target', spec);
  const r = spawnSync(NODE, argv, { encoding: 'utf8' });
  if (existsSync(out)) return JSON.parse(readFileSync(out, 'utf8'));
  return { error: (r.stderr || '').slice(-400), Q_exec: 0, checks: {} };
}

/**
 * 构造 user 消息；若带图则拼成多模态 content 数组。
 * 图片走 base64 data URI —— 因为实测 DeepSeek 的 API 能从 data URI 解码，
 * 但它抓不到外网 URL（Wikimedia 那次报的是 "Failed to download image"）。
 * 返回 [message, attachedCount]，attach 数量要写进 CSV：C3 若没真的带上图，
 * 就等于静默退化成了 C2，整个实验作废。
 */
function userMessageWithImages(text, shotDir, imageNames) {
  const names = (imageNames || []).filter(Boolean);
  if (!names.length || !shotDir) return [{ role: 'user', content: text }, 0];

  const parts = [{ type: 'text', text }];
  let attached = 0;
  for (const n of names) {
    const p = path.join(shotDir, n);
    if (!existsSync(p)) continue;
    const b64 = readFileSync(p).toString('base64');
    parts.push({ type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } });
    attached += 1;
  }
  if (!attached) return [{ role: 'user', content: text }, 0];
  return [{ role: 'user', content: parts }, attached];
}

// ─────────────────────────── 预算 ───────────────────────────

const budget = { calls: 0, usd: 0, stopped: null };
function budgetBlocked() {
  if (budget.calls >= cfg.budget.max_calls) return `max_calls(${cfg.budget.max_calls}) reached`;
  if (budget.usd >= cfg.budget.max_usd) return `max_usd(${cfg.budget.max_usd}) reached`;
  return null;
}

// ─────────────────────────── 主循环 ───────────────────────────

const gen = createGenerator(cfg);
const rows = [];
const summary = [];

// ── 增量落盘：每产生一行就立刻追加写 raw CSV ──
// 教训：一次 402 余额报错把整个进程打崩，已完成的 28 次调用数据全丢。
// 现在 raw CSV 边跑边写，崩了也能恢复（selected 可在事后重算）。
const COLS = ['run_id', 'prompt_id', 'difficulty', 'condition', 'seed', 'round', 'call_index', 'selected',
  'provider', 'model', 'finish_reason', 'tokens_in', 'tokens_out', 'usd', 'html_bytes', 'html_sha8', 'imgs',
  'E0', 'E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'Q_exec', 'render_ms', 'note'];
const rawPath = path.join(outDir, 'runs.raw.csv');
writeFileSync(rawPath, COLS.join(',') + '\n');
function emit(row) {
  rows.push(row);
  try {
    appendFileSync(rawPath, COLS.map((k) => csvEscape(row[k])).join(',') + '\n');
  } catch { /* 落盘失败不该中断实验 */ }
}

/** 余额/鉴权类错误 → 全局停机（继续跑只会刷同样的错） */
let fatalStop = null;
function classifyError(e) {
  const msg = String(e?.message || e);
  if (/402|Insufficient Balance|insufficient_balance/i.test(msg)) return 'INSUFFICIENT_BALANCE';
  if (/401|Authentication/i.test(msg)) return 'AUTH_FAILED';
  return null;
}

for (const prompt of prompts) {
  if (fatalStop) break;
  for (const seed of seeds) {
    if (fatalStop) break;
    const order = cfg.run.order === 'interleaved'
      ? seededShuffle(activeConditions, `${prompt.id}|${seed}`)
      : activeConditions;

    for (const cond of order) {
      if (fatalStop) break;
      const cdef = cfg.conditions[cond];
      const runId = `${prompt.id}-${cond}-s${seed}`;
      const started = Date.now();

      // —— C1：多次独立采样，比较时取前 3 份的 Q_exec 最高者
      if (cond === 'C1') {
        const k = cdef.calls;
        const samples = [];
        for (let i = 1; i <= k; i++) {
          const block = budgetBlocked();
          if (block) { budget.stopped = block; break; }

          const tGen = Date.now();
          process.stdout.write(`  [${cond}] ${prompt.id} seed=${seed} sample ${i}/${k} → 调用模型… `);
          let g;
          try {
            g = await gen.generate({ messages: buildInitialMessages(prompt.prompt), prompt, promptId: prompt.id, condition: cond, seed, round: 1, callIndex: i });
            process.stdout.write(`${((Date.now() - tGen) / 1000).toFixed(0)}s `);
          } catch (e) {
            const kind = classifyError(e);
            console.log(`✗ ${String(e.message || e).slice(0, 120)}`);
            emit(makeRow({
              runId, prompt, cond, seed, round: 1, callIndex: i, selected: 0,
              g: { html: '', finishReason: 'error', usage: { in: 0, out: 0 }, model: gen.meta.model, provider: gen.meta.provider },
              chk: { Q_exec: 0, checks: {} }, usd: 0, rs: { ok: false, ms: 0 }, htmlPath: null,
              note: `API_ERROR ${String(e.message || e).slice(0, 160)}`,
            }));
            if (kind) { fatalStop = kind; budget.stopped = kind; }
            break;
          }
          budget.calls += 1;
          const usd = estimateUsd(g.usage, price);
          budget.usd += usd;

          const htmlPath = path.join(htmlDir, `${runId}_k${i}.html`);
          writeFileSync(htmlPath, g.html);
          const rs = callRender(htmlPath, path.join(shotsDir, `${runId}_k${i}`));
          const chk = rs.renderJson ? callChecks(rs.renderJson, htmlPath, prompt.target) : { Q_exec: 0, checks: {} };
          console.log(`→ out=${g.usage?.out ?? 0}tok(reason=${g.reasoningLen ?? 0})  Q_exec=${chk.Q_exec ?? 0}/7${rs.renderJson ? '' : '  ⚠️RENDER_FAILED'}`);

          samples.push({ i, g, htmlPath, rs, chk, usd });
        }
        // 选前 3 份里 Q_exec 最高者，并列取最早
        const first3 = samples.slice(0, 3);
        let best = null;
        for (const s of first3) if (!best || (s.chk.Q_exec ?? 0) > (best.chk.Q_exec ?? 0)) best = s;

        for (const s of samples) {
          emit(makeRow({
            runId, prompt, cond, seed, round: 1, callIndex: s.i,
            selected: best && s.i === best.i ? 1 : 0,
            g: s.g, chk: s.chk, usd: s.usd, rs: s.rs, htmlPath: s.htmlPath,
            note: `sample ${s.i}/${k}` + (s.rs.renderJson ? '' : ' | RENDER_FAILED'),
          }));
        }
        summary.push({ runId, prompt: prompt.id, cond, seed, Q_exec: best?.chk.Q_exec ?? 0, Q_sem: null, calls: samples.length, usd: +samples.reduce((a, s) => a + s.usd, 0).toFixed(4), ms: Date.now() - started });
        continue;
      }

      // —— C0：一次
      // —— C1b/C2/C3：1 次 + 最多 2 轮修复
      const rounds = cond === 'C0' ? 1 : cdef.calls;
      let messages = buildInitialMessages(prompt.prompt);
      let prevQ = null;
      let earlyStop = false;
      let attachedPrev = 0;   // 本次尝试的输入里带了几张图（C3 应恒为 2；C2 恒为 0）
      let pendingWarn = '';

      for (let round = 1; round <= rounds; round++) {
        const block = budgetBlocked();
        if (block) { budget.stopped = block; break; }

        let g;
        const tGen = Date.now();
        process.stdout.write(`  [${cond}] ${prompt.id} seed=${seed} round ${round}/${rounds}${attachedPrev ? ` (带${attachedPrev}张图)` : ''} → 调用模型… `);
        try {
          g = await gen.generate({ messages, prompt, promptId: prompt.id, condition: cond, seed, round, callIndex: round });
          process.stdout.write(`${((Date.now() - tGen) / 1000).toFixed(0)}s `);
        } catch (e) {
          const kind = classifyError(e);
          console.log(`✗ ${String(e.message || e).slice(0, 160)}`);
          emit(makeRow({ runId, prompt, cond, seed, round, callIndex: round, selected: 0, g: { html: '', finishReason: 'error', usage: { in: 0, out: 0 }, model: gen.meta.model, provider: gen.meta.provider }, chk: { Q_exec: 0, checks: {} }, usd: 0, rs: { ok: false, ms: 0 }, htmlPath: null, note: `API_ERROR ${String(e.message || e).slice(0, 160)}` }));
          if (kind) { fatalStop = kind; budget.stopped = kind; }
          break;
        }
        budget.calls += 1;
        const usd = estimateUsd(g.usage, price);
        budget.usd += usd;

        const htmlPath = path.join(htmlDir, `${runId}_r${round}.html`);
        writeFileSync(htmlPath, g.html);
        const rs = callRender(htmlPath, path.join(shotsDir, `${runId}_r${round}`));
        const chk = rs.renderJson ? callChecks(rs.renderJson, htmlPath, prompt.target) : { Q_exec: 0, checks: {} };
        console.log(`→ out=${g.usage?.out ?? 0}tok(reason=${g.reasoningLen ?? 0})  Q_exec=${chk.Q_exec ?? 0}/7  finish=${g.finishReason}${rs.renderJson ? '' : '  ⚠️RENDER_FAILED'}`);

        emit(makeRow({
          runId, prompt, cond, seed, round, callIndex: round, selected: round === rounds ? 1 : 0,
          g, chk, usd, rs, htmlPath, imgs: attachedPrev,
          note: (round === 1 ? 'initial' : `repair ${round - 1}/${rounds - 1} (${cdef.feedback})`) + pendingWarn + (rs.renderJson ? '' : ' | RENDER_FAILED'),
        }));
        pendingWarn = '';

        // 提前停止：连续两轮 Q_exec 不变 → 再修也没用，省预算
        // （--no-early-stop 时禁用，保证严格等预算；见审查：早停会破坏 matched budget）
        if (!args.noEarlyStop && round >= 2 && prevQ !== null && chk.Q_exec === prevQ) {
          if (round < rounds) {
            earlyStop = true;
            rows[rows.length - 1].note += ' | early-stop:no-change';
          }
          break;
        }
        prevQ = chk.Q_exec;

        if (round < rounds) {
          const fb = buildFeedback({ condition: cond, checks: chk, target: prompt.target, round });
          const shotDir = rs.renderJson ? path.dirname(rs.renderJson) : null;
          const [userMsg, attached] = userMessageWithImages(fb.text, shotDir, fb.images);
          attachedPrev = attached;
          if (cond === 'C3' && attached === 0) pendingWarn = ' | WARN:no-image-attached(C3==C2!)';
          messages = [
            ...messages,
            { role: 'assistant', content: g.html },
            userMsg,
          ];
        }
      }

      summary.push({
        runId, prompt: prompt.id, cond, seed,
        Q_exec: rows.filter((r) => r.run_id === runId).slice(-1)[0]?.Q_exec ?? 0,
        Q_sem: null,
        calls: rows.filter((r) => r.run_id === runId).length,
        earlyStop,
        usd: +rows.filter((r) => r.run_id === runId).reduce((a, r) => a + (r.usd || 0), 0).toFixed(4),
        ms: Date.now() - started,
      });
    }
  }
}

// ─────────────────────────── 输出 ───────────────────────────

// ── 统一重算 selected ──
// 规则（与计划 §3.1 一致）：
//   C1 ：前 3 份样本中 Q_exec 最高者（并列取最早）
//   其余：该 run 的最后一轮（提前停止时就是停下来的那一轮）
// 为什么放到最后统一算：中途早停会让"round === rounds"的判断失效（这是第一版的实际 bug）。
{
  const byRun = new Map();
  for (const r of rows) {
    if (!byRun.has(r.run_id)) byRun.set(r.run_id, []);
    byRun.get(r.run_id).push(r);
  }
  for (const [, rs] of byRun) {
    const cond = rs[0].condition;
    let pick = null;
    if (cond === 'C1') {
      for (const r of rs) {
        if (r.call_index > 3) continue;
        if (!pick || r.Q_exec > pick.Q_exec) pick = r;
      }
    } else {
      pick = rs[rs.length - 1];
    }
    for (const r of rs) r.selected = r === pick ? 1 : 0;
  }
}

function makeRow({ runId, prompt, cond, seed, round, callIndex, selected, g, chk, usd, rs, htmlPath, note, imgs = 0 }) {
  const c = chk?.checks ?? {};
  const bit = (k) => (c[k]?.pass === true ? 1 : c[k]?.pass === false ? 0 : '');
  return {
    run_id: runId,
    prompt_id: prompt.id,
    difficulty: prompt.difficulty ?? '',
    condition: cond,
    seed,
    round,
    call_index: callIndex,
    selected,
    provider: g.provider ?? gen.meta.provider,
    model: g.model ?? gen.meta.model,
    finish_reason: g.finishReason ?? '',
    tokens_in: g.usage?.in ?? 0,
    tokens_out: g.usage?.out ?? 0,
    usd: +usd.toFixed(6),
    html_bytes: htmlPath && existsSync(htmlPath) ? readFileSync(htmlPath).length : 0,
    html_sha8: g.html ? sha8(g.html) : '',
    imgs,
    E0: bit('E0'), E1: bit('E1'), E2: bit('E2'), E3: bit('E3'),
    E4: bit('E4'), E5: bit('E5'), E6: bit('E6'),
    Q_exec: chk?.Q_exec ?? 0,
    render_ms: rs?.ms ?? 0,
    note: note ?? '',
  };
}

const csv = [COLS.join(',')]
  .concat(rows.map((r) => COLS.map((k) => csvEscape(r[k])).join(',')))
  .join('\n');
const csvPath = path.join(outDir, 'runs.csv');
writeFileSync(csvPath, csv + '\n');

writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify({
  config: args.config,
  provider: gen.meta,
  prompts: prompts.length,
  seeds,
  conditions: activeConditions,
  calls: budget.calls,
  usd: +budget.usd.toFixed(4),
  stopped: budget.stopped,
  fatalStop,
  runs: summary,
}, null, 2));

// 控制台摘要
const byCond = {};
for (const r of summary) {
  (byCond[r.cond] ??= { n: 0, q: 0 });
  byCond[r.cond].n += 1;
  byCond[r.cond].q += r.Q_exec;
}
console.log(`\n=== 跑完：${rows.length} 行 CSV，${budget.calls} 次调用，$${budget.usd.toFixed(4)} ${budget.stopped ? `（提前停止：${budget.stopped}）` : ''}`);
if (fatalStop) console.log(`⚠️ 全局停机原因：${fatalStop}（充值/换 key 后重跑；raw CSV 已保存：runs.raw.csv）`);
console.log('条件  | 运行数 | 平均 Q_exec');
for (const [k, v] of Object.entries(byCond)) console.log(` ${k.padEnd(4)} | ${String(v.n).padStart(4)}   | ${(v.q / v.n).toFixed(2)}`);
console.log(`\nCSV     : ${csvPath}`);
console.log(`summary : ${path.join(outDir, 'summary.json')}`);
