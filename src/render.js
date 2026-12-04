// 用无头 Chrome 把 HTML 渲染成透明背景的 PNG（字幕、占位图）。没有 Chrome 时调用方会退化处理
import { spawn } from 'node:child_process';
import { existsSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { findChrome } from './util.js';

/**
 * 无头 Chrome 的 --screenshot 偶尔截完图不退出（进程一直挂着），所以不等它退出：
 * 截图文件写完（大小稳定）就结束进程；超时强制结束
 */
export async function screenshot(html, out, width, height, chrome = findChrome(), { timeout = 45000 } = {}) {
  if (!chrome) throw new Error('没有找到 Chrome / Chromium / Edge');
  const page = out.replace(/\.png$/, '.html');
  const profile = `${out}.profile`;
  writeFileSync(page, html);
  rmSync(out, { force: true });
  const child = spawn(chrome, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--force-device-scale-factor=1', '--default-background-color=00000000', '--allow-file-access-from-files',
    `--user-data-dir=${profile}`, `--window-size=${width},${height}`, `--screenshot=${out}`, pathToFileURL(page).href,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', d => { stderr = (stderr + d).slice(-2000); });
  try {
    await new Promise((ok, fail) => {
      let exited = false;
      let lastSize = -1;
      const end = Date.now() + timeout;
      child.on('error', e => { exited = true; fail(new Error(`Chrome 启动失败：${e.message}`)); });
      child.on('exit', () => { exited = true; });
      const tick = setInterval(() => {
        const size = existsSync(out) ? statSync(out).size : 0;
        if (size > 0 && size === lastSize) { clearInterval(tick); ok(); return; }
        lastSize = size;
        if (exited && !size) { clearInterval(tick); fail(new Error(`Chrome 截图失败：${stderr.trim().split('\n').slice(-3).join(' ')}`)); return; }
        if (Date.now() > end) { clearInterval(tick); fail(new Error(`Chrome 截图超时（${timeout / 1000} 秒）`)); }
      }, 150);
    });
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    rmSync(page, { force: true });
    await new Promise(r => setTimeout(r, 100)); // 等进程真正退出再删配置目录
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5 }); } catch { /* Windows 上偶尔还被占用，留下也不影响结果 */ }
  }
  return out;
}

export const FONT = `'PingFang SC','Hiragino Sans GB','Microsoft YaHei','Noto Sans CJK SC','Source Han Sans SC','WenQuanYi Micro Hei',sans-serif`;
