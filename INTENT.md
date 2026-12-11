# LLM-Wiki 设计文档

**版本：** V1.1（架构修订）  
**目标：** 构建一个轻量级、基于 Markdown 的个人知识库，支持文档入库、知识结构化、质量检查和混合检索。

## 1. 设计目标与原则

LLM-Wiki 由两个核心命令、一个检查工具和一个 Markdown Vault 组成。

| 组件                | 职责                                                     |
| ------------------- | -------------------------------------------------------- |
| `wiki-ingest`       | 文档摄取入口，协调准备、知识加工、校验和提交             |
| `wiki-query`        | 混合检索入口，协调检索器、结果融合和 LLM 回答             |
| `wiki-lint`         | 确定性检查，验证知识库及暂存变更的数据完整性和一致性     |
| `wiki-ingest Skill` | 指导 LLM 完成文档理解、Summary 生成和 Knowledge 提取      |
| `Core`              | 提供知识库操作、暂存提交、索引管理和检索编排等核心能力     |

核心设计原则：

1. **Markdown First**：Markdown 文件是唯一事实来源，Manifest 和 SQLite 均为可重建的辅助数据。
2. **LLM 负责语义，Core 负责生命周期**：LLM 负责理解、提取和提出知识变更；Core 负责 ID、文件读写、暂存、提交、Manifest 和索引管理。
3. **Schema-guided，而非 Schema-constrained**：向 LLM 提供知识 Schema，但不要求 LLM 直接输出 JSON Schema 或严格 JSON。
4. **Source Traceability**：每条知识都能追溯到原始资料。
5. **Incremental Ingestion**：一次 Ingest 只处理一份文档，避免批量处理带来的上下文和一致性问题。
6. **Recoverable Commit**：入库变更先进入 Staging，通过 Lint 后再提交；提交过程支持中断恢复。
7. **Pluggable Retrieval**：检索器和融合策略通过统一接口接入，Query 主流程不依赖具体检索实现。

## 2. 系统架构

### 2.1 整体架构

系统保留三层结构，但在 Processing Layer 内明确应用服务、LLM 工作流和基础设施适配器的职责：

- **Interaction Layer**：提供 `wiki-ingest` 和 `wiki-query` 两个命令，负责参数解析和用户交互。
- **Application / Processing Layer**：由 Core Application Services、Skill、Tool 和可插拔检索组件组成，负责协调具体用例。
- **Storage Layer**：负责存储原始资料、结构化知识、暂存变更、事务日志和可重建的检索索引。

插件启动时，由项目根目录的 `index.ts` 作为运行时入口，调用 `core/bootstrap/create-services.ts` 装配 Core 依赖，再注册 Commands 和 Tools。Pi Agent Runtime 只存在于入口适配层，不进入 Core。

```mermaid
flowchart TB
    User[User]

    subgraph Interaction["Interaction Layer"]
        IngestCmd["wiki-ingest"]
        QueryCmd["wiki-query"]
    end

    subgraph Processing["Application / Processing Layer"]
        IngestService["Ingest Service"]
        Skill["wiki-ingest Skill"]
        Lint["wiki-lint Tool"]
        QueryService["Query Service"]
        BM25["BM25 Retriever (qmd)"]
        Wiki["Wiki Retriever"]
        Fusion["Fusion Strategy (RRF)"]
        Context["Context Builder"]
    end

    subgraph Storage["Storage Layer"]
        Inbox["Inbox"]
        Staging["Staging Workspace"]
        Sources["Sources"]
        Knowledge["Wiki Knowledge"]
        Maps["Maps / MOC"]
        Manifest["Manifest"]
        DB["SQLite Index"]
        Journal["Transaction Journal"]
    end

    User --> IngestCmd
    User --> QueryCmd

    IngestCmd --> IngestService
    IngestService --> Inbox
    IngestService --> Staging
    IngestService --> Skill
    Skill --> Staging
    Skill --> Lint
    Lint --> Staging
    IngestService -->|validated changes| Sources
    IngestService -->|validated changes| Knowledge
    IngestService -->|validated changes| Maps
    IngestService --> Manifest
    IngestService --> Journal
    IngestService --> DB

    QueryCmd --> QueryService
    QueryService --> BM25
    QueryService --> Wiki
    BM25 --> DB
    Wiki --> Knowledge
    Wiki --> Sources
    BM25 --> Fusion
    Wiki --> Fusion
    Fusion --> Context
    Context --> User
```

### 2.2 组件职责

**wiki-ingest 命令**

- 接收文档路径或从 Inbox 中选择待处理文档。
- 调用 Core 的 `IngestService` 准备本次 Ingest 工作区。
- 加载 `wiki-ingest Skill`，将文档和暂存工作区交给 Skill。
- 在 Skill 完成语义加工并通过 Lint 后，由 `IngestService` 负责提交。
- 一次调用只处理一份文档。

**IngestService（Core Application）**

负责 Ingest 的确定性生命周期管理：

1. 读取输入文档并计算 SHA256，执行重复检查。
2. 创建 Staging Workspace，并记录本次 Ingest 的状态和变更清单。
3. 为 Source 和新 Knowledge 提供稳定 ID 与目标路径。
4. 向 Skill 提供已有 Knowledge 的检索/读取入口及暂存工作区。
5. 调用 Lint 检查暂存变更。
6. 在检查通过后执行可恢复提交，更新 Manifest。
7. 提交后更新检索索引；失败时标记索引待同步。
8. 提供中断恢复和失败清理能力。

**wiki-ingest Skill**

只负责指导 LLM 完成语义相关工作：

1. 阅读和理解原始文档。
2. 生成文档 Summary。
3. 提取结构化 Knowledge。
4. 判断 Knowledge 类型。
5. 检索并比较已有 Knowledge，提出新建、合并或更新方案。
6. 按照 Schema 生成 Source、Knowledge、MOC 和 Index 的候选 Markdown 内容。
7. 根据 Lint 报告修正暂存区中的候选文件。

Skill 只能修改本次 Staging Workspace 中的候选文件，不直接修改正式 Vault、Manifest 或 SQLite。ID 分配、正式路径解析、提交和索引更新由 Core 负责。

Skill 提供以下参考资源：

- `index.md`：Vault 首页及导航模板。
- `source-frontmatter.md`：Source 的 YAML Frontmatter 规范。
- `knowledge-schema.md`：Knowledge 的 Schema 和字段说明。

**wiki-lint Tool**

- 作为独立 Tool 暴露给 Skill / LLM。
- 不调用 LLM。
- 只执行确定性程序检查。
- 支持检查暂存变更，以及检查整个正式 Vault。
- 返回结构化的错误和警告信息。
- 不自动修改文件，不提交变更，也不更新 Manifest。

