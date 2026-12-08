# 推荐计数与控制规则验证

本目录验证每轮 `record_turn` 记录、当轮临界核对，以及 Runtime 的计数和控制行为。快速检查使用真实 SQLite 和实际 engine，不发送在线模型请求。

从仓库根目录运行完整验证。

~~~powershell
rtk proxy node plugins/skillping-runtime/verification/counting/run.mjs
~~~

已有编译输出时，可以从 Runtime 目录运行十一组实际代码检查。

~~~powershell
rtk proxy node --test scripts/check-counting-rules.mjs
~~~

`run.mjs` 将当前 `src` 复制到隔离目录，调用项目 TypeScript 编译器，先运行干净基线，再运行七个成功编译的临时源码错误，最后重跑干净基线。每个错误必须触发指定的 `COUNT_*` 业务断言。编译错误、超时、无关异常、错误存活均报告 `incomplete`。干净基线触发 `COUNT_*` 业务断言时报告 `code-finding`，夹具或执行异常仍报告 `incomplete`。

每次运行的 `report.json`、编译日志、TAP 反例和准确的源码替换保存在忽略的 `.work/run-*` 中。报告包含源码行号、指纹和隔离副本的重放命令。`verification.json` 保存已核对源码的指纹和提交。出现 `SOURCE_MAPPING_STALE` 后，需要重新核对下面的规则及场景，再更新对应记录。

## 计数状态

~~~mermaid
stateDiagram-v2
    [*] --> 记录
    记录 --> 无计数变化: follow_up 或 skip，包括续问和同项工作重试
    记录 --> 已有记录: 相同 task、turn
    记录 --> 已有记录: 同 task、规范化同工作区、相同文本
    记录 --> 未归组: record 的新请求
    未归组 --> 累积证据: 每日重分组或当轮核对归入某组
    累积证据 --> 等待更多证据: 记录或 task 任一门槛不足
    累积证据 --> 待推荐: 当轮核对归入、两个门槛均满足、两开关开启且无限制
    待推荐 --> 已取消: 任一开关关闭、反馈或限制
    已取消 --> 等待新工作: 重新开启
    等待新工作 --> 待推荐: 后续独立工作在当轮归入并仍符合当前门槛
~~~

`records` 每条对应一个提示，最多属于一组。计数使用 `COUNT(r.id)` 和 `COUNT(DISTINCT p.codex_task_id)`，两个门槛以 AND 连接。同一 task 里的多条独立记录会增加记录数，不会增加 task 数。每日重分组只改变归组，不排队推荐。

| 档位 | 独立记录 | 不同 task |
| --- | ---: | ---: |
| eager | 3 | 2 |
| balanced | 5 | 3 |
| cautious | 8 | 4 |

"会话"在该计数中对应 `codex_task_id`，`record_turn` 通过 `session_id` 提供这个标识。它不是模型 HTTP 会话，也不是消息数。

## 规则与源码对应

