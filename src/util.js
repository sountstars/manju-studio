import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** 进度和日志一律写 stderr：MCP 模式下 stdout 是协议通道 */
export const log = (...a) => process.stderr.write(a.join(' ') + '\n');

/** execFile 的 Promise 版，不经过 shell，参数不会被注入 */
export function run(cmd, args, { timeout = 600000, cwd, encoding = 'utf8', env } = {}) {
  return new Promise((ok, fail) => {
    execFile(cmd, args, { timeout, cwd, encoding, env, maxBuffer: 256 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const why = err.code === 'ENOENT' ? '命令不存在' : String(stderr || err.message).trim().split('\n').slice(-6).join('\n');
        return fail(Object.assign(new Error(`${cmd} 执行失败: ${why}`), { stderr: String(stderr || '') }));
      }
      ok(stdout);
    });
  });
}

export function has(cmd, args = ['--version']) {
  try {
    execFileSync(cmd, args, { stdio: 'ignore', timeout: 15000 });
    return true;
  } catch (e) {
    // 有的命令 --version 返回非 0 但确实存在，只有“找不到命令”才算没有
    return e.code !== 'ENOENT';
  }
}

export async function duration(file) {
  const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { timeout: 30000 });
  const d = Number(out.trim());
  if (!Number.isFinite(d) || d <= 0) throw new Error(`读不到时长: ${file}`);
  return d;
}

/** Chrome / Chromium / Edge 的可执行文件路径，找不到返回 null（字幕和背景卡片会退化） */
export function findChrome() {
  if (process.env.CHROME_PATH) return existsSync(process.env.CHROME_PATH) ? process.env.CHROME_PATH : null;
  const candidates = {
    darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
    win32: [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean).flatMap(p => [join(p, 'Google/Chrome/Application/chrome.exe'), join(p, 'Microsoft/Edge/Application/msedge.exe')]),
    linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium', '/usr/bin/microsoft-edge'],
  }[process.platform] || [];
  return candidates.find(existsSync) || null;
}

export const ASPECTS = { '9:16': [1080, 1920], '16:9': [1920, 1080], '1:1': [1080, 1080] };

export const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const sleep = (ms, signal) => new Promise((ok, fail) => {
  if (signal?.aborted) return fail(signal.reason || new Error('已取消'));
  const t = setTimeout(ok, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); fail(signal.reason || new Error('已取消')); }, { once: true });
});

/**
 * 失败重试：默认 3 次，间隔递增；取消（signal）和明确不该重试的错误（e.fatal）直接抛出
 * 限流（e.retryAfter 秒）按服务端要求的时间等待，不算失败次数，最多等 maxWait 秒
 */
export async function retry(fn, { times = 3, delay = 1500, signal, maxWait = 900, onWait } = {}) {
  let err;
  let waited = 0;
  for (let i = 0; i < times; i++) {
    if (signal?.aborted) throw signal.reason || new Error('已取消');
    try { return await fn(i); } catch (e) {
      err = e;
      if (e.fatal || signal?.aborted) throw e;
      if (e.retryAfter && waited + e.retryAfter <= maxWait) {
        waited += e.retryAfter;
        onWait?.(e.retryAfter, e);
        await sleep(e.retryAfter * 1000, signal);
        i--;
        continue;
      }
      if (i < times - 1) await sleep(delay * (i + 1), signal);
    }
  }
  throw err;
}

/** 并发执行，最多 n 个同时进行；单个失败不影响其他，返回 [{ ok, value|error }] */
export async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try { out[i] = { ok: true, value: await fn(items[i], i) }; } catch (error) { out[i] = { ok: false, error }; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
  return out;
}

/** 字符串 → 稳定的正整数种子（同一角色每次得到同一个种子） */
export function hash(s) {
  let h = 2166136261;
  for (const c of String(s)) h = Math.imul(h ^ c.codePointAt(0), 16777619);
  return (h >>> 0) % 2147483647;
}

/** 文件 → data URL（参考图传给图像 / 视频接口用） */
export function dataUrl(file) {
  const buf = readFileSync(file);
  const mime = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[imageType(buf)] || 'application/octet-stream';
  return `data:${mime};base64,${buf.toString('base64')}`;
}

/** 下载到文件：先写临时文件再改名，失败不会留下半个文件 */
export async function download(url, file, { headers, timeout = 300000, signal } = {}) {
  const res = await fetch(url, { headers, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout) });
  if (!res.ok) throw await httpError(res, '下载');
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new Error('下载到的文件是空的');
  writeFileSync(`${file}.part`, buf);
  renameSync(`${file}.part`, file);
  return file;
}

/** 接口报错统一成「哪个服务 + 状态码 + 原因」，401/403/400 不重试（重试也没用，还浪费钱） */
export async function httpError(res, who) {
  const body = (await res.text().catch(() => '')).slice(0, 300);
  const retryAfter = rateLimitWait(res.status, res.headers.get('retry-after'), body);
  const hint = res.status === 401 || res.status === 403 ? '（Key 无效或没有权限，请到「设置」检查）' : retryAfter ? `（限流，${retryAfter} 秒后自动重试）` : res.status === 429 ? '（请求太频繁或额度用完）' : '';
  return Object.assign(new Error(`${who} 返回 HTTP ${res.status}${hint}：${body}`), { status: res.status, retryAfter, fatal: [400, 401, 403, 404, 422].includes(res.status) });
}

/** 限流时服务端要求等多久（秒）：Retry-After 头，或者正文里的「Retry after 33s」；不是限流返回 0 */
export function rateLimitWait(status, header, body = '') {
  if (status !== 429 && status !== 402 && status !== 503) return 0;
  const h = Number(header);
  if (Number.isFinite(h) && h > 0) return Math.min(300, Math.ceil(h) + 1);
  const m = String(body).match(/retry (?:after|in) (\d+(?:\.\d+)?)\s*s/i);
  if (m) return Math.min(300, Math.ceil(Number(m[1])) + 1);
  return status === 429 ? 20 : 0;
}

/** 按文件头判断图片类型（接口返回的格式不一定和扩展名一致） */
export function imageType(buf) {
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'jpg';
  if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'webp';
  return null;
}

/** 把 base（不带扩展名）下载 / 生成好的文件改成正确的扩展名，返回新路径；不是图片直接报错 */
export function settleImage(tmp, base) {
  const type = imageType(readFileSync(tmp).subarray(0, 12));
  if (!type) throw new Error(`返回的不是图片：${readFileSync(tmp).subarray(0, 120).toString().replace(/\s+/g, ' ')}`);
  const file = `${base}.${type}`;
  renameSync(tmp, file);
  return file;
}
