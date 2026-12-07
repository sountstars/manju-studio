import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { burnArgs, joinVoiceArgs, motionOf, zoomExpr } from '../src/compose.js';
import { DEFAULTS, maskConfig, mergeConfig, withEnv } from '../src/config.js';
import { charge, estimate } from '../src/cost.js';
import { fcpxml } from '../src/export/fcpxml.js';
import { jianyingDraft } from '../src/export/jianying.js';
import { extractJson, pickLlm } from '../src/llm.js';
import { characterSeed, characterSheetPrompt, motionPrompt, shotPrompt, shotSeed } from '../src/prompts.js';
import { generateImage, imageSize } from '../src/providers/image.js';
import { buildRequest, generateVideo, klingJwt, parseStatus } from '../src/providers/video.js';
import { MAX_SEC, normalizeDrama, parseScreenplay, SCREENPLAY_TEMPLATE, shotSig, speakable, toScreenplay } from '../src/script.js';
import { Studio } from '../src/studio.js';
import { hash, imageType, pool, rateLimitWait, retry } from '../src/util.js';
import { assignVoices, resolveSay } from '../src/voices.js';
import { DRAMA_JSON, JPG, PNG, startMock } from './mock-providers.mjs';

let mock, tmp;
before(async () => { mock = await startMock(); tmp = mkdtempSync(join(tmpdir(), 'manju-unit-')); });
after(async () => { await mock.close(); rmSync(tmp, { recursive: true, force: true }); });

describe('剧本校验', () => {
  test('大模型返回的剧本：白名单、时长上限、未知说话人、表演提示', () => {
    const { drama, warnings } = normalizeDrama(DRAMA_JSON);
    const [s1, s2, s3] = drama.episodes[0].shots;
    assert.deepEqual(s2.characters, ['白狐'], '不在角色表里的人不能出场');
    assert.ok(warnings.some(w => w.includes('不存在的人')));
    assert.equal(s2.seconds, MAX_SEC, '30 秒截到上限');
    assert.ok(warnings.some(w => w.includes('超过上限')));
    assert.deepEqual(s3.characters, ['苏小满'], '说话的人自动算出场');
    assert.equal(s3.lines[1].speaker, '旁白', '未知说话人改为旁白');
    assert.ok(warnings.some(w => w.includes('路人甲') && w.includes('没有出场')));
    assert.equal(s1.id, 'e1s1');
    assert.equal(s3.lines[0].text, '我……我不怕你！', '表演提示不念');
    assert.match(s3.visual, /苏小满颤抖/, '表演提示进画面');
    assert.equal(speakable('（颤抖）我……我不怕你！'), '我……我不怕你！');
  });

  test('没有镜头报错；没有时长按台词估算', () => {
    assert.throws(() => normalizeDrama({ episodes: [] }), /没有镜头/);
    const { drama } = normalizeDrama({ episodes: [{ shots: [{ visual: '空镜' }, { lines: [{ text: '一二三四五六七八九十一二三四五六七八九十' }] }] }] });
    assert.equal(drama.episodes[0].shots[0].seconds, 3);
    assert.ok(drama.episodes[0].shots[1].seconds > 5 && drama.episodes[0].shots[1].seconds < 7);
  });

  test('手写剧本解析：角色、场景、镜头、台词、表演提示进画面、画面里提到的人算出场', () => {
    const { drama, warnings } = parseScreenplay(SCREENPLAY_TEMPLATE);
    assert.deepEqual(warnings, []);
    assert.equal(drama.title, '雨夜来客');
    assert.equal(drama.characters.length, 2);
    assert.equal(drama.characters[0].look_en.startsWith('young woman'), true);
    const shots = drama.episodes[0].shots;
    assert.equal(shots.length, 4);
    assert.equal(shots[0].seconds, 4);
    assert.equal(shots[0].size, '远景');
    assert.deepEqual(shots[0].characters, ['林晚']);
    assert.equal(shots[1].lines[0].text, '谁在那里？');
    assert.match(shots[1].visual, /林晚警觉/);
    assert.deepEqual(shots[3].characters, ['陆川'], '画面写到陆川的手表');
  });

  test('剧本 → 文本 → 剧本 往返不丢信息', () => {
    const a = normalizeDrama(DRAMA_JSON).drama;
    const b = parseScreenplay(toScreenplay(a)).drama;
    assert.deepEqual(b, a);
    const c = parseScreenplay(toScreenplay(parseScreenplay(SCREENPLAY_TEMPLATE).drama)).drama;
    assert.deepEqual(c, parseScreenplay(SCREENPLAY_TEMPLATE).drama);
  });

  test('只改一个镜头，只有它的签名变化；改角色外貌，有这个角色的镜头都变', () => {
    const d = parseScreenplay(SCREENPLAY_TEMPLATE).drama;
    const before = d.episodes[0].shots.map(s => shotSig(s, d));
    d.episodes[0].shots[2].visual += '，雨更大了';
    const after1 = d.episodes[0].shots.map(s => shotSig(s, d));
    assert.deepEqual(after1.map((x, i) => x === before[i]), [true, true, false, true]);
    d.characters[0].look = '短发';
    const after2 = d.episodes[0].shots.map(s => shotSig(s, d));
    assert.deepEqual(after2.map((x, i) => x === after1[i]), [false, false, true, true]);
  });

  test('不认识的行不会丢，未知说话人给提示', () => {
    const { drama, warnings } = parseScreenplay('## 第1集\n【镜头】街道｜中景｜固定｜下雨\n远处传来雷声\n张三：你好');
    assert.match(drama.episodes[0].shots[0].visual, /远处传来雷声/);
    assert.equal(drama.episodes[0].shots[0].lines[0].speaker, '旁白');
    assert.ok(warnings.some(w => w.includes('张三')));
  });

  test('从大模型回复里抠 JSON', () => {
    assert.deepEqual(extractJson('前言\n```json\n{"a":1}\n```'), { a: 1 });
    assert.deepEqual(extractJson('xx {"a":{"b":2}} yy'), { a: { b: 2 } });
    assert.throws(() => extractJson('没有'), /不是合法 JSON/);
  });

  test('没有任何大模型时给出明确的替代方案', () => {
    assert.equal(pickLlm({ provider: 'auto', apiKey: 'k' }), 'openai');
    assert.throws(() => pickLlm({ provider: 'openai' }), /API Key/);
  });
});