| 规则 | 源码 | 实际检查 |
| --- | --- | --- |
| 双维门槛及档位 | `config.RECOMMENDATION_PACES`，`storage.meetsThreshold`、`countsFor`、`meetsCurrentThreshold`、`queue` | 三档分别验证记录下界和 task 下界。有限矩阵枚举 记录=0..10、task=0..记录，共198个组合。SQLite 和 engine 均验证达到门槛才排队。 |
| 只在当轮归入时推荐 | `storage.assignToGroup`、`queue`、`claimOnce` | 重分组让记录达到门槛不排队、没有可领取项；下一次当轮归入的同类工作排队一次。 |
| 重复去重 | `addRecord` 的请求身份查询及同 task 文本查询 | 并发同 turn 提交只写一次。规范化同路径的同文本重试不新增记录。另一工作区或另一 task 可以独立计数。 |
| 续问与纠错 | `engine.recordTurn` | follow_up 和 skip 不保存工作。一次无效记录可纠正，纠正成功后重复提交 ignored。五次续问和纠错仍只有一条记录。 |
| 30天窗口 | `countsFor`、`currentEvidence`、`claimOnce`、`cleanup` | prompt.occurred_at 必须位于 `(now−30天, now]`，且 expires_at 严格大于 now。检查等于下界、下界前后1ms、未来请求、过期相等和相等后1ms。 |
| 跨项目 | `countsFor`、`claimOnce` | 不同工作区的同类记录计入同一组，达标那一轮在自己的工作区领取。 |
| 两个开关 | `engine.stagePrompt`、`recordTurn`、`control`，`storage.queue` | 四种开关组合。关闭检测不保存记录。关闭推荐继续计数但不排队，核对答复晚于关闭推荐时也不排队。关闭会取消待推荐，重开需要新的符合条件工作。一个开关保留另一个偏好。 |
| 限时暂停 | `config.pauseEndsAt`、`detectionActive`、`recommendationsActive`，`engine.control` 的 `pause_*` | 时长和“明天”“下周一”换算成结束时间，没说时长暂停到明天。暂停推荐照常记录但不排队，暂停检测不记录；到点自动恢复。开启推荐结束暂停，明确关闭不会自己恢复。暂停短语按控制处理，不记成工作。 |
| 档位持久化 | `engine.control` 的 `set_recommendation_pace` | 每档命令返回 ok，磁盘及新 config store 一致，新 engine 读取最后的 cautious。 |
| Workflow 反馈 | `engine.control`，`storage.relevantWorkflowIds`、`applyFeedbackOnce` | 五种反馈命令拒绝缺失、不存在、跨 task 和歧义引用，数据库保持不变。绑定引用可冷却、覆盖、重开、拒绝和失效。重开保留冷却，明确拒绝优先于覆盖或重开，失效取消已领取推荐并保留记录。 |

窗口场景在隔离数据库中保留过期哨兵请求，并用 DELETE trigger 使物理清理回滚。这样，领取必须依赖逻辑时间谓词，不能因为清理恰好删除了过期行而通过。这个场景对应源码中"物理删除失败时逻辑谓词仍具权威性"的约定。

## 临时源码错误及指定反例

| 临时错误 | 必须出现的业务反例 |
| --- | --- |
| `M_THRESHOLDS_OR` 把 AND 改为 OR | 未同时满足两个门槛时被允许，触发 `COUNT_THRESHOLDS`。 |
| `M_TASK_ROWCOUNT` 将不同 task 数改为行数 | 同一 task 的多次独立工作过早排队，触发 `COUNT_TASKS`。 |
| `M_RETRY_NEW_RECORD` 绕过同文本重试去重 | 规范化同工作区重试新增记录，触发 `COUNT_DEDUPE`。 |
| `M_WINDOW_INCLUSIVE` 将计数下界向前移1ms | 恰好30天前的记录仍被计数并领取，触发 `COUNT_WINDOW`。 |
| `M_RECOMMENDATION_OFF` 去掉 queue 的 enabled 检查 | 推荐关闭后才答复的核对仍然排队，触发 `COUNT_SWITCHES`。 |
| `M_PACE_NOT_PERSISTED` 忽略命令中的档位 | 返回和磁盘仍是原档位，触发 `COUNT_PACE_CONTROL`。 |
| `M_REOPEN_DROPS_COOLDOWN` 在重开覆盖状态时清空冷却 | 仍有效的冷却丢失，触发 `COUNT_FEEDBACK`。 |
| `M_PAUSE_IGNORED` 推荐开关不看暂停 | 暂停期间仍排队推荐，触发 `COUNT_PAUSE`。 |
| `M_PAUSE_FOREVER` 暂停不会到点结束 | 结束时间之后检测仍不恢复，触发 `COUNT_PAUSE`。 |

上述错误只存在于隔离编译副本。它们验证检查能发现对应回归，不表示当前产品存在这些缺陷。生产代码和业务断言保持原样，结束时再次核对源码及断言文件指纹。

## 范围与限制

这组检查采用有限阈值矩阵和真实 SQLite，不新增 TLA+ 模型。两个计数维度没有需要额外穷举的并发状态机，重复写入由 SQLite 唯一键和事务承担，选定并发场景由实际代码检查。该选择不提供无限 task、任意调度或整个 TypeScript 实现的形式化证明。