**wiki-query 命令与 QueryService**

- `wiki-query` 负责接收问题和参数。
- `QueryService` 根据配置选择启用的 Retriever，执行检索、融合和上下文构建。
- Retriever 负责召回结果，Fusion Strategy 负责合并排序，Context Builder 负责读取实体内容并构建 LLM Context。
- Query 主流程不直接依赖 QMD 或某一种具体检索算法。

### 2.3 Core 的依赖边界

采用轻量级 Modular Monolith，不拆分微服务。模块依赖遵循以下方向：

- Commands、Tools 和 Skills 适配层调用 Core Application Services。
- Application Services 依赖 Domain Model 和抽象接口（Ports）。
- Markdown Vault、Manifest JSON、QMD 等具体实现放在 Adapters 中，实现 Ports 定义的接口。
- Domain 和 Application 不直接依赖 Pi Agent API、QMD SDK 或具体文件存储实现。

这样可以在保留当前插件形态的同时，为以后更换 Agent 运行时、检索引擎或存储适配器留出空间。

## 3. Vault 文件结构

```text
llm-wiki/
│
├── index.md                       # Vault 首页
│
├── inbox/                          # 待处理的原始资料
│
├── sources/                        # 已入库的原始资料
│   └── src-<slug>-<id-tail>/
│       ├── src-<slug>-<id-tail>.md  # Source 元数据及摘要
│       └── original.pdf            # 原始文件
│
├── wiki/                            # 正式知识库
│   ├── concepts/                   # 概念
│   ├── methods/                    # 方法
│   ├── topics/                     # 研究方向
│   └── questions/                  # 未解决的问题
│
├── maps/                            # Wiki 导航页（MOC）
│   ├── AI.md
│   ├── EEG.md
│   └── MachineLearning.md
│
├── .wiki/
│   ├── config.yaml                # 配置
│   ├── index.db                   # qmd SQLite 索引（可重建）
│   ├── manifest.json              # ID、路径及文件哈希登记（可重建）
│   ├── staging/                   # 尚未提交的 Ingest 工作区
│   │   └── ingest-<uuid>/
│   │       ├── changes/           # 候选 Markdown 文件
│   │       ├── change-manifest.json # 候选文件及 create / update 操作清单
│   │       └── state.json         # 本次 Ingest 状态
│   └── transactions/              # 提交日志与恢复信息
│       └── <run-id>/
│           ├── journal.json       # 提交状态与恢复步骤
│           └── backups/          # Commit 前被替换文件的备份
│
└── .obsidian/                      # Obsidian 配置
```

### 3.1 文件组织约定

**Inbox**

存放原始资料。入库成功后，文件留在 Inbox 中：既不被删除，也不被移动。Inbox 因此是一份已导入资料的日志，Core 通过 SHA256 识别哪些文件已经处理过。

**Sources**

保存原始文档及其元数据。

每个 Source 使用独立目录，包含：

- 原始文件。
- Source Markdown 文件。
- YAML Frontmatter。
- 文档 Summary。

**Wiki**

保存从原始资料中提取的结构化知识。

每个知识条目对应一个独立 Markdown 文件。

**Maps**

保存 MOC（Map of Contents），用于组织不同主题下的知识。

**Index.md**

作为整个 Vault 的入口，提供 Maps 和主要知识分类的导航。

**Manifest.json**

负责登记：

- Source ID 与对应路径。
- Knowledge ID 与对应路径。
- Source SHA256。
- 入库时间。
- Schema 版本。

Manifest 用于辅助身份检查、重复文档识别和文件一致性验证。它是可重建的登记数据，不是知识内容的事实来源；当 Manifest 丢失或损坏时，可以扫描正式 Markdown 和 Source 原始文件重新生成。

**Staging 与 Transactions**

- `staging/` 保存尚未发布的候选文件和本次 Ingest 状态，不属于正式知识库，也不参与常规 BM25 检索。
- `transactions/` 保存提交日志、变更清单及必要的恢复信息，用于处理中断或部分提交。
- Staging 中的内容只有在 Lint 通过并完成 Commit 后，才会成为正式 Vault 内容。

### 3.2 Identity 规范

使用稳定 ID，而不是标题或文件名作为知识身份标识。

| 对象      | ID 格式        |
| --------- | -------------- |
| Source    | `src-<UUIDv7>` |
| Knowledge | `kn-<UUIDv7>`  |

例如：

```text
src-019b1234-xxxx-xxxx-xxxx-xxxxxxxxxxxx
kn-019b5678-xxxx-xxxx-xxxx-xxxxxxxxxxxx
```

要求：

- ID 创建后不随标题修改而改变，引用一律使用完整 ID。
- 文件名是显示名：`<prefix>-<slug>-<id-tail>`。`slug` 在建实体时生成一次并冻结，
  标题修改不重命名文件；`id-tail` 是该 ID 最后一个十六进制字段（uuidv7 为 12 位）。
- 引用不依赖文件名，因此标题修改既不改文件名，也不使任何引用失效。
- 标题若不含拉丁字母（例如纯中文），必须同时给出英文 `slug`；Core 不会静默生成
  一个不可读的名字，缺 slug 直接报错。
- Knowledge 通过 `source_refs` 关联 Source。
- Knowledge 通过 `related` 关联其他 Knowledge。
- Manifest 维护 ID 与实际文件路径的映射。

## 4. Knowledge 数据规范

### 4.1 Source YAML Frontmatter

Source 文件使用 YAML Frontmatter。

示例：

```yaml
---
id: src-019b1234-xxxx-xxxx-xxxx-xxxxxxxxxxxx
type: source
title: Example Research Paper
authors:
  - Author A
published_at: 2026-12-01
ingested_at: 2026-12-11
original_file: original.pdf
sha256: "..."
tags:
  - EEG
  - DeepLearning
status: published
---
```

Source 正文建议包含：

```markdown
# Summary

文档的核心内容总结。

# Key Points

- 主要观点一
- 主要观点二

# Notes

其他需要保留的补充信息。
```

### 4.2 Knowledge Schema

所有 Knowledge 使用统一的基础 Frontmatter，通过 `type` 区分知识类别。

```yaml
---
id: kn-019b5678-xxxx-xxxx-xxxx-xxxxxxxxxxxx
type: concept
title: Example Concept
aliases: []
summary: 知识的简要描述
source_refs:
  - src-019b1234-xxxx-xxxx-xxxx-xxxxxxxxxxxx
related: []
tags:
  - AI
created_at: 2026-12-11
updated_at: 2026-12-11
status: published
---
```

