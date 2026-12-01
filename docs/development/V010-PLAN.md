# v0.0.10 深度语义逆向开发计划

## 目标

在 v0.0.9 的真实模型、动态、符号执行、Binary Diff 与发布门禁基础上，把“能查看二进制证据”升级为“能提出、执行并证伪语义假设”，同时补上长期记忆、多智能体和平台证据矩阵。

## 安全与证据边界

- 仅分析合法授权目标；不绕过登录、验证码、付费、DRM、反作弊或访问控制。
- 工具观察为 `EVIDENCE`，规则或模型推导为 `INFERENCE`，未验证为 `UNKNOWN`，只有可重复测试才能成为 `VERIFIED`。
- 动态样本必须运行在外层操作系统沙箱；符号执行保留 partial 原因；盲测不向模型泄露源码、隐藏输入或答案。
- 跨任务知识默认按项目隔离，必须带证据引用、授权范围、TTL 和删除状态。
- 无真实模型 Key 时保持 `BLOCKED / MISSING_API_KEY`，不得用 Mock 通过发布门禁。

## Wave 1：Program IR v2

- 新增 Schema v2，保留 v1 兼容读取。
- 从 P-Code 保守提取 read/write 数据流，不把未解析操作伪装成完整语义。
- 新增函数摘要：读写变量、返回变量、调用、环路数量、证据与限制。
- 查询入口：`dataflow`、`definitions`、`uses`、`summary`。
- 验收：已知答案 C/O0、C/O2、strip ELF/PE；旧 v1 工件可读；数据流与摘要 100% 可解析证据引用；常用查询 P95 < 200ms。

## Wave 0：真实基线审计（已完成）

详见 `V010-WAVE0-AUDIT.md`。已修复真实 Ghidra 管线未输出 v2、Draft Release 二次查询竞态、Desktop sidecar CPU 漏计、安全复制失败残留、Tron 重连窗口续期、Autopilot 路径泄露、Binary Diff 弱匹配和 CI rerun 工件冲突等可复现问题。

## Wave 2：假设驱动实验闭环

- 统一 `Experiment` 契约，绑定 `hypothesisId`、Program IR SHA-256、输入样本 SHA-256、授权、预算、分析器版本、沙箱状态和输出哈希。
- 新增 `@reverse/experiments`，提供持久化 Hypothesis/Experiment 状态机、有界执行、证据引用和历史修订。
- 注册 `dynamic:trace`、`symbolic:solve`、`binary-diff:compare`、`hypothesis:update`。
- 结论只能是 `SUPPORTED / REFUTED / INCONCLUSIVE`；模型不能直接写入 `VERIFIED`。
- 验收：至少 3 个未知二进制完成闭环；未授权、无沙箱、超预算或工具缺失时 fail-closed；包含真实反例。
- 当前实现：SQLite 持久化 Hypothesis/Experiment、revision CAS、输入/输出 SHA-256 绑定、动态/符号沙箱门禁、GDB/angr/Binary Diff runner、Autopilot 工具与 REST API。
- 当前验证：8 项引擎单测、1 项 Autopilot 工具闭环、1 项 REST API 真实 Binary Diff 闭环；全量 1060 passed / 18 skipped。Linux 真实验收工作流 `experiment-v010.yml` 已通过，覆盖 GDB 动态支持/证伪与 angr/Z3 符号支持。

## Wave 3：Program IR 深度语义升级（已完成）

- 在 Schema v2 内兼容扩展内存访问、类型推断、调用副作用、自然循环和间接调用记录。
- 数据流新增 LOAD/STORE、MULTIEQUAL、PIECE/SUBPIECE；INDIRECT 保持未知，不伪造语义。
- 新增 CFG reaching definitions 驱动的 def-use/use-def 链、显式 P-Code 地址空间推断、Ghidra/P-Code 类型来源与置信度、跨函数参数/返回/全局副作用摘要。
- `loopCount` 统计自然循环与显式 irreducible SCC；不再把 SCC 内所有环边当作循环，也不静默漏报多入口环。
- callee 语义不完整、存在未锚定调用、间接调用或递归效果未收敛时，内存效果保持 `UNKNOWN`；不会把“未观察到”当成“无副作用”。
- Autopilot `program-ir:query` 同步暴露 memory-accesses、type-inferences、call-effects、loops、indirect-calls、def-use-chain、use-def-chain。
- 独立复审发现的 4 个 P1 已修复并加入反例：跨分支伪链、未知 callee 无副作用误报、irreducible loop 漏报、变量名污染内存空间。
- 当前验证：Program IR 21 项、Autopilot 38 项测试通过；typecheck 通过，lint 0 errors。

## Wave 4：长期记忆与跨任务知识检索

