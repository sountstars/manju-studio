// 出图提示词与角色一致性
// 做法综合自 Toonflow / ArcReel / LocalMiniDrama：
//   1. 每个角色先出一张三视图设定图，之后的镜头把它当参考图传给支持参考图的模型
//   2. 角色外貌锚点原样拼进每个镜头的提示词，并且固定每个角色的种子
//   3. 出场白名单：明确画面里有几个人、是谁，禁止出现其他人
//   4. 优先级：身份 > 空间/动作 > 光线 > 风格（模型对靠前的内容更听话）
import { hash } from './util.js';

export const STYLES = [
  { id: 'anime', name: '日系动漫', en: 'anime illustration, Japanese anime style, cel shading, clean line art, vibrant colors, anime key visual', tag: 'anime style, not a photo' },
  { id: 'guoman', name: '国漫', en: 'Chinese donghua animation illustration, delicate line art, soft shading, elegant, high detail', tag: 'donghua style, not a photo' },
  { id: 'manhwa', name: '韩漫条漫', en: 'Korean webtoon manhwa illustration, clean digital painting, soft lighting, beautiful characters', tag: 'webtoon style, not a photo' },
  { id: '3d', name: '3D 动画', en: '3D animated film still, Pixar-like render, soft global illumination, expressive characters', tag: '3D animation style' },
  { id: 'cinematic', name: '写实电影', en: 'cinematic film still, realistic, 35mm photography, dramatic lighting, shallow depth of field' },
  { id: 'ink', name: '水墨古风', en: 'traditional Chinese ink wash painting, elegant brush strokes, muted colors, ancient China', tag: 'ink wash painting' },
  { id: 'cyberpunk', name: '赛博朋克', en: 'cyberpunk anime illustration, neon lights, futuristic city, high contrast', tag: 'cyberpunk anime style' },
  { id: 'chibi', name: 'Q 版萌系', en: 'cute chibi illustration, big head small body, pastel colors, adorable', tag: 'chibi style' },
];
export const styleOf = id => STYLES.find(s => s.id === id || s.name === id) || { id, name: id, en: id };

const SIZE_EN = { 远景: 'extreme wide shot', 全景: 'full shot, full body', 中景: 'medium shot, waist up', 近景: 'close-up shot, chest up', 特写: 'extreme close-up' };
const CAMERA_EN = [[/仰/, 'low angle'], [/俯/, 'high angle'], [/侧/, 'side view'], [/背/, 'from behind'], [/主观|第一人称/, 'first person view']];

const lookOf = c => c.look_en || c.look || c.name;

export function characterSheetPrompt(ch, style) {
  return [
    styleOf(style).en,
    `character reference sheet of ${ch.gender === '女' ? 'a woman' : ch.gender === '男' ? 'a man' : 'a character'}${ch.age ? `, ${ch.age}` : ''}`,
    lookOf(ch),
    'three views side by side: front view, side view, back view, full body, standing, neutral expression, same outfit in every view',
    'plain white background, no text',
  ].join(', ');
}

export function scenePrompt(scene, style) {
  return [styleOf(style).en, `establishing shot of ${scene.look_en || scene.look || scene.name}`, 'no people, empty scene'].join(', ');
}

/**
 * 镜头提示词，写成自然语言句子（Flux 这类模型对句子比对逗号堆砌更听话）：
 *   画风 → 景别 + 动作 → 出场角色（外貌锚点 + 白名单）→ 场景光线 → 再强调画风
 * 实测（Pollinations/Flux）：画风放最后会被忽略、画成写实照片；外貌放最前面，长外貌描述会把场景挤掉、画成白底立绘；
 * 场景放在外貌前面，角色又容易认不出来。所以动作在前、外貌居中、场景收尾
 */
export function shotPrompt(shot, drama) {
  const chars = shot.characters.map(n => drama.characters.find(c => c.name === n)).filter(Boolean);
  const scene = drama.scenes.find(s => s.name === shot.scene);
  const style = styleOf(drama.style);
  const angle = CAMERA_EN.filter(([re]) => re.test(shot.camera)).map(([, en]) => en);
  const parts = [`${style.en}.`];
  parts.push(`${[SIZE_EN[shot.size] || 'medium shot', ...angle].join(', ')}: ${trimDot(shot.prompt_en || shot.visual)}.`);
  if (chars.length) {
    const who = chars.map((c, i) => `${chars.length > 1 ? `${ORD[i] || `#${i + 1}`} ` : ''}${c.gender === '女' ? 'woman' : c.gender === '男' ? 'man' : 'person'}: ${trimDot(lookOf(c))}`);
    parts.push(`${chars.length === 1 ? 'Only one person in the picture' : `Exactly ${chars.length} people in the picture`}. ${who.join('. ')}. No other people.`);
  } else parts.push('No people in the picture.');
  if (scene) parts.push(`Setting: ${trimDot(scene.look_en || scene.look || scene.name)}, detailed background.`);
  parts.push(`${style.tag || style.en.split(',')[0]}, no text, no subtitles.`);
  return parts.join(' ');
}

const ORD = ['The first', 'The second', 'The third', 'The fourth'];
const trimDot = s => String(s).trim().replace(/[.。,，\s]+$/u, '');

/** 种子：角色固定（同一个人每次都一样）；镜头按「主角 + 镜头号」，重新生成时加上版本号换一张 */
export const characterSeed = name => hash(`char:${name}`) % 1000000;
export const shotSeed = (shot, version = 0) => (hash(`${shot.characters[0] || ''}:${shot.id}`) + version * 7919) % 1000000;

/** 给视频模型的提示词：只描述动作和运镜，不重复风格（风格由首帧决定，Toonflow 的经验） */
export function motionPrompt(shot) {
  const cam = shot.camera && shot.camera !== '固定' ? `镜头${shot.camera}` : '镜头固定';
  const speaking = shot.lines.filter(l => l.speaker !== '旁白').map(l => `${l.speaker}在说话`);
  return [shot.visual, ...speaking, cam, '人物动作自然，保持人物外貌和服装不变'].filter(Boolean).join('，');
}
