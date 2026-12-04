// 剧本：大模型把故事拆成「角色 / 场景 / 分集 / 镜头」，或者直接解析用户按格式写的剧本（不需要大模型）
// 两条路最后都变成同一个结构，再统一校验：时长上限、出场角色白名单、未知说话人
import { chat, extractJson } from './llm.js';
import { hash } from './util.js';

export const SHOT_SIZES = ['远景', '全景', '中景', '近景', '特写'];
export const MIN_SEC = 2;
export const MAX_SEC = 12; // 视频模型单段一般 5~10 秒，超过的镜头拆开更自然
const NARRATOR = '旁白';
const SEP = /\s*[|｜]\s*/;

const clean = s => String(s ?? '').replace(/\s+/g, ' ').trim();
const asList = v => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,，、]/) : []).map(clean).filter(Boolean);
/** 台词里的括号是表演提示（如「（小声）」），不念出来 */
export const speakable = t => clean(String(t).replace(/[（(][^）)]*[）)]/g, ''));

/** 按台词字数估镜头时长：中文配音约每秒 4 字，前后留一点气口 */
export function estimateSeconds(lines) {
  const chars = lines.reduce((n, l) => n + speakable(l.text).length, 0);
  return chars ? chars / 4 + 0.3 * lines.length + 0.8 : 3;
}

/** 内容签名：镜头/角色的描述改了，之前生成的图就过期了，下次运行会重新生成 */
export const sig = obj => hash(JSON.stringify(obj)).toString(36);
export const shotSig = (shot, drama) => sig([shot.scene, shot.characters, shot.size, shot.camera, shot.visual, shot.prompt_en, drama.style,
  ...shot.characters.map(n => drama.characters.find(c => c.name === n)?.look)]);

/**
 * 校验并补全剧本结构，返回 { drama, warnings }
 * 输入可以来自大模型（字段可能缺、可能多）或剧本解析
 */
export function normalizeDrama(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('剧本格式不对：需要一个对象');
  const warnings = [];
  const characters = [];
  for (const c of raw.characters || []) {
    const name = clean(c?.name);
    if (!name || name === NARRATOR || characters.some(x => x.name === name)) continue;
    const gender = /女|female|f$/i.test(c.gender) ? '女' : /男|male|m$/i.test(c.gender) ? '男' : '';
    characters.push({ name, gender, age: clean(c.age), look: clean(c.look || c.appearance), look_en: clean(c.look_en), voice: clean(c.voice) });
  }
  const names = new Set(characters.map(c => c.name));
  const scenes = [];
  const addScene = (name, look = '', look_en = '') => {
    if (name && !scenes.some(s => s.name === name)) scenes.push({ name, look, look_en });
  };
  for (const s of raw.scenes || []) addScene(clean(s?.name), clean(s?.look || s?.description), clean(s?.look_en));

  const eps = Array.isArray(raw.episodes) ? raw.episodes : raw.shots ? [{ title: raw.title, shots: raw.shots }] : [];
  const episodes = eps.map((ep, ei) => {
    const shots = (ep?.shots || []).map((s, si) => {
      const where = `第${ei + 1}集第${si + 1}镜`;
      const lines = [];
      let visual = clean(s?.visual || s?.description);
      for (const l of s?.lines || s?.dialogue || []) {
        let speaker = clean(l?.speaker) || NARRATOR;
        // 台词里括号是表演提示（如「（颤抖）」）：不念出来，挪到画面描述里给出图用
        const acting = [...String(l?.text ?? '').matchAll(/[（(]([^）)]*)[）)]/g)].map(x => x[1].trim()).filter(Boolean);
        if (acting.length) visual = [visual, `${speaker === NARRATOR ? '' : speaker}${acting.join('，')}`].filter(Boolean).join('，');
        const text = speakable(l?.text);
        if (!text) continue;
        if (speaker !== NARRATOR && !names.has(speaker)) {
          warnings.push(`${where}：说话人「${speaker}」不在角色表里，改为旁白`);
          speaker = NARRATOR;
        }
        lines.push({ speaker, text });
      }
      // 出场白名单：只认角色表里的人；说话的人一定在画面里（旁白除外）
      const listed = asList(s?.characters);
      for (const n of listed) if (!names.has(n)) warnings.push(`${where}：出场角色「${n}」不在角色表里，已忽略`);
      const chars = [...new Set([...listed.filter(n => names.has(n)), ...lines.map(l => l.speaker).filter(n => names.has(n))])];
      const scene = clean(s?.scene) || scenes[0]?.name || '';
      addScene(scene);
      let seconds = Number(s?.seconds);
      if (!Number.isFinite(seconds) || seconds <= 0) seconds = estimateSeconds(lines);
      if (seconds > MAX_SEC) warnings.push(`${where}：时长 ${Math.round(seconds)} 秒超过上限 ${MAX_SEC} 秒，已截到 ${MAX_SEC} 秒（台词多的镜头建议拆开）`);
      seconds = Math.round(Math.min(MAX_SEC, Math.max(MIN_SEC, seconds)) * 10) / 10;
      const size = SHOT_SIZES.includes(clean(s?.size || s?.shot)) ? clean(s?.size || s?.shot) : '中景';
      if (!visual && !lines.length) warnings.push(`${where}：既没有画面描述也没有台词`);
      return { id: `e${ei + 1}s${si + 1}`, scene, characters: chars, size, camera: clean(s?.camera) || '固定', visual, prompt_en: clean(s?.prompt_en), lines, seconds };
    }).filter(s => s.visual || s.lines.length);
    return { title: clean(ep?.title) || `第${ei + 1}集`, shots };
  }).filter(e => e.shots.length);
  if (!episodes.length) throw new Error('剧本里没有镜头：至少需要一个【镜头】');
  const used = new Set(episodes.flatMap(e => e.shots.flatMap(s => s.characters)));
  for (const c of characters) if (!used.has(c.name)) warnings.push(`角色「${c.name}」没有出场`);
  return {
    drama: { title: clean(raw.title) || episodes[0].title || '未命名短剧', logline: clean(raw.logline), style: clean(raw.style) || 'anime', characters, scenes, episodes },
    warnings,
  };
}

