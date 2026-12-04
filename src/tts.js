// 配音：macOS 自带 say（离线）、edge-tts 命令行（需用户自行安装）、OpenAI 兼容的 /audio/speech 接口
import { writeFileSync } from 'node:fs';
import { duration, has, run } from './util.js';

export const ENGINES = ['say', 'edge', 'openai'];

/** `say -v ?` 输出 → [{ name, locale, sample }] */
export function parseSayVoices(out) {
  return String(out).split('\n').map(l => l.match(/^(.+?)\s{2,}([a-z]{2}_[A-Z]{2}|[a-z]{2}-[A-Z]{2})\s+#\s*(.*)$/)).filter(Boolean)
    .map(m => ({ name: m[1].trim(), locale: m[2].replace('-', '_'), sample: m[3].trim() }));
}

/** `edge-tts --list-voices` 输出（表格或旧版的 Name: 行）→ [{ name, locale, gender }] */
export function parseEdgeVoices(out) {
  const voices = [];
  for (const l of String(out).split('\n')) {
    const row = l.match(/^([a-z]{2,3}-[A-Z][\w-]*-\w+Neural)\s+(\w+)/);
    const old = l.match(/^Name:\s*(\S+Neural)/);
    const name = row?.[1] || old?.[1];
    if (name) voices.push({ name, locale: name.split('-').slice(0, 2).join('_'), gender: row?.[2] || '' });
  }
  return voices;
}

export function available(env = process.env) {
  return {
    say: process.platform === 'darwin' && has('say', ['-v', '?']),
    edge: has('edge-tts', ['--help']),
    openai: Boolean(env.OPENAI_API_KEY),
  };
}

/** auto：edge-tts（音质最好）> say（macOS 离线）> OpenAI 兼容接口 */
export function pickEngine(pref = 'auto', env = process.env, avail = available(env)) {
  if (pref !== 'auto') {
    if (!ENGINES.includes(pref)) throw new Error(`不认识的配音引擎 ${pref}，可选 ${ENGINES.join(' / ')}`);
    if (!avail[pref]) throw new Error({ say: 'say 只在 macOS 上可用', edge: '没有找到 edge-tts 命令（pip install edge-tts）', openai: '使用 openai 配音需要设置 OPENAI_API_KEY' }[pref]);
    return pref;
  }
  const e = ['edge', 'say', 'openai'].find(k => avail[k]);
  if (!e) throw new Error('没有可用的配音引擎：macOS 自带 say；其他系统请 pip install edge-tts，或设置 OPENAI_API_KEY 使用 OpenAI 兼容的语音接口');
  return e;
}

export async function listVoices(engine, lang = 'zh') {
  if (engine === 'say') return parseSayVoices(await run('say', ['-v', '?'])).filter(v => !lang || v.locale.startsWith(lang));
  if (engine === 'edge') return parseEdgeVoices(await run('edge-tts', ['--list-voices'], { timeout: 60000 })).filter(v => !lang || v.locale.startsWith(lang));
  return ['alloy', 'ash', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer'].map(name => ({ name, locale: '', gender: '' }));
}

export async function defaultVoice(engine, env = process.env) {
  if (engine === 'edge') return 'zh-CN-XiaoxiaoNeural';
  if (engine === 'openai') return env.OPENAI_TTS_VOICE || 'alloy';
  const voices = await listVoices('say', 'zh');
  return (voices.find(v => v.name === 'Tingting') || voices.find(v => v.locale === 'zh_CN') || voices[0])?.name
    || (() => { throw new Error('系统没有安装中文语音：系统设置 → 辅助功能 → 朗读内容 → 系统声音 → 管理声音，添加“婷婷”'); })();
}

/** rate 是语速倍数（1 = 正常），换算成各引擎的参数 */
export function rateArgs(engine, rate = 1) {
  const r = Math.min(2, Math.max(0.5, Number(rate) || 1));
  if (engine === 'say') return r === 1 ? [] : ['-r', String(Math.round(180 * r))];
  if (engine === 'edge') return r === 1 ? [] : [`--rate=${r > 1 ? '+' : ''}${Math.round((r - 1) * 100)}%`];
  return [];
}

/** 合成一句话 → 统一转成 44.1kHz 单声道 wav，返回 { file, duration } */
export async function synth(text, base, { engine, voice, rate = 1, env = process.env }) {
  const raw = `${base}.${engine === 'say' ? 'aiff' : 'mp3'}`;
  if (engine === 'say') {
    await run('say', ['-v', voice, ...rateArgs('say', rate), '-o', raw, '--', text], { timeout: 120000 });
  } else if (engine === 'edge') {
    await run('edge-tts', ['--voice', voice, ...rateArgs('edge', rate), '--text', text, '--write-media', raw], { timeout: 120000 });
  } else {
    const url = (env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '') + '/audio/speech';
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.OPENAI_API_KEY}` },
      body: JSON.stringify({ model: env.OPENAI_TTS_MODEL || 'tts-1', voice, input: text, response_format: 'mp3', speed: Math.min(2, Math.max(0.5, Number(rate) || 1)) }),
      signal: AbortSignal.timeout(120000),
    });
    if (!res.ok) throw new Error(`配音接口返回 HTTP ${res.status}：${(await res.text()).slice(0, 200)}`);
    writeFileSync(raw, Buffer.from(await res.arrayBuffer()));
  }
  const wav = `${base}.wav`;
  await run('ffmpeg', ['-y', '-v', 'error', '-i', raw, '-ar', '44100', '-ac', '1', wav]);
  return { file: wav, duration: await duration(wav) };
}
