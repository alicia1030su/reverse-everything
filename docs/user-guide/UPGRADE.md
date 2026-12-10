# 升级与回滚指南

当前正式版：**v0.0.9 / Schema 7**。v0.0.9 已发布并通过 Windows/Ubuntu、Ghidra PE/ELF、动态、符号执行与 Binary Diff 门禁。开发中的 v0.0.10 使用 Schema 10，尚未正式发布。升级前必须备份整个 `data/`；数据库迁移不是数据备份的替代品。

## 通用升级步骤

1. 停止 API、Worker、CLI 长任务与桌面端，避免迁移时仍有进程写入 SQLite。
2. 备份整个 `data/`，包括 SQLite 主文件、WAL/SHM、上传、产物、缓存、`secret.key`、`local-token` 和 `backups/`。凭证文件不要提交到仓库。
3. 记录升级前版本、Schema 和安装位置；Windows 覆盖安装或 Portable 替换前关闭旧进程。
4. 安装新版本或替换应用目录，使用官方固定版本资产并校验 `SHA256SUMS.txt`。
5. 首次启动让迁移完成。实现会在数据库目录的 `backups/` 下创建 `pre-v<目标 Schema>-*.sqlite`，但整个 `data/` 备份仍是回滚前提。
6. 检查 `/api/version` 与现有项目、任务、上传、证据、产物、设置和备份。
7. 执行核心 smoke：打开现有项目、读取产物、启动一次合法分析；涉及游戏或 Legacy 时分别验证对应工作台。

迁移失败时保留原数据库、自动备份和错误信息，不要手工删除数据库或跳过完整性检查。

## v0.0.6 → v0.0.7（Schema 5 → 6）

- v0.0.6 使用 Schema 5；v0.0.7 使用 Schema 6。
- Schema 6 为 `game_profiles` 增加 `behavior_json`，并包含旧游戏文件身份字段和完整性检查；旧游戏档案、扫描记录和生成物不会被改写为新行为规格。
- 启动后确认产品版本为 `0.0.7`、`schemaVersion=6`。
- 验证旧项目与上传仍可读取；已有 V5 游戏任务可继续查看证据和产物。不要把旧档案自动视为具有 V5 行为证据。
- v0.0.7 正式候选已通过 Windows v0.0.6→v0.0.7 覆盖升级、Schema 6 迁移、用户数据/项目保留及 Game/Legacy smoke。

## v0.0.7 → v0.0.8（Schema 6 → 7）

- v0.0.7 使用 Schema 6；v0.0.8 使用 Schema 7。
- Schema 7 新增 `autopilot_tasks`、`autopilot_messages`、`autopilot_step_results` 与 `autopilot_artifacts`，旧分析任务、项目、上传、证据和设置保持兼容。
- 启动后确认产品版本为 `0.0.8`、`schemaVersion=7`。
- 验证旧任务可打开、历史产物可下载、备份可验证，以及新 Autopilot 任务可创建、恢复和取消。
- v0.0.8 正式候选已通过 Windows v0.0.7→v0.0.8 覆盖安装、Schema 7 迁移、用户数据/项目保留、Game Revival 与 Legacy 独立启动 smoke。

## v0.0.9 → v0.0.10 开发版（Schema 7 → 10）

- Schema 8 新增 `knowledge` 与 `knowledge_fts`，用于证据绑定的长期知识检索；旧项目、任务、上传、证据、设置和 Autopilot 记录保持兼容。
- 启动后开发版应报告 `schemaVersion=10`。确认既有项目与工件可读取、备份可验证，并检查知识检索只返回当前项目内有效授权且未撤销、未过期、未删除的记录。
- Schema 9 新增受控多智能体 session、run、tool-call 与 review 表；旧任务与 Autopilot 记录保持兼容。智能体完成必须经过独立 Reviewer，mock 测试不代表真实模型能力。
- Schema 10 新增程序知识图谱 `knowledge_graphs`、`knowledge_graph_nodes`、`knowledge_graph_edges` 与 `knowledge_graph_nodes_fts`；旧知识记录、任务与工件保持兼容。
- 图谱只能由已校验的 Program IR 工件派生，客户端无法直接提交节点或边；节点与边都记录证据等级与 Program IR 证据引用，缺少证据引用的节点不得声明 `EVIDENCE` 或 `VERIFIED`。
- 图谱绑定其来源工件的 SHA-256；工件摘要变化后该图谱不再可读，撤销或删除后从所有读取路径消失。
- 若节点 FTS 表或触发器缺失，启动迁移会重建索引；备份校验会拒绝缺少图谱表、索引或触发器的数据库，并拒绝边指向缺失或跨图节点的数据库。
- v0.0.10 的发行证据按 `candidate-<commit>/run-<run-id>/<platform>/` 隔离，每个平台独立保存报告、日志、真实 subject 工件、manifest 与 `SHA256SUMS.txt`。采集成功、单项检查通过、平台验收与发行门禁是四个不同事实，不能互相替代。
- 最终兼容性矩阵由独立脚本从证据包、真实授权记录和 subject 摘要组装，并作为发行工件保存；证据不会写回冻结源码树，因此不会出现“提交证据导致候选 commit 改变、旧证据失效”的循环。
- 该章节仅描述开发中迁移，不代表 v0.0.10 已发布或已完成正式升级验收。

## 回滚

### 应用回滚

1. 停止新版本全部进程，保留当前 `data/` 和迁移备份供诊断。
2. 安装上一正式版本及对应版本资产，恢复**升级前**的完整 `data/` 备份；不要混用新版本数据库与旧版本程序。
3. 启动后确认版本、Schema 与核心 smoke，记录回滚原因和恢复点。

### 数据兼容边界

- 旧版本不认识的更高 Schema 会被拒绝；不能仅替换 EXE 后继续使用已升级数据库。
- Schema 5→6 会新增字段，Schema 6→7、7→8 与 8→9 会新增表。回滚到旧程序时应恢复旧备份，而不是删除新表或手改 `PRAGMA user_version`。
- 若升级后已创建新任务或写入新证据，先导出需要保留的内容；恢复旧备份会丢失这些后续写入。
- 自动 `pre-v*.sqlite` 备份只覆盖数据库，不包含全部上传、产物和密钥，不能单独替代完整 `data/` 备份。

## 历史：v0.0.4 → v0.0.5（Schema 3 → 4）

v0.0.5 引入 `console_profiles`、`analysis_plans`、`authorization_scopes`、`tool_installations`、`demo_runs` 和 `project_deletion_intents`，升级后预期版本 `0.0.5`、Schema 4。该节仅用于旧环境迁移；从 v0.0.5 及以后版本升级应按当前章节连续迁移到目标 Schema，不要停留在旧预期。