支持四种 Knowledge 类型：

| 类型     | 说明       | 正文主要内容                 |
| -------- | ---------- | ---------------------------- |
| concept  | 概念       | 定义、原理、特征             |
| method   | 方法       | 目标、输入输出、步骤、局限   |
| topic    | 研究方向   | 研究范围、核心问题、相关方法 |
| question | 未解决问题 | 问题描述、现有认识、知识缺口 |

每种类型可以有自己的 Markdown 正文模板，但共享基础 Frontmatter。

### 4.3 知识关联

知识关联通过稳定 ID 建立。

例如：

```yaml
source_refs:
  - src-019b1234-xxxx-xxxx-xxxx-xxxxxxxxxxxx

related:
  - kn-019b5678-xxxx-xxxx-xxxx-xxxxxxxxxxxx
```

正文使用 Obsidian WikiLink：

```markdown
相关概念：[[kn-019b5678-xxxx-xxxx-xxxx-xxxxxxxxxxxx]]

来源：[[src-019b1234-xxxx-xxxx-xxxx-xxxxxxxxxxxx]]
```

这样可以同时支持程序化关联和 Obsidian 图谱展示。

## 5. wiki-ingest 设计

### 5.1 命令接口

```bash
/wiki-ingest
```

参数：无。

- 每次调用按 `listInbox()` 顺序（按路径排序，结果确定）依次处理 Inbox 中所有尚未入库的文件。
- 一次调用内逐个文件串行处理，不进行并行批量处理。
- Inbox 中没有新文件时，命令直接返回，不产生任何 LLM 轮次。

### 5.2 职责边界

Ingest 由 Core 和 Skill 协作完成，但两者职责不同：

| 工作 | 负责方 | 说明 |
|---|---|---|
| 文档理解与 Summary | Ingest Skill / LLM | 语义理解与内容总结 |
| Knowledge 提取与分类 | Ingest Skill / LLM | 决定提取哪些知识及其类型 |
| 新建、合并或更新决策 | Ingest Skill / LLM | 基于已有知识提出语义层面的变更方案 |
| ID 与正式路径分配 | Core | 保证稳定 ID 和路径规则一致 |
| Staging Workspace 管理 | Core | 创建、记录、清理和恢复暂存工作区 |
| Markdown 文件读写与提交 | Core | Skill 只修改暂存区，Core 控制正式发布 |
| Schema / Identity / Hash / Links 检查 | wiki-lint / Core | 确定性验证 |
| Manifest 与 SQLite 更新 | Core | 不交由 LLM 直接维护 |

核心原则：**LLM 决定知识内容及语义变更，Core 决定数据如何安全地进入 Vault。**

为了让 Skill 不直接接触正式存储管理，Core 应向本次 Skill 执行提供受限的 `IngestWorkspace` 上下文。该上下文至少提供：

- 本次 `run_id`、输入文档只读路径及其 SHA256。
- 已有 Knowledge 的检索和只读读取能力。
- 新 Knowledge ID 分配及正式相对路径解析能力。
- 本次 Staging Workspace 的读写范围。
- 针对本次 `run_id` 执行 `wiki-lint` 的能力。

Skill 不应获得更新 Manifest、写入 SQLite 或直接 Commit 正式 Vault 的接口。具体通过 Agent Tool 还是受限文件工作区实现，可由插件运行时决定，但职责边界保持不变。

### 5.3 Ingest 工作流程

一次 Ingest 分为 Prepare、Stage、Validate 和 Commit 四个阶段。

```mermaid
flowchart TD
    A[取 Inbox 中下一个未入库文档] --> B[Core 计算 SHA256]
    B --> C{是否已经入库}
    C -->|是| D[跳过该文件，取下一个]
    C -->|否| E[创建 Staging Workspace]
    E --> F[Core 提供已有知识候选和 ID / 路径能力]
    F --> G[Ingest Skill 阅读文档]
    G --> H[生成 Summary 和 Knowledge 变更方案]
    H --> I[写入候选 Markdown 到 Staging]
    I --> J[调用 wiki-lint 检查 Staging]
    J --> K{检查是否通过}
    K -->|否| L[LLM 根据错误修正候选文件]
    L --> J
    K -->|是| M[Core 写入 Transaction Journal]
    M --> N[Commit：发布 Markdown 变更]
    N --> O[更新 Manifest]
    O --> P{Manifest / Commit 是否完成}
    P -->|否| Q[保留 Inbox，等待恢复]
    P -->|是| R[更新 qmd 索引]
    R --> S[标记 Ingest 已提交]
    S --> T[保留 Inbox 原文件，取下一个]
```

#### Phase A：Prepare（准备）

1. 按 `listInbox()` 顺序取 Inbox 中第一个未入库、未隔离、也没有未完成 run 的文档。
2. Core 读取输入文档并计算 SHA256，与 Manifest 中已有记录比较；必要时可通过扫描正式 Source 进行重复确认。
3. 如果哈希相同，跳过该文件并继续处理下一个文件。
4. 如果不是重复文档，Core 创建 `.wiki/staging/ingest-<run-id>/` 工作区，并记录输入路径、SHA256、运行状态和本次变更清单。
5. Core 分配 Source ID，并为新建 Knowledge 提供 ID 分配和路径解析能力。
6. 对可能被更新的已有 Knowledge，Core 将当前版本复制到 Staging；LLM 只能修改暂存副本。

#### Phase B：Stage（语义加工与暂存）

Ingest Skill 指导 LLM 完成：

1. 阅读和理解原始文档。
2. 生成 Summary，包括文档核心内容、主要观点、关键方法和概念、重要结论及值得提取的知识。
3. 根据 Knowledge Schema 提取知识，并判断每条 Knowledge 的类型。
4. 检索已有 Knowledge，判断新建、合并还是更新。
5. 通过 Core 提供的 ID / 路径能力，为新 Knowledge 获取稳定 ID 和目标路径；不得自行编造 ID 或直接修改 Manifest。
6. 生成 Source、Knowledge、Index 和相关 MOC 的候选 Markdown 文件，全部写入 Staging。

对于更新操作，Staging 中保存的是已有文件的候选新版本；正式 Vault 在 Commit 前保持不变。对于新建操作，候选文件也只存在于 Staging。

不要求 LLM 直接输出严格 JSON。LLM 可以通过 Markdown 文件表达知识内容，由 `wiki-lint` 负责后续结构验证。

#### Phase C：Validate（质量检查）

调用 `wiki-lint` 检查本次 Staging 变更。检查范围包括：

