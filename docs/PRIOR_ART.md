# GitHub 相近项目调研

> 调研时间：2026-12-29（北京时间）。以下为 GitHub 仓库元数据与公开 README/源码声明的快照；星数和推送时间会变化。除 DSH 自带技能文档和本仓库外，**没有安装或实跑这里列出的第三方项目**，所以其功能均属于“文档声明、未独立验证”，不能当作本插件已集成或已验证的依赖。

## 结论

没有找到一个现成项目同时满足：

1. DSH 原生；
2. 每个聊天会话独立一份 Markdown；
3. 每次完整输入输出交付后自动生成，并在同一会话后续修改时增量更新同一文件；
4. 面向人阅读/导入知识库的结构化“所用知识、已完成、决策、未验证事项”；
5. 可直接进入 ima 知识库。

最接近的能力分散在几个方向：逐轮落盘、自动 LLM 摘要、单会话知识笔记、ima 写入。因此本仓库选择自研，并把这些项目作为产品设计与风险检查的参照。

## DSH 原生相邻项目

| 项目 | 元数据快照 | 它已经做到什么（据 README/源码声明） | 与本需求的差距 |
|---|---|---|---|
| [HluckyRing/dsh-memory](https://github.com/HluckyRing/dsh-memory) | 1★，MIT，pushed 2026-12-24 | 监听 `turn/end`，按轮把用户要点、助手结论、工具、错误、待办写入 `.dsh-memory/sessions/<日期>_<shortid>.md`，另有跨会话记忆、索引、会话结束 recap；纯 Markdown、零额外模型请求。 | 面向续接记忆的确定性日志，不是独立项目知识文章；同一会话跨日可有多份；不面向 ima。 |
| [haitang1/dsh-memory](https://github.com/haitang1/dsh-memory) | 4★，MIT，pushed 2026-12-28 | 每个完成的 root turn 自动用默认模型蒸馏进 `rollout_summaries/<sid>.md`，再定期合并成共享 `memory_summary.md`；有作用域、版本、工具与派生记忆。 | 产物供模型自动注入，偏长期记忆事实；默认有 300 秒 debounce；共享记忆而非每会话一份交付型知识文档。 |
| [huaquan11451411not/dsh-conversation-mirror](https://github.com/huaquan11451411not/dsh-conversation-mirror) | 0★，MIT，pushed 2026-11-27 | DSH Host 插件监听 `turn/end`，把该会话完整事件流整篇重写成 `sessions/<session-id>.md`，同会话串行写入。 | 保存的是完整会话日志/工具结果，不做知识提炼、完成项与未验证项维护。 |
| [wanwen371/dsh-token-summary](https://github.com/wanwen371/dsh-token-summary) | 1★，MIT，pushed 2026-11-04 | 自动生成中文 Markdown 交接文档，含目标、状态、已完成、决策、路径/命令、问题、下一步、风险，并在前版基础上累积。 | 由 token 阈值（不同位置的说明为 50 万/200 万/1000 万）触发，不是每轮交付；每版另写文件而非更新同一份；不是知识库交付。 |
| [zongxinpeng/dsh-kb-distill](https://github.com/zongxinpeng/dsh-kb-distill) | 0★，MIT，pushed 2026-12-25 | 把回答整理成单一知识 Markdown，带 frontmatter、切分卡片、增量追加和本地知识库/向量。 | 核心是手动划线或粘贴触发，批量历史还要勾选并开始；不是每轮自动，也不是每会话独立文档，目标为本地 KnowledgeHub/Chroma。 |
| [omdsh-dev/dsh-mnemon](https://github.com/omdsh-dev/dsh-mnemon) | 1,378★，MIT，pushed 2026-12-29 | 每条回复下有 turn memory bar，展示本轮读过/写过的文档与记忆；Project Documents 为 Markdown，支持搜索、版本、归档。 | 保存重要事实是一键操作，auto-capture 默认关闭；是共享、可编辑的记忆套件，不是每会话自动交付。 |
| [bonerush/dsh-obsidian-mem](https://github.com/bonerush/dsh-obsidian-mem) | 18★，pushed 2026-12-28 | turn end/工具调用后 AI 蒸馏到 Obsidian Markdown 项目决策、约定、坑点、文档等，带事务/历史。 | 共享多笔记项目记忆而非每会话一份交付稿；本轮未核验 SPDX 许可证。 |
| [FuRongJun-1999/dsh-memory（灵枢）](https://github.com/FuRongJun-1999/dsh-memory) | 823★，pushed 2026-12-29 | DSH 可接入的本地长期记忆平台，Markdown 认知图、自动归档/召回、MCP 和多端。 | 功能广但目标是共享长期记忆与检索，不是每会话知识文档交付。 |

## 跨宿主产品形态参考

| 项目 | 元数据快照 | 可借鉴的地方与差距 |
|---|---|---|
| [petehottelet/dekyon](https://github.com/petehottelet/dekyon) | 1★，MIT，pushed 2026-08-18 | 每会话一份稳定笔记，章节含 What happened / Decisions / Changes / Lessons / Open threads；Claude SessionEnd 最终总结，Codex 中途结构性 upsert、最终 AI 摘要替换。差距：非 DSH；Claude 非每轮交稿；无 ima；项目较新且数月未推送。 |
| [GauravRatnawat/journal-recorder-agent](https://github.com/GauravRatnawat/journal-recorder-agent) | 0★，MIT，pushed 2026-12-05 | 跨 Claude/Codex/Cursor 的项目化 Markdown 日志与索引、可选 Git push、脱敏。差距：自动摘要依赖 Claude CLI；README 自承主要靠假 payload 测试；新条目 exclusive create，未证明同会话幂等更新；非 DSH/ima。 |
| [geza-szabo/claude-session-logger](https://github.com/geza-szabo/claude-session-logger) | 0★，Unlicense，pushed 2026-05-27 | Claude hooks 在 prompt + Stop 后自动追加每会话 MD，最简“逐轮单文件”类比。差距：每轮最多约 10 行浅层操作摘要，不提炼项目知识，仅 Claude。 |
| [thedotmack/claude-mem](https://github.com/thedotmack/claude-mem) | 124,483★，Apache-2.0，pushed 2026-12-29 | README 声称 DSH 原生接入（worker 监听 DSH transcripts），自动 observations、会话结束 summary、下次注入索引。差距：SQLite/FTS5 + worker/viewer 为主，按 observation 组织记忆，不是默认每会话一份 Markdown 项目知识稿。 |
| [coleam00/claude-memory-compiler](https://github.com/coleam00/claude-memory-compiler) | 1,341★，pushed 2026-04-06（未识别 SPDX） | Claude hooks 采集后由 LLM 编译成互链知识文章，按日/概念组织。差距：非每会话一份；非 DSH/ima。 |

## ima 写入通道参考

| 项目 | 元数据快照 | 说明与未验证点 |
|---|---|---|
| [Lubin-Github/dsh-tencent-ima](https://github.com/Lubin-Github/dsh-tencent-ima) | 0★，MIT，pushed 2026-12-18 | README 声称 DSH 原生腾讯 ima 工具与富预览，可上传工作区 Markdown（≤10 MiB）或导入 URL；需要 ima 开放平台凭据。README 同时称无删除/修改已有内容能力，因此不能保证原位更新入库同一条目。未实跑。 |
| [wangjianghu/ima-note-mcp](https://github.com/wangjianghu/ima-note-mcp) | 9★，pushed 2026-05-30（未识别 SPDX） | 非 DSH 专用 MCP，使用 ima 开放平台凭据，README 声称可将 Markdown 正文经笔记/临时文件/COS 关联到知识库。没有证据表明追加笔记等于更新已导入知识库的同一条目。未实跑。 |
| [onclaw-dev/dsh-ima-copilot](https://github.com/onclaw-dev/dsh-ima-copilot) | 10★，MIT，pushed 2026-11-10 | DSH 原生只读多库问答与引用；依赖浏览器 Web API Cookie，不是稳定公开上传接口。 |
| [hifengzy/ima-sync](https://github.com/hifengzy/ima-sync) | 4★，MIT，pushed 2026-08-30 | Obsidian 插件，方向是 ima → 本地 Markdown 回读同步，不是本需求的写入器。 |

**ima 风险判断（合理推测，尚未验证）**：ima 能导入 Markdown 文件/内容，但公开封装未证明支持“更新知识库中已导入的同一条目”。因此本插件把职责收敛为：本地稳定文件持续更新，再由用户/其他工具导入。不要把它宣传为已经实现远端原位同步。

## 本仓库的选择

- 围绕 `turn/end` 驱动与按会话串行队列设计，让每个正常完成轮次触发更新，并保持同会话单文件；
- 用模型提炼语义知识，但把结构、字段上限、转义、变更记录、路径证据过滤和原子写入做成确定性代码；
- 提炼失败保留可恢复草稿，并在后续轮次自动补全，而不是让一阵网络错误永久毁掉文档；
- 不引入第三方运行依赖、数据库或 MCP；默认仅通过 DSH 已配置的模型路由工作；
- 为 ima 留出干净输出目录与独立内部数据目录，并把远端同步明确列为未实现边界。

本调研仅用于比较公开项目，没有复制它们的代码。若后续决定接入 ima 自动上传，建议优先审查 `dsh-tencent-ima` 的凭据需求、接口稳定性以及“覆盖还是新增条目”的实际行为。
