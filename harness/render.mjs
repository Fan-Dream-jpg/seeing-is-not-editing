#!/usr/bin/env node
/**
 * render.mjs —— A1 项目的"眼睛"
 *
 * 输入：一个 HTML 文件
 * 输出：3 张固定条件截图 + 1 个 render.json（观测事实 + 错误日志）
 *
 * 设计要点（为什么这么写）：
 *  1) 软件渲染（SwiftShader）而非 GPU —— 跨机器逐像素可复现，见计划 §2.4
 *  2) 假时钟而非真实等待 —— 让"1 秒后"的截图与机器快慢无关
 *  3) 两个视角靠固定像素拖动 —— 不要求模型暴露相机接口，用交互本身当视角机制
 *  4) 只采集、不判分 —— 7 项检查留给 checks.mjs，这里只负责"看到"
 *
 * 用法：
 *   node harness/render.mjs --html spike/three_spike.html --out results/smoke
 *   node harness/render.mjs --html x.html --out results/x --repeat 2
 */

import { chromium } from 'playwright-core';
import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// ─────────────────────────────── CLI ───────────────────────────────

function parseArgs(argv) {
  const out = {
    html: null,
    out: 'results/render',
    repeat: 1,
    clockMs: 1000,
    dragX: 240,
    dragY: -60,
    viewport: { width: 800, height: 600 },
    timeoutMs: 20000,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--html') out.html = next();
    else if (a === '--out') out.out = next();
    else if (a === '--repeat') out.repeat = Number(next());
    else if (a === '--clock-ms') out.clockMs = Number(next());
    else if (a === '--drag-x') out.dragX = Number(next());
    else if (a === '--drag-y') out.dragY = Number(next());
    else if (a === '--timeout-ms') out.timeoutMs = Number(next());
    else if (a === '--quiet') out.quiet = true;
    else if (a === '--help' || a === '-h') {
      console.log('usage: node harness/render.mjs --html <file.html> --out <dir> [--repeat 2]');
      process.exit(0);
    } else {
      console.error(`unknown arg: ${a}`);
      process.exit(2);
    }
  }
  if (!out.html) {
    console.error('missing --html');
    process.exit(2);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

// ─────────────────────────── 找浏览器 ───────────────────────────

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean);

const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p)) || null;
// CHROME 为 null 时不报错：交给 Playwright 用它自己下载的浏览器（云机上就是这种情况）
if (!CHROME) {
  console.warn('[render] 未找到系统 Chrome/Chromium，回退到 Playwright 自带的浏览器');
}

// 软件渲染 + 可复现的固定参数（不要随意改动：改了像素就变）
const LAUNCH_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--allow-file-access-from-files',
  '--hide-scrollbars',
  '--force-device-scale-factor=1',
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
  '--disable-lcd-text',
  '--font-render-hinting=none',
  '--mute-audio',
];

// ─────────────────────────── 单次渲染 ───────────────────────────

