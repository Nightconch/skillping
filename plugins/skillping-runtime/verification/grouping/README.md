# 每日归类验证

本目录验证每天一次的重分组、记录上限、当轮临界核对、编号纠错、摘要隐私和 6 版数据库迁移。检查使用真实 SQLite、实际 engine 和假的 `codex exec`，不发送在线模型请求。

从仓库根目录运行完整验证。

~~~powershell
rtk proxy node plugins/skillping-runtime/verification/grouping/run.mjs
~~~

已有编译输出时，可以从 Runtime 目录只运行实际代码检查。

~~~powershell
rtk proxy node --test scripts/check-grouping.mjs
~~~

`run.mjs` 将当前 `src` 复制到隔离目录编译，先运行干净基线，再运行八个成功编译的临时源码错误，最后重跑干净基线。每个错误必须触发指定的 `GROUP_*` 业务断言；编译错误、超时、无关异常或错误存活都报告 `incomplete`。`verification.json` 保存已核对源码的指纹，出现 `SOURCE_MAPPING_STALE` 后先重新核对下面的规则，再更新记录。

## 规则与源码对应

| 规则 | 源码 | 实际检查 |
| --- | --- | --- |
| 记录上限 | `grouping.selectRegroupInput`，`storage.beginRegroup` | 不超过上限时整理全部记录；超过时只整理最近的记录，记录都更早的组以卡片出现，更早的记录保持原组，卡片可以把新记录接到旧组。 |
| 编号延续 | `grouping.carryOverIds` | 卡片优先；其次按共享记录最多沿用旧编号；每个旧编号只用一次，一组拆开时只有一边沿用。 |
| 限制跟着工作走 | `grouping.inheritedFrom`，`storage.applyRegroup` | 新组持有旧组至少一半记录时继承永久静默、覆盖原因和基线静默；冷却同样继承。 |
| 推迟 | `storage.applyRegroup` | 有推荐正在搜索时不应用整理结果，当天可以再试。失效组的记录不参加整理。 |
| 后台不阻塞 | `engine.startRegroup`，`codex-worker.runCodexWorker` | 整理调用挂起时，这一轮照常暂存和记录；调用使用这一轮的模型；调用失败只记 `GROUPING_ERROR`，之后的记录照常。 |
| 当轮核对 | `storage.addRecord` 的 `nearGroups`，`engine.recordTurn` | 差一条达标的组在当轮出卡片；答组号后当轮带出推荐；答错组号可改正；答 `null` 不推荐。 |
| 编号纠错 | `engine.recordTurn` | 对调的编号返回 `UNKNOWN_TURN` 并写明这一轮的编号，不再静默忽略；超过改正次数后停止。 |
| 隐私 | `privacy.hasPrivateDetail`、`hasPromptExcerpt` | 筛简历这类涉及他人的工作照常记录；摘要里的邮箱返回 `PRIVATE_DETAIL`，照抄原话返回 `PROMPT_EXCERPT`。 |
| 迁移 | `storage.migrateFromVersion6` | 6 版的 Episode 变成记录并保留所属组；组的冷却、静默和推荐历史保留；旧表删除；迁移后当天需要一次整理。 |

## 临时源码错误及指定反例

| 临时错误 | 必须出现的业务反例 |
| --- | --- |
| `M_CAP_IGNORED` 忽略上限 | 超过上限仍整理全部记录，触发 `GROUP_CAP`。 |
| `M_CARRY_TWICE` 允许一个旧编号被用两次 | 一组拆开后两边同号，触发 `GROUP_CARRY`。 |
| `M_INHERIT_NONE` 不继承限制 | 合并后的组丢失静默和基线静默，触发 `GROUP_INHERIT`。 |
| `M_DEFER_IGNORED` 推荐进行中仍应用整理 | 整理没有推迟，触发 `GROUP_DEFER`。 |
| `M_NEAR_COUNT` 临界核对少算当前这一条 | 差一条达标的组不出卡片，触发 `GROUP_NEAR`。 |
| `M_WRONG_ID_SILENT` 编号对不上时静默忽略 | 填错编号没有可改正的错误，触发 `GROUP_WRONG_ID`。 |
| `M_PRIVATE_EMAIL` 不检查邮箱 | 带邮箱的摘要被保存，触发 `GROUP_PRIVACY`。 |
| `M_MIGRATION_DROPS_GROUPS` 迁移时丢掉所属组 | 迁移后的记录不再属于原组，触发 `GROUP_MIGRATION`。 |

这些错误只存在于隔离编译副本，用来证明检查能发现对应回归。

## 范围与限制

检查证明给定输入下的整理、上限和核对行为，不评价模型分得准不准。归类准确度、准时推荐和成本由 `eval-harness/` 用真实模型回放评测集衡量，记录上限在 8 倍、16 倍用户上的效果由 `eval-harness/grouping/` 的离线比拼衡量。

## 0.2.0 版本号（2026-12-01）

发布 0.2.0 时 `package-lock.json` 只改了根包版本，依赖不变。只更新了它的指纹，归类规则和反例不变。

## 限时暂停的源码同步

以 `75350ac` 为基准核对限时暂停。暂停检测与关闭检测一样立即终止正在进行的重新分组，后台调用的取消判断改为“检测开启且不在暂停期”。重分组、上限、继承和迁移规则不变。

## 0.2.1 版本号（2026-12-08）

发布 0.2.1 时 `package-lock.json` 只改了根包版本，依赖不变。只更新了它的指纹，归类规则和反例不变。
