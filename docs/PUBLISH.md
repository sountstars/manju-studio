# 发布与推广清单（给作者自己看的）

1. 推到 GitHub：
   ```bash
   git init -b main && git add . && git commit -m "feat: 漫剧工坊 0.1.0"
   gh repo create manju-studio --public --source=. --push --description "漫剧工坊：开源 AI 短剧 / 动态漫画生成器。剧本→角色设定→分镜→配音→成片，角色一致、逐镜头重画、断点续跑、剪映/FCPXML 导出。零依赖，不填 Key 也能出片"
   gh repo edit --add-topic ai-drama,short-drama,motion-comic,ai-comic,storyboard,text-to-video,seedance,kling,tts,ffmpeg,mcp-server,claude-code
   ```
2. 发布 npm（本机默认是公司私服，必须指定官方源）：
   ```bash
   npm view manju-studio --registry https://registry.npmjs.org/   # 返回 404 才说明名字可用
   npm login --registry https://registry.npmjs.org/
   npm publish --dry-run && npm publish
   ```
3. 推广：
   - 标题可以用「不写一行代码、不花一分钱，三句话做一部 AI 漫剧」
   - 小红书、抖音直接发成片，评论区放仓库链接；掘金、知乎、V2EX 发图文（附项目优点和成片截图）
   - 提交到 awesome 列表：awesome-manyu、awesome-mcp-servers；MCP 目录：mcpservers.org、glama.ai、smithery.ai
