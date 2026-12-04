#!/usr/bin/env node
// 命令行入口：manju（打开网页后台）/ new / run / list / template / doctor / mcp
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { STYLES } from './prompts.js';
import { SCREENPLAY_TEMPLATE } from './script.js';
import { STAGE_NAMES, STAGES, Studio } from './studio.js';
import { available } from './tts.js';
import { findChrome, has } from './util.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const HELP = `漫剧工坊 manju-studio v${pkg.version} —— AI 短剧 / 动态漫画生成器，零依赖

用法:
  manju                                     打开网页后台（默认，http://127.0.0.1:7788）
  manju serve [--port 7788] [--no-open]     同上，可指定端口、不自动打开浏览器
  manju new --screenplay 剧本.txt           按格式写好的剧本 → 成片（不需要大模型）
  manju new --story 故事.txt                故事 / 小说 → 大模型拆剧本 → 成片
  manju run <项目编号> [--until 阶段]        继续生成（断点续跑，已完成的不重做）
  manju list                                列出项目
  manju template                            打印剧本格式示例
  manju doctor                              检查环境
  manju mcp                                 作为 MCP 服务运行（给 Claude Code / Cursor 用）

new 选项:
  --title <剧名>        --style <画风>（${STYLES.map(s => s.id).join(' / ')}）
  --aspect 9:16|16:9|1:1    --episodes <集数>    --shots <每集镜头数>
  --subtitles burn|soft|none    --resolution 720p|1080p    --until <阶段>
阶段: ${STAGES.map(s => `${s}（${STAGE_NAMES[s]}）`).join(' → ')}

数据目录: ~/ManjuStudio（环境变量 MANJU_HOME 可改）。API Key 在网页「设置」里填，或用环境变量：
  OPENAI_API_KEY / OPENAI_BASE_URL / OPENAI_MODEL   大模型（DeepSeek、通义、豆包、Kimi、Ollama 都兼容）
  ARK_API_KEY  DASHSCOPE_API_KEY  KLING_ACCESS_KEY + KLING_SECRET_KEY   视频服务`;

export function parseArgs(argv) {
  const [cmd = 'serve', ...rest] = argv;
  const o = { _: [] };
  for (let i = 0; i < rest.length; i++) {
    const m = rest[i].match(/^--([\w-]+)$/);
    if (!m) { o._.push(rest[i]); continue; }
    if (m[1] === 'no-open') { o.noOpen = true; continue; }
    const val = rest[++i];
    if (val === undefined || val.startsWith('--')) throw new Error(`--${m[1]} 后面缺少值`);
    o[m[1]] = val;
  }
  return { cmd, o };
}

const readArg = v => (v && existsSync(v) ? readFileSync(v, 'utf8') : v);

function report(st) {
  let last = '';
  st.on('update', u => {
    if (u.type === 'log') process.stderr.write(`${u.entry.level === 'error' ? '❌' : u.entry.level === 'warn' ? '⚠️ ' : '·'} ${[STAGE_NAMES[u.entry.stage], u.entry.item, u.entry.msg].filter(Boolean).join(' ')}\n`);
    if (u.type === 'progress' && u.total) {
      const line = `  ${STAGE_NAMES[u.stage]} ${u.done}/${u.total}`;
      if (line !== last) process.stderr.write(`${(last = line)}\n`);
    }
  });
}

function summary(st, p) {
  const dir = st.dir(p.id);
  const lines = [`项目 ${p.id}「${p.title}」：${{ done: '完成', error: '有错误', stopped: '已停止' }[p.status] || p.status}`];
  for (const o of Object.values(p.outputs)) lines.push(`  ${o.title}：${join(dir, o.video)}（${o.duration} 秒）`);
  const spent = p.ledger.reduce((n, l) => n + l.cost, 0);
  if (spent) lines.push(`  花费约 ¥${spent.toFixed(2)}`);
  return lines.join('\n');
}

async function main() {
  const { cmd, o } = parseArgs(process.argv.slice(2));
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') return console.log(HELP);
  if (cmd === '--version' || cmd === '-v') return console.log(pkg.version);
  if (cmd === 'template') return process.stdout.write(SCREENPLAY_TEMPLATE);
  if (cmd === 'mcp') return import('./mcp.js');
  if (cmd === 'doctor') {
    const t = available();
    const y = b => (b ? '✅' : '❌');
    return console.log([
      `${y(has('ffmpeg', ['-version']))} ffmpeg（必需）`, `${y(findChrome())} Chrome / Edge（烧录字幕、离线占位图；没有时用软字幕）`,
      `${y(t.say)} 配音 say（macOS）`, `${y(t.edge)} 配音 edge-tts`, `${y(t.openai)} OPENAI_API_KEY`, `${y(has('claude'))} claude 命令（写剧本）`,
    ].join('\n'));
  }
  const st = new Studio();
  if (cmd === 'serve') {
    const { createApp } = await import('./web/server.js');
    const port = Number(o.port || process.env.PORT || 7788);
    const server = createApp(st);
    server.on('error', e => { console.error(e.code === 'EADDRINUSE' ? `端口 ${port} 被占用，换一个：manju serve --port 7799` : e.message); process.exit(1); });
    server.listen(port, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${port}`;
      console.log(`漫剧工坊已启动：${url}\n数据目录：${st.home}\n按 Ctrl+C 退出`);
      if (!o.noOpen) execFile(process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open', [url], () => {});
    });
    return;
  }
  if (cmd === 'list') {
    for (const p of st.list()) console.log(`${p.id}  ${p.status.padEnd(7)} ${p.episodes} 集 ${String(p.shots).padStart(3)} 镜  ${p.title}`);
    return;
  }
  if (cmd === 'new' || cmd === 'run') {
    if (o.until && !STAGES.includes(o.until)) throw new Error(`--until 只能是 ${STAGES.join(' / ')}`);
    let id = o._[0];
    if (cmd === 'new') {
      if (!o.story && !o.screenplay) throw new Error('需要 --story 或 --screenplay（文件路径或直接写内容）');
      const p = st.create({ title: o.title, story: readArg(o.story), screenplay: readArg(o.screenplay), settings: o });
      id = p.id;
      for (const w of p.warnings) process.stderr.write(`⚠️  ${w}\n`);
      const e = st.estimate(id);
      process.stderr.write(`新建项目 ${id}，预计费用 ${e.total ? `¥${e.total}` : '免费'}\n`);
    }
    if (!id) throw new Error('需要项目编号：manju run <编号>（manju list 查看）');
    report(st);
    const p = await st.run(id, { until: o.until || 'compose' });
    console.log(summary(st, p));
    if (p.status !== 'done') process.exitCode = 1;
    return;
  }
  throw new Error(`不认识的命令：${cmd}\n\n${HELP}`);
}

main().catch(e => { console.error(`出错：${e.message}`); process.exit(1); });
