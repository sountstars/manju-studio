// 配置：~/ManjuStudio/config.json（可用 MANJU_HOME 改目录）。没填的项用环境变量兜底，方便命令行用户
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const homeDir = (env = process.env) => env.MANJU_HOME || join(homedir(), 'ManjuStudio');

export const DEFAULTS = {
  llm: { provider: 'auto', baseUrl: '', apiKey: '', model: '' },
  image: { provider: 'pollinations', baseUrl: '', apiKey: '', model: '' },
  video: { provider: 'none', baseUrl: '', apiKey: '', model: '', resolution: '720p' },
  tts: { engine: 'auto', rate: 1, baseUrl: '', apiKey: '', model: '' },
  concurrency: { image: 2, video: 2, tts: 3, compose: 2 },
  prices: {},
};

const SECRET = ['apiKey'];

/** 环境变量兜底：OPENAI_* 给大模型，ARK_API_KEY / DASHSCOPE_API_KEY / KLING_ACCESS_KEY+KLING_SECRET_KEY 给视频 */
export function withEnv(cfg, env = process.env) {
  const c = structuredClone(cfg);
  if (!c.llm.apiKey && env.OPENAI_API_KEY) Object.assign(c.llm, { apiKey: env.OPENAI_API_KEY, baseUrl: c.llm.baseUrl || env.OPENAI_BASE_URL || '', model: c.llm.model || env.OPENAI_MODEL || '' });
  const vKey = { seedance: env.ARK_API_KEY, wan: env.DASHSCOPE_API_KEY, kling: env.KLING_ACCESS_KEY && env.KLING_SECRET_KEY ? `${env.KLING_ACCESS_KEY}:${env.KLING_SECRET_KEY}` : '' }[c.video.provider];
  if (!c.video.apiKey && vKey) c.video.apiKey = vKey;
  if (!c.image.apiKey && c.image.provider === 'ark' && env.ARK_API_KEY) c.image.apiKey = env.ARK_API_KEY;
  return c;
}

export function loadConfig(home = homeDir()) {
  const file = join(home, 'config.json');
  let saved = {};
  if (existsSync(file)) {
    try { saved = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error(`配置文件损坏，请修正或删除：${file}`); }
  }
  const cfg = {};
  for (const [k, v] of Object.entries(DEFAULTS)) cfg[k] = Array.isArray(v) || typeof v !== 'object' ? saved[k] ?? v : { ...v, ...saved[k] };
  return cfg;
}

export function saveConfig(cfg, home = homeDir()) {
  mkdirSync(home, { recursive: true });
  const file = join(home, 'config.json');
  writeFileSync(`${file}.tmp`, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

/** 给界面看的配置：Key 只显示后 4 位 */
export function maskConfig(cfg) {
  const c = structuredClone(cfg);
  for (const sec of Object.values(c)) {
    if (sec && typeof sec === 'object') for (const k of SECRET) if (sec[k]) sec[k] = `••••${String(sec[k]).slice(-4)}`;
  }
  return c;
}

/** 合并界面提交的配置：Key 字段如果还是打码的样子，说明用户没改，保留原值 */
export function mergeConfig(cfg, patch) {
  const c = structuredClone(cfg);
  for (const [k, v] of Object.entries(patch || {})) {
    if (!(k in DEFAULTS)) continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [kk, vv] of Object.entries(v)) {
        if (SECRET.includes(kk) && typeof vv === 'string' && vv.startsWith('••••')) continue;
        c[k] = { ...c[k], [kk]: vv };
      }
    }
  }
  return c;
}