- 候选 Markdown 的 Frontmatter 和正文约束。
- 新建 ID 与正式 Vault 中已有 ID 是否冲突。
- 候选文件路径是否冲突。
- Source 原始文件及 SHA256 是否匹配。
- 候选文件之间，以及候选文件与正式 Vault 之间的链接是否有效。
- 更新操作是否仍基于当前正式文件版本，避免覆盖并发修改。

如果存在错误：

1. LLM 阅读错误报告。
2. 只修改 Staging 中对应的候选文件。
3. 再次调用 `wiki-lint`。
4. 直到通过检查或达到重试上限。

建议默认最多进行 3 轮自动修复，次数可配置。超过限制则停止提交，保留 Inbox 原文件和 Staging 状态，供后续检查或重新处理。

#### Phase D：Commit（正式提交）

只有 Validate 通过后，Core 才能执行 Commit：

1. 再次确认输入文件 SHA256 未发生变化。
2. 写入 Transaction Journal，记录本次新增、更新文件及必要的原文件备份/恢复信息。
3. 将输入原始文件复制到对应 Source 目录，并将 Staging 中通过检查的 Markdown 变更发布到正式 Vault。单文件通过临时文件写入和重命名完成替换。
4. 根据实际提交结果更新 Manifest。
5. 标记本次 Ingest 为 `committed`。
6. 更新 qmd SQLite 索引。
7. 确认 Markdown 和 Manifest 已提交即可结束本次 Ingest；Inbox 原文件保持原位，不删除也不移动。
8. 清理已完成的 Staging 和 Transaction 临时数据，或按配置保留审计记录。

文件系统通常不提供跨多个文件的原子事务，因此这里采用**可恢复提交**而不是声称多文件操作具有严格原子性。若在提交过程中意外退出，Core 根据 Transaction Journal 在下次运行时执行恢复：继续完成提交，或使用备份回滚未完成的变更。恢复完成前不得删除 Inbox 原文件。

SQLite 是可重建索引。若 Markdown 和 Manifest 已成功提交，但 SQLite 更新失败，不回滚已提交的知识内容；将索引标记为待同步，后续重试或全量重建。

### 5.4 Staging Workspace 结构

```text
.wiki/staging/ingest-<run-id>/
├── changes/
│   ├── sources/
│   │   └── src-<slug>-<id-tail>/
│   │       └── src-<slug>-<id-tail>.md
│   ├── wiki/
│   │   └── ...
│   ├── maps/
│   │   └── ...
│   └── index.md
├── change-manifest.json
└── state.json
```

`change-manifest.json` 记录每个候选文件的相对正式路径及操作类型（`create` / `update`）。`state.json` 记录运行状态、输入文件路径和 SHA256、Source ID、Lint 轮次、错误摘要及提交状态。

建议状态至少包括：

- `prepared`
- `processing`
- `validating`
- `ready_to_commit`
- `committing`
- `committed`
- `index_pending`
- `failed`

Staging 不参与常规检索，避免尚未发布的知识进入 Query 结果。

### 5.5 中断恢复

Core 启动或执行新的 Ingest 前，应检查未完成的 Staging 和 Transaction Journal：

- 处于 `prepared` / `processing` / `validating` 的任务：保留原始输入和暂存文件，可继续处理或由用户放弃。
- 处于 `committing` 的任务：根据 Journal 执行提交恢复或回滚。
- 处于 `committed` 但 `index_pending` 的任务：只重试索引更新，不重复发布 Markdown。
- 已成功完成的任务：清理临时数据，保留必要的审计记录。

### 5.6 重复文档检查

计算原始文档 SHA256，与 Manifest 中已有 Source 记录比较：

- 哈希相同：认为是完全重复文档，不重复入库，跳过并继续处理下一个文件。
- 哈希不同：作为新资料处理。

Manifest 是重复检查的快速登记来源；如果 Manifest 不存在或校验失败，Core 可以扫描 Source Frontmatter 和原始文件哈希重建登记数据。

同一个文档可以被多个文件名共用：Inbox 中字节相同的两个文件是同一份文档，第二个直接跳过。

重复失败的文件也不会无限重试：同一份文档（按 SHA256）的失败次数由 `ingest.max_attempts`（默认 2）限定，记录在 Ingest Ledger 中；达到上限后该文件被隔离（quarantined），从后续调用中跳过，不再占用队列。

### 5.7 Ingest Ledger

`.wiki/ingest-ledger.json` 记录 Markdown 和 Manifest 无法重现的信息：每个失败文档的失败次数。

- 只记录失败：成功的文档由 Manifest 登记，不需要 Ledger。
- 每条记录包含输入文件名、失败次数、`failed` / `quarantined` 状态、最后一次错误和时间。
- 失败次数达到 `ingest.max_attempts` 时状态变为 `quarantined`，Core 同时清理该文档的 Staging，避免遗留目录。
- 写入使用临时文件加 rename，写到一半中断不会损坏原文件；文件缺失或无法解析时视为“没有失败记录”。
- 它是 Vault 中唯一不可重建的元数据，但丢失它只意味着多试一次，不会丢失知识。
- 无法读取的文件（权限、损坏的挂载）没有 SHA256，因此不进入 Ledger，也无法被隔离：每次调用都按 `unreadable` 报告，同批次的其他文件照常处理。

## 6. wiki-lint Tool 设计

### 6.1 设计目标

`wiki-lint` 是一个纯程序检查工具，不包含 LLM 调用。

它负责保证正式 Vault 和待提交 Staging 变更的结构与数据一致性。Lint 只报告问题，不修改文件、不提交变更，也不更新 Manifest。

### 6.2 检查范围

| 检查类型 | 检查内容 |
| -------- | -------- |
| Schema | YAML Frontmatter 是否正确，必需字段、类型和枚举值是否符合规范 |
| Identity | ID 是否唯一、前缀是否正确、文件路径是否与 ID 对应 |
| SHA256 | 原始文件是否存在，实际哈希是否与记录一致 |
| Links | WikiLink、Markdown 内部链接、source_refs 和 related 是否存在有效目标 |
| Staging Consistency | 暂存变更与正式 Vault 是否冲突，候选引用能否解析 |

具体说明：

**Schema Check**

- YAML 能否正确解析。
- 必需字段是否存在。
- 字段类型是否正确。
- `type` 是否属于允许的类型。
- `status` 是否属于允许的状态。

**Identity Check**

- ID 是否重复。
- ID 是否符合命名规范。
- 文件名是否为 `<prefix>-<slug>-<id-tail>`，且 `id-tail` 与该文件 frontmatter 的 ID 一致。
- 文件名是否带有可读 `slug`；缺失时报 `SLUG_REQUIRED`。
- 在 `vault` 模式下，Manifest 中的 ID 和路径是否与正式文件一致。
- Staging 中新建的 ID 是否与正式 Vault 冲突。
- 更新操作的目标 ID 是否确实存在，且没有覆盖到其他实体。

