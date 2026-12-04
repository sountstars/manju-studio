// 大模型：OpenAI 兼容接口（DeepSeek / 通义 / Kimi / 豆包 / 中转站 / Ollama 都走这个）或本机的 claude 命令
import { has, httpError, run } from './util.js';

/** 选后端：配置里明确指定的优先；auto 时有 Key 走接口，否则用 claude 命令 */
export function pickLlm(cfg = {}) {
  const p = cfg.provider || 'auto';
  if (p === 'openai' || (p === 'auto' && cfg.apiKey)) {
    if (!cfg.apiKey) throw Object.assign(new Error('大模型接口没有填 API Key（设置 → 大模型）'), { fatal: true });
    return 'openai';
  }
  if (p === 'claude' || p === 'auto') {
    if (has('claude')) return 'claude';
    if (p === 'claude') throw Object.assign(new Error('找不到 claude 命令，请先安装 Claude Code'), { fatal: true });
  }
  throw Object.assign(new Error('没有可用的大模型：在「设置」里填一个 OpenAI 兼容的接口（DeepSeek、通义、豆包都行），或者安装 Claude Code；也可以不用大模型，直接按格式粘贴剧本'), { fatal: true });
}

export async function chat(prompt, cfg = {}, { signal, system } = {}) {
  const backend = pickLlm(cfg);
  if (backend === 'claude') {
    const args = ['-p', system ? `${system}\n\n${prompt}` : prompt, '--output-format', 'text'];
    if (cfg.model) args.push('--model', cfg.model);
    return { text: await run('claude', args, { timeout: 600000 }), backend, usage: null };
  }
  const base = (cfg.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const messages = [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: prompt }];
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({ model: cfg.model || 'gpt-4o-mini', messages, temperature: 0.8 }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(600000)]) : AbortSignal.timeout(600000),
  });
  if (!res.ok) throw await httpError(res, '大模型接口');
  const j = await res.json();
  const text = j.choices?.[0]?.message?.content;
  if (!text) throw new Error(`大模型没有返回内容：${JSON.stringify(j).slice(0, 200)}`);
  return { text, backend, usage: j.usage || null };
}

/** 从大模型的回复里抠出 JSON（可能包在 ```json 代码块里，或前后有说明文字） */
export function extractJson(text) {
  const t = String(text);
  const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1);
  try { return JSON.parse(body); } catch { throw new Error(`大模型返回的不是合法 JSON（可以重试，或换个更强的模型）：${t.slice(0, 200)}`); }
}