describe('一致性提示词', () => {
  const d = normalizeDrama(DRAMA_JSON).drama;
  test('画风打头 → 景别动作 → 角色外貌和白名单 → 场景 → 结尾再强调画风', () => {
    const p = shotPrompt(d.episodes[0].shots[1], d);
    assert.ok(p.startsWith('Chinese donghua animation illustration'));
    const act = p.indexOf('close-up shot, chest up: 白狐睁开眼睛');
    const where = p.indexOf('Setting: abandoned shrine');
    const who = p.indexOf('Only one person in the picture. man: young man with long silver hair');
    assert.ok(act > 0 && act < who && who < where, '动作 > 身份 > 场景');
    assert.match(p, /No other people\./);
    assert.ok(p.endsWith('donghua style, not a photo, no text, no subtitles.'));
  });
  test('空镜明确不要人；设定图是三视图白底', () => {
    const empty = { ...d.episodes[0].shots[0], characters: [] };
    assert.match(shotPrompt(empty, d), /No people in the picture\./);
    assert.match(characterSheetPrompt(d.characters[0], 'anime'), /front view, side view, back view.*plain white background/);
  });
  test('种子：同一角色固定，镜头重画换种子', () => {
    assert.equal(characterSeed('苏小满'), characterSeed('苏小满'));
    assert.notEqual(characterSeed('苏小满'), characterSeed('白狐'));
    const s = d.episodes[0].shots[0];
    assert.equal(shotSeed(s), shotSeed(s));
    assert.notEqual(shotSeed(s, 1), shotSeed(s, 0));
  });
  test('视频提示词只写动作和运镜，不重复画风', () => {
    const m = motionPrompt(d.episodes[0].shots[1]);
    assert.match(m, /白狐在说话/);
    assert.doesNotMatch(m, /donghua|style/);
  });
});

