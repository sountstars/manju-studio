// FCPXML 1.9：Final Cut Pro、达芬奇 Resolve 都能导入。每个镜头一个片段（无字幕），字幕另附 SRT 一起导入
import { pathToFileURL } from 'node:url';
import { FPS } from '../compose.js';
import { escapeHtml as x } from '../util.js';

const t = sec => `${Math.round(sec * FPS)}/${FPS}s`;

/** clips: [{ file, name, duration }] 按顺序首尾相接 */
export function fcpxml({ title, clips, width, height }) {
  const assets = clips.map((c, i) => `    <asset id="a${i + 1}" name="${x(c.name)}" start="0s" duration="${t(c.duration)}" hasVideo="1" hasAudio="1" format="r1" audioSources="1" audioChannels="2" audioRate="44100">
      <media-rep kind="original-media" src="${x(pathToFileURL(c.file).href)}"/>
    </asset>`).join('\n');
  let offset = 0;
  const spine = clips.map((c, i) => {
    const s = `        <asset-clip ref="a${i + 1}" name="${x(c.name)}" offset="${t(offset)}" duration="${t(c.duration)}" start="0s" format="r1" tcFormat="NDF"/>`;
    offset += Math.round(c.duration * FPS) / FPS;
    return s;
  }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.9">
  <resources>
    <format id="r1" frameDuration="1/${FPS}s" width="${width}" height="${height}"/>
${assets}
  </resources>
  <library>
    <event name="${x(title)}">
      <project name="${x(title)}">
        <sequence format="r1" duration="${t(offset)}" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">
          <spine>
${spine}
          </spine>
        </sequence>
      </project>
    </event>
  </library>
</fcpxml>
`;
}
