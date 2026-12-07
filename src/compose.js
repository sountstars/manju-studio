// 用 ffmpeg 合成：每段画面 + 配音 + 字幕 → 片段，再拼接、混背景音乐、截封面
import { writeFileSync } from 'node:fs';
import { run } from './util.js';

export const FPS = 30;
const f = n => Number(n).toFixed(3);

/**
 * 生成单个片段的 ffmpeg 参数（纯函数，方便测试）
 * visual: { kind: 'video'|'image'|'gradient', file?, palette }
 * subs: [{ png, start, end }]，时间相对于片段开头
 */
export function segmentArgs({ visual, audio, dur, subs = [], width: W, height: H, out, subY = 0.72, motion = 'in', fade = 0 }) {
  const args = ['-y', '-v', 'error'];
  let bg;
  if (visual.kind === 'video') {
    args.push('-stream_loop', '-1', '-i', visual.file);
    bg = `[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},fps=${FPS},setsar=1,trim=duration=${f(dur)},setpts=PTS-STARTPTS[bg]`;
  } else if (visual.kind === 'image') {
    const frames = Math.ceil(dur * FPS) + 1;
    args.push('-loop', '1', '-framerate', String(FPS), '-i', visual.file);
    // 先铺满画面再放大 2 倍做缓慢推镜头，避免 zoompan 在原尺寸上抖动
    bg = `[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},scale=${W * 2}:${H * 2},` +
      `zoompan=${zoomExpr(motion, frames)}:d=${frames}:s=${W}x${H}:fps=${FPS},setsar=1,trim=duration=${f(dur)}[bg]`;
  } else {
    const [a, b, c] = visual.palette;
    args.push('-f', 'lavfi', '-i', `gradients=s=${W}x${H}:c0=${a}:c1=${b}:c2=${c}:n=3:speed=0.008:r=${FPS}:d=${f(dur)}`);
    bg = `[0:v]setsar=1,trim=duration=${f(dur)}[bg]`;
  }
  args.push('-i', audio);
  for (const s of subs) args.push('-i', s.png);
  if (fade > 0 && dur > fade * 3) bg = bg.replace(/\[bg\]$/, `,fade=t=in:d=${f(fade)},fade=t=out:st=${f(dur - fade)}:d=${f(fade)}[bg]`);
  const chains = [bg];
  let last = 'bg';
  subs.forEach((s, i) => {
    const tag = `v${i}`;
    chains.push(`[${last}][${i + 2}:v]overlay=x=(W-w)/2:y=H*${subY}-h/2:enable='between(t,${f(s.start)},${f(s.end)})'[${tag}]`);
    last = tag;
  });
  chains.push(`[1:a]aresample=44100,apad,atrim=duration=${f(dur)},asetpts=PTS-STARTPTS[a]`);
  args.push('-filter_complex', chains.join(';'), '-map', `[${last}]`, '-map', '[a]', '-t', f(dur),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-r', String(FPS),
    '-c:a', 'aac', '-b:a', '160k', '-ar', '44100', '-ac', '2', '-movflags', '+faststart', out);
  return args;
}

/**
 * 动态漫的镜头运动（静帧上做推拉摇移）。zoompan 里 on 是当前帧号，按进度插值，开头结尾都不跳
 * in 推近 / out 拉远 / left、right 横移 / up 上摇 / still 几乎不动
 */
export function zoomExpr(motion, frames) {
  const t = `(on/${Math.max(1, frames - 1)})`;
  const center = `x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`;
  switch (motion) {
    case 'out': return `z='1.15-0.15*${t}':${center}`;
    case 'left': return `z='1.12':x='(iw-iw/zoom)*(1-${t})':y='ih/2-(ih/zoom/2)'`;
    case 'right': return `z='1.12':x='(iw-iw/zoom)*${t}':y='ih/2-(ih/zoom/2)'`;
    case 'up': return `z='1.12':x='iw/2-(iw/zoom/2)':y='(ih-ih/zoom)*(1-${t})'`;
    case 'still': return `z='1.02+0.02*${t}':${center}`;
    default: return `z='1+0.15*${t}':${center}`;
  }
}

