/**
 * feedback.mjs —— 提示词协议 + 反馈构造
 *
 * 这是全项目的**自变量所在**：五个条件发给模型的话，
 * 差别只允许出现在 buildFeedback() 里。改这里等于改实验，必须同步改配置与报告。
 */

/** system prompt：五个条件逐字相同（计划附录 B.2） */
export const SYSTEM_PROMPT = `You produce exactly ONE self-contained HTML file.
Rules:
1. Load three.js r170 from the jsdelivr ESM build.
2. The scene must contain the subject and the prop named in the instruction.
3. Add orbit controls so the user can rotate the camera.
4. After setup, run:  window.__scene = { objects: [...], controls: "orbit" }
5. Output only the HTML. No markdown fences.
Budget: at most 8000 tokens.`;

/** 第一次调用：只给题目 */
export function buildInitialMessages(prompt) {
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: prompt },
  ];
}

/** 检查项 → 给模型看的人话（C2/C3 共用） */
const CHECK_MESSAGES = {
  E0: 'the response was cut off before the file was complete',
  E1: 'the page failed to load',
  E2: 'the page raised runtime errors (see below)',
  E3: 'the canvas rendered empty (only the background colour)',
  E4: 'window.__scene does not declare all required objects',
  E5: 'dragging on the canvas does not change the camera',
  E6: 'nothing animates: the scene is identical one second later',
};

function failedChecks(checks) {
  if (!checks) return [];
  return ['E0', 'E1', 'E2', 'E3', 'E4', 'E5', 'E6'].filter((k) => checks.checks?.[k]?.pass === false);
}

function errorLines(checks) {
  const out = [];
  const bag = checks?.checks?.E2?.detail;
  if (bag && bag.first && bag.first.length) {
    for (const e of bag.first) out.push(`  - ${String(e).slice(0, 200)}`);
  }
  return out;
}

/**
 * 构造反馈文本。
 * C1b（安慰剂）：只说"没过"，不给任何内容。
 * C2（错误文本）：逐条列出失败的检查。
 * C3（+视觉）：在 C2 之上，追加两张截图 + 一句固定模板的描述。
 */
export function buildFeedback({ condition, checks, target, round }) {
  if (condition === 'C1b') {
    return {
      text: 'Your previous attempt did not pass the automatic checks.\nFix it and return the complete file.',
      images: [],
      captionSource: null,
    };
  }

  const failed = failedChecks(checks);
  const lines = [`Round ${round} failed these automatic checks. Fix them and return the complete file.`];
  for (const k of failed) lines.push(`- ${k}: ${CHECK_MESSAGES[k] || 'check failed'}`);
  const errs = errorLines(checks);
  if (errs.length) lines.push('Runtime errors:', ...errs);

  if (condition === 'C2') {
    return { text: lines.join('\n'), images: [], captionSource: null };
  }

  // C3：追加视觉证据。描述来自"独立的 caption 源"（mock 阶段用检查结果生成模板句）
  const caption = templateCaption(checks, target);
  const text = [
    ...lines,
    '',
    'Visual evidence (2 fixed viewpoints attached: screenshots at t=0s and after a fixed drag).',
    `Caption: ${caption}`,
  ].join('\n');

  return {
    text,
    images: ['t0.png', 'view_b.png'], // 真实的图片附件在第 5 步接多模态模型时改为 base64
    captionSource: 'template',
  };
}

/** 模板化 caption（mock 阶段；真实实验应改为独立 VLM 描述截图） */
function templateCaption(checks, target) {
  const c = checks?.checks ?? {};
  const names = (target || []).map((t) => t.name);
  if (c.E3?.pass === false) return 'the canvas is empty; nothing is visible.';
  const parts = [];
  if (c.E4?.pass === false) {
    const missing = (c.E4.detail?.groups || []).filter((g) => !g.matched).map((g) => g.name);
    parts.push(`the declared objects do not include ${missing.join(', ')}`);
  }
  if (c.E6?.pass === false) parts.push('nothing moves between the two frames');
  if (c.E5?.pass === false) parts.push('the view does not change after dragging');
  if (!parts.length) parts.push(`a scene containing ${names.join(' and ') || 'objects'} is visible`);
  return parts.join('; ') + '.';
}
