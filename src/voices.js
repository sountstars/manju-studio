// 角色配音：每个角色固定一个音色，整部剧不串音（huobao 的 #角色 绑定音色）
// 没有手动指定时按性别、年龄自动分配，尽量让同场的人声音不一样
import { listVoices } from './tts.js';

const POOLS = {
  edge: {
    女: ['zh-CN-XiaoxiaoNeural', 'zh-CN-XiaoyiNeural', 'zh-CN-XiaohanNeural', 'zh-CN-XiaomoNeural', 'zh-CN-XiaoxuanNeural'],
    男: ['zh-CN-YunxiNeural', 'zh-CN-YunjianNeural', 'zh-CN-YunyeNeural', 'zh-CN-YunfengNeural'],
    老女: ['zh-CN-XiaoqiuNeural'], 老男: ['zh-CN-YunzeNeural'],
    旁白: 'zh-CN-YunyangNeural',
  },
  say: { 女: ['Tingting', 'Sandy', 'Shelley', 'Flo'], 男: ['Eddy', 'Reed', 'Rocko'], 老女: ['Grandma'], 老男: ['Grandpa'], 旁白: 'Reed' },
  openai: { 女: ['nova', 'shimmer', 'coral', 'sage'], 男: ['onyx', 'echo', 'ash', 'fable'], 老女: [], 老男: [], 旁白: 'alloy' },
};

const isOld = age => /老|奶奶|爷爷|[6-9]\d\s*岁/.test(age || '');

/** say 的音色名带地区后缀，比如「Eddy (中文（中国大陆）)」，按前缀匹配到本机实际的名字 */
export function resolveSay(name, installed) {
  if (!installed?.length) return name;
  return installed.find(v => v.name === name)?.name
    || installed.find(v => v.name.startsWith(`${name} (`) && v.locale === 'zh_CN')?.name
    || installed.find(v => v.name.startsWith(name))?.name
    || null;
}

/**
 * 给角色分配音色 → { 角色名: 音色, 旁白: 音色 }。已经手动指定（c.voice）的保持不变
 * installed：say 引擎时传本机已装的中文音色列表，装了的才用
 */
export function assignVoices(characters, engine, installed) {
  const pool = POOLS[engine] || POOLS.openai;
  const ok = v => (engine === 'say' ? resolveSay(v, installed) : v);
  const used = new Set();
  const map = {};
  const pick = list => {
    const avail = list.map(ok).filter(Boolean);
    const v = avail.find(x => !used.has(x)) || avail[used.size % Math.max(1, avail.length)];
    if (v) used.add(v);
    return v;
  };
  map.旁白 = ok(pool.旁白) || pick([...pool.男, ...pool.女]);
  used.add(map.旁白);
  for (const c of characters) {
    if (c.voice) { map[c.name] = engine === 'say' ? resolveSay(c.voice, installed) || c.voice : c.voice; used.add(map[c.name]); continue; }
  }
  for (const c of characters) {
    if (map[c.name]) continue;
    const g = c.gender || '女';
    map[c.name] = pick([...(isOld(c.age) ? pool[`老${g}`] : []), ...pool[g]]) || map.旁白;
  }
  return map;
}

export async function installedVoices(engine) {
  try { return engine === 'say' ? await listVoices('say', 'zh') : []; } catch { return []; }
}