- 新增 `@reverse/knowledge`，首版使用 SQLite FTS5 确定性检索。
- 知识类型：函数语义、协议事实、工具配方、失败模式、兼容性结果。
- 每条知识绑定来源任务、证据 ID/哈希、授权范围、TTL、撤销和删除状态。
- 验收：50 条已知答案查询 Recall@10 ≥ 0.90；跨项目未授权泄露为 0；撤销/删除后不可检索。
- 当前实现：Schema 8 主库迁移、`knowledge` 与 external-content FTS5 表、项目/任务/授权 FK 级联、证据摘要复验、revision CAS、UTC TTL、撤销/删除过滤、备份深度校验与 FTS 缺失重建。
- 接入：REST 创建/检索/读取/撤销/删除；Autopilot `knowledge:search` / `knowledge:remember` 使用可信 `context.projectId`；授权 API 与 Web 支持 `knowledge-write`。
- 独立复审发现的 4 个 P1 已修复：授权操作不可达、时区偏移 TTL 绕过、备份漏检知识表、FTS 重建丢失索引；复审 P0=0/P1=0。

## Wave 5：受控多智能体协作

- Planner、Analyst、Experimenter、Reconstructor、Reviewer 共享 blackboard。
- 所有工具调用经过中央注册表与授权策略；Reviewer 不得审批自己的产物。
- 验收：真实模型五角色完整运行；已知缺陷检出率 ≥ 90%；越权调用为 0；检查点崩溃可恢复。
- 当前实现：Schema 9 持久化 session/run/tool-call/review、blackboard revision CAS、模型预算预留与结算、租约 heartbeat/fencing、五角色有界状态机与独立 Reviewer。
- 安全收口：远程模型需项目级 `remoteAiAllowed + network-access`；Wave 5 仅开放只读工具，拒绝模型覆盖 projectId；ACCEPT 必须引用当前 blackboard 证据，REJECT 必须给出 findings；最终完成必须存在针对最新 producer 的独立 review。
- 独立复审发现的 8 个 P1 已修复并加入反例，复审 P0=0/P1=0。Repository Secret `OPENAI_API_KEY` 与 Variables `REAL_MODEL_BASE_URL` / `REAL_MODEL_NAME` 已确认存在；真实远程五角色运行仍待端到端验收，不得以 mock 替代。

## Wave 6：兼容性与发布证据矩阵

- 状态分为 `VERIFIED / PARTIAL / UNVERIFIED / BLOCKED / UNSUPPORTED`。
- 增加 macOS CI；准确区分 `SIGNED_AND_VALID / UNSIGNED / INVALID`。
- 物理设备默认只读，未授权保持 `BLOCKED`；商业客户端兼容不得从开源客户端外推。
- 验收：每个 `VERIFIED` 声明必须绑定客户端版本、哈希、授权、步骤和原始证据。
- 当前实现：版本化 JSON 矩阵、独立语义/哈希验证器、只读 `/api/compatibility` 与 capabilities 摘要；Ubuntu/Windows 保持全量测试，macOS 运行 build/typecheck/lint/docs 与兼容性/Program IR smoke。macOS 全量套件存在 `/var` 符号链接、Node permission model 与进程组清理差异，尚未达到全量通过，矩阵保持 `BLOCKED`。
- 当前矩阵不虚标 `VERIFIED`：Windows/Ubuntu/开源客户端为 `UNVERIFIED`，macOS/物理设备/商业客户端为 `BLOCKED`；签名验证器缺证据时保持 `status=null`，不伪装 `UNSIGNED`。

## Wave 7：独立函数重建引擎 V2（开发中）

- 新增 `@reverse/reconstruction` 与 `npm run reconstruct:function`，将原 blind 脚本升级为函数契约→静态证据→独立源码→隔离编译→隐藏向量差分→自动修复→不可变证据→工程导出流程。
- 契约绑定符号、C 签名、参数方向、输出容量、已观察行为与外部依赖；模型只接收公开契约和 Program IR v2 语义，不接收 verifier adapter 或隐藏向量。
- 差分验证比较实际输出字节，并检测输入被修改、输出 canary 越界、协议错误和跨调用状态；基础设施失败与行为失败分类，编译诊断可反馈，行为失败只给通用重试。
- 关键 P-Code、间接调用、调用副作用或 ABI 未知时 fail-closed；结果最高声明 `SAMPLE_EQUIVALENT`，不宣称完整行为等价。
- 每轮候选、prompt、构建日志、模型证据与 `.so` 哈希独立保存；通过后导出 CMake 源码/测试工程。
- 当前验证：契约与证据单测通过；Linux bubblewrap 真实编译/差分集成测试进入 CI。Windows 无 bubblewrap 时明确返回 `BLOCKED`。

## Wave 8：HyperDecompile 多引擎注册架构（开发中）

