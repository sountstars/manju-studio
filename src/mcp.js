// MCP stdio 服务（零依赖）：让 Claude Code / Cursor 直接做短剧。stdout 只能写协议消息，日志写 stderr
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { STYLES } from './prompts.js';
import { SCREENPLAY_TEMPLATE } from './script.js';
import { STAGES, Studio } from './studio.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];
const INSTRUCTIONS = `AI 短剧 / 动态漫画生成工具。用户想做短剧、漫剧时：优先由你自己按剧本格式写好剧本（screenplay），这样不需要额外的大模型 Key。
剧本要点：每个角色写清外貌锚点（发型发色、服装颜色、标记）并附英文外貌；每个镜头一个动作或一两句台词、3~8 秒；景别只能是 远景/全景/中景/近景/特写。
生成完把成片路径告诉用户，并提醒可以在网页后台（manju serve）里逐个镜头重画。`;

const studio = new Studio();
const text = t => ({ content: [{ type: 'text', text: t }] });

function describe(p) {
  const dir = studio.dir(p.id);
  const lines = [`项目 ${p.id}「${p.title}」状态：${p.status}`];
  if (p.drama) lines.push(`${p.drama.characters.length} 个角色，${p.drama.episodes.length} 集，${p.drama.episodes.reduce((n, e) => n + e.shots.length, 0)} 个镜头`);
  for (const o of Object.values(p.outputs)) lines.push(`成片「${o.title}」：${join(dir, o.video)}（${o.duration} 秒）；SRT：${join(dir, o.srt)}；FCPXML：${join(dir, o.fcpxml)}`);
  const errs = p.logs.filter(l => l.level === 'error').slice(-5);
  if (p.status !== 'done' && errs.length) lines.push('最近的错误：', ...errs.map(l => `- ${[l.item, l.msg].filter(Boolean).join('：')}`));
  if (p.warnings?.length) lines.push('剧本提示：', ...p.warnings.slice(0, 10).map(w => `- ${w}`));
  const spent = p.ledger.reduce((n, l) => n + l.cost, 0);
  if (spent) lines.push(`已花费约 ¥${spent.toFixed(2)}`);
  return lines.join('\n');
}

export const tools = [
  {
    name: 'make_drama',
    title: '生成短剧',
    description: `新建一部短剧并生成成片（mp4 + SRT + FCPXML + 剪映草稿）。推荐传 screenplay（你按格式写好的剧本，免费、可控）；只传 story 时会调用用户配置的大模型拆剧本。\n剧本格式示例：\n${SCREENPLAY_TEMPLATE}`,
    inputSchema: {
      type: 'object',
      properties: {
        screenplay: { type: 'string', description: '按格式写好的剧本全文' },
        story: { type: 'string', description: '故事 / 梗概（没有 screenplay 时用）' },
        title: { type: 'string' },
        style: { type: 'string', enum: STYLES.map(s => s.id), description: `画风：${STYLES.map(s => `${s.id}=${s.name}`).join('，')}` },
        aspect: { type: 'string', enum: ['9:16', '16:9', '1:1'] },
        episodes: { type: 'number', description: '用 story 时的集数' },
        shots: { type: 'number', description: '用 story 时每集镜头数' },
        until: { type: 'string', enum: STAGES, description: '只生成到某一步，比如 storyboard 先看分镜' },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    handler: async a => {
      const p = studio.create({ title: a.title, screenplay: a.screenplay, story: a.screenplay ? undefined : a.story, settings: a });
      return text(describe(await studio.run(p.id, { until: a.until || 'compose' })));
    },
  },
  {
    name: 'update_drama',
    title: '修改剧本并重新生成',
    description: '替换项目的剧本（可选）然后继续生成。只有改动过的角色 / 镜头会重新出图，其余直接复用。也可以用 redo_shot 重画单个镜头。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '项目编号' },
        screenplay: { type: 'string', description: '新的剧本全文（不传则不改剧本）' },
        redo_shot: { type: 'string', description: '要重画的镜头编号，如 e1s3' },
        shot_prompt: { type: 'string', description: '配合 redo_shot：自定义这个镜头的英文出图提示词' },
        until: { type: 'string', enum: STAGES },
      },
      required: ['id'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    handler: async a => {
      if (a.screenplay) studio.setScreenplay(a.id, a.screenplay);
      if (a.redo_shot && a.shot_prompt !== undefined) studio.setShotPrompt(a.id, a.redo_shot, a.shot_prompt);
      const redo = a.redo_shot ? { kind: 'shot', key: a.redo_shot } : undefined;
      return text(describe(await studio.run(a.id, { until: a.until || 'compose', redo })));
    },
  },
  {
    name: 'get_drama',
    title: '查看项目',
    description: '查看项目状态、成片路径、错误和剧本（带 screenplay=true 返回剧本全文，便于修改）',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, screenplay: { type: 'boolean' } }, required: ['id'] },
    annotations: { readOnlyHint: true, openWorldHint: false },
    handler: async ({ id, screenplay }) => {
      const p = studio.get(id);
      const { toScreenplay } = await import('./script.js');
      return text(describe(p) + (screenplay && p.drama ? `\n\n剧本：\n${toScreenplay(p.drama)}` : ''));
    },
  },
  {
    name: 'list_dramas',
    title: '列出项目',
    description: '列出所有短剧项目',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
    handler: async () => text(studio.list().map(p => `${p.id}  ${p.status}  ${p.episodes} 集 ${p.shots} 镜  ${p.title}`).join('\n') || '还没有项目'),
  },
];

async function handle(method, params = {}) {
  switch (method) {
    case 'initialize':
      return { protocolVersion: SUPPORTED.includes(params.protocolVersion) ? params.protocolVersion : SUPPORTED[0], capabilities: { tools: {} }, serverInfo: { name: pkg.name, version: pkg.version }, instructions: INSTRUCTIONS };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: tools.map(({ handler, ...t }) => t) };
    case 'tools/call': {
      const tool = tools.find(t => t.name === params.name);
      if (!tool) throw Object.assign(new Error(`未知工具: ${params.name}`), { code: -32602 });
      try {
        return await tool.handler(params.arguments || {});
      } catch (e) {
        return { content: [{ type: 'text', text: `出错: ${e.message}` }], isError: true };
      }
    }
    default:
      throw Object.assign(new Error(`不支持的方法: ${method}`), { code: -32601 });
  }
}

const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
studio.on('update', u => { if (u.type === 'log') process.stderr.write(`[manju] ${[u.entry.item, u.entry.msg].filter(Boolean).join(' ')}\n`); });
createInterface({ input: process.stdin }).on('line', async line => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: 'JSON 解析失败' } }); }
  if (msg.id === undefined || msg.id === null) return;
  try { send({ id: msg.id, result: await handle(msg.method, msg.params) }); } catch (e) { send({ id: msg.id, error: { code: e.code || -32603, message: e.message } }); }
}).on('close', () => process.exit(0));
process.stderr.write(`[manju-studio] MCP v${pkg.version} 已启动\n`);