describe('配音分配', () => {
  const installed = [{ name: 'Tingting', locale: 'zh_CN' }, { name: 'Eddy (中文（中国大陆）)', locale: 'zh_CN' }, { name: 'Eddy (中文（台湾）)', locale: 'zh_TW' }, { name: 'Reed (中文（中国大陆）)', locale: 'zh_CN' }, { name: 'Sandy (中文（中国大陆）)', locale: 'zh_CN' }, { name: 'Grandpa (中文（中国大陆）)', locale: 'zh_CN' }];
  test('say 的音色名按前缀匹配本机实际名字，优先大陆', () => {
    assert.equal(resolveSay('Eddy', installed), 'Eddy (中文（中国大陆）)');
    assert.equal(resolveSay('Nobody', installed), null);
  });
  test('每个角色不同音色，按性别年龄，手动指定的保留', () => {
    const m = assignVoices([{ name: 'A', gender: '女' }, { name: 'B', gender: '女' }, { name: 'C', gender: '男', age: '70岁' }, { name: 'D', gender: '男', voice: 'Eddy' }], 'say', installed);
    assert.equal(m.A, 'Tingting');
    assert.equal(m.B, 'Sandy (中文（中国大陆）)');
    assert.equal(m.C, 'Grandpa (中文（中国大陆）)');
    assert.equal(m.D, 'Eddy (中文（中国大陆）)', '手动指定的也按前缀匹配');
    assert.equal(m.旁白, 'Reed (中文（中国大陆）)');
    const e = assignVoices([{ name: 'A', gender: '男' }, { name: 'B', gender: '男' }], 'edge');
    assert.notEqual(e.A, e.B);
  });
});

describe('费用', () => {
  test('免费组合是 0；付费按张、按秒（5/10 秒一档）', () => {
    assert.equal(estimate({ characters: 2, shots: [{}, {}] }, { image: { provider: 'pollinations' } }).total, 0);
    const e = estimate({ characters: 2, shots: [{}, {}, {}], videoShots: [{ seconds: 4 }, { seconds: 8 }] }, { image: { provider: 'ark' }, video: { provider: 'seedance' }, prices: { video: { seedance: 1 } } });
    assert.equal(e.items.find(i => i.label === '图生视频').count, 15);
    assert.equal(e.total, 0.4 + 0.6 + 15);
    assert.equal(charge('llm', 'openai', 2000, {}).cost, 0.02);
  });
});

describe('配置', () => {
  test('Key 打码显示，保存时没改的 Key 保留原值', () => {
    const cfg = structuredClone(DEFAULTS);
    cfg.llm.apiKey = 'sk-1234567890abcd';
    const masked = maskConfig(cfg);
    assert.equal(masked.llm.apiKey, '••••abcd');
    const merged = mergeConfig(cfg, { llm: { apiKey: masked.llm.apiKey, model: 'x' }, evil: { a: 1 } });
    assert.equal(merged.llm.apiKey, 'sk-1234567890abcd');
    assert.equal(merged.llm.model, 'x');
    assert.equal(merged.evil, undefined);
  });
  test('环境变量兜底', () => {
    const c = withEnv({ ...structuredClone(DEFAULTS), video: { ...DEFAULTS.video, provider: 'kling' } }, { OPENAI_API_KEY: 'o', KLING_ACCESS_KEY: 'a', KLING_SECRET_KEY: 's' });
    assert.equal(c.llm.apiKey, 'o');
    assert.equal(c.video.apiKey, 'a:s');
  });
});