续问、同项重试、格式或要求变更由模型以 `follow_up` 表达。验证向入口提交这个现行协议结果，不证明在线模型能正确识别所有自然语言续问；这部分由 `eval-harness/` 用真实模型衡量。

推荐完成、web 超时、失败重试、完成后的 cooldown 和 baseline silence 的验证属于相邻的推荐生命周期检查。本目录另行检查反馈冷却及其与覆盖和拒绝的关系。这里的时间变化、Key、数据库和控制命令只作用于新建隔离目录，不读取本机真实 SkillPing 数据。

本次集成同步至 `d153fcf1c18fb061f6cb78be7f9193bf4efb46b8`。相对最初源码，只有配置原子替换的有限 Windows 重试发生变化。它仍在原有写锁内等待，不改变档位、开关、计数、scope 或模型配置内容。已核对上述调用与持久化断言，因此计数规则及七个指定反例保持原义。源码指纹和匹配统一按 UTF-8 LF 计算；每次运行另外比较原始源码及断言文件字节。它兼容既有 CRLF 文件和隔离换行检查，仓库新检出仍按 `.gitattributes` 使用 LF。

随后依赖升级的边界行为核对和 lockfile 同步依据见 [依赖更新记录](../DEPENDENCY-UPDATE.md)。最新同步提交和指纹以 `verification.json` 为准，计数规则、有限矩阵和原有七个指定源码错误保持原义。完整验收补充上述 Workflow 反馈检查和第八个指定源码错误，产品源码及其指纹保持不变。

## 分批匹配的源码同步

本次以 `343a9e4b9695f222e8b76427b2d8b28760402f75` 为基准核对未提交差异。实时 v6 先冻结全部候选，通过 Sqwish 完整扫描或主模型渐进复核，再完成所需终审，最后原子增加最多一个 Workflow 的贡献。中间工作记录可以存在，但没有 `episode_workflows` 关联，因此不增加 Workflow 的两个计数。forming 或旧原型版本达到门槛时，当前贡献先作为 proposed 参与复核。

distinct episode、distinct task、AND 门槛、时间窗口、scope 和推荐控制的定义不变。实际 v6 夹具现在用注入的确定性 `same` 回答完成主模型扫描及证据终审，再检查原有计数边界，禁止在线模型请求。反馈歧义夹具显式保留一条历史多关联记录；新路径不再接受多 ID 匹配结果。

单一归属、全集扫描和完整快照新增独立的 [匹配模型及源码变体](../matching/README.md)，本目录保留原有八个可编译错误及指定断言。`sync_commit` 是审阅基准，`sync_note` 说明当前源码含未提交修改，源码指纹锁定实际审阅版本。

## 每日归类的源码同步（2026-11-30）

每轮提取 v6、复核 v3 和逐轮匹配已替换为 `record_turn` 记录、每日重分组和当轮临界核对。计数改为按 `records` 统计，门槛、窗口、去重、开关、档位和反馈的含义不变。`M_TASK_ROWCOUNT`、`M_WINDOW_INCLUSIVE` 和 `M_RECOMMENDATION_OFF` 的锚点改到新的计数和排队代码；`M_RETRY_NEW_EPISODE` 更名为 `M_RETRY_NEW_RECORD`。分组不再有项目作用域，原 `M_PROJECT_CROSS_SCOPE` 及其 scope 检查随之删除，改为检查不同工作区的记录计入同一组。重分组、上限、继承和迁移由 [归类验证](../grouping/README.md) 负责。

## 0.2.0 版本号（2026-12-01）

发布 0.2.0 时 `package-lock.json` 只改了根包版本，依赖不变。只更新了它的指纹，计数规则和反例不变。

## 限时暂停的源码同步

以 `75350ac` 为基准核对限时暂停。检测和推荐的放行条件改为“开关开启且不在暂停期”，开关含义、计数、门槛和档位不变。新增限时暂停规则和两个指定源码错误，原有八个错误的锚点不变。

## 0.2.1 版本号（2026-12-08）

发布 0.2.1 时 `package-lock.json` 只改了根包版本，依赖不变。只更新了它的指纹，计数规则和反例不变。