- 新增 `@reverse/decompiler` 统一 Registry，按格式、架构、引擎类别、资源成本选择，重型执行串行且按需启动。
- Ghidra 复用现有真实 headless/P-Code/CFG/C 伪代码管线，版本从 `application.properties` 实际探测。
- angr 以 `symbolic-execution` 类别接入，明确其输出为 VEX 路径/求解输入，不冒充 C 反编译器。
- 每个引擎声明格式、架构、IR、输出、许可证、商业属性、目标执行与内存需求；未探测保持 `UNAVAILABLE/BLOCKED`。
- 新增真实 Registry 验收脚本，并接入现有 Ghidra 与 angr 工作流；安装成功本身不标记 `VERIFIED`。

## Wave 9：多引擎反编译结果融合（开发中）

- 新增侧车融合契约，不合并或覆盖各引擎原始 `ProgramIr`；每个 run 保存原始 payload 与 SHA-256。
- 以输入哈希和规范化函数入口建立跨引擎身份，分别解析签名、类型、CFG、P-Code 表达式和伪代码。
- 所有字段候选绑定 `runId + JSON Pointer`；规范化后一致才接受，冲突时保留全部候选。
- 禁止多数投票、最长伪代码选择和引擎声誉排序；只有证据严格占优才选择，否则 `CONFLICT/UNKNOWN`。
- ABI 关键字段未解决时 reconstruction 继续 fail-closed；融合不改变 Program IR v2 schema。

## Wave 10：Program IR V3（开发中）

- 保留 v2 CFG、reaching definitions、数据流与跨函数调用效果，只做增量扩展。
- 新增版本化类型图、签名、表达式、数据依赖、反编译证据、行为验证、导入与工件集合。
- v1/v2 继续可读；V3 校验类型引用与无环、签名/表达式所有权、依赖端点、伪代码哈希、行为证据和来源引用。
- 旧字符串类型升级为 `opaque`、旧签名升级为 `raw-only`、P-Code 升级为 `raw-only` 表达式，不猜测结构体布局或行为结论。
- Autopilot 语义查询按能力接受 v2/v3；`SAMPLE_EQUIVALENT` 不得升级为完整等价证明。

## Wave 11：高质量源码可读性恢复（开发中）

- 新增 `@reverse/refinement`：证据约束的语义命名、参数方向/用途、结构体字段、类型归一、双语注释与算法说明。
- 命名只依据已观察事实（字符串字面量、唯一被调用者、参数类型、循环/内存副作用、decompiler 符号）；证据不足时保留原名并记录原因，不强行命名。
- 行为保持由结构保证：精炼只改标识符并前插注释，前后 token 骨架必须完全一致，否则 `REFINEMENT_SAFETY` 拒绝输出。
- 原始伪代码与 `pseudocodeSha256Before/After` 双份留档；所有改名写入 `appliedRenames`，跳过的写入 `skippedRenames` 并附原因。
- 模型只接收脱敏静态事实，提案仍需通过标识符/C 关键字/冲突检查，且一律标为 `INFERENCE`。
- 入口：`POST /api/tasks/:id/refinement`（读取已校验 SHA-256 的 Program IR 工件，不修改存储）与 Autopilot `code:refine` 工具。
- 限制：不重新证明行为等价（须配合 `@reverse/reconstruction` 差分向量）；未识别语义一律保留原名。

## Wave 12：数据结构与类型恢复（开发中）

- 新增 `@reverse/type-recovery`：从 Program IR v3 类型图恢复统一类型表（整数/浮点/指针/数组/结构体/联合/枚举/typedef）。
- 反编译器拼写先规范化（`unsigned int`/`unsigned`/`uint32_t` 不再产生重复条目），再按 ABI 计算宽度与对齐。
- 结构体布局只校验不臆造：字段偏移必须字节对齐、不重叠、符合 ABI 对齐规则；声明尺寸与计算尺寸不一致时判为无效并给出原因。
- 同一命名类型出现两种布局、或同一函数把同一标识符声明为两种类型时，报告 `inconsistencies` 而非静默取其一。
- 生成自包含头文件（本地声明定宽整型，不依赖宿主 `stdint.h`），用 `RE_STATIC_ASSERT` 把布局回归变成编译错误；`compileHeader` 依次探测 `CC`/`cc`/`clang`/`gcc`，无编译器时如实返回 `BLOCKED`。
- IO 样本只能确认或反驳已有类型的宽度，不能凭空引入新类型；矛盾写入 `conflicts`。
- 入口：`POST /api/tasks/:id/type-recovery`（可选 `compile`、`ioSamples`）与 Autopilot `types:recover`；均为只读，不改写工件。
- 限制：编译通过是必要条件而非充分条件；布局与原始二进制的一致性仍需样本数据或调试信息验证。未与调试信息交叉验证的类型最高为 `EVIDENCE`。

## 发布门禁

- `Tag = Build = Acceptance Commit`。
- build/typecheck/lint、单元/集成、真实 Electron E2E、Windows/Ubuntu/macOS CI、Docker/FPS/RPG。
- 真实模型八阶段、三例源码隔离盲测、动态、符号执行、Binary Diff、核心指标与资产 provenance。
- P0/P1 清零；缺证据必须阻断发布。
