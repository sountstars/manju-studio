// 模拟各家服务：大模型（OpenAI 兼容）、出图（Pollinations / OpenAI images / 方舟）、视频（Seedance / 万相 / 可灵）
// 记录收到的每个请求，测试里检查请求格式；可以注入失败（限流、Key 错、任务失败）
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'manju-mock-'));
const make = (args, name) => { const f = join(tmp, name); execFileSync('ffmpeg', ['-y', '-v', 'error', ...args, f]); return readFileSync(f); };
export const PNG = make(['-f', 'lavfi', '-i', 'color=c=0x336699:s=64x112', '-frames:v', '1'], 'a.png');
export const JPG = make(['-f', 'lavfi', '-i', 'color=c=0x993366:s=64x112', '-frames:v', '1'], 'a.jpg');
export const MP4 = make(['-f', 'lavfi', '-i', 'testsrc=s=144x256:r=24:d=2', '-pix_fmt', 'yuv420p'], 'a.mp4');

export const DRAMA_JSON = {
  title: '月下契约', logline: '少女与狐妖立下契约', style: 'guoman',
  characters: [
    { name: '苏小满', gender: '女', age: '17岁', look: '齐肩黑发，红色发带，蓝白校服', look_en: 'teen girl, shoulder-length black hair, red hair ribbon, blue and white school uniform' },
    { name: '白狐', gender: '男', age: '看起来20岁', look: '银白长发，狐耳，白色古装长袍', look_en: 'young man with long silver hair, fox ears, white ancient robe' },
    { name: '路人甲', gender: '男', age: '', look: '' },
  ],
  scenes: [{ name: '后山神社', look: '月夜，破旧的神社，石灯笼', look_en: 'abandoned shrine at night, moonlight, stone lanterns' }],
  episodes: [{ title: '第1集 契约', shots: [
    { scene: '后山神社', characters: ['苏小满'], size: '全景', camera: '缓慢推进', visual: '苏小满提着灯笼走进神社', prompt_en: 'girl holding a lantern walking into the shrine', lines: [{ speaker: '旁白', text: '那年夏天，我在后山遇见了他。' }], seconds: 4 },
    { scene: '后山神社', characters: ['白狐', '不存在的人'], size: '近景', camera: '固定', visual: '白狐睁开眼睛', lines: [{ speaker: '白狐', text: '人类，你终于来了。' }], seconds: 30 },
    { scene: '后山神社', characters: [], size: '特写', camera: '固定', visual: '苏小满握紧拳头', lines: [{ speaker: '苏小满', text: '（颤抖）我……我不怕你！' }, { speaker: '神秘人', text: '有意思。' }] },
  ] }],
};

export async function startMock() {
  const reqs = [];
  const fail = {}; // 例如 fail.image = [429, 429] 表示前两次出图返回 429
  const tasks = new Map();
  let n = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      let json = null;
      try { json = body ? JSON.parse(body) : null; } catch {}
      reqs.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, json });
      const send = (code, obj, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type }); res.end(Buffer.isBuffer(obj) ? obj : JSON.stringify(obj)); };
      const injected = kind => { const c = fail[kind]?.shift(); if (c) { send(c, { error: { message: `injected ${c}` } }); return true; } return false; };

      if (url.pathname === '/v1/chat/completions') {
        if (injected('llm')) return;
        return send(200, { choices: [{ message: { content: '好的，剧本如下：\n```json\n' + JSON.stringify(DRAMA_JSON) + '\n```' } }], usage: { total_tokens: 3200 } });
      }
      if (url.pathname.startsWith('/prompt/')) {
        if (injected('image')) return;
        return send(200, JPG, 'image/jpeg');
      }
      if (url.pathname.endsWith('/images/generations')) {
        if (injected('image')) return;
        if (req.headers.authorization !== 'Bearer img-key') return send(401, { error: { message: 'bad key' } });
        return send(200, { data: [{ b64_json: PNG.toString('base64') }] });
      }
      if (url.pathname === '/media/video.mp4') {
        if (injected('download')) return;
        return send(200, MP4, 'video/mp4');
      }
      // Seedance
      if (url.pathname === '/api/v3/contents/generations/tasks' && req.method === 'POST') {
        if (injected('video')) return;
        const id = `cgt-${++n}`; tasks.set(id, 0); return send(200, { id });
      }
      let m = url.pathname.match(/^\/api\/v3\/contents\/generations\/tasks\/(.+)$/);
      if (m) {
        const k = tasks.get(m[1]) ?? 0; tasks.set(m[1], k + 1);
        if (fail.videoTask) return send(200, { id: m[1], status: 'failed', error: { message: fail.videoTask } });
        return send(200, k < 1 ? { id: m[1], status: 'running' } : { id: m[1], status: 'succeeded', content: { video_url: `http://${req.headers.host}/media/video.mp4` } });
      }
      // 万相
      if (url.pathname === '/api/v1/services/aigc/video-generation/video-synthesis') {
        if (req.headers['x-dashscope-async'] !== 'enable') return send(400, { message: 'need async header' });
        const id = `wan-${++n}`; tasks.set(id, 0); return send(200, { output: { task_id: id, task_status: 'PENDING' } });
      }
      if ((m = url.pathname.match(/^\/api\/v1\/tasks\/(.+)$/))) {
        return send(200, { output: { task_id: m[1], task_status: 'SUCCEEDED', video_url: `http://${req.headers.host}/media/video.mp4` } });
      }
      // 可灵
      if (url.pathname === '/v1/videos/image2video' && req.method === 'POST') {
        const id = `kl-${++n}`; return send(200, { code: 0, data: { task_id: id, task_status: 'submitted' } });
      }
      if ((m = url.pathname.match(/^\/v1\/videos\/image2video\/(.+)$/))) {
        return send(200, { code: 0, data: { task_id: m[1], task_status: 'succeed', task_result: { videos: [{ url: `http://${req.headers.host}/media/video.mp4` }] } } });
      }
      send(404, { error: 'not found' });
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, reqs, fail, close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); rmSync(tmp, { recursive: true, force: true }); }) };
}