**SHA256 Check**

- 原始文件是否存在。
- 是否能够正常读取文件。
- 重新计算 SHA256 后是否与 Source Frontmatter 中记录的值一致。
- 在 `vault` 模式下，Source Frontmatter 与 Manifest 中登记的哈希是否一致。
- 对 Staging 中的新 Source，检查其输入文件哈希与本次 Ingest 状态记录一致。

**Links Check**

- 内部链接是否能够解析。
- Knowledge 的 `source_refs` 是否指向有效 Source。
- Knowledge 的 `related` 是否指向有效 Knowledge。
- 链接目标可以位于本次 Staging，也可以位于正式 Vault。
- 是否存在失效链接。

**Staging Consistency Check**

- `change-manifest.json` 中的目标路径是否安全且唯一。
- `create` 操作的目标文件是否尚不存在。
- `update` 操作的目标文件是否仍存在，且版本未在暂存期间发生变化。
- 同一实体是否被重复创建或被多个候选文件冲突修改。

### 6.3 Tool 接口

建议接口：

```typescript
wiki_lint({
  scope?: "staged" | "vault",
  run_id?: string,
  target?: string[]
})
```

参数说明：

- `scope`：`staged` 表示检查指定 Ingest 的候选变更，并结合正式 Vault 验证引用；`vault` 表示检查整个正式 Vault。
- `run_id`：检查 Staging 时指定对应的 Ingest 工作区；`scope: "staged"` 时必需。
- `target`：可选，限制需要检查的文件；路径相对于对应的检查范围解析。

返回结果：

```json
{
  "ok": false,
  "scope": "staged",
  "run_id": "ingest-xxx",
  "errors": [
    {
      "code": "LINK_NOT_FOUND",
      "file": "wiki/concepts/kn-xxx.md",
      "field": "source_refs",
      "message": "Referenced source does not exist",
      "suggestion": "Check source_refs and the corresponding Source file"
    }
  ],
  "warnings": []
}
```

约束：

- 不调用 LLM。
- 不修改文件。
- 不自动修复错误。
- 不改变 Manifest。
- `staged` 模式下不要求新建实体已经登记到正式 Manifest；而是检查其 ID、路径和链接与当前 Vault / 本次变更集合不冲突。
- 所有错误都应包含文件路径、错误类型和具体说明。

检查工具只负责报告问题。Skill 根据错误修复 Staging 中的候选文件；Core 在提交前再次确认检查结果和目标文件版本。

## 7. wiki-query 设计

### 7.1 命令接口

```bash
/wiki-query <question>
```

可选参数：

```bash
/wiki-query "How does Neural Relational Inference work?" --top-k 10
```

### 7.2 可扩展的 Retriever 抽象

Query 不直接绑定 BM25 或 Wiki Retrieval 的具体实现，而是通过统一 `Retriever` 接口执行检索。V1.0 实现 BM25 Retriever 和 Wiki Retriever；未来可以增加 Vector Retriever、Metadata Retriever 或其他检索方式，而不修改 Query 主流程。

建议接口：

```typescript
interface RetrievalOptions {
  topK?: number;
}

type RetrievalEntityType = "knowledge" | "source";

interface RetrievalHit {
  id: string;
  entityType: RetrievalEntityType;
  rank: number;
  score?: number;
  fusionScore?: number;
  snippet?: string;
  retrievedBy: string[];
  metadata?: Record<string, unknown>;
}

interface Retriever {
  name: string;

  search(
    query: string,
    options: RetrievalOptions
  ): Promise<RetrievalHit[]>;
}
```

约定：

- `id` 使用 Vault 中稳定的 Source ID 或 Knowledge ID。
- `entityType` 明确结果属于 Source 还是 Knowledge。
- `rank` 表示结果在当前 Retriever 中的名次；`score` 是可选的原始相关性分数。
- `retrievedBy` 记录召回该实体的 Retriever 名称；单个 Retriever 返回时通常只包含自身名称，融合后合并多个名称。
- `fusionScore` 可选，用于记录融合算法计算出的融合分数；`rank` 在融合结果中表示最终排序名次。
- Retriever 只负责召回，不负责跨检索器融合，也不负责最终 LLM Context 组织。

**Retriever A：BM25 Retrieval**

使用 qmd 库实现 BM25 检索。

检索对象：

- Sources。
- Wiki Knowledge。
- 文档 Summary。
- Frontmatter 中的 title、aliases、tags 等信息。

主要负责关键词匹配和相关文档召回。BM25 Retriever 通过统一接口返回 `RetrievalHit[]`，其内部使用 qmd 和 SQLite 的细节不暴露给 QueryService。

**Retriever B：Wiki Retrieval**

基于 Wiki 内部的知识关系进行检索。

V1 的检索流程：

1. 根据 Knowledge 的 `title`、`aliases`、`tags` 等字段匹配初始 Knowledge 节点。
2. 获取种子 Knowledge 的关联节点。
3. 通过 `source_refs` 找到对应的 Source。
4. 根据 `related` 和反向关联补充相关 Knowledge。
5. 获取相关节点的摘要、路径和必要的检索片段。
6. 对关系扩展设置最大深度和最大节点数，避免检索结果无限膨胀。

主要负责利用知识结构和来源关联补充上下文。Wiki Retriever 同样只返回标准化的 `RetrievalHit[]`。

### 7.3 Fusion Strategy 抽象

QueryService 收集各 Retriever 的结果后，交给独立的 Fusion Strategy。检索器不应自行合并其他检索器的结果。

建议接口：

```typescript
interface FusionOptions {
  topK?: number;
}

interface FusionStrategy {
  name: string;

  fuse(
    resultSets: RetrievalHit[][],
    options: FusionOptions
  ): RetrievalHit[];
}
```

V1 使用 Reciprocal Rank Fusion（RRF）作为默认融合算法：

\[
RRF(d)=\sum_{r\in R}\frac{1}{k+rank_r(d)}
\]

其中：

- \(d\)：检索实体。
- \(R\)：不同 Retriever 的结果列表。
- \(rank_r(d)\)：实体在某个 Retriever 结果中的排名。
- \(k\)：平滑参数。

通过 RRF 融合不同 Retriever 的排名，避免不同检索器的原始分数尺度不一致。

