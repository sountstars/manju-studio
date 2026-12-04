// 剪映草稿（实验性）：生成 draft_content.json + draft_meta_info.json，放进剪映的草稿目录就能打开继续剪
// 结构参考 pyJianYingDraft 的模板；剪映版本更新可能改格式，打不开时请用 mp4 + SRT 或 FCPXML
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const us = sec => Math.round(sec * 1e6);
const id = () => randomUUID().toUpperCase();

/** clips: [{ file, name, duration }]；subs: [{ text, start, end }]（秒，相对整集） */
export function jianyingDraft({ title, clips, subs = [], width, height }) {
  const speeds = [];
  const videos = [];
  const vSegs = [];
  let t = 0;
  for (const c of clips) {
    const mid = id();
    const sid = id();
    speeds.push({ id: sid, type: 'speed', speed: 1, mode: 0, curve_speed: null });
    videos.push({ id: mid, type: 'video', path: c.file, material_name: c.name, duration: us(c.duration), width, height, category_name: 'local', has_audio: true, crop: { upper_left_x: 0, upper_left_y: 0, upper_right_x: 1, upper_right_y: 0, lower_left_x: 0, lower_left_y: 1, lower_right_x: 1, lower_right_y: 1 }, crop_ratio: 'free', crop_scale: 1 });
    vSegs.push(segment(mid, t, c.duration, [sid], { source: true }));
    t += c.duration;
  }
  const texts = [];
  const tSegs = [];
  for (const s of subs) {
    const mid = id();
    const style = { range: [0, [...s.text].length], size: 8, bold: true, fill: { content: { solid: { color: [1, 1, 1] } } }, strokes: [{ content: { solid: { color: [0, 0, 0] } }, width: 0.08 }] };
    texts.push({ id: mid, type: 'text', content: JSON.stringify({ text: s.text, styles: [style] }), alignment: 1, font_size: 8, text_color: '#FFFFFF', check_flag: 7 });
    tSegs.push({ ...segment(mid, s.start, s.end - s.start, []), clip: clip(-0.56) });
  }
  const content = {
    id: id(), name: title, version: 360000, new_version: '110.0.0', fps: 30, duration: us(t),
    canvas_config: { width, height, ratio: 'original' }, color_space: 0, create_time: 0, update_time: 0,
    platform: { os: process.platform === 'win32' ? 'windows' : 'mac', app_source: 'lv', app_version: '5.9.0' },
    keyframes: { adjusts: [], audios: [], filters: [], handwrites: [], stickers: [], texts: [], videos: [] },
    materials: {
      videos, texts, speeds, audios: [], canvases: [], transitions: [], effects: [], filters: [], stickers: [], sound_channel_mappings: [],
      material_animations: [], beats: [], placeholders: [], audio_effects: [], audio_fades: [], vocal_separations: [], tail_leaders: [],
    },
    tracks: [
      { id: id(), type: 'video', attribute: 0, flag: 0, is_default_name: true, name: '', segments: vSegs },
      ...(tSegs.length ? [{ id: id(), type: 'text', attribute: 0, flag: 0, is_default_name: true, name: '', segments: tSegs }] : []),
    ],
  };
  return content;
}

function clip(y = 0) {
  return { alpha: 1, flip: { horizontal: false, vertical: false }, rotation: 0, scale: { x: 1, y: 1 }, transform: { x: 0, y } };
}

function segment(materialId, start, dur, refs, { source } = {}) {
  return {
    id: id(), material_id: materialId, target_timerange: { start: us(start), duration: us(dur) },
    ...(source ? { source_timerange: { start: 0, duration: us(dur) } } : {}),
    speed: 1, volume: 1, visible: true, render_index: 0, extra_material_refs: refs, clip: clip(),
    enable_adjust: true, enable_color_curves: true, enable_lut: true, reverse: false, intensifies_audio: false,
    uniform_scale: { on: true, value: 1 }, hdr_settings: { intensity: 1, mode: 1, nits: 1000 },
  };
}

/** 写出草稿文件夹，返回目录路径 */
export function writeJianying(dir, opts) {
  mkdirSync(dir, { recursive: true });
  const content = jianyingDraft(opts);
  writeFileSync(join(dir, 'draft_content.json'), JSON.stringify(content));
  const now = Date.now();
  writeFileSync(join(dir, 'draft_meta_info.json'), JSON.stringify({
    draft_id: content.id, draft_name: opts.title, draft_fold_path: dir, draft_root_path: join(dir, '..'),
    tm_draft_create: now * 1000, tm_draft_modified: now * 1000, tm_duration: content.duration,
    draft_materials: [{ type: 0, value: content.materials.videos.map(v => ({ file_Path: v.path, id: v.id, metetype: 'video', duration: v.duration, width: v.width, height: v.height, extra_info: v.material_name })) }],
  }));
  return dir;
}
