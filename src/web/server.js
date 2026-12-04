// 本地网页后台：只监听 127.0.0.1。接口都是 JSON，进度用 SSE 推送
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname } from 'node:path';
import { mergeConfig, maskConfig } from '../config.js';
import { STYLES } from '../prompts.js';
import { IMAGE_PROVIDERS } from '../providers/image.js';
import { VIDEO_PROVIDERS } from '../providers/video.js';
import { SCREENPLAY_TEMPLATE, toScreenplay } from '../script.js';
import { STAGE_NAMES, STAGES } from '../studio.js';
import { available, listVoices } from '../tts.js';
import { findChrome, has } from '../util.js';

const MIME = { '.mp4': 'video/mp4', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.wav': 'audio/wav', '.srt': 'text/plain; charset=utf-8', '.fcpxml': 'application/xml', '.json': 'application/json' };
const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

export function createApp(studio, { uiFile = new URL('./ui.html', import.meta.url) } = {}) {
  const clients = new Set();
  studio.on('update', u => { for (const res of clients) res.write(`data: ${JSON.stringify(u)}\n\n`); });
  const env = { ffmpeg: has('ffmpeg', ['-version']), chrome: Boolean(findChrome()), tts: available() };

  const routes = [
    ['GET', /^\/api\/meta$/, () => ({ version: pkg.version, styles: STYLES, stages: STAGES.map(id => ({ id, name: STAGE_NAMES[id] })), imageProviders: IMAGE_PROVIDERS, videoProviders: VIDEO_PROVIDERS, template: SCREENPLAY_TEMPLATE, env, home: studio.home })],
    ['GET', /^\/api\/config$/, () => maskConfig(studio.config())],
    ['PUT', /^\/api\/config$/, (_, body) => { studio.setConfig(mergeConfig(studio.config(), body)); return maskConfig(studio.config()); }],
    ['GET', /^\/api\/voices$/, async (_, __, q) => ({ voices: await listVoices(q.get('engine') || 'say').catch(() => []) })],
    ['GET', /^\/api\/projects$/, () => ({ projects: studio.list() })],
    ['POST', /^\/api\/projects$/, (_, body) => view(studio, studio.create(body || {}))],
    ['GET', /^\/api\/projects\/(\w+)$/, ([id]) => view(studio, studio.get(id))],
    ['DELETE', /^\/api\/projects\/(\w+)$/, ([id]) => { studio.remove(id); return { ok: true }; }],
    ['PUT', /^\/api\/projects\/(\w+)\/screenplay$/, ([id], body) => view(studio, studio.setScreenplay(id, body?.text || ''))],
    ['PUT', /^\/api\/projects\/(\w+)\/settings$/, ([id], body) => view(studio, studio.setSettings(id, body || {}))],
    ['PUT', /^\/api\/projects\/(\w+)\/shots\/(\w+)\/prompt$/, ([id, shot], body) => view(studio, studio.setShotPrompt(id, shot, body?.prompt))],
    ['POST', /^\/api\/projects\/(\w+)\/version$/, ([id], body) => view(studio, studio.selectVersion(id, body?.kind, body?.key, Number(body?.index)))],
    ['GET', /^\/api\/projects\/(\w+)\/estimate$/, ([id]) => studio.estimate(id)],
    ['POST', /^\/api\/projects\/(\w+)\/run$/, ([id], body) => {
      studio.get(id); // 不存在直接 404，不要后台静默失败
      studio.assertIdle(id);
      const until = STAGES.includes(body?.until) ? body.until : 'compose';
      const redo = body?.redo?.kind ? { kind: String(body.redo.kind), key: String(body.redo.key) } : undefined;
      studio.run(id, { until, redo }).catch(() => {}); // 结果通过 SSE 和项目状态反馈，错误已记进项目日志
      return { ok: true };
    }],
    ['POST', /^\/api\/projects\/(\w+)\/cancel$/, ([id]) => ({ ok: studio.cancel(id) })],
  ];

  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
      // 防 DNS rebinding：只接受本机 Host
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '')) return send(res, 403, { error: 'forbidden' });
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(readFileSync(uiFile));
      }
      if (url.pathname === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write('retry: 2000\n\n');
        clients.add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 25000);
        req.on('close', () => { clients.delete(res); clearInterval(ping); });
        return;
      }
      let m = url.pathname.match(/^\/files\/(\w+)\/(.+)$/);
      if (m && req.method === 'GET') return serveFile(req, res, studio.file(m[1], decodeURIComponent(m[2])), url.searchParams.has('download'));
      for (const [method, re, fn] of routes) {
        if (req.method !== method || !(m = url.pathname.match(re))) continue;
        if (method !== 'GET' && !String(req.headers['content-type'] || '').includes('application/json') && method !== 'DELETE') return send(res, 415, { error: '需要 JSON' });
        const body = method === 'GET' || method === 'DELETE' ? null : await readJson(req);
        return send(res, 200, await fn(m.slice(1), body, url.searchParams));
      }
      send(res, 404, { error: '没有这个接口' });
    } catch (e) {
      send(res, e.status || 500, { error: e.message });
    }
  });
}

/** 返回给界面的项目：附上剧本文本和每个镜头的当前图片，界面不用自己拼 */
function view(studio, p) {
  return { ...p, running: studio.runs.has(p.id), screenplay: p.drama ? toScreenplay(p.drama) : '' };
}

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readJson(req) {
  return new Promise((ok, fail) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > 2 * 1024 * 1024) { fail(Object.assign(new Error('内容太大'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { ok(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { fail(Object.assign(new Error('JSON 格式不对'), { status: 400 })); }
    });
    req.on('error', fail);
  });
}

/** 支持 Range，视频可以拖动进度条 */
function serveFile(req, res, file, download) {
  const { size } = statSync(file);
  const headers = { 'Content-Type': MIME[extname(file).toLowerCase()] || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
  if (download) headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(file.split(/[\\/]/).pop())}`;
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  if (m) {
    const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (start >= size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    return createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': size });
  createReadStream(file).pipe(res);
}