去重使用 `entityType + id` 作为实体键。若同一实体被多个 Retriever 召回，应合并其 `retrievedBy` 和相关元数据，而不是丢弃其检索方法记录。Source 和 Knowledge 是不同实体类型，分别保留身份。

未来增加 Weighted RRF 或其他融合算法时，只需新增 `FusionStrategy` 实现并通过配置选择，不需要修改 Retriever 或 QueryService 的核心流程。

### 7.4 Query Orchestration 与 Context Builder

`QueryService` 负责：

1. 根据配置加载启用的 Retriever。
2. 并行调用各 Retriever。
3. 将各自的结果列表传递给配置指定的 Fusion Strategy。
4. 将融合结果交给 Context Builder。

Context Builder 根据 `entityType + id` 从 Vault 读取完整内容，组织最终 Context。它不负责检索和排序。

建议 Context 包含：

```text
Question:
用户的问题

Retrieved Knowledge:
- Knowledge ID
- Title
- Summary
- Content
- Related Knowledge

Retrieved Sources:
- Source ID
- Title
- Summary
- Original File Path

Retrieval Metadata:
- Retrieval Methods
- Ranking
- Relevance Information
```

LLM 根据检索资料生成回答。

要求：

- 优先使用 Wiki 中已有的结构化知识。
- 利用 Source 验证知识的原始依据。
- 回答中的重要事实应提供对应 Knowledge 或 Source 引用。
- 如果知识库没有足够的信息，应明确说明。
- 不应将检索不到的内容伪装成已有知识。

### 7.5 Query 流程

```mermaid
flowchart TD
    A[用户提出问题] --> B[wiki-query]
    B --> C[QueryService]
    C --> D[Retriever Registry / Config]
    D --> E[BM25 Retriever]
    D --> F[Wiki Retriever]
    E --> G[RetrievalHit 列表]
    F --> H[RetrievalHit 列表]
    G --> I[Fusion Strategy: RRF]
    H --> I
    I --> J[Context Builder]
    J --> K[LLM]
    K --> L[最终回答]
```

### 7.6 扩展约定

增加新的检索方式时，应遵循以下规则：

1. 新建一个实现 `Retriever` 的模块。
2. 将检索结果转换为统一的 `RetrievalHit`。
3. 在配置中注册并设置 `enabled`、`top_k` 等参数。
4. 由现有 Fusion Strategy 统一处理结果。
5. 不在新 Retriever 内直接调用 LLM 或修改 Vault。

增加新的融合算法时，实现 `FusionStrategy` 并通过配置选择即可。

## 8. 配置与索引管理

### 8.1 config.yaml

建议包含：

```yaml
vault:
  root: .

paths:
  inbox: inbox
  sources: sources
  wiki: wiki
  maps: maps
  staging: .wiki/staging
  transactions: .wiki/transactions

index:
  provider: qmd
  database: .wiki/index.db

retrieval:
  retrievers:
    bm25:
      enabled: true
      provider: qmd
      top_k: 20
    wiki:
      enabled: true
      top_k: 20
  fusion:
    strategy: rrf
    rrf_k: 60
  fused_top_k: 10

ingest:
  max_lint_retries: 3
  max_attempts: 2
  recover_incomplete_runs: true

schema:
  version: 1
```

配置中的 `retrievers` 是可扩展注册区。V1 只启用 `bm25` 和 `wiki`；未来增加 Retriever 时，可以增加对应配置项，不改变 Query 命令接口。

### 8.2 SQLite 索引

使用 qmd 库维护 BM25 索引。

索引内容主要包括：

- Source Markdown。
- Wiki Knowledge Markdown。
- 其他需要参与检索的正式 Markdown 内容。

索引应支持增量更新。Staging 和 Transaction Journal 不参与常规检索索引。

### 8.3 数据一致性

必须明确：

- Markdown 是唯一事实来源。
- Manifest 是可重建的身份和文件完整性登记。
- SQLite 是可重建的检索索引。
- Transaction Journal 用于提交恢复，不是知识内容的事实来源。
- SQLite 丢失时，可以通过重新扫描正式 Markdown 重建索引。
- Manifest 丢失时，可以通过扫描正式 Markdown 和 Source 原始文件重建。
- 不允许 Manifest 或 SQLite 成为独立于 Markdown 的知识存储。
- Staging 中的候选文件在 Commit 前不属于正式 Vault，也不进入检索结果。

## 9. 异常处理

| 异常情况 | 处理方式 |
|---|---|
| Inbox 文件无法读取 | 计为 `unreadable` 并在报告中列出，不创建 run，同批次其余文件继续处理 |
| SHA256 重复 | 跳过入库并提示 |
| 输入文件在处理期间发生变化 | 中止提交，记为一次失败；未达上限时保留 Inbox 原文件和 Staging，达到上限则隔离并清理 Staging |
| LLM 知识提取失败 | 保留原文件和 Staging，不发布 |
| Lint 检查失败 | 将错误反馈给 LLM，只允许修改 Staging 中的候选文件 |
| 超过 Lint 修复次数 | 停止提交，保留原文件和待处理状态 |
| 文件被隔离（quarantined） | 失败次数达到 `ingest.max_attempts`；记录在 Ingest Ledger，清理该文档的 Staging，后续调用跳过该文件 |
| Commit 过程中断 | 根据 Transaction Journal 恢复提交或回滚；Inbox 原文件在任何阶段都不被删除或移动 |
| Manifest 更新失败 | 标记提交需要恢复，通过正式 Markdown 重建或修复 Manifest；Inbox 原文件不受影响 |
| SQLite 更新失败 | 不回滚已提交的 Markdown 和 Manifest；标记索引待同步，后续重试或重建 |
| Source 文件丢失 | Lint 报错，不允许通过完整性检查 |
| WikiLink 失效 | Lint 报错，修复暂存候选文件后重新检查 |
| Retriever 执行失败 | 记录对应 Retriever 错误；按 Query 策略决定跳过失败检索器或终止查询，不影响 Vault 数据 |
| Fusion 输入为空或部分缺失 | 对可用结果执行融合；无任何可用结果时返回空结果并明确说明 |
| Staging 与正式文件发生并发冲突 | Commit 前检查目标版本；冲突时停止提交，重新读取正式文件并重新处理 |

## 10. 项目模块划分（V1.1 最终代码组织方案）

V1.1 采用轻量级模块化单体（Modular Monolith），通过 `commands`、`skills`、`tools`、`core` 和 `resources` 组织代码。Core 内部采用 Application、Domain、Ports、Adapters 的分层方式。

以下目录结构确定为 V1.1 的最终代码组织方案。后续实现应遵循该结构，不再为 V1.1 增加新的架构层级；如需新增功能，优先在现有模块内增加实现。