async function renderOnce(htmlPath, outDir, cfg) {
  const t0 = Date.now();
  const browser = await chromium.launch({
    ...(CHROME ? { executablePath: CHROME } : {}),
    args: LAUNCH_ARGS,
  });
  const context = await browser.newContext({
    viewport: cfg.viewport,
    deviceScaleFactor: 1,
    reducedMotion: 'no-preference',
  });
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 500));
  });
  page.on('pageerror', (e) => pageErrors.push(String(e.message || e).slice(0, 500)));
  page.on('requestfailed', (r) => failedRequests.push(`${r.url()} :: ${r.failure()?.errorText || ''}`.slice(0, 500)));

  // ── 虚拟时钟 ──
  // 为什么不用 Playwright 自带的 clock：它管不住 performance.now()，而 three.js 的
  // 动画几乎都基于 performance.now()。用真实时间 → 同一页面两次运行像素不同，
  // "可复现"就成了一句空话。这里注入一个由我们显式推进的虚拟时钟：
  //   页面在任意时刻的像素 = f(虚拟时间, 用户输入)  →  完全确定。
  await context.addInitScript(() => {
    let vnow = 0;
    try { performance.now = () => vnow; } catch {}
    try { Date.now = () => 1767225600000 + vnow; } catch {}
    Object.defineProperty(window, '__vclock', {
      value: {
        now: () => vnow,
        set: (v) => { vnow = v; },
        tick: (d) => { vnow += d; },
      },
    });
  });

  const setClock = async (ms) => {
    await page.evaluate((v) => {
      if (window.__vclock) window.__vclock.set(v);
    }, ms);
  };
  const tickClock = async (ms) => {
    await page.evaluate((d) => {
      if (window.__vclock) window.__vclock.tick(d);
    }, ms);
  };
  const clockMode = 'virtual';

  const url = pathToFileURL(htmlPath).href;
  let loadError = null;
  try {
    await page.goto(url, { waitUntil: 'load', timeout: cfg.timeoutMs });
  } catch (e) {
    loadError = String(e.message || e).slice(0, 500);
  }

  // 等两帧，确保首帧已绘制
  await setClock(0);
  await settle(page);

  const shots = {};
  const capture = async (name) => {
    const buf = await page.screenshot({ animations: 'disabled', caret: 'hide', type: 'png' });
    const file = path.join(outDir, `${name}.png`);
    await writeFile(file, buf);
    shots[name] = {
      file,
      bytes: buf.length,
      sha256: createHash('sha256').update(buf).digest('hex'),
    };
  };

  await capture('t0');

  // 推进虚拟时间 → 判断是否在动（同一视角！不要先拖动）
  await tickClock(cfg.clockMs);
  await settle(page);
  await capture('t1000');

  // 采集页面事实（在拖动之前，避免被交互改变）
  const facts = await page.evaluate(() => {
    const canvases = Array.from(document.querySelectorAll('canvas'));
    const c = canvases[0] || null;
    let glVersion = null;
    if (c) {
      try {
        if (typeof WebGL2RenderingContext !== 'undefined' && c.getContext('webgl2')) glVersion = 'webgl2';
        else if (c.getContext('webgl')) glVersion = 'webgl';
      } catch {}
    }
    let scene = null;
    try {
      const s = window.__scene;
      if (s && typeof s === 'object') {
        // 净化：模型可能把真正的 THREE.Object3D 塞进来，它们 parent/children 互指、不可序列化
        scene = {
          controls: typeof s.controls === 'string' ? s.controls : s.controls ? 'present' : null,
          objects: Array.isArray(s.objects)
            ? s.objects.map((o) =>
                typeof o === 'string'
                  ? o
                  : o && typeof o === 'object'
                    ? String(o.name || o.type || '[object]')
                    : String(o)
              )
            : null,
        };
      } else if (typeof s === 'string') {
        scene = { raw: s };
      }
    } catch {}
    return {
      canvasCount: canvases.length,
      canvas: c ? { width: c.width, height: c.height, clientWidth: c.clientWidth, clientHeight: c.clientHeight } : null,
      webgl: glVersion,
      scene,
      title: document.title,
      bodyText: (document.body?.innerText || '').slice(0, 300),
    };
  }).catch(() => null);

  // 固定像素拖动 → 第二个视角
  const cx = Math.round(cfg.viewport.width / 2);
  const cy = Math.round(cfg.viewport.height / 2);
  let dragError = null;
  try {
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    const steps = 8;
    for (let i = 1; i <= steps; i++) {
      await page.mouse.move(cx + (cfg.dragX * i) / steps, cy + (cfg.dragY * i) / steps);
    }
    await page.mouse.up();
    await tickClock(Math.round(cfg.clockMs / 2)); // 让阻尼/惯性在固定虚拟时间内收敛
    await settle(page);
  } catch (e) {
    dragError = String(e.message || e).slice(0, 300);
  }
  await capture('view_b');

  await browser.close();

  return {
    html: htmlPath,
    chrome: CHROME || 'playwright-bundled',
    clockMode,
    loadError,
    dragError,
    ms: Date.now() - t0,
    facts,
    errors: { console: consoleErrors, page: pageErrors, requests: failedRequests },
    shots,
  };
}

