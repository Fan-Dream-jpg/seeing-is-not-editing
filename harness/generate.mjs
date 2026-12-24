/**
 * generate.mjs —— 模型适配层
 *
 * 三个 provider：
 *   mock       假模型：返回模板 HTML，并**故意制造五类故障**（报错/白屏/没动画/缺道具/HTML 截断）
 *   api        云端 OpenAI 兼容接口
 *   local_vllm 本地 vLLM 的 OpenAI 兼容接口
 *
 * 为什么先做 mock：五条件的分支、修复循环、预算护栏、CSV 记账——这些逻辑的 bug
 * 应该在花第一分钱之前就踩完。
 *
 * mock 的约定：给定 (prompt_id, condition, seed)，故障类型固定；修复轮有概率修好
 * （C2/C3 高、C1b 低）。这样流水线能跑出"看起来合理"的曲线，便于验证实现是否正确。
 * 注意：mock 产出的数字**没有任何研究含义**，只为验流水线。
 */

// ─────────────────────────── 工具 ───────────────────────────

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}
const unitOf = (str) => fnv1a(str) / 0xffffffff;

/** 确定性洗牌（同 seed 同顺序） */
export function seededShuffle(list, seed) {
  const a = [...list];
  let s = fnv1a(String(seed)) || 1;
  for (let i = a.length - 1; i > 0; i--) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ─────────────────────────── mock ───────────────────────────

const FLAWS = ['none', 'static', 'missing_prop', 'runtime_error', 'blank', 'truncated'];

/**
 * 决定这一轮产物的故障类型。
 * 规则：每个 (prompt,condition,seed) 第一轮抽一个故障；之后每轮按"修复概率"决定是否修好。
 */
export function pickFlaw({ promptId, condition, seed, round }) {
  const base = `${promptId}|${condition}|${seed}`;
  if (round === 1) {
    const u = unitOf(base);
    // 60% 会有故障（模拟前沿模型"一次就写对"没那么容易）
    if (u < 0.40) return 'none';
    return FLAWS[1 + Math.floor(unitOf(base + '|flaw') * (FLAWS.length - 1))];
  }
  const first = pickFlaw({ promptId, condition, seed, round: 1 });
  if (first === 'none') return 'none';
  const repairProb = condition === 'C1b' ? 0.35 : 0.8; // 安慰剂几乎修不好
  const u = unitOf(`${base}|round${round}`);
  return u < repairProb ? 'none' : first;
}

function buildHtml({ prompt, flaws, objects, animated }) {
  const L = [];
  L.push('<!doctype html>');
  L.push('<html lang="en"><head><meta charset="utf-8"><title>mock</title>');
  L.push('<style>html,body{margin:0;background:#0d0f12;overflow:hidden}canvas{display:block}</style>');
  L.push('</head><body>');
  L.push('<canvas id="c" width="800" height="600"></canvas>');
  L.push('<script>');
  L.push('"use strict";');
  L.push('var cv=document.getElementById("c");');
  L.push('var gl=null,ver="";');
  L.push('["webgl2","webgl"].forEach(function(t){try{gl=gl||cv.getContext(t,{preserveDrawingBuffer:true,antialias:false});if(gl)ver=t}catch(e){}});');
  if (flaws.includes('runtime_error')) {
    L.push('throw new Error("mock: THREE.Pelican is not a function");');
  }
  L.push('if(!gl){throw new Error("no webgl")}');
  // 最小着色器 + 立方体
  L.push('var vs="attribute vec3 p;attribute vec3 k;uniform mat4 m;varying vec3 v;void main(){v=k;gl_Position=m*vec4(p,1.0);}";');
  L.push('var fs="precision mediump float;varying vec3 v;void main(){gl_FragColor=vec4(v,1.0);}";');
  L.push('function sh(t,s){var o=gl.createShader(t);gl.shaderSource(o,s);gl.compileShader(o);return o;}');
  L.push('var pr=gl.createProgram();gl.attachShader(pr,sh(gl.VERTEX_SHADER,vs));gl.attachShader(pr,sh(gl.FRAGMENT_SHADER,fs));gl.linkProgram(pr);gl.useProgram(pr);');
  L.push('var P=[],C=[];');
  L.push('function quad(a,b,c,d,col){[a,b,c,a,c,d].forEach(function(q){P.push(q[0],q[1],q[2]);C.push(col[0],col[1],col[2]);});}');
  L.push('var v=[[-1,-1,1],[1,-1,1],[1,1,1],[-1,1,1],[-1,-1,-1],[1,-1,-1],[1,1,-1],[-1,1,-1]];');
  L.push('quad(v[0],v[1],v[2],v[3],[1,.45,.1]);quad(v[1],v[5],v[6],v[2],[.9,.85,.2]);');
  L.push('quad(v[4],v[0],v[3],v[7],[.35,.85,.45]);quad(v[3],v[2],v[6],v[7],[.85,.3,.95]);');
  L.push('quad(v[4],v[5],v[1],v[0],[.3,.35,.9]);quad(v[5],v[4],v[7],v[6],[.1,.6,.95]);');
  L.push('function buf(arr){var b=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,b);gl.bufferData(gl.ARRAY_BUFFER,new Float32Array(arr),gl.STATIC_DRAW);return b;}');
  L.push('var bp=buf(P),bc=buf(C);');
  L.push('var ap=gl.getAttribLocation(pr,"p"),ak=gl.getAttribLocation(pr,"k"),um=gl.getUniformLocation(pr,"m");');
  L.push('gl.bindBuffer(gl.ARRAY_BUFFER,bp);gl.enableVertexAttribArray(ap);gl.vertexAttribPointer(ap,3,gl.FLOAT,false,0,0);');
  L.push('gl.bindBuffer(gl.ARRAY_BUFFER,bc);gl.enableVertexAttribArray(ak);gl.vertexAttribPointer(ak,3,gl.FLOAT,false,0,0);');
  L.push('var dragY=0,dragP=0,drag=false,lx=0,ly=0;');
  L.push('cv.addEventListener("pointerdown",function(e){drag=true;lx=e.clientX;ly=e.clientY;});');
  L.push('cv.addEventListener("pointermove",function(e){if(!drag)return;dragY+=(e.clientX-lx)*0.01;dragP+=(e.clientY-ly)*0.01;lx=e.clientX;ly=e.clientY;});');
  L.push('cv.addEventListener("pointerup",function(){drag=false;});');
  L.push('function mul(a,b){var o=new Float32Array(16);for(var c=0;c<4;c++)for(var r=0;r<4;r++){var s=0;for(var k=0;k<4;k++)s+=a[k*4+r]*b[c*4+k];o[c*4+r]=s;}return o;}');
  L.push('function persp(f,a,n,fa){var t=1/Math.tan(f/2),nf=1/(n-fa),o=new Float32Array(16);o[0]=t/a;o[5]=t;o[10]=(fa+n)*nf;o[11]=-1;o[14]=2*fa*n*nf;return o;}');
  L.push('function look(e,c,u){var z=[e[0]-c[0],e[1]-c[1],e[2]-c[2]],l=Math.hypot(z[0],z[1],z[2])||1;z=[z[0]/l,z[1]/l,z[2]/l];');
  L.push('var x=[u[1]*z[2]-u[2]*z[1],u[2]*z[0]-u[0]*z[2],u[0]*z[1]-u[1]*z[0]];l=Math.hypot(x[0],x[1],x[2])||1;x=[x[0]/l,x[1]/l,x[2]/l];');
  L.push('var y=[z[1]*x[2]-z[2]*x[1],z[2]*x[0]-z[0]*x[2],z[0]*x[1]-z[1]*x[0]];var o=new Float32Array(16);');
  L.push('o[0]=x[0];o[1]=y[0];o[2]=z[0];o[4]=x[1];o[5]=y[1];o[6]=z[1];o[8]=x[2];o[9]=y[2];o[10]=z[2];o[15]=1;return o;}');
  L.push('var PP=persp(Math.PI/4,800/600,0.1,100),VV=look([3.2,2.4,3.6],[0,0,0],[0,1,0]);');
  L.push('function rotY(a){var c=Math.cos(a),s=Math.sin(a),o=new Float32Array(16);o[0]=c;o[2]=-s;o[5]=1;o[8]=s;o[10]=c;o[15]=1;return o;}');
  L.push('function draw(){');
  L.push('var t=' + (animated ? 'performance.now()*0.0015' : '0') + ';');
  if (flaws.includes('blank')) {
    L.push('gl.viewport(0,0,800,600);gl.clearColor(0.05,0.06,0.07,1);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);return;');
  } else {
    L.push('var M=rotY(dragY+t+0.6),MV=mul(VV,M),MVP=mul(PP,MV);');
    L.push('gl.viewport(0,0,800,600);gl.clearColor(0.05,0.06,0.07,1);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);');
    L.push('gl.enable(gl.DEPTH_TEST);gl.uniformMatrix4fv(um,false,MVP);gl.drawArrays(gl.TRIANGLES,0,36);');
  }
  L.push('}');
  L.push('function loop(){draw();requestAnimationFrame(loop);}');
  L.push('requestAnimationFrame(loop);');
  L.push('window.__scene={objects:' + JSON.stringify(objects) + ',controls:"drag"};');
  L.push('</' + 'script>');
  L.push('</body></html>');
  let html = L.join('\n');
  if (flaws.includes('truncated')) {
    html = html.slice(0, Math.floor(html.length * 0.8));
  }
  return html;
}

function mockGenerate({ prompt, promptId, condition, seed, round }) {
  const flaws = pickFlaw({ promptId, condition, seed, round });
  // 缺道具：声明的 objects 里只有主体
  const targets = (prompt.target || []).map((t) => t.name);
  let objects = targets.length ? targets : ['cube'];
  if (flaws.includes('missing_prop') && objects.length > 1) objects = objects.slice(0, 1);
  const animated = !flaws.includes('static');

  const html = buildHtml({ prompt, flaws, objects, animated });
  const tokensOut = Math.round(html.length / 4);
  const tokensIn = round === 1 ? 900 : 900 + Math.round(html.length / 4);

  return {
    html,
    finishReason: flaws.includes('truncated') ? 'length' : 'stop',
    usage: { in: tokensIn, out: tokensOut },
    model: 'mock-model',
    provider: 'mock',
    flaws,
  };
}

// ─────────────────────────── 真实 API ───────────────────────────

/**
 * 从模型回复里抽出 HTML。
 * 实测教训：模型经常在 HTML 前面写一段说明（"Here's a complete HTML document…"），
 * 甚至是说明 + ```html 围栏 + HTML。旧实现只处理"整段都在围栏里"，会把说明一起落进文件，
 * 浏览器于是把说明渲染成页面顶部的文字 —— 既污染截图，也污染语义判分。
 * 策略：优先取第一个围栏块；否则从第一个 <!doctype/<html 开始截断到最后一个 </html>。
 */
export function stripFences(text) {
  const t = String(text ?? '').trim();

  // 1) 有围栏：取第一个块（无论围栏内外还有什么）
  const fenced = t.match(/```(?:html|HTML)?\s*\n?([\s\S]*?)```/);
  if (fenced && /<(?:!doctype|html)/i.test(fenced[1])) {
    return fenced[1].trim();
  }

  // 2) 无围栏：从文档起点截到文档终点
  const startMatch = t.match(/<!doctype\s+html|<html[\s>]/i);
  if (startMatch) {
    const start = startMatch.index;
    const endTag = t.toLowerCase().lastIndexOf('</html>');
    return (endTag > start ? t.slice(start, endTag + 7) : t.slice(start)).trim();
  }

  // 3) 兜底：原样返回（让 E0/E1 去判定它不合格）
  return t;
}

async function openaiCompatible({ baseUrl, apiKey, model, temperature, topP, maxTokens, seed, params }, messages) {
  const t0 = Date.now();
  const body = {
    model,
    messages,
    temperature,
    top_p: topP,
    max_tokens: maxTokens,
    ...(params || {}), // 透传额外参数（如 effort / reasoning_effort）；实验里改这里 = 改配置，不许改代码
  };
  if (seed != null) body.seed = seed;

  const res = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`API ${res.status}: ${txt.slice(0, 300)}`);
  }
  const j = await res.json();
  const choice = j.choices?.[0] || {};
  const msg = choice.message || {};
  const text = msg.content ?? '';
  const reasoningLen = (msg.reasoning_content || msg.reasoning || '').length;
  const usage = j.usage || {};
  return {
    html: stripFences(text),
    finishReason: choice.finish_reason ?? null,
    usage: { in: usage.prompt_tokens ?? 0, out: usage.completion_tokens ?? 0 },
    reasoningLen,
    model: j.model || model,
    provider: 'api',
    ms: Date.now() - t0,
    raw: { id: j.id, created: j.created, system_fingerprint: j.system_fingerprint ?? null },
  };
}

