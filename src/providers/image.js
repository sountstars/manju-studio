// 出图：Pollinations（免费、无需 Key）/ OpenAI 兼容的 images 接口 / 火山方舟 Seedream（支持参考图）/ 离线占位图
import { writeFileSync } from 'node:fs';
import { FONT, screenshot } from '../render.js';
import { dataUrl, download, escapeHtml, findChrome, httpError, run, settleImage, sleep } from '../util.js';

export const IMAGE_PROVIDERS = {
  pollinations: { name: 'Pollinations（免费）', refs: false, needsKey: false },
  openai: { name: 'OpenAI 兼容接口', refs: false, needsKey: true },
  ark: { name: '火山方舟 Seedream', refs: true, needsKey: true },
  placeholder: { name: '离线占位图（不联网）', refs: false, needsKey: false },
};

/** 各家接口支持的尺寸不同：Pollinations 随意，OpenAI 只认三种，Seedream 要求总像素够大 */
export function imageSize(provider, aspect) {
  const portrait = aspect === '9:16';
  const square = aspect === '1:1';
  if (provider === 'openai') return square ? [1024, 1024] : portrait ? [1024, 1792] : [1792, 1024];
  if (provider === 'ark') return square ? [2048, 2048] : portrait ? [1440, 2560] : [2560, 1440];
  return square ? [1024, 1024] : portrait ? [576, 1024] : [1024, 576];
}

/**
 * 生成一张图。out 是不带扩展名的路径，按实际图片格式补上 .png/.jpg/.webp。refs 是本地参考图（角色设定图），只有支持参考图的服务会用到
 * 返回 { file, provider, paid }，paid 表示这次调用要计费
 */
export async function generateImage({ prompt, refs = [], seed, aspect = '9:16', out: base, cfg = {}, signal, label = '', caption }) {
  const out = `${base}.download`;
  const provider = cfg.provider || 'pollinations';
  const [w, h] = imageSize(provider, aspect);
  const sig = t => (signal ? AbortSignal.any([signal, AbortSignal.timeout(t)]) : AbortSignal.timeout(t));
  if (provider === 'placeholder') {
    await placeholder(caption || prompt, label, `${base}.png`, aspect);
    return { file: `${base}.png`, provider, paid: false };
  }
  if (provider === 'pollinations') {
    const root = (cfg.baseUrl || 'https://image.pollinations.ai').replace(/\/+$/, '');
    if (!cfg.apiKey && !cfg.baseUrl) await pace(signal);
    // URL 太长会被拒，提示词截到 1500 字
    const q = new URLSearchParams({ width: w, height: h, seed: String(seed ?? 1), nologo: 'true', model: cfg.model || 'flux' });
    // 匿名约 45 秒 1 张；在 enter.pollinations.ai 注册拿到 Key 后不再按 IP 限速
    if (cfg.apiKey) q.set('token', cfg.apiKey);
    const headers = cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : undefined;
    await download(`${root}/prompt/${encodeURIComponent(prompt.slice(0, 1500))}?${q}`, out, { timeout: 180000, signal, headers });
    return { file: settleImage(out, base), provider, paid: false };
  }
  if (!cfg.apiKey) throw Object.assign(new Error(`出图服务「${IMAGE_PROVIDERS[provider]?.name || provider}」没有填 API Key（设置 → 出图）`), { fatal: true });
  const root = (cfg.baseUrl || (provider === 'ark' ? 'https://ark.cn-beijing.volces.com/api/v3' : 'https://api.openai.com/v1')).replace(/\/+$/, '');
  const body = { model: cfg.model || (provider === 'ark' ? 'doubao-seedream-4-0-250828' : 'gpt-image-1'), prompt, n: 1, size: `${w}x${h}` };
  if (provider === 'ark') {
    Object.assign(body, { response_format: 'url', watermark: false, seed });
    if (refs.length) body.image = refs.slice(0, 4).map(dataUrl);
  }
  const res = await fetch(`${root}/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify(body),
    signal: sig(300000),
  });
  if (!res.ok) throw await httpError(res, '出图接口');
  const j = await res.json();
  const d = j.data?.[0];
  if (d?.b64_json) writeFileSync(out, Buffer.from(d.b64_json, 'base64'));
  else if (d?.url) await download(d.url, out, { signal });
  else throw new Error(`出图接口没有返回图片：${JSON.stringify(j.error || j).slice(0, 200)}`);
  return { file: settleImage(out, base), provider, paid: true };
}

/** 匿名使用 Pollinations 每个 IP 约 45 秒 1 张：主动排队，比撞上限流再等更省时间、日志也干净 */
export const POLLINATIONS_GAP = 46000;
let nextSlot = 0;
async function pace(signal) {
  const wait = nextSlot - Date.now();
  nextSlot = Math.max(Date.now(), nextSlot) + POLLINATIONS_GAP;
  if (wait > 0) await sleep(wait, signal);
}

/** 离线占位图：把镜头描述排版成一张分镜卡，用来先看节奏、不花钱 */
export async function placeholder(prompt, label, out, aspect) {
  const [w, h] = aspect === '9:16' ? [576, 1024] : aspect === '1:1' ? [1024, 1024] : [1024, 576];
  const hue = [...label].reduce((n, c) => n + c.codePointAt(0), 0) % 360;
  if (findChrome()) {
    const html = `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;width:${w}px;height:${h}px;overflow:hidden}
body{background:linear-gradient(160deg,hsl(${hue} 45% 22%),hsl(${(hue + 50) % 360} 50% 10%));font-family:${FONT};color:#fff;display:flex;flex-direction:column;justify-content:center;padding:0 48px;box-sizing:border-box}
b{font-size:44px;letter-spacing:2px;margin-bottom:24px}p{font-size:22px;line-height:1.6;opacity:.78;margin:0;word-break:break-all;white-space:pre-line}
</style><b>${escapeHtml(label)}</b><p>${escapeHtml(prompt.slice(0, 260))}</p>`;
    try { await screenshot(html, out, w, h); return out; } catch { /* Chrome 出问题时退回纯色图，不影响流程 */ }
  }
  await run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', `color=c=0x${hsl(hue)}:s=${w}x${h}`, '-frames:v', '1', out]);
  return out;
}

const hsl = h => {
  const f = n => { const k = (n + h / 30) % 12; return Math.round(255 * (0.25 - 0.15 * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); };
  return [f(0), f(8), f(4)].map(x => x.toString(16).padStart(2, '0')).join('');
};