describe('视频接口', () => {
  const img = () => { const f = join(tmp, 'first.png'); writeFileSync(f, PNG); return f; };
  test('可灵 JWT 签名正确', () => {
    const t = klingJwt('ak', 'sk', 1000);
    const [h, p, s] = t.split('.');
    assert.deepEqual(JSON.parse(Buffer.from(p, 'base64url')), { iss: 'ak', exp: 2800, nbf: 995 });
    assert.equal(s, createHmac('sha256', 'sk').update(`${h}.${p}`).digest('base64url'));
  });
  test('三家的请求格式', () => {
    const f = img();
    const sd = buildRequest('seedance', { prompt: 'p', image: f, seconds: 8, aspect: '9:16', seed: 3, cfg: { apiKey: 'k' } });
    assert.equal(sd.body.content[1].role, 'first_frame');
    assert.match(sd.body.content[1].image_url.url, /^data:image\/png;base64,/);
    assert.equal(sd.body.duration, 10);
    const wan = buildRequest('wan', { prompt: 'p', image: f, seconds: 4, cfg: { apiKey: 'k' } });
    assert.equal(wan.headers['X-DashScope-Async'], 'enable');
    assert.equal(wan.body.parameters.duration, 5);
    const kl = buildRequest('kling', { prompt: 'p', image: f, seconds: 5, cfg: { apiKey: 'ak:sk' } });
    assert.equal(kl.body.image, PNG.toString('base64'));
    assert.throws(() => buildRequest('kling', { prompt: 'p', cfg: { apiKey: 'only' } }), /AccessKey:SecretKey/);
  });
  test('状态解析', () => {
    assert.deepEqual(parseStatus('seedance', { status: 'succeeded', content: { video_url: 'u' } }), { state: 'done', url: 'u' });
    assert.equal(parseStatus('wan', { output: { task_status: 'RUNNING' } }).state, 'running');
    assert.equal(parseStatus('kling', { code: 1001, message: 'bad' }).state, 'failed');
  });
  for (const [provider, base] of [['seedance', '/api/v3'], ['wan', ''], ['kling', '']]) {
    test(`${provider}：提交 → 轮询 → 下载`, async () => {
      const out = join(tmp, `${provider}.mp4`);
      let task;
      const r = await generateVideo({ prompt: 'p', image: img(), seconds: 5, out, cfg: { provider, apiKey: provider === 'kling' ? 'a:b' : 'k', baseUrl: mock.base + base }, pollMs: 10, onTask: id => { task = id; } });
      assert.equal(readFileSync(out).length > 1000, true);
      assert.equal(r.taskId, task);
      assert.equal(r.seconds, 5);
    });
  }
  test('任务失败带上原因；断点续跑用已有任务号不重新提交', async () => {
    mock.fail.videoTask = 'content sensitive';
    await assert.rejects(generateVideo({ prompt: 'p', out: join(tmp, 'x.mp4'), cfg: { provider: 'seedance', apiKey: 'k', baseUrl: `${mock.base}/api/v3` }, pollMs: 10 }), e => e.fatal && /content sensitive/.test(e.message));
    delete mock.fail.videoTask;
    const posts = mock.reqs.filter(r => r.method === 'POST').length;
    await generateVideo({ prompt: 'p', out: join(tmp, 'y.mp4'), cfg: { provider: 'seedance', apiKey: 'k', baseUrl: `${mock.base}/api/v3` }, pollMs: 10, resumeTask: 'cgt-old' });
    assert.equal(mock.reqs.filter(r => r.method === 'POST').length, posts, '续跑不应再提交');
  });
});

