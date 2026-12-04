// 端到端：真实跑 ffmpeg / 配音 / Chrome，外部服务用模拟服务器。覆盖整条流水线、增量重做、版本、失败与停止、网页接口、MCP
// 用法: node test/e2e.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/web/server.js';
import { SCREENPLAY_TEMPLATE } from '../src/script.js';
import { Studio } from '../src/studio.js';
import { duration, run } from '../src/util.js';
import { installedVoices } from '../src/voices.js';
import { startMock } from './mock-providers.mjs';

const mock = await startMock();
// 卡住时不要无限等：5 分钟强制结束并报错
setTimeout(() => { console.error('❌ 超时：5 分钟没有跑完'); process.exit(1); }, 300000).unref();
const root = mkdtempSync(join(tmpdir(), 'manju-e2e-'));
const tts = process.platform === 'darwin' ? 'say' : 'auto';
let n = 0;
const step = (msg) => console.log(`✓ ${++n}. ${msg}`);
const count = pred => mock.reqs.filter(pred).length;
const isImg = r => r.path.startsWith('/prompt/');
const isVideoSubmit = r => r.method === 'POST' && r.path === '/api/v3/contents/generations/tasks';

function studio(name, cfg) {
  const st = new Studio({ home: join(root, name), env: {} });
  st.setConfig({ ...st.config(), ...cfg, tts: { engine: tts, rate: 1.1 }, concurrency: { image: 3, video: 3, tts: 3, compose: 3 } });
  return st;
}
const free = { image: { provider: 'pollinations', baseUrl: mock.base } };
const paid = {
  llm: { provider: 'openai', baseUrl: `${mock.base}/v1`, apiKey: 'llm-key', model: 'm' },
  image: { provider: 'pollinations', baseUrl: mock.base },
  video: { provider: 'seedance', baseUrl: `${mock.base}/api/v3`, apiKey: 'ark', model: 'seedance', resolution: '720p' },
};
const streams = async f => (await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width,height', '-of', 'csv=p=0', f])).trim().split('\n');

try {
  // 1. 故事 → 大模型拆剧本 → 出图 → 图生视频 → 配音 → 成片
  {
    const st = studio('a', paid);
    const p0 = st.create({ story: '少女在后山神社遇到被封印的狐妖', settings: { style: 'guoman', episodes: 1, shots: 3 } });
    const est = st.estimate(p0.id);
    assert.ok(est.total > 0 && est.items.some(i => i.label === '图生视频'), '付费服务要有估算');
    const p = await st.run(p0.id);
    assert.equal(p.status, 'done', JSON.stringify(p.logs.slice(-3)));
    assert.equal(p.title, '月下契约');
    assert.ok(p.warnings.some(w => w.includes('不存在的人')) && p.warnings.some(w => w.includes('超过上限')));
    assert.equal(Object.keys(p.assets).length, 3, '每个角色一张设定图');
    assert.equal(count(isVideoSubmit), 3, '每个镜头一个视频任务');
    const o = p.outputs.e1;
    const dir = st.dir(p.id);
    const total = await duration(join(dir, o.video));
    assert.ok(total > 12 && total < 30, `时长 ${total}`);
    assert.deepEqual(await streams(join(dir, o.video)), ['video,720,1280', 'audio']);
    const srt = readFileSync(join(dir, o.srt), 'utf8');
    assert.match(srt, /那年夏天/);
    assert.doesNotMatch(srt, /颤抖/, '表演提示不进字幕');
    assert.ok(existsSync(join(dir, o.jianying, 'draft_content.json')));
    assert.ok(existsSync(join(dir, o.fcpxml)));
    const kinds = p.ledger.map(l => l.kind);
    assert.ok(kinds.includes('llm') && kinds.filter(k => k === 'video').length === 3, '账本记了大模型和视频');
    assert.equal(p.ledger.find(l => l.kind === 'llm').qty, 3200);
    const zh = (await installedVoices(tts)).filter(v => v.locale === 'zh_CN').length;
    // CI 的 macOS 只装了一个中文音色，分不开时应该提示用户，而不是悄悄重复
    if (zh >= 3) assert.ok(p.voiceMap.苏小满 && p.voiceMap.苏小满 !== p.voiceMap.白狐, '不同角色不同音色');
    else assert.ok(p.logs.some(l => /共用了同一个声音/.test(l.msg)), '音色不够时要提示');
    step(`故事 → 成片：${p.drama.episodes[0].shots.length} 镜 ${total.toFixed(1)} 秒，视频任务 3 个，花费 ¥${p.ledger.reduce((a, l) => a + l.cost, 0).toFixed(2)}`);

    // 2. 再跑一次：什么都不重做，也不花钱
    const imgs = count(isImg), vids = count(isVideoSubmit), cost = p.ledger.length;
    const again = await st.run(p.id);
    assert.equal(again.status, 'done');
    assert.equal(count(isImg), imgs);
    assert.equal(count(isVideoSubmit), vids);
    assert.equal(again.ledger.length, cost);
    assert.equal(st.estimate(p.id).total, 0);
    step('再次运行：没有任何重复的出图、视频请求和费用');

    // 3. 改一个镜头的画面 → 只重画这一张、只重做这一段视频
    const { toScreenplay } = await import('../src/script.js');
    const text = toScreenplay(again.drama).replace('白狐睁开眼睛', '白狐睁开金色的眼睛');
    st.setScreenplay(p.id, text);
    assert.equal(st.estimate(p.id).items.find(i => i.label === '分镜图').count, 1);
    const p3 = await st.run(p.id);
    assert.equal(p3.status, 'done');
    assert.equal(count(isImg) - imgs, 1, '只重画改动的镜头');
    assert.equal(count(isVideoSubmit) - vids, 1, '只重做改动镜头的视频');
    assert.equal(p3.shots.e1s2.image.versions.length, 2, '旧版本保留');
    step('改一个镜头：只重画 1 张图、重做 1 段视频，旧版本保留');

    // 4. 单镜头重画 + 切回旧版本
    const p4 = await st.run(p.id, { until: 'storyboard', redo: { kind: 'shot', key: 'e1s1' } });
    assert.equal(p4.shots.e1s1.image.versions.length, 2);
    assert.equal(p4.shots.e1s1.image.current, 1);
    const p5 = st.selectVersion(p.id, 'shot', 'e1s1', 0);
    assert.equal(p5.shots.e1s1.image.current, 0);
    const before = count(isImg);
    await st.run(p.id);
    assert.equal(count(isImg), before, '切回旧版本后不会被当成过期重画');
    step('单镜头重画生成新版本，可以切回旧版本，切回后不会被自动覆盖');

    // 5. 自定义提示词
    st.setShotPrompt(p.id, 'e1s3', 'a girl clenching her fist, dramatic lighting');
    const p6 = await st.run(p.id, { until: 'storyboard' });
    assert.equal(decodeURIComponent(mock.reqs.filter(isImg).at(-1).path.slice(8)), 'a girl clenching her fist, dramatic lighting');
    assert.equal(p6.shots.e1s3.image.versions.length, 2);
    step('镜头自定义提示词生效');
  }

  // 6. 粘贴剧本、全免费；失败可读、Key 错误不重试；停止后断点续跑
  {
    const st = studio('b', { image: { provider: 'openai', apiKey: 'wrong', baseUrl: mock.base } });
    const p0 = st.create({ screenplay: `${SCREENPLAY_TEMPLATE}\n## 第2集 回响\n【镜头】林晚的公寓｜近景｜固定｜林晚盯着手表\n林晚：你到底是谁？\n` });
    const before = count(r => r.path.endsWith('/images/generations'));
    const p = await st.run(p0.id);
    assert.equal(p.status, 'error');
    const errs = p.logs.filter(l => l.level === 'error');
    assert.ok(errs.some(l => /角色「林晚」/.test(l.item) && /401.*Key 无效/.test(l.msg)), JSON.stringify(errs));
    assert.equal(count(r => r.path.endsWith('/images/generations')) - before, 2, 'Key 错误每张只请求一次');
    step('Key 错误：日志写明哪个角色、哪个服务、401，且不重试');

    st.setConfig({ ...st.config(), ...free });
    const runP = st.run(p0.id);
    await new Promise(r => { const h = u => { if (u.type === 'progress' && u.stage === 'storyboard' && u.done >= 1) { st.off('update', h); r(); } }; st.on('update', h); });
    st.cancel(p0.id);
    const stopped = await runP;
    assert.equal(stopped.status, 'stopped');
    const done1 = Object.values(stopped.shots).filter(s => s.image?.versions.length).length;
    await new Promise(r => setTimeout(r, 1000)); // 停止时已发出的请求会晚一点才到模拟服务器，等它们落定再计数
    const imgs = count(isImg);
    const p2 = await st.run(p0.id);
    assert.equal(p2.status, 'done', JSON.stringify(p2.logs.slice(-3)));
    assert.equal(count(isImg) - imgs, 5 - done1, '续跑只补没完成的分镜');
    assert.equal(p2.ledger.length, 0, '免费服务不记账');
    assert.deepEqual(Object.keys(p2.outputs), ['e1', 'e2'], '两集各出一个成片');
    assert.match(readFileSync(join(st.dir(p2.id), p2.outputs.e2.srt), 'utf8'), /你到底是谁/);
    step(`停止后续跑：已完成 ${done1} 张不重画，只补剩下的；两集各自出片`);

    // 没有任何配音引擎：出无声版，字幕按估算时间
    const st2 = studio('b2', free);
    st2.setConfig({ ...st2.config(), tts: { engine: 'openai', rate: 1 } }); // openai 配音但没有 Key → 不可用
    const quiet = await st2.run(st2.create({ screenplay: SCREENPLAY_TEMPLATE }).id);
    assert.equal(quiet.status, 'done', JSON.stringify(quiet.logs.slice(-3)));
    assert.ok(quiet.logs.some(l => l.level === 'warn' && /无声版/.test(l.msg)));
    assert.equal((readFileSync(join(st2.dir(quiet.id), quiet.outputs.e1.srt), 'utf8').match(/-->/g) || []).length, 5);
    step('没有配音引擎时不中断：出无声版，字幕照常');
  }

  // 7. 网页接口
  {
    const st = studio('c', free);
    const server = createApp(st);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const j = async (path, opts = {}) => {
      const res = await fetch(base + path, { ...opts, headers: { 'Content-Type': 'application/json', ...opts.headers }, body: opts.body && JSON.stringify(opts.body) });
      return { status: res.status, body: await res.json() };
    };
    const meta = await j('/api/meta');
    assert.ok(meta.body.styles.length >= 6 && meta.body.template.includes('【镜头】'));
    assert.equal((await j('/api/projects', { method: 'POST', body: {} })).status, 400);
    const created = await j('/api/projects', { method: 'POST', body: { screenplay: SCREENPLAY_TEMPLATE, settings: { aspect: '16:9', subtitles: 'soft' } } });
    const id = created.body.id;
    assert.match(created.body.screenplay, /【镜头】/);
    const events = [];
    const ac = new AbortController();
    fetch(`${base}/api/events`, { signal: ac.signal }).then(async res => {
      const dec = new TextDecoder();
      for await (const chunk of res.body) for (const m of dec.decode(chunk).matchAll(/data: (.+)/g)) events.push(JSON.parse(m[1]));
    }).catch(() => {});
    await new Promise(r => setTimeout(r, 100));
    assert.equal((await j(`/api/projects/${id}/run`, { method: 'POST', body: {} })).status, 200);
    assert.equal((await j(`/api/projects/${id}/run`, { method: 'POST', body: {} })).status, 409, '同一项目不能同时跑两个');
    assert.equal((await j('/api/projects/nope1234/run', { method: 'POST', body: {} })).status, 404, '不存在的项目直接 404');
    let p;
    for (let i = 0; i < 600; i++) { p = (await j(`/api/projects/${id}`)).body; if (!p.running) break; await new Promise(r => setTimeout(r, 200)); }
    ac.abort();
    assert.equal(p.status, 'done', JSON.stringify(p.logs.slice(-3)));
    assert.ok(events.some(e => e.type === 'progress' && e.stage === 'storyboard'), '进度通过 SSE 推送');
    assert.deepEqual(await streams(join(st.dir(id), p.outputs.e1.video)), ['video,1280,720', 'audio', 'subtitle,N/A,N/A'], '16:9 + 软字幕');
    const fileUrl = `${base}/files/${id}/${p.outputs.e1.video.split('/').map(encodeURIComponent).join('/')}`;
    const range = await fetch(fileUrl, { headers: { Range: 'bytes=0-99' } });
    assert.equal(range.status, 206);
    assert.equal((await range.arrayBuffer()).byteLength, 100);
    assert.equal((await fetch(`${base}/files/${id}/..%2F..%2Fconfig.json`)).status, 404, '路径穿越被拒');
    assert.equal((await fetch(`${base}/files/${id}/%2Fetc%2Fpasswd`)).status, 404);
    // fetch 不允许改 Host，用 http.request 模拟 DNS rebinding
    const evil = await new Promise(r => request(`${base}/api/projects`, { headers: { Host: 'evil.com' } }, res => { res.resume(); r(res.statusCode); }).end());
    assert.equal(evil, 403, '非本机 Host 拒绝（防 DNS rebinding）');
    const form = await fetch(`${base}/api/projects`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
    assert.equal(form.status, 415, '非 JSON 请求拒绝（防跨站表单提交）');
    const cfg = await j('/api/config', { method: 'PUT', body: { llm: { apiKey: 'sk-secret-9876' } } });
    assert.equal(cfg.body.llm.apiKey, '••••9876');
    await j('/api/config', { method: 'PUT', body: { llm: { apiKey: '••••9876', model: 'x' } } });
    assert.equal(st.config().llm.apiKey, 'sk-secret-9876', '打码的 Key 原样提交不会覆盖');
    const ver = await j(`/api/projects/${id}/version`, { method: 'POST', body: { kind: 'shot', key: 'e1s9', index: 0 } });
    assert.equal(ver.status, 404);
    assert.equal((await j(`/api/projects/${id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await j(`/api/projects/${id}`)).status, 404);
    server.close();
    step('网页接口：建项目、运行、SSE 进度、并发保护、Range、路径穿越、Host 校验、Key 打码、删除');
  }

  // 8. MCP
  {
    const home = join(root, 'mcp');
    new Studio({ home, env: {} }).setConfig({ ...new Studio({ home, env: {} }).config(), image: { provider: 'placeholder' }, tts: { engine: tts, rate: 1 } });
    const child = spawn(process.execPath, ['src/cli.js', 'mcp'], { cwd: fileURLToPath(new URL('..', import.meta.url)), env: { ...process.env, MANJU_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
    const pending = new Map();
    let buf = '';
    child.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); pending.get(m.id)?.(m); } });
    let id = 0;
    const call = (method, params) => new Promise(r => { pending.set(++id, r); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
    const init = await call('initialize', { protocolVersion: '2025-06-18' });
    assert.equal(init.result.serverInfo.name, 'manju-studio');
    const list = await call('tools/list');
    assert.deepEqual(list.result.tools.map(t => t.name), ['make_drama', 'update_drama', 'get_drama', 'list_dramas']);
    const made = await call('tools/call', { name: 'make_drama', arguments: { screenplay: SCREENPLAY_TEMPLATE, aspect: '1:1' } });
    const txt = made.result.content[0].text;
    assert.ok(!made.result.isError, txt);
    const mp4 = txt.match(/成片「.+?」：(.+?\.mp4)/)[1];
    assert.ok(existsSync(mp4));
    assert.deepEqual((await streams(mp4))[0], 'video,720,720');
    const pid = txt.match(/项目 (\w+)/)[1];
    const got = await call('tools/call', { name: 'get_drama', arguments: { id: pid, screenplay: true } });
    assert.match(got.result.content[0].text, /【角色】林晚/);
    const bad = await call('tools/call', { name: 'get_drama', arguments: { id: 'nope1' } });
    assert.equal(bad.result.isError, true);
    child.kill();
    step('MCP：初始化、工具列表、用剧本生成成片、读回剧本、错误返回 isError');
  }
  console.log(`\n端到端 ${n} 项全部通过`);
} catch (e) {
  console.error('❌', e.stack || e.message);
  process.exitCode = 1;
} finally {
  await mock.close();
  rmSync(root, { recursive: true, force: true });
  process.exit(); // 失败时网页服务的 SSE 长连接还开着，直接退出
}
