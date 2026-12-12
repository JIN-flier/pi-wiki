# wiki-kg 的 Obsidian 项目配置

适用于使用 wiki-kg 目录结构的知识库。两个插件均声明最低 Obsidian 版本为 1.7.2，已包含运行文件，无需构建。

## 安装

1. 关闭目标库。新库请先在库根目录创建可写的 `inbox/`。如果需要从零建立 `wiki/`、`sources/` 和 `maps/`，可在启用只读保护前创建，也可由外部工具生成。
2. 将压缩包直接解压到库根目录。确认 `.obsidian/` 和 `inbox/` 同级。Ubuntu 文件管理器按 Ctrl+H 显示隐藏目录。
3. 在 Obsidian 中把库根目录作为仓库打开。确认信任插件后，在「设置 → 第三方插件」中允许第三方插件运行，检查「Wiki 星图」「Wiki 只读保护」都已启用。
4. 用 Ctrl+Alt+G（macOS 用 Cmd+Option+G）或在命令面板搜索「打开知识星图」。在已有的受保护笔记上检查只读提示，再在 `inbox/` 中试建一篇笔记。

**已有配置的库**请先备份原 `.obsidian/` 到库外。要保留现有设置，可把包解压到临时位置，仅复制 `plugins/` 下的两个插件目录到目标库的 `.obsidian/plugins/`，在设置中手动启用。若已安装同名插件，请保留目标库自己的 `data.json`。其他配置按需合并，尤其是插件清单和快捷键。

## 默认行为

| 项目 | 规则 |
| --- | --- |
| 记录与附件 | 新笔记和新附件默认放进 `inbox/`。使用实时预览和最短路径的双链。 |
| 只读保护 | 递归保护 `maps/`、`sources/`、`wiki/`，另保护根目录的 `index.md`。可修改 `plugins/wiki-readonly/data.json`。这是 Obsidian 内的防误改措施，外部程序仍可写入。 |
| Wiki 星图 | 从 `wiki/`、`sources/` 读取带有唯一 `id` 和有效 `type` 的 Markdown 笔记。支持 topic、concept、method、question、source。文献目录仅接受 source，点击「文献」显示。 |
| 原生关系图谱 | 只显示 `wiki/`，按 concepts、methods、questions、topics 四个子目录着色。隐藏附件、未解析链接和孤立节点。 |
| 其他 | 显示左侧功能区，保留搜索、反向链接、大纲、文件恢复等核心插件，默认关闭同步。 |

压缩包不含笔记、附件、数据库、工作区和原库的节点短名。空库的图谱会是空的。若要迁移同一知识库的自定义短名，可另行合并原库 `plugins/wiki-atlas/data.json` 中的 `labels`。插件细节见各自目录的 README.md。
