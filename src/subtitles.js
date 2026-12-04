// 字幕：把每段口播切成短行、按字数分配时间、输出 SRT，并渲染成 PNG 供烧录
import { join } from 'node:path';
import { FONT, screenshot } from './render.js';
import { escapeHtml, run } from './util.js';

const PUNCT_END = /[，。！？、；：,.!?;:…\s]+$/u;

const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'word' }) : null;
/** 中文分词（Node 自带 ICU），英文单词、数字都是一个整体；没有分词器时退化为逐字 */
export const words = s => (segmenter ? [...segmenter.segment(s)].map(x => x.segment) : [...s]);

/** 一段没有标点可断的长文字，按词切成长度接近的几行，避免把词拆开或最后一行只剩一个字 */
export function splitBalanced(text, max) {
  const n = Math.ceil(text.length / max);
  const target = text.length / n;
  const out = [];
  let cur = '';
  for (const w of words(text)) {
    if (cur && cur.length + w.length > max) { out.push(cur); cur = ''; }
    else if (cur && out.length < n - 1 && cur.length + w.length / 2 > target) { out.push(cur); cur = ''; }
    cur += w;
    while (cur.length > max) { out.push(cur.slice(0, max)); cur = cur.slice(max); } // 单个“词”超长（比如很长的英文）才硬切
  }
  if (cur) out.push(cur);
  return out.map(s => s.trim()).filter(Boolean);
}

/** 切成每行不超过 max 个字：先按标点断，太长的按词均分；行尾标点去掉（短视频字幕的习惯） */
export function chunkText(text, max = 14) {
  const pieces = String(text).split(/(?<=[，。！？、；：,!?;:…])/u).map(s => s.trim()).filter(Boolean);
  const lines = [];
  let buf = '';
  const flush = () => {
    const t = buf.replace(PUNCT_END, '').trim();
    if (t) lines.push(...(t.length > max ? splitBalanced(t, max) : [t]));
    buf = '';
  };
  for (const p of pieces) {
    if (buf && (buf + p).replace(PUNCT_END, '').length > max) flush();
    buf += p;
  }
  flush();
  // 行内的逗号、顿号、句号等换成空格，这是短视频字幕的惯例；问号和感叹号保留语气
  return lines.map(l => l.replace(/[，、；：。,;:]\s*/gu, ' ').replace(/\s{2,}/g, ' ').trim()).filter(Boolean);
}

/** 按每行的字数，把 [start, start+dur] 这段时间分给各行 */
export function timeLines(lines, start, dur) {
  const weight = s => Math.max(1, s.replace(/\s/g, '').length);
  const total = lines.reduce((n, l) => n + weight(l), 0);
  let t = start;
  return lines.map((text, i) => {
    const d = i === lines.length - 1 ? start + dur - t : (dur * weight(text)) / total;
    const e = { text, start: t, end: t + d };
    t += d;
    return e;
  });
}

const ts = s => {
  const ms = Math.max(0, Math.round(s * 1000));
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};

export function toSrt(entries) {
  return entries.map((e, i) => `${i + 1}\n${ts(e.start)} --> ${ts(e.end)}\n${e.text}\n`).join('\n');
}

/** 字幕行高（像素）；一张长图里每行占一格，渲染一次再裁开 */
export const ROW = 200;

export function sheetHtml(lines, width, fontSize) {
  const rows = lines.map(l => `<div class="r"><span>${escapeHtml(l)}</span></div>`).join('');
  return `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;background:transparent}
.r{height:${ROW}px;width:${width}px;display:flex;align-items:center;justify-content:center}
span{font:900 ${fontSize}px/1.2 ${FONT};color:#fff;letter-spacing:2px;white-space:nowrap;
  -webkit-text-stroke:${Math.round(fontSize / 9)}px #000;paint-order:stroke fill;text-shadow:0 6px 18px rgba(0,0,0,.55)}
</style>${rows}`;
}

/** 渲染所有字幕行 → 每行一个 PNG，返回文件路径数组 */
export async function renderLines(lines, dir, width, fontSize) {
  const BATCH = 40; // Chrome 截图高度有上限（约 16384px），每张长图最多 40 行
  const files = [];
  for (let b = 0; b * BATCH < lines.length; b++) {
    const part = lines.slice(b * BATCH, (b + 1) * BATCH);
    const sheet = join(dir, `subs-sheet-${b}.png`);
    await screenshot(sheetHtml(part, width, fontSize), sheet, width, ROW * part.length);
    files.push(...await Promise.all(part.map(async (_, i) => {
      const out = join(dir, `sub-${String(b * BATCH + i).padStart(3, '0')}.png`);
      await run('ffmpeg', ['-y', '-v', 'error', '-i', sheet, '-vf', `crop=${width}:${ROW}:0:${i * ROW}`, '-frames:v', '1', out]);
      return out;
    })));
  }
  return files;
}