/** 中文运镜 → 动态漫的运动方式 */
export function motionOf(camera = '', index = 0) {
  if (/拉远|拉开|后退/.test(camera)) return 'out';
  if (/左/.test(camera)) return 'left';
  if (/右|横移|平移|跟/.test(camera)) return 'right';
  if (/上摇|仰|升/.test(camera)) return 'up';
  if (/推|近|特写/.test(camera)) return 'in';
  return ['in', 'still', 'right', 'out'][index % 4]; // 「固定」也给一点点运动，不然像幻灯片
}

/**
 * 在整集视频上一次性烧录所有字幕（分镜片段保持干净，方便导出到剪辑软件）
 * label: { png, width } 右上角加「AI 生成」标识，width 是画面宽度
 */
export function burnArgs({ video, subs, out, subY = 0.78, label }) {
  const args = ['-y', '-v', 'error', '-i', video];
  for (const s of subs) args.push('-i', s.png);
  const chains = [];
  let last = '0:v';
  subs.forEach((s, i) => {
    chains.push(`[${last}][${i + 1}:v]overlay=x=(W-w)/2:y=H*${subY}-h/2:enable='between(t,${f(s.start)},${f(s.end)})'[v${i}]`);
    last = `v${i}`;
  });
  if (label) {
    const m = Math.round(label.width * 0.03);
    args.push('-i', label.png);
    chains.push(`[${subs.length + 1}:v]scale=${Math.round(label.width / 6 / 2) * 2}:-2[lb]`, `[${last}][lb]overlay=x=W-w-${m}:y=${m}[vl]`);
    last = 'vl';
  }
  if (!chains.length) return ['-y', '-v', 'error', '-i', video, '-c', 'copy', out];
  args.push('-filter_complex', chains.join(';'), '-map', `[${last}]`, '-map', '0:a?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
    '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-movflags', '+faststart', out);
  return args;
}

/** 几句台词的配音按顺序拼成一条，句间留 gap 秒；返回每句在这条音轨里的起止时间 */
export function joinVoiceArgs(files, durations, gap, lead, out) {
  const args = ['-y', '-v', 'error'];
  for (const fl of files) args.push('-i', fl);
  const parts = files.map((_, i) => `[${i}:a]aresample=44100,aformat=channel_layouts=mono,apad=pad_dur=${f(gap)}[a${i}]`);
  const delay = `adelay=${Math.round(lead * 1000)}:all=1`;
  args.push('-filter_complex', `${parts.join(';')};${files.map((_, i) => `[a${i}]`).join('')}concat=n=${files.length}:v=0:a=1,${delay}[out]`, '-map', '[out]', '-ar', '44100', '-ac', '1', out);
  let t = lead;
  const spans = durations.map(d => { const s = { start: t, end: t + d }; t += d + gap; return s; });
  return { args, spans, total: t - gap };
}

export function concatList(files) {
  // concat 列表里单引号要转义
  return files.map(p => `file '${p.replace(/'/g, "'\\''")}'`).join('\n') + '\n';
}

export async function concat(files, listFile, out) {
  writeFileSync(listFile, concatList(files));
  await run('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-movflags', '+faststart', out]);
  return out;
}

/** 背景音乐：循环铺满、压低音量、结尾淡出，人声保持原样 */
export function bgmArgs({ video, bgm, out, total, volume = 0.12 }) {
  const fade = Math.min(2, total / 4);
  return ['-y', '-v', 'error', '-i', video, '-stream_loop', '-1', '-i', bgm, '-filter_complex',
    `[1:a]aresample=44100,volume=${volume},atrim=duration=${f(total)},afade=t=out:st=${f(total - fade)}:d=${f(fade)}[b];` +
    `[0:a][b]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[a]`,
    '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-t', f(total), '-movflags', '+faststart', out];
}

/** 不烧录字幕时，把 SRT 作为可开关的字幕轨封装进去 */
export function softSubArgs({ video, srt, out }) {
  return ['-y', '-v', 'error', '-i', video, '-i', srt, '-map', '0', '-map', '1', '-c', 'copy', '-c:s', 'mov_text', '-metadata:s:s:0', 'language=chi', out];
}

export async function cover(video, out, at = 0.8) {
  await run('ffmpeg', ['-y', '-v', 'error', '-ss', f(at), '-i', video, '-frames:v', '1', '-q:v', '3', out]);
  return out;
}