// ─────────────────────────── 工厂 ───────────────────────────

export function createGenerator(cfg) {
  const g = cfg.models.generator;
  if (g.provider === 'mock') {
    return {
      meta: { provider: 'mock', model: 'mock-model' },
      async generate(ctx) {
        return { ...mockGenerate(ctx), ms: 5 };
      },
    };
  }
  const baseUrl = g.endpoint || process.env.A1_BASE_URL;
  const apiKey = process.env[g.apiKeyEnv || 'A1_API_KEY'] || '';
  if (!baseUrl) throw new Error('models.generator.endpoint 未配置（或设 A1_BASE_URL）');

  return {
    meta: { provider: g.provider, model: g.name },
    async generate(ctx) {
      const messages = ctx.messages;
      return openaiCompatible(
        {
          baseUrl,
          apiKey,
          model: g.name,
          temperature: g.temperature,
          topP: g.top_p,
          maxTokens: g.max_tokens,
          seed: ctx.seed ?? null,
          params: g.params ?? null,
        },
        messages
      );
    },
  };
}

/** 价格为每百万 token 的美元数；未知则返回 0（报告里披露为"未计"）*/
export function estimateUsd(usage, price = { in: 0, out: 0 }) {
  return (usage.in / 1e6) * price.in + (usage.out / 1e6) * price.out;
}