describe('出图接口', () => {
  test('Pollinations：参数正确，按文件头补扩展名', async () => {
    const r = await generateImage({ prompt: 'a cat', seed: 42, aspect: '9:16', out: join(tmp, 'p1'), cfg: { provider: 'pollinations', baseUrl: mock.base } });
    assert.ok(r.file.endsWith('p1.jpg'));
    const q = mock.reqs.at(-1).query;
    assert.equal(q.width, '576');
    assert.equal(q.seed, '42');
    assert.equal(r.paid, false);
  });
  test('方舟：参考图以 data URL 传入，返回 b64 存成 png 并计费', async () => {
    const ref = join(tmp, 'ref.jpg'); writeFileSync(ref, JPG);
    const r = await generateImage({ prompt: 'x', refs: [ref], seed: 1, aspect: '9:16', out: join(tmp, 'a1'), cfg: { provider: 'ark', apiKey: 'img-key', baseUrl: mock.base } });
    assert.ok(r.file.endsWith('.png'));
    assert.equal(r.paid, true);
    const j = mock.reqs.at(-1).json;
    assert.match(j.image[0], /^data:image\/jpeg;base64,/);
    assert.equal(j.size, '1440x2560');
    assert.deepEqual(imageSize('openai', '16:9'), [1792, 1024]);
  });
  test('Key 错误不重试（重试也没用，还浪费钱）', async () => {
    let calls = 0;
    await assert.rejects(retry(() => { calls++; return generateImage({ prompt: 'x', out: join(tmp, 'b'), cfg: { provider: 'openai', apiKey: 'wrong', baseUrl: mock.base } }); }, { delay: 1 }), /401.*Key 无效/);
    assert.equal(calls, 1);
  });
  test('限流会重试', async () => {
    mock.fail.image = [429, 429];
    const r = await retry(() => generateImage({ prompt: 'x', out: join(tmp, 'c'), cfg: { provider: 'pollinations', baseUrl: mock.base } }), { delay: 1 });
    assert.ok(r.file);
  });
  test('返回的不是图片时报错而不是当成图', async () => {
    await assert.rejects(generateImage({ prompt: 'x', out: join(tmp, 'd'), cfg: { provider: 'pollinations', baseUrl: `${mock.base}/v1/chat/completions?` } }), /不是图片|HTTP/);
  });
});

describe('合成与导出', () => {
  test('运镜映射和动态漫表达式', () => {
    assert.equal(motionOf('缓慢推进'), 'in');
    assert.equal(motionOf('拉远'), 'out');
    assert.equal(motionOf('向左横移'), 'left');
    assert.equal(motionOf('固定', 1), 'still');
    assert.match(zoomExpr('out', 100), /1\.15-0\.15/);
  });
  test('台词拼接：时间区间连续、含句间停顿', () => {
    const j = joinVoiceArgs(['a.wav', 'b.wav'], [1.5, 2], 0.3, 0.35, 'o.wav');
    assert.deepEqual(j.spans.map(s => [+s.start.toFixed(2), +s.end.toFixed(2)]), [[0.35, 1.85], [2.15, 4.15]]);
    assert.equal(+j.total.toFixed(2), 4.15);
  });
  test('烧录字幕：每条字幕一个叠加，没有字幕直接拷贝', () => {
    const a = burnArgs({ video: 'v.mp4', subs: [{ png: '1.png', start: 0, end: 1 }, { png: '2.png', start: 1, end: 2 }], out: 'o.mp4' });
    assert.equal(a.filter(x => x === '-i').length, 3);
    assert.match(a[a.indexOf('-filter_complex') + 1], /between\(t,1\.000,2\.000\)/);
    assert.ok(burnArgs({ video: 'v', subs: [], out: 'o' }).includes('copy'));
    const l = burnArgs({ video: 'v', subs: [{ png: '1.png', start: 0, end: 1 }], out: 'o', label: { png: 'ai.png', width: 720 } });
    assert.equal(l[l.indexOf('-i', l.indexOf('1.png')) + 1], 'ai.png', '标识图排在字幕图后面');
    assert.match(l[l.indexOf('-filter_complex') + 1], /\[2:v\]scale=120:-2\[lb\];\[v0\]\[lb\]overlay=x=W-w-22:y=22\[vl\]/);
    assert.equal(l[l.indexOf('-map') + 1], '[vl]');
    assert.ok(burnArgs({ video: 'v', subs: [], out: 'o', label: { png: 'ai.png', width: 720 } }).includes('-filter_complex'), '只有标识也要叠加');
  });
  test('FCPXML：时间按帧对齐、路径转义', () => {
    const x = fcpxml({ title: 'A&B', clips: [{ file: '/tmp/a b.mp4', name: 's1', duration: 2.5 }, { file: '/tmp/c.mp4', name: 's2', duration: 3 }], width: 720, height: 1280 });
    assert.match(x, /name="A&amp;B"/);
    assert.ok(x.includes(`src="${pathToFileURL('/tmp/a b.mp4').href}"`), '路径转成 file URL（空格编码）');
    assert.match(x, /offset="75\/30s" duration="90\/30s"/);
    assert.match(x, /<sequence format="r1" duration="165\/30s"/);
  });
  test('剪映草稿：轨道、素材引用一致，时间单位微秒', () => {
    const d = jianyingDraft({ title: 't', clips: [{ file: '/a.mp4', name: 'a', duration: 2 }, { file: '/b.mp4', name: 'b', duration: 3 }], subs: [{ text: '你好', start: 0.5, end: 1.5 }], width: 720, height: 1280 });
    assert.equal(d.duration, 5e6);
    const [vt, tt] = d.tracks;
    assert.equal(vt.segments[1].target_timerange.start, 2e6);
    assert.equal(vt.segments[0].material_id, d.materials.videos[0].id);
    assert.equal(vt.segments[0].extra_material_refs[0], d.materials.speeds[0].id);
    assert.equal(JSON.parse(d.materials.texts[0].content).text, '你好');
    assert.equal(tt.segments[0].target_timerange.duration, 1e6);
  });
});