```text
llm-wiki/
│
├── index.ts                         # Pi Agent 插件入口
│
├── commands/                        # 用户交互入口
│   ├── wiki-ingest.md
│   └── wiki-query.md
│
├── skills/                           # LLM 工作流
│   └── wiki-ingest/
│       ├── SKILL.md
│       └── references/
│           ├── index-template.md
│           ├── source-frontmatter.md
│           └── knowledge-schema.md
│
├── tools/                            # Agent Tools
│   └── wiki-lint.ts
│
├── core/
│   │
│   ├── application/                  # 应用业务编排
│   │   ├── ingest-service.ts
│   │   ├── query-service.ts
│   │   ├── lint-service.ts
│   │   ├── index-service.ts
│   │   └── context-builder.ts
│   │
│   ├── domain/                       # 核心领域模型
│   │   ├── source.ts
│   │   ├── knowledge.ts
│   │   ├── identity.ts
│   │   └── retrieval.ts
│   │
│   ├── ports/                        # 抽象接口
│   │   ├── vault-repository.ts
│   │   ├── ingest-workspace.ts
│   │   ├── manifest-repository.ts
│   │   ├── transaction-store.ts
│   │   ├── retriever.ts
│   │   ├── fusion-strategy.ts
│   │   └── indexer.ts
│   │
│   ├── adapters/                     # 具体实现
│   │   │
│   │   ├── markdown/
│   │   │   ├── markdown-vault.ts
│   │   │   └── staging-workspace.ts
│   │   │
│   │   ├── manifest/
│   │   │   └── manifest-json.ts
│   │   │
│   │   ├── transaction/
│   │   │   └── json-transaction-journal.ts
│   │   │
│   │   ├── qmd/
│   │   │   ├── qmd-retriever.ts
│   │   │   └── qmd-indexer.ts
│   │   │
│   │   ├── retrieval/
│   │   │   ├── wiki-retriever.ts
│   │   │   └── rrf-fusion.ts
│   │   │
│   │   └── validation/
│   │       ├── schema-validator.ts
│   │       ├── link-validator.ts
│   │       └── hash.ts
│   │
│   └── bootstrap/
│       └── create-services.ts        # Core 依赖装配
│
└── resources/
    └── schemas/
        ├── source.schema.yaml
        └── knowledge.schema.yaml
```

### 10.1 模块职责

| 模块 | 职责 |
|---|---|
| `index.ts` | Pi Agent 插件入口；初始化 Core Services，并注册 Commands 和 Tools |
| `commands/` | 命令入口和参数处理；调用 Application Services 或将请求交给 Agent Workflow |
| `skills/` | 指导 LLM 执行文档理解、Summary 和 Knowledge 提取；只通过受限 Workspace 和 Tools 操作 Staging |
| `tools/` | 暴露 `wiki-lint` 等 Agent Tool；将 Tool 请求转交给 Application Service |
| `core/application/ingest-service.ts` | 协调 Prepare、Staging、Lint、Commit、恢复和 Manifest 更新 |
| `core/application/query-service.ts` | 加载 Retriever、执行检索、调用 Fusion 和 Context Builder |
| `core/application/lint-service.ts` | 组织 Schema、Identity、Hash、Links 和 Staging 一致性检查 |
| `core/application/index-service.ts` | 管理检索索引的增量更新和重建 |
| `core/application/context-builder.ts` | 根据融合后的实体 ID 读取完整内容，去重并构建 LLM Context；不负责调用 LLM |
| `core/domain/` | 定义 Source、Knowledge、Identity、Retrieval 等核心领域模型和规则 |
| `core/ports/` | 定义 Vault、Workspace、Manifest、Transaction、Retriever、Fusion 和 Indexer 抽象接口 |
| `core/adapters/markdown/markdown-vault.ts` | 正式 Markdown Vault 的读取、路径管理和候选变更提交 |
| `core/adapters/markdown/staging-workspace.ts` | 实现受限 IngestWorkspace，管理本次 Ingest 的候选文件和变更清单 |
| `core/adapters/manifest/manifest-json.ts` | Manifest JSON 的读写与重建 |
| `core/adapters/transaction/json-transaction-journal.ts` | Transaction Journal 的 JSON 持久化、状态读取和恢复记录 |
| `core/adapters/qmd/qmd-retriever.ts` | 将 qmd 适配为统一 Retriever |
| `core/adapters/qmd/qmd-indexer.ts` | qmd SQLite 索引增量更新和重建 |
| `core/adapters/retrieval/wiki-retriever.ts` | Knowledge 和 Source 关系检索 |
| `core/adapters/retrieval/rrf-fusion.ts` | RRF 融合策略实现 |
| `core/adapters/validation/` | Schema、Link 和 Hash 等确定性验证实现 |
| `core/bootstrap/create-services.ts` | 创建 Adapters，注入 Ports，组装 Application Services；作为 Core 的 Composition Root |
| `resources/schemas/` | 程序验证使用的权威 Schema 定义 |

### 10.2 模块通信与依赖规则

模块之间通过明确的接口和数据契约通信，不直接访问其他模块的内部实现。

**Ingest Pipeline**

```text
index.ts
  └── 注册 wiki-ingest Command
        └── IngestService
              ├── VaultRepository
              ├── ManifestRepository
              ├── TransactionStore
              └── IngestWorkspace
                    └── wiki-ingest Skill
                          ├── 读写 Staging 候选文件
                          └── Tool Call: wiki-lint
                                └── LintService
                                      └── LintReport
              └── Commit / Recovery
                    ├── MarkdownVault
                    ├── ManifestJson
                    ├── JsonTransactionJournal
                    └── IndexService
```

- `IngestService` 创建和管理本次 Ingest Workspace，并向 Skill 提供受限的工作区能力。
- Skill 只负责语义理解和候选 Markdown 内容，不直接修改正式 Vault、Manifest 或 SQLite。
- Skill 通过 Tool Call 调用 `wiki-lint`；Tool 将请求交给 `LintService`，并返回结构化 `LintReport`。
- Lint 通过后，由 `IngestService` 协调 Commit；文件发布、Manifest 更新和索引同步由 Core 的具体实现负责。
- `TransactionStore` 保存提交日志和恢复状态；它不负责知识内容本身。

**Query Pipeline**

```text
index.ts
  └── 注册 wiki-query Command
        └── QueryService
              ├── Retriever[]
              │     ├── QmdRetriever
              │     └── WikiRetriever
              ├── FusionStrategy
              │     └── RrfFusion
              └── ContextBuilder
                    └── Query Context
                          └── Agent Runtime / LLM
```