/**
 * 解析手写剧本（格式见 SCREENPLAY_TEMPLATE）。不认识的行当作上一个镜头的画面补充，不会报错丢内容
 */
export function parseScreenplay(text) {
  const raw = { title: '', style: '', characters: [], scenes: [], episodes: [] };
  let ep = null;
  let shot = null;
  const ensureEp = () => { if (!ep) raw.episodes.push(ep = { title: '第1集', shots: [] }); return ep; };
  for (const line of String(text).replace(/\r/g, '').split('\n').map(l => l.trim())) {
    if (!line || line.startsWith('//')) continue;
    let m;
    if ((m = line.match(/^#\s*(?!#)(.+)$/))) { raw.title = m[1].trim(); continue; }
    if ((m = line.match(/^##\s*(.+)$/))) { raw.episodes.push(ep = { title: m[1].trim(), shots: [] }); shot = null; continue; }
    if ((m = line.match(/^(?:风格|style)\s*[:：]\s*(.+)$/i))) { raw.style = m[1].trim(); continue; }
    if ((m = line.match(/^简介\s*[:：]\s*(.+)$/))) { raw.logline = m[1].trim(); continue; }
    if ((m = line.match(/^【角色】(.+)$/))) {
      const [name, gender, age, look, look_en] = m[1].split(SEP);
      raw.characters.push({ name, gender, age, look, look_en });
      continue;
    }
    if ((m = line.match(/^【场景】(.+)$/))) {
      const [name, look, look_en] = m[1].split(SEP);
      raw.scenes.push({ name, look, look_en });
      continue;
    }
    if ((m = line.match(/^【镜头】(.*)$/))) {
      const f = m[1].split(SEP);
      const secIdx = f.findIndex(x => /^\d+(\.\d+)?\s*(秒|s)$/i.test(x));
      const seconds = secIdx >= 0 ? parseFloat(f.splice(secIdx, 1)[0]) : undefined;
      const [scene, size, camera, ...rest] = f;
      ensureEp().shots.push(shot = { scene, size, camera, visual: rest.join('，'), lines: [], characters: [], seconds });
      continue;
    }
    if (!shot) { ensureEp().shots.push(shot = { visual: '', lines: [], characters: [] }); }
    if ((m = line.match(/^画面\s*[:：]\s*(.+)$/))) { shot.visual = [shot.visual, m[1]].filter(Boolean).join('，'); continue; }
    if ((m = line.match(/^(?:英文|prompt)\s*[:：]\s*(.+)$/i))) { shot.prompt_en = m[1]; continue; }
    if ((m = line.match(/^出场\s*[:：]\s*(.+)$/))) { shot.characters.push(...asList(m[1])); continue; }
    if ((m = line.match(/^([^：:]{1,12})\s*[:：]\s*(.+)$/))) {
      shot.lines.push({ speaker: m[1].trim(), text: m[2] });
      continue;
    }
    shot.visual = [shot.visual, line].filter(Boolean).join('，');
  }
  // 画面描述里提到的角色名也算出场
  const names = raw.characters.map(c => String(c.name || '').trim()).filter(Boolean);
  for (const e of raw.episodes) for (const s of e.shots) for (const n of names) if (s.visual?.includes(n)) s.characters.push(n);
  return normalizeDrama(raw);
}

/** 结构 → 剧本文本（界面里编辑用；和 parseScreenplay 互为逆操作） */
export function toScreenplay(d) {
  const out = [`# ${d.title}`, `风格：${d.style}`];
  if (d.logline) out.push(`简介：${d.logline}`);
  out.push('');
  for (const c of d.characters) out.push(`【角色】${[c.name, c.gender, c.age, c.look, c.look_en].join('｜').replace(/｜+$/, '')}`);
  for (const s of d.scenes) out.push(`【场景】${[s.name, s.look, s.look_en].join('｜').replace(/｜+$/, '')}`);
  for (const e of d.episodes) {
    out.push('', `## ${e.title}`);
    for (const s of e.shots) {
      out.push(`【镜头】${[s.scene, s.size, s.camera, s.visual, `${s.seconds}秒`].join('｜')}`);
      const mentioned = s.characters.filter(n => !s.visual.includes(n) && !s.lines.some(l => l.speaker === n));
      if (mentioned.length) out.push(`出场：${mentioned.join('、')}`);
      if (s.prompt_en) out.push(`英文：${s.prompt_en}`);
      for (const l of s.lines) out.push(`${l.speaker}：${l.text}`);
    }
  }
  return out.join('\n') + '\n';
}

export const SCREENPLAY_TEMPLATE = `# 雨夜来客
风格：anime
简介：独居女孩在雨夜遇到一个自称来自未来的陌生人。

【角色】林晚｜女｜20岁｜黑色长直发，白色连衣裙，左眼角有一颗泪痣｜young woman, long straight black hair, white dress, small mole under left eye
【角色】陆川｜男｜25岁｜黑色短发，黑色长风衣，右手戴银色手表｜young man, short black hair, long black trench coat, silver watch on right wrist
【场景】雨夜街头｜霓虹灯下湿漉漉的街道，夜晚，下着大雨｜rainy city street at night, neon lights reflecting on wet ground
【场景】林晚的公寓｜狭小温馨的公寓客厅，暖黄色台灯｜small cozy apartment living room, warm desk lamp

## 第1集 相遇
【镜头】雨夜街头｜远景｜缓慢推进｜林晚撑着透明雨伞独自走在街上｜4秒
旁白：那天晚上，雨下得很大。
【镜头】雨夜街头｜近景｜固定｜林晚停下脚步，回头看
林晚：（警觉）谁在那里？
【镜头】雨夜街头｜中景｜固定｜陆川从阴影里走出来，浑身湿透
陆川：别怕，我是来救你的。
【镜头】林晚的公寓｜特写｜固定｜陆川的银色手表停在十一点五十九分
旁白：她还不知道，这块表再也不会走了。
`;

export function dramaPrompt(story, { episodes = 1, shots = 8, style = 'anime' } = {}) {
  return `你是专业的短剧编剧兼分镜师。把下面的故事改编成 ${episodes} 集竖屏短剧，每集约 ${shots} 个镜头。

【故事】
${story}

【要求】
- 第一个镜头就要有冲突或悬念，不要铺垫；每集结尾留钩子
- 角色不超过 6 个。每个角色写清能画出来的外貌锚点：脸型、发型和发色、眼睛、服装（写颜色）、明显标记；同时给一句英文外貌（look_en），之后每个镜头都靠它保持长相一致
- 场景写清环境、时间、光线，并给英文（look_en）
- 每个镜头只表达一个动作或一句关键台词；一个镜头最多 2 句台词，每句不超过 30 字；时长 3~${MAX_SEC} 秒
- 景别只能是：${SHOT_SIZES.join('、')}；运镜如：固定、缓慢推进、拉远、横移、跟拍、仰拍、俯拍
- characters 只写这个镜头画面里出现的角色名（必须来自角色表）；没有人物的空镜写空数组
- visual 用中文写画面（动作、表情、构图）；prompt_en 用英文写同样的画面，给出图模型用，不要写角色外貌（会自动拼上）
- 说话人必须是角色表里的名字，或者「旁白」
- 不要血腥、色情和真实人物

只输出 JSON，不要任何解释：
{"title":"剧名","logline":"一句话简介","style":"${style}",
 "characters":[{"name":"","gender":"男或女","age":"","look":"中文外貌锚点","look_en":"english appearance"}],
 "scenes":[{"name":"","look":"中文环境描述","look_en":"english"}],
 "episodes":[{"title":"第1集 标题","shots":[{"scene":"场景名","characters":["角色名"],"size":"近景","camera":"固定","visual":"中文画面","prompt_en":"english action and composition","lines":[{"speaker":"角色名或旁白","text":"台词"}],"seconds":5}]}]}`;
}

/** 故事 → 剧本（调大模型）。返回 { drama, warnings, usage } */
export async function writeDrama(story, opts, llmCfg, { signal } = {}) {
  if (!String(story || '').trim()) throw Object.assign(new Error('需要故事内容'), { fatal: true });
  const { text, usage, backend } = await chat(dramaPrompt(String(story).trim(), opts), llmCfg, { signal });
  const r = normalizeDrama(extractJson(text));
  if (opts?.style) r.drama.style = opts.style;
  return { ...r, usage, backend };
}