describe('工具函数', () => {
  test('retry 次数、pool 并发上限且单个失败不影响其他', async () => {
    let n = 0;
    assert.equal(await retry(async () => { if (++n < 3) throw new Error('x'); return 'ok'; }, { delay: 1 }), 'ok');
    let active = 0, peak = 0;
    const r = await pool([1, 2, 3, 4, 5], 2, async i => { active++; peak = Math.max(peak, active); await new Promise(x => setTimeout(x, 5)); active--; if (i === 3) throw new Error('bad'); return i; });
    assert.equal(peak, 2);
    assert.deepEqual(r.map(x => x.ok), [true, true, false, true, true]);
  });
  test('限流：按服务端要求的秒数等待，不算失败次数', async () => {
    assert.equal(rateLimitWait(402, null, '{"error":{"code":"FREE_LIMIT","message":"Retry after 33s, or get"}}'), 34);
    assert.equal(rateLimitWait(429, '5', ''), 6);
    assert.equal(rateLimitWait(429, null, ''), 20);
    assert.equal(rateLimitWait(500, '5', ''), 0);
    let calls = 0;
    const waits = [];
    const r = await retry(async () => { calls++; if (calls <= 4) throw Object.assign(new Error('limit'), { retryAfter: 0.01 }); return 'ok'; }, { times: 2, delay: 1, onWait: s => waits.push(s) });
    assert.equal(r, 'ok');
    assert.equal(waits.length, 4, '4 次限流都等待重试，没有因为 times=2 放弃');
    await assert.rejects(retry(async () => { throw Object.assign(new Error('limit'), { retryAfter: 1 }); }, { times: 1, maxWait: 0 }), /limit/);
  });
  test('文件头识别、hash 稳定', () => {
    assert.equal(imageType(PNG), 'png');
    assert.equal(imageType(JPG), 'jpg');
    assert.equal(imageType(Buffer.from('<html>')), null);
    assert.equal(hash('x'), hash('x'));
  });
  test('项目文件接口拒绝路径穿越和非法编号', () => {
    const st = new Studio({ home: join(tmp, 'home') });
    const p = st.create({ screenplay: SCREENPLAY_TEMPLATE });
    mkdirSync(join(st.dir(p.id), 'out'), { recursive: true });
    writeFileSync(join(st.dir(p.id), 'out', 'a.txt'), 'a');
    assert.ok(st.file(p.id, 'out/a.txt'));
    for (const bad of ['../../config.json', '/etc/passwd', 'out/../../x', 'out']) assert.throws(() => st.file(p.id, bad), /不存在/);
    assert.throws(() => st.dir('../x'), /编号/);
  });
});
