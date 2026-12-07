// 工作室：项目存储 + 生成流水线
// 剧本 → 角色设定图 → 分镜图 → （图生视频）→ 配音 → 合成 / 导出
// 每一步都按「内容签名」判断要不要重做：改了哪个镜头只重做那个镜头；中途失败或取消，再运行就从断点接着做
import { EventEmitter } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { burnArgs, concat, cover, joinVoiceArgs, motionOf, segmentArgs, softSubArgs, bgmArgs } from './compose.js';
import { loadConfig, saveConfig, homeDir, withEnv } from './config.js';
import { charge, estimate as estimateCost } from './cost.js';
import { fcpxml } from './export/fcpxml.js';
import { writeJianying } from './export/jianying.js';
import { characterSeed, characterSheetPrompt, motionPrompt, shotPrompt, shotSeed } from './prompts.js';
import { generateImage, IMAGE_PROVIDERS } from './providers/image.js';
import { generateVideo } from './providers/video.js';
import { parseScreenplay, shotSig, sig, speakable, writeDrama } from './script.js';
import { chunkText, renderLines, timeLines, toSrt } from './subtitles.js';
import { pickEngine, synth } from './tts.js';
import { ASPECTS, duration, findChrome, pool, retry, run } from './util.js';
import { assignVoices, installedVoices } from './voices.js';

export const STAGES = ['script', 'characters', 'storyboard', 'video', 'voice', 'compose'];
export const STAGE_NAMES = { script: '写剧本', characters: '角色设定图', storyboard: '分镜图', video: '图生视频', voice: '配音', compose: '合成导出' };