/** 等两帧：确保 requestAnimationFrame 已跑过 */
async function settle(page) {
  try {
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          if (typeof requestAnimationFrame !== 'function') return resolve(1);
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(1)));
        })
    );
  } catch {
    /* 页面已崩也无所谓，交给上层判定 */
  }
}

// ─────────────────────────── 主流程 ───────────────────────────

const htmlPath = path.resolve(args.html);
if (!existsSync(htmlPath)) {
  console.error(`HTML 不存在: ${htmlPath}`);
  process.exit(1);
}
const outDir = path.resolve(args.out);
await mkdir(outDir, { recursive: true });

const runs = [];
for (let i = 0; i < args.repeat; i++) {
  let r;
  try {
    r = await renderOnce(htmlPath, outDir, args);
  } catch (e) {
    // 关键：渲染崩了也必须留下 render.json，否则下游判分会静默变成空值
    r = {
      html: htmlPath,
      chrome: CHROME || 'playwright-bundled',
      clockMode: 'virtual',
      loadError: null,
      dragError: null,
      fatal: String(e?.message || e).slice(0, 400),
      ms: 0,
      facts: null,
      errors: { console: [], page: [], requests: [] },
      shots: {},
    };
  }
  runs.push(r);
  if (!args.quiet) {
    const s = r.shots;
    console.log(
      `[run ${i + 1}/${args.repeat}] ${r.ms}ms  clock=${r.clockMode}  ` +
        `t0=${s.t0?.bytes ?? 'X'}B  t1000=${s.t1000?.bytes ?? 'X'}B  view_b=${s.view_b?.bytes ?? 'X'}B  ` +
        `errors(c/p/r)=${r.errors.console.length}/${r.errors.page.length}/${r.errors.requests.length}` +
        (r.fatal ? `  FATAL=${r.fatal.slice(0, 80)}` : '')
    );
  }
}

// 确定性判定：两次运行的同一张图必须逐字节相同
let deterministic = null;
if (runs.length >= 2) {
  const keys = ['t0', 't1000', 'view_b'];
  const have = (r, k) => r.shots?.[k]?.sha256;
  deterministic = keys.every((k) => have(runs[0], k) && have(runs[0], k) === have(runs[1], k));
}

/** 循环安全的序列化：遇到循环引用就写 "[circular]"，绝不因为一个字段让整份报告写不出来 */
function safeJson(obj) {
  const seen = new WeakSet();
  return JSON.stringify(
    obj,
    (key, val) => {
      if (typeof val === 'object' && val !== null) {
        if (seen.has(val)) return '[circular]';
        seen.add(val);
      }
      return val;
    },
    2
  );
}

const primary = runs[0];
const report = {
  ...primary,
  repeat: runs.length,
  deterministic, // null = 只跑了一次，未验证
  allRunHashes: runs.map((r) => Object.fromEntries(Object.entries(r.shots).map(([k, v]) => [k, v.sha256.slice(0, 16)]))),
};
await writeFile(path.join(outDir, 'render.json'), safeJson(report));

const shotBytes = (k) => primary.shots?.[k]?.bytes ?? null;
const shotSha = (k) => primary.shots?.[k]?.sha256 ?? null;

console.log('\n--- render.json 摘要 ---');
console.log(JSON.stringify({
  html: path.basename(primary.html),
  clock: primary.clockMode,
  loadError: primary.loadError,
  fatal: primary.fatal ?? null,
  canvas: primary.facts?.canvas ?? null,
  webgl: primary.facts?.webgl ?? null,
  scene: primary.facts?.scene ?? null,
  errors: {
    console: primary.errors.console.length,
    page: primary.errors.page.length,
    requests: primary.errors.requests.length,
  },
  bytes: { t0: shotBytes('t0'), t1000: shotBytes('t1000'), view_b: shotBytes('view_b') },
  animated: shotSha('t0') !== null && shotSha('t0') !== shotSha('t1000'),
  moved: shotSha('t0') !== null && shotSha('t0') !== shotSha('view_b'),
  deterministic,
}, null, 2));
console.log(`\n输出目录: ${outDir}`);

process.exit(primary.loadError || primary.fatal ? 3 : 0);