- `QueryService` 通过 `Retriever` 接口并行调用已注册的检索器。
- 所有 Retriever 返回统一的 `RetrievalHit[]`，不向 QueryService 暴露底层检索引擎细节。
- `FusionStrategy` 接收多个检索结果列表，返回融合后的 `RetrievalHit[]`。
- `ContextBuilder` 根据 `entityType + id` 从 Vault 读取实体内容，构建带来源信息的 Context。
- LLM 调用由 Agent Runtime 负责；Core 不依赖 Pi Agent 的模型调用 API。

### 10.3 依赖方向

- `index.ts` 是运行时组合入口，可以依赖 Commands、Tools 和 `core/bootstrap/`。
- `commands/` 和 `tools/` 调用 `core/application/`，不直接实现业务规则。
- `core/application/` 依赖 `core/domain/` 和 `core/ports/`，不直接依赖 QMD、文件系统或 Pi Agent API。
- `core/domain/` 不依赖 Adapters、Pi Agent Runtime 或具体基础设施。
- `core/ports/` 只定义接口和数据契约，不包含具体实现。
- `core/adapters/` 实现 Ports 中的接口，可以依赖文件系统、QMD 和 SQLite。
- `core/bootstrap/create-services.ts` 负责创建 Adapters 并注入 Application Services；依赖装配集中在这里。
- `skills/` 通过受限 Workspace 和 Agent Tools 与 Core 协作，不直接维护 Manifest、SQLite 或正式文件发布流程。
- `resources/schemas/` 是 Schema 的权威定义；Skill References 应与之保持一致。

### 10.4 关键接口归属

| 接口 | 定义位置 | 主要实现 | 用途 |
|---|---|---|---|
| `VaultRepository` | `core/ports/vault-repository.ts` | `MarkdownVault` | 读取正式 Vault、提交候选变更 |
| `IngestWorkspace` | `core/ports/ingest-workspace.ts` | `StagingWorkspace` | 为 Skill 提供受限的暂存读写能力 |
| `ManifestRepository` | `core/ports/manifest-repository.ts` | `ManifestJson` | Manifest 登记、查询和重建 |
| `TransactionStore` | `core/ports/transaction-store.ts` | `JsonTransactionJournal` | 事务状态持久化和恢复 |
| `Retriever` | `core/ports/retriever.ts` | `QmdRetriever`、`WikiRetriever` | 统一检索接口 |
| `FusionStrategy` | `core/ports/fusion-strategy.ts` | `RrfFusion` | 统一结果融合接口 |
| `Indexer` | `core/ports/indexer.ts` | `QmdIndexer` | 索引增量更新和重建 |

## 11. 开发阶段与验收标准

建议分三个阶段实现。

### Phase 1：Vault + Ingest + Lint + Recoverable Commit

实现：

- Vault 文件结构。
- Source 和 Knowledge Schema。
- wiki-ingest 命令。
- wiki-ingest Skill（仅负责语义加工）。
- wiki-lint Tool。
- IngestService。
- Staging Workspace 和变更清单。
- Transaction Journal 与中断恢复。
- Manifest 管理。

验收标准：

- 能够处理单个文档。
- 能够生成 Summary 和 Knowledge。
- 能够建立 Source 与 Knowledge 的关联。
- Skill 只修改 Staging，Lint 通过前正式 Vault 不发生变化。
- 能够发现 Schema、Identity、SHA256 和 Links 错误。
- LLM 能根据 Lint 反馈修改 Staging 中的候选文件。
- Commit 只发布通过检查的变更。
- 在 Prepare、Stage、Validate 阶段中断时，原始文档不会丢失。
- 在 Commit 阶段中断时，可以根据 Journal 恢复或回滚。
- Manifest 可以从正式 Markdown 和 Source 文件重建。

### Phase 2：Retriever Interfaces + BM25 + Wiki Retrieval

实现：

- Retriever 和 RetrievalHit 接口。
- FusionStrategy 接口。
- qmd 集成和 SQLite 索引管理。
- BM25 Retriever。
- Knowledge 关系检索和 Source 关联检索。
- RRF 融合和实体去重。
- QueryService 的检索编排。

验收标准：

- 能够通过关键词找到相关资料。
- 能够通过 Knowledge 找到关联 Source。
- 不同 Retriever 返回统一的 RetrievalHit。
- 能够合并两路检索结果，并保留检索来源信息。
- 去重以 `entityType + id` 为准。
- 新增一个符合接口的测试 Retriever 时，不需要修改 QueryService 主流程。
- 索引能够增量更新和重建。

### Phase 3：Query + LLM

实现：

- wiki-query 命令。
- Context Builder。
- LLM 回答。
- Knowledge 和 Source 引用。
- Retriever 与 Fusion Strategy 的配置加载。

验收标准：

- 能够回答基于知识库的问题。
- 回答能够追溯到具体 Knowledge 或 Source。
- 不相关资料不会大量进入 Context。
- 知识库缺少依据时能够明确说明。
- 禁用某个 Retriever 后，Query 主流程仍可正常使用其他已启用的 Retriever。

## 12. V1.0 范围边界

V1.0 只实现以下能力：

| 功能 | V1.0 |
|---|---|
| 单文档 Ingest | 支持 |
| Summary | 支持 |
| Knowledge Extraction | 支持 |
| 新旧知识合并 | 支持 |
| Staging Workspace | 支持 |
| 可恢复 Commit | 支持 |
| Transaction Journal | 支持 |
| Schema Validation | 支持 |
| Identity Validation | 支持 |
| SHA256 Validation | 支持 |
| Link Validation | 支持 |
| BM25 Retriever | 支持 |
| Wiki Retriever | 支持 |
| Retriever 统一接口 | 支持 |
| FusionStrategy 统一接口 | 支持 |
| RRF Fusion | 支持 |
| LLM Query | 支持 |
| 多文档并行 Ingest | 不支持 |
| 向量数据库 | 暂不引入 |
| Embedding 检索 | 暂不引入 |
| 自动知识图谱推理 | 暂不引入 |
| 自动修改知识的后台 Agent | 暂不引入 |

**最终设计定位：**

LLM-Wiki 是一个以 Markdown 为唯一知识事实来源、以 LLM Skill 为语义加工引擎、以 Core 为知识生命周期和数据管理核心、以确定性 Lint 为质量保障，并通过可插拔 Retriever 与 Fusion Strategy 实现混合检索的轻量级个人知识库。

V1.0 优先保证知识入库的可靠性、提交过程的可恢复性、知识与来源的可追溯性，以及检索架构的可扩展性，而不是追求复杂的 Agent 工作流或知识图谱能力。
