<div align="center">

<img src=".claude-plugin/icon.png" width="88" alt="">

# 漫剧工坊 · manju-studio

**开源 AI 短剧 / 动态漫画生成器：故事 → 剧本 → 角色设定 → 分镜 → 配音 → 成片**

零依赖（只要 Node 22 + ffmpeg）· 不填任何 Key 也能出片 · 角色一致性 · 逐镜头重画 · 断点续跑 · 费用预估 · 剪映 / FCPXML 导出 · MIT

[![CI](https://github.com/sountstars/manju-studio/actions/workflows/ci.yml/badge.svg)](https://github.com/sountstars/manju-studio/actions)
![dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[项目优点](#项目优点) · [快速开始](#快速开始) · [三种用法](#三种用法) · [剧本格式](#剧本格式) · [角色一致性](#角色一致性是怎么做的) · [请作者喝杯咖啡](#请作者喝杯咖啡)

<img src="docs/demo.gif" width="270" alt="演示：404的订单">

<sub>上面这部 32 秒的《404 的订单》：Claude 把三句话的故事拆成 6 个镜头，免费的 Pollinations 出图，macOS 自带语音配音。没有用任何付费服务。</sub>

</div>

![分镜页](docs/screenshot-board.png)

## 项目优点

- 🆓 **不花钱也能出片**：剧本可以自己写或交给本机 Claude，配上免费出图和系统配音，全程不需要任何 API Key
- 🎭 **角色前后一致**：每个角色先出三视图设定图，再加外貌锚点、出场白名单、固定种子；支持参考图的模型会直接把设定图传进去
- ✂️ **改哪里只重做哪里**：改了一个镜头只重画这一个；中途失败或手动停止，再运行从断点接着做，不重复花钱
- 🖼 **逐镜头精修**：每个镜头可以单独重画、改提示词，历史版本都保留，随时切回
- 🗣 **一角一声**：按性别、年龄自动给每个角色分配不同音色，也能手动指定
- 💰 **花多少钱心里有数**：生成前估算费用，生成后按实际调用记账，单价可以自己改
- 🧯 **报错看得懂**：每条错误写明哪一步、哪个镜头、哪个服务、什么原因；Key 填错不会反复重试白白扣费
- 🔌 **模型随便换**：大模型兼容所有 OpenAI 格式接口（DeepSeek、通义、豆包、Kimi、Ollama、中转站）；出图支持 Pollinations、Seedream、OpenAI；视频支持 Seedance、通义万相、可灵
- 🎬 **成片拿去就能用**：mp4（烧录字幕、自带「AI 生成」标识）、无字幕版、SRT、封面，还能导出 FCPXML（Final Cut / 达芬奇）和剪映草稿继续精剪
- 📦 **零依赖、装起来简单**：只要 Node 22 和 ffmpeg，Windows / macOS / Linux 都能跑，不用 Docker、数据库
- 🤖 **人和 AI 都能用**：网页后台、命令行、MCP 工具 + Claude 技能三种用法
- 📜 **MIT 许可证**：个人、商用都可以

## 快速开始

```bash
# 需要 Node 22+ 和 ffmpeg（macOS: brew install ffmpeg；Windows: winget install ffmpeg）
# 没有任何依赖，克隆下来直接运行，不用 npm install
git clone https://github.com/sountstars/manju-studio && cd manju-studio && node src/cli.js
```

浏览器打开 `http://127.0.0.1:7788` 后：

1. **新建** → 「粘贴剧本」→ 点「填入示例」→ 创建
2. 点 **▶ 一键成片**，大约 1 分钟后到「成片」页播放、下载

有大模型的话，选「从故事生成」，写一段故事或梗概就行。

## 三种用法

### 1. 网页后台（给人用）

| 页面 | 能做什么 |
|---|---|
| 分镜 | 每个镜头的画面、景别、运镜、台词；单独**重画**、改**提示词**、在历史版本间切换 |
| 剧本 | 直接改文字，保存后只有改动过的镜头会重新生成 |
| 角色与配音 | 角色设定图（三视图），挑满意的版本锁定；给每个角色选音色 |
| 成片 | 在线播放；下载 mp4、无字幕版、SRT、FCPXML、封面；剪映草稿 |
| 日志与费用 | 每一步的日志、每一笔实际花费 |

![角色页](docs/screenshot-chars.png)

### 2. 对 AI 说一句话（Claude Code / Cursor）

```bash
claude plugin marketplace add sountstars/manju-studio
claude plugin install manju-studio
```

然后直接说：

> 帮我做一部 1 集的竖屏漫剧：外卖员在暴雨夜给 404 室送餐，开门的是穿红裙的小女孩……

内置技能会教 AI 写出带外貌锚点的分镜剧本，再调用 MCP 工具 `make_drama` 生成，之后可以说「第 3 个镜头重画，要更暗一点」。

其他支持 MCP 的客户端：

```json
{ "mcpServers": { "manju-studio": { "command": "node", "args": ["/你克隆的路径/manju-studio/src/cli.js", "mcp"] } } }
```

### 3. 命令行

以下 `manju` 等于 `node src/cli.js`（在项目目录里执行 `npm link` 之后可以直接用 `manju`）：

```bash
manju new --screenplay 剧本.txt --style guoman      # 按格式写好的剧本 → 成片
manju new --story 故事.txt --episodes 3 --shots 8   # 故事 → 大模型拆剧本 → 成片
manju new --story 故事.txt --until storyboard       # 只出到分镜，先看效果
manju run <项目编号>                                 # 继续 / 重新生成（断点续跑）
manju list | manju template | manju doctor
```

## 剧本格式

不用大模型也能出片，按这个格式写（完整说明见 [剧本格式](docs/剧本格式.md)）：

```
# 雨夜来客
风格：anime

【角色】林晚｜女｜20岁｜黑色长直发，白色连衣裙，左眼角有一颗泪痣｜young woman, long straight black hair, white dress
【场景】雨夜街头｜霓虹灯下湿漉漉的街道，夜晚，下着大雨

## 第1集 相遇
【镜头】雨夜街头｜远景｜缓慢推进｜林晚撑着透明雨伞独自走在街上｜4秒
旁白：那天晚上，雨下得很大。
【镜头】雨夜街头｜近景｜固定｜林晚停下脚步，回头看
林晚：（警觉）谁在那里？
```

## 可选的服务

全部在网页「设置」里填，Key 只存在本机 `~/ManjuStudio/config.json`。

| 环节 | 免费 / 离线 | 付费（效果更好） |
|---|---|---|
| 写剧本 | 自己写剧本；或本机 Claude Code | 任何 OpenAI 兼容接口：DeepSeek、通义千问、豆包、Kimi、OpenAI、Ollama 本地模型、中转站 |
| 出图 | **Pollinations**（免费免注册，匿名约 45 秒一张，会自动排队；免费注册拿 token 更快）；离线占位图（先看节奏） | **火山方舟 Seedream**（支持参考图，一致性最好）、OpenAI 兼容 images 接口 |
| 动起来 | **动态漫**：静帧 + 按运镜推拉摇移 | 图生视频：**Seedance**（火山方舟）、**通义万相**（阿里百炼）、**可灵**；分镜图作首帧，生成 5 / 10 秒视频 |
| 配音 | macOS 自带语音；edge-tts（`pip install edge-tts`） | OpenAI 兼容的语音接口 |

每个角色自动分配不同的音色（按性别、年龄），也可以手动指定。

## 角色一致性是怎么做的

1. **设定图**：每个角色先出一张三视图（正面 / 侧面 / 背面，白底），满意的版本可以锁定
2. **外貌锚点**：发型发色、服装颜色、明显标记写进角色表，每个镜头的提示词都原样带上
3. **出场白名单**：提示词写明「画面里只有 N 个人：……，没有其他人」
4. **提示词顺序**：画风 → 景别和动作 → 角色外貌 → 场景光线 → 再强调一次画风（实测画风放最后时，Flux 会把「动漫」画成写实照片；外貌放最前又会把场景挤掉）
5. **固定种子**：同一个角色、同一个镜头每次用同样的种子；重画时才换
6. **参考图**：Seedream 这类支持参考图的模型，会把出场角色的设定图一起传进去；图生视频用分镜图作首帧

如实说明：免费的 Pollinations（Flux）没有参考图通道，单人镜头一致性不错，**双人同框时偶尔会少画一个人**。对一致性要求高，请用 Seedream。

## 输出

```
~/ManjuStudio/projects/<编号>/
├── assets/          角色设定图（每次重画保留旧版本）
├── shots/           分镜图（同上）
├── videos/          图生视频片段
├── voice/           每个镜头的配音
├── segments/        每个镜头的干净片段（无字幕，导出用）
└── out/e1/
    ├── 剧名-第1集.mp4          成片（烧录字幕，右上角带「AI 生成」标识）
    ├── 剧名-第1集-无字幕.mp4
    ├── 剧名-第1集.srt
    ├── 剧名-第1集.fcpxml       Final Cut Pro / 达芬奇 Resolve 导入
    ├── 剪映草稿/剧名-第1集/     复制到剪映草稿目录（实验性）
    └── cover.jpg
```

剪映草稿目录：macOS 是 `~/Movies/JianyingPro/User Data/Projects/com.lveditor.draft/`，Windows 在剪映「设置 → 草稿位置」里可以看到。剪映草稿格式没有公开文档，结构参考 pyJianYingDraft，**还没有在剪映里实测过**；打不开的话，请用 mp4 + SRT 或 FCPXML。

## 开发

```bash
npm test        # 单元测试 38 项（外部服务全部用本地模拟服务器）
npm run e2e     # 端到端 10 项：真实 ffmpeg / 配音 / Chrome，覆盖增量重做、版本、失败、停止续跑、多集、网页接口、MCP
npm run ui      # 界面测试 12 项：无头 Chrome 真实点击（不弹窗口）
```

代码结构：

| 文件 | 作用 |
|---|---|
| `src/script.js` | 剧本：大模型拆剧本、手写剧本解析、校验（时长、白名单、说话人） |
| `src/prompts.js` | 一致性提示词、画风、种子 |
| `src/providers/` | 出图（Pollinations / OpenAI / 方舟）、图生视频（Seedance / 万相 / 可灵） |
| `src/studio.js` | 项目存储和流水线：签名增量、断点续跑、版本、费用、错误 |
| `src/compose.js` | ffmpeg：动态漫运镜、配音拼接、字幕烧录 |
| `src/export/` | FCPXML、剪映草稿 |
| `src/web/` | 网页后台（单文件，无构建） |
| `src/mcp.js` | MCP 服务 |

## 合规提示

- 生成内容请遵守平台规则和法律法规。按《人工智能生成合成内容标识办法》，成片默认在右上角加「AI 生成」标识（「项目设置」里可以关）；无字幕版留给剪辑软件，不加标识，自己剪完发布时请记得标注
- Pollinations 免费出图带有小水印，本项目不会去除
- 不要用真实人物的照片、姓名做角色

## 请作者喝杯咖啡

漫剧工坊免费、开源，以后也一直是。

如果它帮你省下了几天剪辑时间，或者做出了一条爆款，愿意的话可以用支付宝扫码请作者喝杯咖啡 ☕，多少都是心意。不方便也完全没关系：点个 ⭐ Star、提个 Issue、或者分享给做短剧的朋友，一样很开心。

<img src="docs/donate/alipay.png" width="260" alt="支付宝收款码" />

## 许可证

MIT
