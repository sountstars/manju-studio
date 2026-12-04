// 图生视频：火山方舟 Seedance / 阿里百炼 通义万相 / 可灵。都是「提交任务 → 轮询 → 下载」
// 不配置时用「动态漫」：静帧 + 推拉镜头（在合成阶段做），不花钱
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dataUrl, download, httpError, sleep } from '../util.js';

export const VIDEO_PROVIDERS = {
  none: { name: '动态漫（静帧推镜头，免费）', needsKey: false },
  seedance: { name: '火山方舟 Seedance', needsKey: true, base: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seedance-1-0-pro-250528' },
  wan: { name: '阿里百炼 通义万相', needsKey: true, base: 'https://dashscope.aliyuncs.com', model: 'wan2.2-i2v-flash' },
  kling: { name: '可灵 Kling', needsKey: true, base: 'https://api-beijing.klingai.com', model: 'kling-v2-1' },
};

/** 可灵用 AccessKey/SecretKey 签 JWT（HS256，30 分钟有效） */
export function klingJwt(ak, sk, now = Math.floor(Date.now() / 1000)) {
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ iss: ak, exp: now + 1800, nbf: now - 5 })}`;
  return `${body}.${createHmac('sha256', sk).update(body).digest('base64url')}`;
}

/** 各家的请求格式（纯函数，测试里直接比对） */
export function buildRequest(provider, { prompt, image, seconds, aspect, seed, cfg }) {
  const meta = VIDEO_PROVIDERS[provider];
  const base = (cfg.baseUrl || meta.base).replace(/\/+$/, '');
  const model = cfg.model || meta.model;
  if (provider === 'seedance') {
    const content = [{ type: 'text', text: prompt }];
    if (image) content.push({ type: 'image_url', image_url: { url: dataUrl(image) }, role: 'first_frame' });
    return {
      url: `${base}/contents/generations/tasks`,
      headers: { Authorization: `Bearer ${cfg.apiKey}` },
      body: { model, content, ratio: image ? 'adaptive' : aspect, duration: seconds > 7 ? 10 : 5, resolution: cfg.resolution || '720p', watermark: false, seed },
    };
  }
  if (provider === 'wan') {
    return {
      url: `${base}/api/v1/services/aigc/video-generation/video-synthesis`,
      headers: { Authorization: `Bearer ${cfg.apiKey}`, 'X-DashScope-Async': 'enable' },
      body: { model, input: { prompt, img_url: image ? dataUrl(image) : undefined }, parameters: { resolution: (cfg.resolution || '720p').toUpperCase(), duration: seconds > 7 ? 10 : 5, prompt_extend: true, seed } },
    };
  }
  if (provider === 'kling') {
    const [ak, sk] = String(cfg.apiKey).split(/[:：]/);
    if (!sk) throw Object.assign(new Error('可灵的 Key 请填成「AccessKey:SecretKey」'), { fatal: true });
    return {
      url: `${base}/v1/videos/${image ? 'image2video' : 'text2video'}`,
      headers: { Authorization: `Bearer ${klingJwt(ak, sk)}` },
      body: { model_name: model, prompt, image: image ? readFileSync(image).toString('base64') : undefined, duration: seconds > 7 ? '10' : '5', mode: cfg.mode || 'std', cfg_scale: 0.5, aspect_ratio: image ? undefined : aspect },
    };
  }
  throw Object.assign(new Error(`不认识的视频服务：${provider}`), { fatal: true });
}

/** 统一解析各家的任务状态 → { state: 'running'|'done'|'failed', url, error } */
export function parseStatus(provider, j) {
  if (provider === 'seedance') {
    if (j.status === 'succeeded') return { state: 'done', url: j.content?.video_url };
    if (['failed', 'expired', 'cancelled'].includes(j.status)) return { state: 'failed', error: j.error?.message || j.status };
    return { state: 'running' };
  }
  if (provider === 'wan') {
    const o = j.output || {};
    if (o.task_status === 'SUCCEEDED') return { state: 'done', url: o.video_url };
    if (['FAILED', 'CANCELED', 'UNKNOWN'].includes(o.task_status)) return { state: 'failed', error: o.message || j.message || o.task_status };
    return { state: 'running' };
  }
  const d = j.data || {};
  if (j.code && j.code !== 0) return { state: 'failed', error: j.message || `code ${j.code}` };
  if (d.task_status === 'succeed') return { state: 'done', url: d.task_result?.videos?.[0]?.url };
  if (d.task_status === 'failed') return { state: 'failed', error: d.task_status_msg || 'failed' };
  return { state: 'running' };
}

const taskId = (provider, j) => (provider === 'seedance' ? j.id : provider === 'wan' ? j.output?.task_id : j.data?.task_id);
const pollUrl = (provider, req, id) => (provider === 'seedance' ? `${req.url}/${id}` : provider === 'wan' ? req.url.replace(/\/services\/.*$/, `/tasks/${id}`) : `${req.url}/${id}`);

/**
 * 图生视频，下载到 out。返回 { file, taskId, seconds }（seconds 是实际计费的时长）
 * onTask(id) 在提交成功后回调：项目里记下任务号，中途退出后可以接着轮询，不用重新提交（重新提交会重复扣费）
 */
export async function generateVideo({ prompt, image, seconds = 5, aspect = '9:16', seed, out, cfg = {}, signal, resumeTask, onTask, pollMs = 5000, timeoutMs = 15 * 60000 }) {
  const provider = cfg.provider;
  if (!VIDEO_PROVIDERS[provider] || provider === 'none') throw Object.assign(new Error(`不认识的视频服务：${provider}`), { fatal: true });
  if (!cfg.apiKey) throw Object.assign(new Error(`视频服务「${VIDEO_PROVIDERS[provider].name}」没有填 API Key（设置 → 视频）`), { fatal: true });
  const req = buildRequest(provider, { prompt, image, seconds, aspect, seed, cfg });
  const auth = () => (provider === 'kling' ? buildRequest(provider, { prompt, image, seconds, aspect, seed, cfg }).headers : req.headers);
  let id = resumeTask;
  if (!id) {
    const res = await fetch(req.url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...req.headers }, body: JSON.stringify(req.body), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120000)]) : AbortSignal.timeout(120000) });
    if (!res.ok) throw await httpError(res, `${VIDEO_PROVIDERS[provider].name} 提交任务`);
    const j = await res.json();
    id = taskId(provider, j);
    if (!id) throw new Error(`${VIDEO_PROVIDERS[provider].name} 没有返回任务号：${JSON.stringify(j).slice(0, 200)}`);
    await onTask?.(id);
  }
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    await sleep(pollMs, signal);
    const res = await fetch(pollUrl(provider, req, id), { headers: auth(), signal: AbortSignal.timeout(60000) });
    if (!res.ok) {
      if (res.status >= 500 || res.status === 429) continue; // 查询偶尔失败不影响任务本身
      throw await httpError(res, `${VIDEO_PROVIDERS[provider].name} 查询任务 ${id}`);
    }
    const st = parseStatus(provider, await res.json());
    if (st.state === 'failed') throw Object.assign(new Error(`${VIDEO_PROVIDERS[provider].name} 任务 ${id} 失败：${st.error}`), { fatal: /sensitive|审核|违规|risk|privacy/i.test(st.error) });
    if (st.state === 'done') {
      if (!st.url) throw new Error(`任务 ${id} 成功了但没有视频地址`);
      // 方舟有时任务刚成功视频还没就绪（400 video_not_ready），稍等再下
      for (let i = 0; ; i++) {
        try { await download(st.url, out, { signal }); break; } catch (e) {
          if (i >= 4 || e.status !== 400) throw e;
          await sleep(3000, signal);
        }
      }
      return { file: out, taskId: id, seconds: seconds > 7 ? 10 : 5 };
    }
  }
  throw new Error(`${VIDEO_PROVIDERS[provider].name} 任务 ${id} 超过 ${Math.round(timeoutMs / 60000)} 分钟还没完成；再次运行会接着等这个任务，不会重复扣费`);
}