// 《人工智能生成合成内容标识办法》要求显式标识，成片默认带上
const AI_LABEL = fileURLToPath(new URL('./assets/ai-label.png', import.meta.url));
const now = () => new Date().toISOString();
const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export class Studio extends EventEmitter {
  constructor({ home = homeDir(), env = process.env } = {}) {
    super();
    this.home = home;
    this.env = env;
    this.runs = new Map(); // 项目 id → AbortController
    mkdirSync(join(home, 'projects'), { recursive: true });
    this.cfg = loadConfig(home);
  }

  // ---------- 配置 ----------
  config() { return this.cfg; }
  setConfig(cfg) { this.cfg = cfg; saveConfig(cfg, this.home); }
  effective() { return withEnv(this.cfg, this.env); }

  // ---------- 项目存储 ----------
  dir(id) {
    if (!/^[a-z0-9]{4,32}$/.test(String(id))) throw Object.assign(new Error('项目编号不对'), { status: 400 });
    return join(this.home, 'projects', id);
  }

  list() {
    const root = join(this.home, 'projects');
    return readdirSync(root).filter(d => existsSync(join(root, d, 'project.json'))).map(d => {
      try {
        const p = this.get(d);
        const ep = Object.values(p.outputs || {})[0];
        return { id: p.id, title: p.title, createdAt: p.createdAt, updatedAt: p.updatedAt, status: this.runs.has(p.id) ? 'running' : p.status,
          shots: p.drama ? p.drama.episodes.reduce((n, e) => n + e.shots.length, 0) : 0, episodes: p.drama?.episodes.length || 0,
          thumb: firstImage(p), video: ep?.video || null, style: p.settings.style, aspect: p.settings.aspect };
      } catch { return null; }
    }).filter(Boolean).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(id) {
    const file = join(this.dir(id), 'project.json');
    if (!existsSync(file)) throw Object.assign(new Error('项目不存在'), { status: 404 });
    return JSON.parse(readFileSync(file, 'utf8'));
  }

  save(p) {
    p.updatedAt = now();
    const file = join(this.dir(p.id), 'project.json');
    writeFileSync(`${file}.tmp`, JSON.stringify(p, null, 1));
    renameSync(`${file}.tmp`, file); // 先写临时文件再改名：写到一半断电也不会损坏
    this.emit('update', { id: p.id, type: 'project' });
  }

  /**
   * 新建项目。story（故事/小说，需要大模型拆剧本）和 screenplay（按格式写好的剧本，直接解析）二选一
   * settings: { style, aspect, episodes, shots, subtitles, resolution, aiLabel }
   */
  create({ title, story, screenplay, settings = {} }) {
    if (!String(story || '').trim() && !String(screenplay || '').trim()) throw Object.assign(new Error('请填写故事，或者粘贴剧本'), { status: 400 });
    const id = newId();
    mkdirSync(this.dir(id), { recursive: true });
    const p = {
      id, title: String(title || '').trim() || '未命名短剧', createdAt: now(), updatedAt: now(), status: 'idle', stage: null,
      source: screenplay ? { type: 'screenplay', text: String(screenplay) } : { type: 'story', text: String(story) },
      settings: {
        style: settings.style || 'anime', aspect: ASPECTS[settings.aspect] ? settings.aspect : '9:16',
        episodes: clampInt(settings.episodes, 1, 20, 1), shots: clampInt(settings.shots, 3, 40, 8),
        subtitles: ['burn', 'soft', 'none'].includes(settings.subtitles) ? settings.subtitles : 'burn',
        resolution: settings.resolution === '1080p' ? '1080p' : '720p', bgm: settings.bgm || '', aiLabel: settings.aiLabel !== false,
      },
      drama: null, warnings: [], voices: {}, assets: {}, shots: {}, outputs: {}, logs: [], ledger: [],
    };
    if (screenplay) {
      const r = parseScreenplay(screenplay);
      if (settings.style) r.drama.style = settings.style;
      Object.assign(p, { drama: r.drama, warnings: r.warnings });
      if (!title) p.title = r.drama.title;
    }
    this.save(p);
    return p;
  }

  remove(id) {
    if (this.runs.has(id)) throw Object.assign(new Error('项目正在生成，先停止再删除'), { status: 409 });
    rmSync(this.dir(id), { recursive: true, force: true });
    this.emit('update', { id, type: 'removed' });
  }

  /** 界面里改完剧本文本后保存：重新解析，已生成的图按签名判断是否过期 */
  setScreenplay(id, text) {
    const p = this.get(id);
    this.assertIdle(id);
    const r = parseScreenplay(text);
    if (p.settings.style && !/^风格\s*[:：]/m.test(text)) r.drama.style = p.settings.style;
    p.drama = r.drama;
    p.settings.style = r.drama.style;
    p.warnings = r.warnings;
    this.save(p);
    return p;
  }

  setSettings(id, patch) {
    const p = this.get(id);
    this.assertIdle(id);
    const s = p.settings;
    if (patch.style) { s.style = String(patch.style); if (p.drama) p.drama.style = s.style; }
    if (ASPECTS[patch.aspect]) s.aspect = patch.aspect;
    if (['burn', 'soft', 'none'].includes(patch.subtitles)) s.subtitles = patch.subtitles;
    if (['720p', '1080p'].includes(patch.resolution)) s.resolution = patch.resolution;
    if (patch.bgm !== undefined) s.bgm = String(patch.bgm || '');
    if (typeof patch.aiLabel === 'boolean') s.aiLabel = patch.aiLabel;
    if (patch.episodes) s.episodes = clampInt(patch.episodes, 1, 20, s.episodes);
    if (patch.shots) s.shots = clampInt(patch.shots, 3, 40, s.shots);
    if (patch.title) p.title = String(patch.title).slice(0, 60);
    if (patch.voices && typeof patch.voices === 'object') p.voices = { ...p.voices, ...patch.voices };
    this.save(p);
    return p;
  }

  /** 单个镜头的自定义提示词 / 画面描述（不改剧本也能调画面） */
  setShotPrompt(id, shotId, prompt) {
    const p = this.get(id);
    this.assertIdle(id);
    if (!findShot(p, shotId)) throw Object.assign(new Error('镜头不存在'), { status: 404 });
    (p.shots[shotId] ||= {}).prompt = String(prompt || '').trim();
    this.save(p);
    return p;
  }

  /** 切换到某个历史版本（重新生成不会覆盖旧图） */
  selectVersion(id, kind, key, index) {
    const p = this.get(id);
    this.assertIdle(id);
    const slot = kind === 'char' ? p.assets[key] : p.shots[key]?.image;
    if (!slot?.versions?.[index]) throw Object.assign(new Error('没有这个版本'), { status: 404 });
    slot.current = index;
    if (kind === 'char') slot.locked = true; // 手动选过的设定图不会因为签名变化被自动替换
    else slot.versions[index].sig = shotSig(findShot(p, key), p.drama) + (p.shots[key].prompt ? `:${sig(p.shots[key].prompt)}` : '');
    this.save(p);
    return p;
  }

  estimate(id) {
    const p = this.get(id);
    const cfg = this.effective();
    const pend = this.pending(p, cfg);
    // 没填大模型 Key 时用的是本机 claude 命令（订阅制），不按 token 计费
    const c = cfg.llm.apiKey ? cfg : { ...cfg, prices: { ...cfg.prices, llm: 0 } };
    return estimateCost(pend, c, p.source.text.length);
  }

  assertIdle(id) { if (this.runs.has(id)) throw Object.assign(new Error('项目正在生成，请等待完成或先停止'), { status: 409 }); }

  cancel(id) {
    const c = this.runs.get(id);
    if (!c) return false;
    c.abort(new Error('已手动停止'));
    return true;
  }

  // ---------- 生成 ----------

  /**
   * 运行流水线。opts.until 停在某一步（比如只出分镜先看效果）；opts.redo = { kind, key } 重新生成单个资源
   * 同一个项目同时只能跑一个；返回最终的项目对象
   */
  async run(id, { until = 'compose', redo } = {}) {
    this.assertIdle(id);
    const ctl = new AbortController();
    this.runs.set(id, ctl);
    const p = this.get(id);
    const signal = ctl.signal;
    const cfg = this.effective();
    p.status = 'running';
    this.save(p);
    const ctx = { p, cfg, signal, dir: this.dir(id), failed: [] };
    try {
      const last = STAGES.indexOf(until);
      if (redo) await this.redo(ctx, redo);
      for (const stage of STAGES.slice(0, last + 1)) {
        if (signal.aborted) throw signal.reason;
        if (stage === 'video' && (cfg.video.provider || 'none') === 'none') continue;
        p.stage = stage;
        this.progress(p, stage, 0, 0);
        await this[`stage_${stage}`](ctx);
        if (ctx.failed.length) throw Object.assign(new Error(`${STAGE_NAMES[stage]}有 ${ctx.failed.length} 项失败：${ctx.failed.slice(0, 3).join('；')}${ctx.failed.length > 3 ? '……' : ''}`), { logged: true });
      }
      p.status = 'done';
      p.stage = null;
      this.log(p, 'info', 'done', '', until === 'compose' ? '全部完成' : `已完成到「${STAGE_NAMES[until]}」`);
    } catch (e) {
      p.status = signal.aborted ? 'stopped' : 'error';
      if (!e.logged) this.log(p, signal.aborted ? 'warn' : 'error', p.stage || '', '', signal.aborted ? '已停止，再次运行会从断点继续' : e.message);
      else this.log(p, 'error', p.stage || '', '', `${e.message}。修正后再次运行，已完成的部分不会重做`);
    } finally {
      this.runs.delete(id);
      this.save(p);
    }
    return p;
  }

  log(p, level, stage, item, msg) {
    const e = { at: now(), level, stage, item, msg };
    p.logs.push(e);
    if (p.logs.length > 500) p.logs.splice(0, p.logs.length - 500);
    this.emit('update', { id: p.id, type: 'log', entry: e });
  }

  progress(p, stage, done, total, item = '') {
    this.emit('update', { id: p.id, type: 'progress', stage, done, total, item });
  }

  /** 每一项单独重试、单独记错误：一张图失败不影响其他图 */
  async each(ctx, stage, items, conc, label, fn) {
    let done = 0;
    this.progress(ctx.p, stage, 0, items.length);
    const results = await pool(items, conc, async item => {
      try {
        const r = await retry(() => fn(item), {
          signal: ctx.signal, times: 3,
          onWait: (sec) => this.log(ctx.p, 'info', stage, label(item), `服务限流，${sec} 秒后自动重试`),
        });
        return r;
      } catch (e) {
        if (ctx.signal.aborted) throw e;
        const name = label(item);
        ctx.failed.push(`${name}：${e.message}`);
        this.log(ctx.p, 'error', stage, name, e.message);
        throw e;
      } finally {
        this.progress(ctx.p, stage, ++done, items.length, label(item));
        this.save(ctx.p); // 每完成一项就落盘，随时中断都不丢
      }
    });
    if (ctx.signal.aborted) throw ctx.signal.reason;
    return results;
  }

  pay(p, kind, provider, qty) {
    const c = charge(kind, provider, qty, this.cfg);
    if (c.cost > 0 || kind !== 'tts') p.ledger.push(c);
  }

  async stage_script({ p, cfg, signal }) {
    if (p.drama) return;
    this.log(p, 'info', 'script', '', '正在用大模型拆剧本……');
    const r = await retry(() => writeDrama(p.source.text, { episodes: p.settings.episodes, shots: p.settings.shots, style: p.settings.style }, cfg.llm, { signal }), { signal, times: 2 });
    p.drama = r.drama;
    p.warnings = r.warnings;
    if (p.title === '未命名短剧') p.title = r.drama.title;
    if (r.usage?.total_tokens) this.pay(p, 'llm', r.backend, r.usage.total_tokens);
    this.log(p, 'info', 'script', '', `剧本完成：${r.drama.characters.length} 个角色，${r.drama.episodes.length} 集，${r.drama.episodes.reduce((n, e) => n + e.shots.length, 0)} 个镜头${r.warnings.length ? `（${r.warnings.length} 条提示）` : ''}`);
    for (const w of r.warnings) this.log(p, 'warn', 'script', '', w);
  }

  charSig(p, c) { return sig([c.look, c.look_en, c.gender, c.age, p.drama.style]); }

  async stage_characters(ctx, only) {
    const { p, cfg, signal, dir } = ctx;
    mkdirSync(join(dir, 'assets'), { recursive: true });
    const todo = p.drama.characters.filter(c => (only ? c.name === only : needs(p.assets[c.name], this.charSig(p, c))));
    await this.each(ctx, 'characters', todo, imageConcurrency(cfg), c => `角色「${c.name}」`, async c => {
      const slot = (p.assets[c.name] ||= { versions: [], current: -1 });
      const v = slot.versions.length;
      const r = await generateImage({ prompt: characterSheetPrompt(c, p.drama.style), seed: characterSeed(c.name) + v * 7919, aspect: '16:9', out: join(dir, 'assets', `char-${safe(c.name)}-v${v + 1}`), cfg: cfg.image, signal, label: `${c.name} 设定图`, caption: `${c.gender} ${c.age} ${c.look}` });
      slot.versions.push({ file: relative(dir, r.file), sig: this.charSig(p, c), at: now() });
      slot.current = slot.versions.length - 1;
      if (r.paid) this.pay(p, 'image', r.provider, 1);
    });
  }

  shotPromptOf(p, shot) { return p.shots[shot.id]?.prompt || shotPrompt(shot, p.drama); }
  imageSig(p, shot) { return shotSig(shot, p.drama) + (p.shots[shot.id]?.prompt ? `:${sig(p.shots[shot.id].prompt)}` : ''); }

  async stage_storyboard(ctx, only) {
    const { p, cfg, signal, dir } = ctx;
    mkdirSync(join(dir, 'shots'), { recursive: true });
    const todo = allShots(p).filter(s => (only ? s.id === only : needs(p.shots[s.id]?.image, this.imageSig(p, s))));
    const refsOk = IMAGE_PROVIDERS[cfg.image.provider]?.refs;
    await this.each(ctx, 'storyboard', todo, imageConcurrency(cfg), s => `镜头 ${s.id}`, async s => {
      const slot = ((p.shots[s.id] ||= {}).image ||= { versions: [], current: -1 });
      const v = slot.versions.length;
      const refs = refsOk ? s.characters.map(n => currentFile(dir, p.assets[n])).filter(Boolean) : [];
      const r = await generateImage({ prompt: this.shotPromptOf(p, s), refs, seed: shotSeed(s, v), aspect: p.settings.aspect, out: join(dir, 'shots', `${s.id}-v${v + 1}`), cfg: cfg.image, signal, label: `${s.id} ${s.size}`, caption: [s.visual, ...s.lines.map(l => `${l.speaker}：${l.text}`)].join('\n') });
      slot.versions.push({ file: relative(dir, r.file), sig: this.imageSig(p, s), at: now() });
      slot.current = slot.versions.length - 1;
      delete p.shots[s.id].error;
      if (r.paid) this.pay(p, 'image', r.provider, 1);
    });
  }

  async stage_video(ctx, only) {
    const { p, cfg, signal, dir } = ctx;
    mkdirSync(join(dir, 'videos'), { recursive: true });
    const vsig = s => sig([currentFile(dir, p.shots[s.id]?.image), motionPrompt(s), cfg.video.provider, cfg.video.model]);
    const todo = allShots(p).filter(s => only ? s.id === only : p.shots[s.id]?.video?.sig !== vsig(s) || !existsSync(join(dir, p.shots[s.id].video.file || '-')));
    await this.each(ctx, 'video', todo, cfg.concurrency.video, s => `镜头 ${s.id} 视频`, async s => {
      const rec = p.shots[s.id];
      const want = vsig(s);
      if (rec.videoTask?.sig !== want) rec.videoTask = { sig: want, id: null };
      const out = join(dir, 'videos', `${s.id}-${want}.mp4`);
      const r = await generateVideo({
        prompt: motionPrompt(s), image: currentFile(dir, rec.image), seconds: s.seconds, aspect: p.settings.aspect, seed: shotSeed(s), out,
        cfg: cfg.video, signal, resumeTask: rec.videoTask.id, onTask: tid => { rec.videoTask.id = tid; this.save(p); },
      });
      rec.video = { file: relative(dir, r.file), sig: want, at: now() };
      delete rec.videoTask;
      this.pay(p, 'video', cfg.video.provider, r.seconds);
    });
  }

  async stage_voice(ctx, only) {
    const { p, cfg, dir } = ctx;
    const shots = allShots(p).filter(s => s.lines.length);
    if (!shots.length) return;
    // OpenAI 兼容的语音接口：设置里填的优先，否则用环境变量 OPENAI_*
    const ttsEnv = { ...this.env };
    if (cfg.tts.apiKey) Object.assign(ttsEnv, { OPENAI_API_KEY: cfg.tts.apiKey, OPENAI_BASE_URL: cfg.tts.baseUrl || ttsEnv.OPENAI_BASE_URL || '', OPENAI_TTS_MODEL: cfg.tts.model || ttsEnv.OPENAI_TTS_MODEL || '' });
    let engine;
    try { engine = pickEngine(cfg.tts.engine, ttsEnv); } catch (e) {
      // 没有任何配音引擎时不卡住整个流程：出无声版，字幕照常按估算时间显示
      this.log(p, 'warn', 'voice', '', `${e.message}。这次先生成无声版（带字幕）`);
      return;
    }
    const installed = await installedVoices(engine);
    const auto = assignVoices(p.drama.characters.map(c => ({ ...c, voice: p.voices[c.name] || c.voice })), engine, installed);
    p.voiceMap = { engine, ...auto, ...(p.voices.旁白 ? { 旁白: p.voices.旁白 } : {}) };
    const speakers = new Set(shots.flatMap(s => s.lines.map(l => l.speaker)));
    const used = [...speakers].map(n => p.voiceMap[n] || p.voiceMap.旁白);
    if (new Set(used).size < used.length) {
      this.log(p, 'warn', 'voice', '', engine === 'say'
        ? '本机中文音色不够，有角色共用了同一个声音。可在「系统设置 → 辅助功能 → 朗读内容 → 系统声音 → 管理声音」里添加中文音色，或在「角色与配音」里手动指定'
        : '有角色共用了同一个声音，可在「角色与配音」里手动指定');
    }
    mkdirSync(join(dir, 'voice'), { recursive: true });
    const rate = cfg.tts.rate || 1;
    const vSig = s => sig([s.lines, s.lines.map(l => p.voiceMap[l.speaker] || p.voiceMap.旁白), engine, rate]);
    const todo = shots.filter(s => (only ? s.id === only : p.shots[s.id]?.voice?.sig !== vSig(s) || !existsSync(join(dir, p.shots[s.id].voice.file))));
    await this.each(ctx, 'voice', todo, cfg.concurrency.tts, s => `镜头 ${s.id} 配音`, async s => {
      const want = vSig(s);
      const parts = [];
      for (const [i, l] of s.lines.entries()) {
        const text = speakable(l.text);
        if (!text) continue;
        parts.push(await synth(text, join(dir, 'voice', `${s.id}-${want}-${i}`), { engine, voice: p.voiceMap[l.speaker] || p.voiceMap.旁白, rate, env: ttsEnv }));
        if (engine === 'openai') this.pay(p, 'tts', engine, text.length);
      }
      const out = join(dir, 'voice', `${s.id}-${want}.wav`);
      const j = joinVoiceArgs(parts.map(x => x.file), parts.map(x => x.duration), 0.3, 0.35, out);
      await run('ffmpeg', j.args);
      ((p.shots[s.id] ||= {}).voice = { file: relative(dir, out), sig: want, spans: j.spans, total: j.total, at: now() });
    });
  }

  async stage_compose(ctx) {
    const { p, cfg, dir } = ctx;
    const [W0, H0] = ASPECTS[p.settings.aspect];
    const k = p.settings.resolution === '1080p' ? 1 : 2 / 3;
    const [W, H] = [Math.round(W0 * k / 2) * 2, Math.round(H0 * k / 2) * 2];
    const missing = allShots(p).filter(s => !currentFile(dir, p.shots[s.id]?.image));
    if (missing.length) throw new Error(`还有 ${missing.length} 个镜头没有分镜图（${missing.map(s => s.id).slice(0, 5).join('、')}），请先重新生成`);
    mkdirSync(join(dir, 'segments'), { recursive: true });
    const silence = join(dir, 'segments', 'silence.wav');
    if (!existsSync(silence)) await run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-t', '1', silence]);

    for (const [ei, ep] of p.drama.episodes.entries()) {
      const epKey = `e${ei + 1}`;
      // 每个镜头一段干净的片段（无字幕），也按签名缓存
      const plan = ep.shots.map((s, i) => {
        const rec = p.shots[s.id] || {};
        const voice = rec.voice && existsSync(join(dir, rec.voice.file)) ? rec.voice : null;
        const dur = Math.round(Math.max(s.seconds, voice ? voice.total + 0.5 : 0) * 100) / 100;
        const video = cfg.video.provider !== 'none' && rec.video && existsSync(join(dir, rec.video.file)) ? join(dir, rec.video.file) : null;
        const image = currentFile(dir, rec.image);
        const motion = motionOf(s.camera, i);
        const segSig = sig([image, video, voice?.sig, dur, motion, W, H]);
        return { s, voice, dur, video, image, motion, out: join(dir, 'segments', `${s.id}-${segSig}.mp4`) };
      });
      await this.each(ctx, 'compose', plan.filter(x => !existsSync(x.out)), cfg.concurrency.compose, x => `镜头 ${x.s.id} 片段`, async x => {
        const tmp = `${x.out}.tmp.mp4`;
        await run('ffmpeg', segmentArgs({
          visual: x.video ? { kind: 'video', file: x.video } : { kind: 'image', file: x.image }, motion: x.motion, fade: 0.2,
          audio: x.voice ? join(dir, x.voice.file) : silence, dur: x.dur, width: W, height: H, out: tmp,
        }));
        renameSync(tmp, x.out);
      });
      if (ctx.failed.length) return;

      const outDir = join(dir, 'out', epKey);
      mkdirSync(outDir, { recursive: true });
      const name = safe(`${p.title}-${ep.title}`).slice(0, 60);
      const clean = join(outDir, `${name}-无字幕.mp4`);
      this.log(p, 'info', 'compose', ep.title, '拼接片段……');
      await concat(plan.map(x => x.out), join(outDir, 'concat.txt'), clean);

      // 字幕：每句台词在自己的配音区间里，按字数再切成短行
      const subs = [];
      let t = 0;
      const maxChars = p.settings.aspect === '9:16' ? 14 : 22;
      for (const x of plan) {
        // 没有配音时（没装配音引擎）按字数把台词均匀铺在镜头里
        const guess = x.voice ? null : timeLines(x.s.lines.map(l => speakable(l.text)), 0.3, Math.max(0.5, x.dur - 0.6));
        x.s.lines.forEach((l, li) => {
          const span = x.voice?.spans?.[li] || guess?.[li];
          if (!span) return;
          for (const e of timeLines(chunkText(speakable(l.text), maxChars), t + span.start, span.end - span.start)) subs.push(e);
        });
        t += x.dur;
      }
      const srt = join(outDir, `${name}.srt`);
      writeFileSync(srt, toSrt(subs));

      let final = join(outDir, `${name}.mp4`);
      const mode = p.settings.subtitles;
      const label = p.settings.aiLabel !== false ? { png: AI_LABEL, width: W } : undefined; // 老项目没有这个字段，按默认开
      if (mode === 'burn' && subs.length && findChrome()) {
        this.log(p, 'info', 'compose', ep.title, `烧录 ${subs.length} 条字幕……`);
        const pngDir = join(outDir, 'subs');
        rmSync(pngDir, { recursive: true, force: true });
        mkdirSync(pngDir, { recursive: true });
        const pngs = await renderLines(subs.map(e => e.text), pngDir, W, Math.round(W / 15));
        await run('ffmpeg', burnArgs({ video: clean, subs: subs.map((e, i) => ({ png: pngs[i], start: e.start, end: e.end })), out: final, label }));
        rmSync(pngDir, { recursive: true, force: true });
      } else if (mode !== 'none' && subs.length) {
        if (mode === 'burn') this.log(p, 'warn', 'compose', ep.title, '没有找到 Chrome / Edge，字幕改为可开关的软字幕');
        const labeled = final.replace(/\.mp4$/, '.label.mp4');
        if (label) await run('ffmpeg', burnArgs({ video: clean, subs: [], out: labeled, label }));
        await run('ffmpeg', softSubArgs({ video: label ? labeled : clean, srt, out: final }));
        rmSync(labeled, { force: true });
      } else if (label) await run('ffmpeg', burnArgs({ video: clean, subs: [], out: final, label }));
      else copyFileSync(clean, final);

      if (p.settings.bgm && existsSync(p.settings.bgm)) {
        const withBgm = final.replace(/\.mp4$/, '.bgm.mp4');
        await run('ffmpeg', bgmArgs({ video: final, bgm: p.settings.bgm, out: withBgm, total: t }));
        renameSync(withBgm, final);
      }
      const coverFile = await cover(final, join(outDir, 'cover.jpg'), Math.min(1, t / 2));
      const clips = plan.map(x => ({ file: x.out, name: `${x.s.id} ${x.s.visual.slice(0, 20)}`, duration: x.dur }));
      writeFileSync(join(outDir, `${name}.fcpxml`), fcpxml({ title: name, clips, width: W, height: H }));
      writeJianying(join(outDir, '剪映草稿', name), { title: name, clips, subs, width: W, height: H });
      p.outputs[epKey] = {
        title: ep.title, video: relative(dir, final), clean: relative(dir, clean), srt: relative(dir, srt), cover: relative(dir, coverFile),
        fcpxml: relative(dir, join(outDir, `${name}.fcpxml`)), jianying: relative(dir, join(outDir, '剪映草稿', name)),
        duration: Math.round(await duration(final) * 10) / 10, size: statSync(final).size, at: now(),
      };
      this.log(p, 'info', 'compose', ep.title, `成片 ${p.outputs[epKey].duration} 秒`);
    }
    // 剧本删掉的集，旧成片记录也去掉
    for (const k of Object.keys(p.outputs)) if (Number(k.slice(1)) > p.drama.episodes.length) delete p.outputs[k];
  }

  /** 单个资源重新生成：保留旧版本，新版本设为当前 */
  async redo(ctx, { kind, key }) {
    const { p } = ctx;
    if (!p.drama) throw new Error('还没有剧本');
    if (kind === 'char') {
      if (!p.drama.characters.some(c => c.name === key)) throw Object.assign(new Error('角色不存在'), { status: 404 });
      if (p.assets[key]) p.assets[key].locked = false;
      await this.stage_characters(ctx, key);
    } else if (kind === 'shot') {
      if (!findShot(p, key)) throw Object.assign(new Error('镜头不存在'), { status: 404 });
      await this.stage_storyboard(ctx, key);
    } else if (kind === 'video') {
      if (!findShot(p, key)) throw Object.assign(new Error('镜头不存在'), { status: 404 });
      await this.stage_video(ctx, key);
    } else throw Object.assign(new Error(`不支持重新生成：${kind}`), { status: 400 });
    if (ctx.failed.length) throw Object.assign(new Error(ctx.failed.join('；')), { logged: true });
  }

  /** 还没生成（或已过期）的部分，用来估算费用 */
  pending(p, cfg) {
    if (!p.drama) {
      const n = p.settings.episodes * p.settings.shots;
      return { script: true, characters: 4, shots: Array.from({ length: n }, () => ({ seconds: 5 })), videoShots: Array.from({ length: n }, () => ({ seconds: 5 })), ttsChars: n * 25 };
    }
    const dir = this.dir(p.id);
    const shots = allShots(p);
    return {
      script: false,
      characters: p.drama.characters.filter(c => needs(p.assets[c.name], this.charSig(p, c))).length,
      shots: shots.filter(s => needs(p.shots[s.id]?.image, this.imageSig(p, s))),
      videoShots: cfg.video.provider === 'none' ? [] : shots.filter(s => !p.shots[s.id]?.video || !existsSync(join(dir, p.shots[s.id].video.file))),
      ttsChars: shots.filter(s => !p.shots[s.id]?.voice).reduce((n, s) => n + s.lines.reduce((m, l) => m + speakable(l.text).length, 0), 0),
    };
  }

  /** 项目目录下的文件（给网页用）：拒绝 ../ 之类跳出项目目录的路径 */
  file(id, rel) {
    const root = this.dir(id);
    const full = resolve(root, String(rel));
    if (!full.startsWith(root + sep) || !existsSync(full) || !statSync(full).isFile()) throw Object.assign(new Error('文件不存在'), { status: 404 });
    return full;
  }
}

/** 免费的 Pollinations 不带 Key 时按 IP 限速（约 45 秒 1 张），并发只会更多地撞限流，所以串行 */
const imageConcurrency = cfg => (cfg.image.provider === 'pollinations' && !cfg.image.apiKey ? 1 : cfg.concurrency.image);

function needs(slot, want) {
  if (!slot || slot.current < 0 || !slot.versions?.[slot.current]) return true;
  if (slot.locked) return false;
  return slot.versions[slot.current].sig !== want;
}

const currentFile = (dir, slot) => {
  const v = slot?.versions?.[slot.current];
  return v && existsSync(join(dir, v.file)) ? join(dir, v.file) : null;
};
const allShots = p => p.drama?.episodes.flatMap(e => e.shots) || [];
const findShot = (p, id) => allShots(p).find(s => s.id === id);
const firstImage = p => { const s = allShots(p)[0]; const v = s && p.shots[s.id]?.image; return v?.versions?.[v.current]?.file || null; };
const safe = s => String(s).replace(/[\\/:*?"<>|\s]+/g, '_');
const clampInt = (v, min, max, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };

