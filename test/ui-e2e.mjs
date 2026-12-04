// 网页后台的真实点击测试：无头 Chrome（调试协议，零依赖）像人一样输入、点按钮，再核对后端数据。全程不弹窗口
// 用法: node test/ui-e2e.mjs [截图目录]   需要本机装有 Chrome / Chromium / Edge（可用 CHROME_PATH 指定）
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Studio } from '../src/studio.js';
import { findChrome } from '../src/util.js';
import { createApp } from '../src/web/server.js';

const CHROME = findChrome();
if (!CHROME) { console.log('没有找到 Chrome，跳过界面测试'); process.exit(0); }
const shots = process.argv[2];
if (shots) mkdirSync(shots, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let step = 0;
const ok = s => console.log(`✓ ${++step}. ${s}`);

const dir = mkdtempSync(join(tmpdir(), 'manju-ui-'));
const st = new Studio({ home: join(dir, 'home'), env: {} });
st.setConfig({ ...st.config(), image: { provider: 'placeholder' }, tts: { engine: process.platform === 'darwin' ? 'say' : 'auto', rate: 1 } });
const server = createApp(st);
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

// ---------- 极简 CDP 客户端 ----------
const port = 9300 + Math.floor(Math.random() * 500);
const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--autoplay-policy=no-user-gesture-required', `--remote-debugging-port=${port}`, `--user-data-dir=${join(dir, 'chrome')}`, '--window-size=1360,900', 'about:blank'], { stdio: 'ignore' });
const killer = setTimeout(() => { console.error('❌ 界面测试超过 5 分钟，强制结束'); chrome.kill('SIGKILL'); process.exit(1); }, 300000);
killer.unref();
let wsUrl;
for (let i = 0; i < 100 && !wsUrl; i++) { await sleep(100); try { wsUrl = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === 'page')?.webSocketDebuggerUrl; } catch { /* 还没启动 */ } }
if (!wsUrl) { chrome.kill('SIGKILL'); console.error('❌ Chrome 没有启动成功'); process.exit(1); }
const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('连不上 Chrome 调试接口')); setTimeout(() => rej(new Error('连接 Chrome 调试接口超时')), 10000); });
let seq = 0;
const pending = new Map();
const dialogs = [];
const errors = [];
ws.onmessage = e => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === 'Page.javascriptDialogOpening') { dialogs.push(m.params.message); cdp('Page.handleJavaScriptDialog', { accept: true }); }
  if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
};
const cdp = (method, params = {}) => new Promise(r => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
await cdp('Page.enable');
await cdp('Runtime.enable');
const js = async expr => {
  const r = await cdp('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(`页面脚本出错：${r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text}`);
  return r.result?.result?.value;
};
const until = async (expr, ms = 8000, what = expr) => { const end = Date.now() + ms; while (Date.now() < end) { if (await js(`return Boolean(${expr})`)) return; await sleep(80); } throw new Error(`等待超时：${what}`); };
const waitFor = async (fn, ms = 8000, what = '后端数据') => { const end = Date.now() + ms; while (Date.now() < end) { try { if (fn()) return; } catch { /* 还没就绪 */ } await sleep(100); } throw new Error(`等待超时：${what}`); };
const go = async hash => { await cdp('Page.navigate', { url: `${base}/?nolive&r=${++seq}#${hash}` }); await until(`document.querySelector('main h1, main .empty')`, 8000, `打开 ${hash}`); await sleep(200); };
const type = (sel, value) => js(`const el = document.querySelector(${JSON.stringify(sel)}); el.focus(); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));`);
const click = sel => js(`const el = [...document.querySelectorAll(${JSON.stringify(sel.split('::')[0])})].find(e => ${sel.includes('::') ? `e.textContent.includes(${JSON.stringify(sel.split('::')[1])})` : 'true'}); if (!el) throw new Error('找不到 ${sel.replace(/'/g, '')}'); el.click();`);
const text = () => js('return document.querySelector("main").innerText');
const snap = async name => {
  if (!shots) return;
  const r = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  writeFileSync(join(shots, `${name}.png`), Buffer.from(r.result.data, 'base64'));
};
const project = () => st.list()[0] && st.get(st.list()[0].id);

try {
  await go('/');
  assert.match(await text(), /新建短剧/);
  ok('首页：空项目列表显示「新建短剧」');

  // 新建：粘贴剧本 + 填入示例 + 选画风
  await go('/new');
  await click('#mode button::粘贴剧本');
  await click('#tpl');
  assert.match(await js('return document.querySelector("#sp").value'), /【镜头】/);
  await click('#styles button::国漫');
  await type('#resolution', '720p');
  await snap('1-新建');
  await click('#create');
  await waitFor(() => project(), 8000, '项目已创建');
  await until(`location.hash.includes('/script')`, 8000, '跳到剧本页');
  await until(`document.querySelector('#spEdit')`);
  const p0 = project();
  assert.equal(p0.settings.style, 'guoman');
  assert.equal(p0.drama.style, 'guoman');
  ok('新建：粘贴示例剧本、选国漫画风，创建后进入剧本页');

  // 改剧本并保存
  const id = p0.id;
  await js(`const t = document.querySelector('#spEdit'); t.value = t.value.replace('谁在那里？', '是谁在那里？'); t.dispatchEvent(new Event('input'));`);
  await click('#spSave');
  await waitFor(() => st.get(id).drama.episodes[0].shots[1].lines[0].text === '是谁在那里？', 8000, '剧本保存');
  ok('剧本页：改台词保存，后端剧本更新');

  // 生成到分镜
  await go(`/p/${id}/board`);
  assert.match(await text(), /待生成/);
  await click('button::生成到分镜');
  await waitFor(() => st.get(id).status === 'done', 60000, '分镜生成完成');
  await go(`/p/${id}/board`);
  await until(`document.querySelectorAll('.shot img').length === 4 && [...document.querySelectorAll('.shot img')].every(i => i.complete && i.naturalWidth > 0)`, 10000, '4 张分镜图显示出来');
  await snap('2-分镜');
  ok('点「生成到分镜」：4 张分镜图生成并在页面上显示');

  // 单镜头重画 → 版本按钮 → 切回第 1 版
  await click('#shot-e1s2 button::重画');
  await waitFor(() => st.get(id).shots.e1s2.image.versions.length === 2 && !st.runs.has(id), 30000, '重画完成');
  await go(`/p/${id}/board`);
  await until(`document.querySelectorAll('#shot-e1s2 .vers button').length === 2`);
  await click('#shot-e1s2 .vers button::1');
  await waitFor(() => st.get(id).shots.e1s2.image.current === 0, 8000, '切回第 1 版');
  ok('单镜头重画出第 2 版，点版本号切回第 1 版');

  // 自定义提示词
  await click('#shot-e1s3 button::提示词');
  await until(`document.querySelector('#pp')`);
  await type('#pp', 'a man walking out of the shadows, wet, rain');
  await click('#ppOnly');
  await waitFor(() => st.get(id).shots.e1s3.prompt === 'a man walking out of the shadows, wet, rain', 8000, '提示词保存');
  await until(`document.querySelector('#shot-e1s3 .stale')`, 8000, '显示「自定义」标记');
  ok('提示词弹窗：保存自定义提示词，镜头卡片出现「自定义」标记');

  // 角色与配音
  await go(`/p/${id}/chars`);
  await until(`document.querySelectorAll('.char img').length === 2`, 8000, '角色设定图');
  if (process.platform === 'darwin') {
    await until(`document.querySelector('[data-voice="林晚"] option[value="Tingting"], [data-voice="林晚"] option:nth-child(2)')`, 8000, '音色列表');
    // CI 机器上的中文音色可能只有一两个，选列表里最后一个
    const v = await js(`return [...document.querySelector('[data-voice="林晚"]').options].map(o => o.value).filter(Boolean).at(-1) || ''`);
    assert.ok(v, '音色列表不应为空');
    await type('[data-voice="林晚"]', v);
    await waitFor(() => st.get(id).voices.林晚 === v, 8000, '配音保存');
  }
  await snap('3-角色');
  ok('角色页：显示设定图，切换角色音色并保存');

  // 一键成片
  await go(`/p/${id}/board`);
  await click('button::一键成片');
  await waitFor(() => st.get(id).status === 'done' && st.get(id).outputs.e1, 120000, '成片完成');
  const p1 = st.get(id);
  if (process.platform === 'darwin') assert.equal(p1.voiceMap.林晚, st.get(id).voices.林晚, '用了选定的音色');
  await go(`/p/${id}/out`);
  await until(`document.querySelector('.out video')`);
  await until(`document.querySelector('.out video').readyState >= 1 && document.querySelector('.out video').duration > 5`, 15000, '视频可以播放');
  const links = await js(`return [...document.querySelectorAll('.out .dl a')].map(a => a.textContent)`);
  assert.equal(links.length, 5);
  const dl = await js(`return fetch(document.querySelector('.out .dl a').href).then(r => r.headers.get('content-disposition'))`);
  assert.match(dl, /attachment/);
  await snap('4-成片');
  ok(`一键成片：页面播放器能加载（${(await js(`return document.querySelector('.out video').duration`)).toFixed(1)} 秒），5 个下载链接可用`);

  // 费用弹窗、日志
  await go(`/p/${id}/logs`);
  assert.match(await text(), /全部完成/);
  await click('#costBtn');
  await until(`document.querySelector('.modal')`);
  assert.match(await js(`return document.querySelector('.modal').innerText`), /全部已生成|费用估算/);
  ok('日志页有「全部完成」，费用弹窗可打开');

  // 设置页
  await go('/settings');
  await click('.presets button::DeepSeek');
  assert.equal(await js(`return document.querySelector('#llm-baseUrl').value`), 'https://api.deepseek.com/v1');
  await type('#llm-apiKey', 'sk-ui-test-1234');
  await type('#image-provider', 'pollinations');
  await click('#saveCfg');
  await waitFor(() => st.config().llm.apiKey === 'sk-ui-test-1234' && st.config().llm.provider === 'openai', 8000, '设置保存');
  await go('/settings');
  assert.equal(await js(`return document.querySelector('#llm-apiKey').value`), '••••1234');
  await click('#saveCfg');
  await sleep(500);
  assert.equal(st.config().llm.apiKey, 'sk-ui-test-1234', '再次保存不会把打码当成新 Key');
  await snap('5-设置');
  ok('设置页：DeepSeek 预设自动填地址，Key 保存后打码显示，再保存不丢');

  // 项目设置：改名、删除
  await go(`/p/${id}/pset`);
  await type('#ps-title', '雨夜来客（改）');
  await click('#ps-save');
  await waitFor(() => st.get(id).title === '雨夜来客（改）', 8000, '改名');
  await go('/');
  assert.match(await text(), /雨夜来客（改）/);
  await until(`document.querySelector('.pcard img')?.naturalWidth > 0`, 8000, '项目卡片缩略图');
  await snap('6-首页');
  await go(`/p/${id}/pset`);
  await click('#ps-del');
  await waitFor(() => st.list().length === 0, 8000, '删除项目');
  assert.ok(dialogs.some(d => d.includes('不能恢复')), '删除前要确认');
  ok('项目设置：改名生效、首页显示缩略图；删除前弹确认，删除后列表为空');

  // 手机宽度不横向滚动
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await go('/new');
  assert.ok(await js('return document.documentElement.scrollWidth <= 391'), '手机宽度不应出现横向滚动');
  ok('手机宽度下页面不横向滚动');

  assert.deepEqual(errors, [], '页面不应有脚本错误');
  console.log(`\n界面测试 ${step} 项全部通过`);
} catch (e) {
  console.error('❌', e.message, errors.length ? `\n页面错误：${errors.join('\n')}` : '');
  await snap('失败现场').catch(() => {});
  process.exitCode = 1;
} finally {
  ws.close();
  chrome.kill('SIGKILL');
  server.closeAllConnections?.();
  server.close();
  await sleep(300);
  rmSync(dir, { recursive: true, force: true });
  process.exit();
}
