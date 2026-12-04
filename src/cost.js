// 费用：生成前估算、生成后按实际成功的调用记账。单价是 2026 年各家公开价的大致值，设置里可以改
export const DEFAULT_PRICES = {
  llm: 0.01, // 元 / 千 token（DeepSeek、豆包这一档）
  image: { pollinations: 0, placeholder: 0, openai: 0.3, ark: 0.2 }, // 元 / 张
  video: { none: 0, seedance: 1.0, wan: 0.7, kling: 0.5 }, // 元 / 秒（720p 标准档）
  tts: { say: 0, edge: 0, openai: 0.1 }, // 元 / 千字
};

export function prices(cfg = {}) {
  const p = cfg.prices || {};
  return {
    llm: p.llm ?? DEFAULT_PRICES.llm,
    image: { ...DEFAULT_PRICES.image, ...p.image },
    video: { ...DEFAULT_PRICES.video, ...p.video },
    tts: { ...DEFAULT_PRICES.tts, ...p.tts },
  };
}

const round = n => Math.round(n * 100) / 100;
const billedSeconds = s => (s > 7 ? 10 : 5); // 视频模型按 5 / 10 秒一档收费

/**
 * 估算还要花多少钱（只算还没生成的部分，已经生成的不重复算）
 * pending: { script: bool, characters: n, shots: [{seconds}], videoShots: [{seconds}], ttsChars: n }
 */
export function estimate(pending, cfg = {}, storyChars = 0) {
  const p = prices(cfg);
  const imgP = cfg.image?.provider || 'pollinations';
  const vidP = cfg.video?.provider || 'none';
  const ttsP = cfg.tts?.engine || 'say';
  const items = [];
  if (pending.script) {
    const k = (storyChars * 1.5 + 8000) / 1000;
    items.push({ label: '写剧本（大模型）', count: Math.round(k), unit: '千 token', price: p.llm, total: round(k * p.llm) });
  }
  if (pending.characters) items.push({ label: '角色设定图', count: pending.characters, unit: '张', price: p.image[imgP] ?? 0, total: round(pending.characters * (p.image[imgP] ?? 0)) });
  if (pending.shots?.length) items.push({ label: '分镜图', count: pending.shots.length, unit: '张', price: p.image[imgP] ?? 0, total: round(pending.shots.length * (p.image[imgP] ?? 0)) });
  if (vidP !== 'none' && pending.videoShots?.length) {
    const sec = pending.videoShots.reduce((n, s) => n + billedSeconds(s.seconds), 0);
    items.push({ label: '图生视频', count: sec, unit: '秒', price: p.video[vidP] ?? 0, total: round(sec * (p.video[vidP] ?? 0)) });
  }
  if (pending.ttsChars) {
    const k = pending.ttsChars / 1000;
    items.push({ label: '配音', count: pending.ttsChars, unit: '字', price: p.tts[ttsP] ?? 0, total: round(k * (p.tts[ttsP] ?? 0)) });
  }
  return { items, total: round(items.reduce((n, i) => n + i.total, 0)), note: '估算值，实际以各平台账单为准；单价可在设置里修改' };
}

/** 一次成功的付费调用 → 账本里的一条 */
export function charge(kind, provider, qty, cfg = {}) {
  const p = prices(cfg);
  const unit = kind === 'llm' ? p.llm / 1000 : kind === 'tts' ? (p.tts[provider] ?? 0) / 1000 : p[kind]?.[provider] ?? 0;
  return { at: new Date().toISOString(), kind, provider, qty, cost: round(qty * unit) };
}
