# 代码索引

原件字段的[本机读取命令](../06-workbench/server/source-read.mjs)和[坐标计划校验](../06-workbench/server/source-read-plan.mjs)供银行、发票、旧账和增值税申报表共用。格式与实际业务入口见[原件读取调用链](AGENT-ARCHITECTURE.md#从原件定位业务字段)。

金额尺度在本机按原件声明复核。共用测试同时覆盖万元、分、外币、商品单位和元的小数精度。各领域再核对对应的主体、期间和金额列。[金额单位对照测试](../06-workbench/test/source-money-unit.test.mjs)

| 读取对象 | 本机取值与业务验证 | 可复验的测试 |
| --- | --- | --- |
| 银行结单 | [结单读取](../06-workbench/server/bank-statement-source.mjs)、[账号归属](../06-workbench/server/bank-statement-account.mjs)、[离线账前资料](../06-workbench/server/bank-material-read-plan.mjs) | [字段与错位](../06-workbench/test/bank-statement-read-plan.test.mjs)、[终端导入和账库读回](../06-workbench/test/bank-statement-cli.test.mjs) |
| 发票票头与明细 | [发票字段](../06-workbench/server/invoice-read-plan.mjs)、[离线资料](../06-workbench/server/offline-material-adapters.mjs)、[交付复核](../06-workbench/server/delivery-stock-invoices.mjs) | [原件、金额与归属](../06-workbench/test/invoice-read-plan.test.mjs)、[逐行复核](../06-workbench/test/delivery-invoice-read-plan.test.mjs) |
| 旧账 | [旧账字段、固定计划与导入](../06-workbench/server/legacy-read-plan.mjs) | [原件、宿主导入与实际分录](../06-workbench/test/legacy-read-plan.test.mjs) |
| 一般纳税人增值税申报表 | [原表坐标、合并范围、表名与纳税人和所属期核对](../06-workbench/server/return-read-plan.mjs)、[每笔金额的单位依据与整数分换算](../06-workbench/server/return-money-units.mjs)、[逐栏账面差额与缺证待核](../06-workbench/server/delivery-vat-review.mjs) | [平行表头、声明归属与单位冲突](../06-workbench/test/return-read-plan.test.mjs)、[制单、复核与归档](../06-workbench/test/period-delivery.test.mjs) |

在 `06-workbench` 运行 `node --test test/finance-mcp-builtin-auxiliary-queries.test.mjs`，可对照工作台与宿主的核算对象、分录、余额及往来，核验原回执与最新查询各自的金额。[四项辅助查询专项](../06-workbench/test/finance-mcp-builtin-auxiliary-queries.test.mjs)

宿主的科目、期初、资产、辅助核算写入经工作台门面调用原领域逻辑；凭证与期末操作复用同一连接与原审计回执。运行 `node --test test/finance-mcp-bound-writes.test.mjs test/finance-mcp-voucher-period-writes.test.mjs` 可核对旧工作台、内置宿主及重启后的记录。[基础资料写入](../06-workbench/test/finance-mcp-bound-writes.test.mjs) · [凭证与期末写入](../06-workbench/test/finance-mcp-voucher-period-writes.test.mjs)

`node --test test/finance-mcp-import-owner.test.mjs test/workspace-database-lifecycle.test.mjs` 通过真实宿主和工作台验证建账、旧账导入与增量导入，覆盖企业归属、预检、冷启动和重复提交。[建账归属](../06-workbench/test/finance-mcp-import-owner.test.mjs) · [账库生命周期](../06-workbench/test/workspace-database-lifecycle.test.mjs)

增量导入重试时，内置宿主核对原调用打开的账库，导入模块按原操作号与批次核验成功回执。专项测试分别核对原操作号、同批次的新操作号及 SQLite 中实际写入的记录。[原调用核验](../06-workbench/server/finance-builtin-import-receipt.mjs) · [增量导入重试专项](../06-workbench/test/finance-builtin-import-receipt.test.mjs)

`finance-mcp-context-errors.test.mjs` 从真实宿主入口验证原始编号写法、请求长度、模型参数预算、令牌和绑定企业。模型在原始参数通过检查后使用宿主的绑定范围，工作台通过启动回执声明可核验的查询范围。[请求边界回归](../06-workbench/test/finance-mcp-context-errors.test.mjs) · [模型入口](../06-workbench/server/finance-model-entry.mjs) · [工作台启动回执](../06-workbench/server/workbench-endpoint-binding.mjs)

[旧工作区和令牌导入回归](../06-workbench/test/finance-mcp-bound-import-http.test.mjs)从真实 stdio 发起建账重放与增量追加，读回同一企业的已入账凭证和审批操作号，检查同实例账库副本、他企批次及旧工作台的拒绝。

宿主在启动时固定账库与企业账套，切换企业需开新进程。[宿主分派](../05-reconstruction/codex/mcp/finance-mcp/server.mjs)通过[内部门面](../06-workbench/server/finance-mcp-facade.mjs)执行九项[账簿与复核查询](../06-workbench/server/finance-builtin-queries.mjs)。[查询线程](../06-workbench/server/finance-builtin-query-worker.mjs)在同一事务内验证批次归属并读取领域结果。[双账库与双账套回归](../06-workbench/test/finance-mcp-bound-queries.test.mjs)核对新进程、离线查账、历史参数，以及旧配置和带令牌的连接遇到同号异库时的拒绝。

[工作区账库身份](../06-workbench/server/workspace-database-identity.mjs)从原业务会话和首次登记的 `.finance/database-binding/identity.json` 核对实际 SQLite 连接。Web 和宿主并发首次采用同一库时，工作区只发布一份身份记录。[首次新建与接续说明](../05-reconstruction/codex/hosts/START-HERE.md)

在 `06-workbench` 运行 `node --test test/workbench-launch-binding.test.mjs test/workspace-database-lifecycle.test.mjs test/finance-host-offline-correction-restart.test.mjs`，可从实际 Web、宿主和 SQLite 核对新建、缺库、错库、并发首次查询及离线入账后的重启。[生命周期回归](../06-workbench/test/workspace-database-lifecycle.test.mjs)

在生成工作区时选择内置后端后，宿主查询目录经内部门面调用[本机目录执行](../06-workbench/server/finance-builtin-query-catalog.mjs)。[四宿主启动说明](../05-reconstruction/codex/hosts/START-HERE.md) · [目录路由回归](../06-workbench/test/finance-mcp-builtin-catalog.test.mjs)

[启动绑定](../06-workbench/server/workbench-launch-binding.mjs)读取工作区配置。[工作台入口](../06-workbench/server/server.mjs)取得端口后才加载[HTTP 业务依赖](../06-workbench/server/workbench-http-services.mjs)，并把打开的文件标识写入[本机启动回执](../06-workbench/server/workbench-endpoint-binding.mjs)。两个宿主账套查询经内部门面调用[只读上下文](../06-workbench/server/finance-builtin-context.mjs)。[启动冲突回归](../06-workbench/test/workbench-launch-binding.test.mjs) · [工作台与宿主双向读回](../06-workbench/test/finance-mcp-builtin-context.test.mjs)

MCP 运行源码进入工作台的唯一导入目标是[内部门面](../06-workbench/server/finance-mcp-facade.mjs)。它提供[信封校验](../06-workbench/server/finance-model-envelope.mjs)，按需加载[目录合同](../06-workbench/server/finance-mcp-catalog.mjs)及[服务分派所用的绑定](../06-workbench/server/finance-mcp-service.mjs)。在 `06-workbench/tools/dependency-cycles` 安装开发依赖后，运行 `npm run check:mcp-boundary`，同时检查零环、MCP 深层导入和工作台服务对 MCP 的反向导入。[门禁实现](../06-workbench/tools/dependency-cycles/check.mjs)

普通凭证自主更正使用[工具合同](../06-workbench/server/voucher-correction-contract.mjs)、[原件复核](../06-workbench/server/voucher-correction-proof.mjs)和[实际入口验收](../06-workbench/test/voucher-correction-mcp.test.mjs)。现场配置及业务操作见[自主更正说明](../plugins/finance/skills/reconciliation/references/voucher-correction.md)。

月度抵扣的会计交接由 [vat-period-handoff.mjs](../06-workbench/server/vat-period-handoff.mjs) 生成，本机报告由 [vat-handoff-html.mjs](../06-workbench/server/vat-handoff-html.mjs) 排版，后续会话通过 [期间复核](../06-workbench/server/finance-period-review.mjs) 取回。

换月时由[宿主会话绑定](../05-reconstruction/codex/hosts/shared/business-session-binding.mjs)核定本账套的调用目录，实际记录和资料整理使用绑定回执的 `auditDir`。[跨工作区交接回归](../06-workbench/test/vat-handoff-mcp.test.mjs)覆盖次月分页查回以及沿用旧目录。

从任务定位入口与测试；行为、规则和支持范围直接查看对应源码及工具契约。当前需求在 [Issues](https://github.com/huxiaoyang-code/taxes-agent/issues)，未完工作参见 [#76](https://github.com/huxiaoyang-code/taxes-agent/issues/76) 及相关 Issue / PR。

科目明细账的[发现列表与旧名兼容](../05-reconstruction/codex/mcp/finance-mcp/direct-tool-catalog.mjs)由[四宿主配置及真实 stdio 回归](../06-workbench/test/finance-host-config.test.mjs)和[绑定账套的金额核对](../06-workbench/test/business-memory-domain.test.mjs)覆盖。

财税 Skill 的主入口和辅助参考见[业务技能目录](../plugins/finance/README.md)。四宿主使用同一份[任务入口指引](../05-reconstruction/codex/hosts/shared/task-routing.mjs)区分银行原件对账与流水导入、匹配。[凭证清单回归](../06-workbench/test/query-catalog-discovery.test.mjs)覆盖新旧目录可见性、查询金额、调用记录和账套隔离。

## 当前 direct 默认调用链

整期送审从 [period-delivery.mjs](../06-workbench/server/period-delivery.mjs) 进入。[账库与资产负债表](../06-workbench/server/delivery-books-review.mjs)、[库存](../06-workbench/server/delivery-stock-review.mjs)、[增值税](../06-workbench/server/delivery-vat-review.mjs) 读取同版证据，[本机复核包](../06-workbench/server/delivery-release.mjs) 只发布通过的版本。完整记录按绑定保存在本机；默认工具回执只包含结论及有界的变化摘要。

[凭证返工回归](../06-workbench/test/delivery-voucher-rework.test.mjs) 从已过账的错误科目走正常授权更正入口，验证沿用旧报表会继续退回，再从新账库重出报表并由独立角色发布。

[库存票行账载归属](../06-workbench/server/delivery-stock-expense-proof.mjs) 核对原票与已过账凭证，分别指出已查实的入账科目和仍缺的库存依据。[归属与反例测试](../06-workbench/test/delivery-stock-expense-proof.test.mjs)

一般纳税人原表支持有主体、期间、栏次、项目和一般项目本月数的原始 CSV，以及可定位到相同表头的文本 PDF。PDF 读取用宿主配置的 Python 或系统 Python 3.11+ 及 pdfplumber。无法解析、即征即退另有发生等情形保留待核。已受理的原表、交付底稿与会计账载值分别取数。[字段复核测试](../06-workbench/test/delivery-vat-review.test.mjs)

工具列举及调用见 [MCP 服务](../05-reconstruction/codex/mcp/finance-mcp/server.mjs)。六项分支合同由 [stdio 正反例](../06-workbench/test/mcp-listed-contracts.test.mjs) 检查。发布前在 `06-workbench` 运行 `npm run check:claude-direct -- --claude-cli "<已安装 Claude Code 的可执行文件或 JS 入口绝对路径>"`，用宿主的 `mcp_status` 对照 direct 工具全名。[宿主检查脚本](../06-workbench/scripts/claude-direct-discovery.mjs)

会计交接由 [vat-period-handoff.mjs](../06-workbench/server/vat-period-handoff.mjs) 汇集原件、官文、税额与两套方案，[账簿读取](../06-workbench/server/vat-handoff-books-worker.mjs) 取已过账凭证、银行匹配和四张报表。交接回读、变更和独立文件校验见 [stdio 验收](../06-workbench/test/vat-handoff-mcp.test.mjs)。

抵扣规划的客户约定、历史累计、调整回执、预缴与收付按月在 [vat-planning-ledgers.mjs](../06-workbench/server/vat-planning-ledgers.mjs) 核算。单月和累计税负使用可比销售额和预缴前应纳额，账前入口也按此口径显示。

- 月度进项方案的来源合同、按决策日取数及跨月计算依次见 [vat-planning-contracts.mjs](../06-workbench/server/vat-planning-contracts.mjs)、[vat-planning-evidence.mjs](../06-workbench/server/vat-planning-evidence.mjs) 和 [vat-planning.mjs](../06-workbench/server/vat-planning.mjs)。实际 stdio 入口的合成回归见 [vat-planning-mcp.test.mjs](../06-workbench/test/vat-planning-mcp.test.mjs)。

三个中国化工作流及其模板、角色和示例由 [tax-review](../plugins/finance/skills/tax-review/SKILL.md) 维护。用[上游文件对照](../plugins/finance/SOURCES.md)查迁移来源，用[宿主回归](../06-workbench/test/finance-host-config.test.mjs)查旧资源名兼容。

日常走业务 Skill、宿主文件能力和财税工具。MCP 业务与计算自动记录，账套口径直接由宿主通过本机 Markdown 接续。下方条目可继续定位原生实现与验证。

- 默认中文业务插件：[plugins/finance](../plugins/finance/README.md)，包含九个 Skill、共享与税务参考、官方 manifest/MCP 配置、[许可来源](../plugins/finance/SOURCES.md)；结构、真实合同与 MCP 全文读取验证：`plugins/finance/tests/structure.test.mjs`，已接入 `test-all.mjs`。
- 账套口径与格式：[账套记忆 Skill](../plugins/finance/skills/company-baseline/SKILL.md)及[宿主手册](../05-reconstruction/codex/hosts/BUSINESS-MEMORY.md)。每个账套一份本机 `MEMORY.md`，按已确认口径和适用期填写统一结构，修改后读回验证。
- 宿主原件读取：[原件读取参考](../plugins/finance/skills/company-baseline/references/material-adaptation.md)。账前 `finance-prebook-input/2` 接收带实际原件位置的 `observedValue`，既有计算流程需要结构化取数时可按合同使用 `finance_baseline_materials`。
- 合成资料适配：[material-intake-e2e.test.mjs](../06-workbench/test/material-intake-e2e.test.mjs) 提供混合格式资料、旧 XLS GBK 对照与结构化材料入口的验证参考。
- 既有材料结合与分页：[business-baseline-materials.mjs](../06-workbench/server/business-baseline-materials.mjs) 按实际账套和原件出处接收本机观察，[business-baseline-projection.mjs](../06-workbench/server/business-baseline-projection.mjs) 按工具合同给出分页和按需税负或计算投影。

- 规范事实本机取数：[business-baseline.mjs](../06-workbench/server/business-baseline.mjs) 的 `resolveBaselineCalculationFacts`，入口／SHA／格式由 materials 的 `calculationReader` 披露，不注册原值 MCP；[finance-calculation.mjs](../06-workbench/server/finance-calculation.mjs) 父进程装配本机 `input.financeContext`。JS 子脚本按真实材料引用／scope／SHA 取规范值并计算，reader／来源摘要写派生底稿，MCP 只给执行与产物引用，不能回显原值／本机上下文给模型。
- 整期入口：[tax-period/SKILL.md](../plugins/finance/skills/tax-period/SKILL.md)，按实际产物选五阶段并复用既有专项技能；合法方案、租赁口径和税后现金参考在同目录 references。单项任务不强制整期流程。
- [共享宿主路由](../05-reconstruction/codex/hosts/shared/task-routing.mjs)用于 Pi 启动提示、Claude CLAUDE.md、ZCode AGENTS.md 和 dsh 启动包装。direct MCP 在 `initialize` 的 `instructions` 中提供同一整期路由，供按[示例](../05-reconstruction/codex/config.toml)注册的 Codex 等客户端接收。
- 企业方法记忆：`06-workbench/server/business-memory-storage.mjs`（不可变版本/案例、组件迁移、只读/备份恢复、整账级联）、`business-memory-bootstrap.mjs`（初始化及live只读来源观察）、`business-memory-contracts.mjs`（objectScope/JSON匹配及参数合同）、`business-memory.mjs`（摘要/方法/案例/候选/按版本执行、对象匹配及有效区间）、`06-workbench/scripts/review-business-method.mjs`（本机TTY选择，展示受影响版本，不接受模型自批）。direct MCP工具名与实际合同见 `direct-tools.mjs`，企业scope由 `direct-finance-target.mjs` 从实际DB推导。
- 企业历史自动接续：`05-reconstruction/codex/mcp/finance-mcp/server.mjs` 的 `executeRecordedTool` 核已绑定普通计算scope、原生写成功同步，以及完整计算/方法执行记录落盘后的后台同步；`06-workbench/server/finance-direct-method-result.mjs` 保留原生VAT/季度等安全业务结果/产物。读取的cache差异不当作业务失效，跨获准来源/记录根保留不可访问旧依据，known changed/missing仍阻断。
- 方法适用/取数边界：`business-memory.mjs` 的 `matchingState` 不忽略额外自由scope/conditions，`parametersFor` 固定constant保存值，`bindNativeObjectSources` 仅为原生summary originals分支绑定已匹配路径/SHA/原件ID；其他native business_object明确not_supported。`finance-calculation.mjs` 按后端expectedSourceVersions核实际snapshot，版本不符不向子脚本放行；方法记录保留matchedSources，计算记录保留methodSourceVersionChecks，后置变化/未知副作用核原执行。资产/结转方法的结构化account_set与解释notes见bootstrap。
- [宿主会话入口](../05-reconstruction/codex/hosts/shared/business-session.mjs)选择启动器。[账套绑定](../05-reconstruction/codex/hosts/shared/business-session-binding.mjs)校验实际账库、账套、本期，绑定中的 `memoryPath` 由账库文件、实例和账套确定。Claude [启动器](../05-reconstruction/codex/hosts/claude-code/launcher.mjs) 传原生 `autoMemoryDirectory`，[hook](../05-reconstruction/codex/hosts/claude-code/business-memory-hook.mjs) 仅管理会话身份绑定。Pi、dsh、ZCode 使用各自的文件工具。
- 按需方法与案例：[业务参考](../plugins/finance/skills/shared/references/business-memory.md)；[business-memory-acceptance.mjs](../06-workbench/scripts/business-memory-acceptance.mjs) 验证已选方法接续。
- 相关验证：[账库方法存储](../06-workbench/test/business-memory-storage.test.mjs)、[账库方法端到端](../06-workbench/test/business-memory-e2e.test.mjs)、[Claude argv](../06-workbench/test/host-claude-argv.test.mjs)。宿主参数配置与模型实际原生读写分别验证。
- 接续投影：`06-workbench/server/finance-period-review-contracts.mjs`、`finance-period-review.mjs` 与 direct MCP 注册；同范围固定只读投影、分页覆盖、未知及未决保留，未绑定记录分支不确认企业或整期状态。发现元数据：`05-reconstruction/codex/mcp/finance-mcp/skill-metadata.mjs` 解析实际 frontmatter，`skills_list.entries` 保留有效性状态。
- 直接业务合同与分派：`05-reconstruction/codex/mcp/finance-mcp/direct-tools.mjs`、`06-workbench/server/direct-finance-contracts.mjs`、`direct-finance.mjs`。
- 官方政策查询经 [official-policy-online.mjs](../06-workbench/server/official-policy-online.mjs) 分派在线检索与原文读取。[核查指引](../plugins/finance/skills/tax-review/references/official-policy.md)说明引用、适用期和历史复算。[合成 stdio 回归](../06-workbench/test/official-policy-mcp.test.mjs)覆盖工具发现、查询、读取、失败与旧调用兼容。
- 独立有来源税务汇总条件试算：`06-workbench/server/finance-summary-contracts.mjs`、`finance-summary-engine.mjs`、`finance-summary.mjs`；由同一MCP入口自动记录，summary产物与完整账务workpaper分开。
- 独立账前核对：`plugins/finance/skills/prebook-review/SKILL.md`；后端 `06-workbench/server/finance-prebook-contracts.mjs`、`finance-prebook-evidence.mjs`、`finance-prebook.mjs`。`finance_prebook_review`核对上期及本期基础资料、一般／小规模VAT条件试算、老板声明与补件重算，不写正式账；`finance_record_contract(recordType=prebook)`披露实际输入及回复合同。
- 账前合成演示：`plugins/finance/skills/prebook-review/scripts/demo.mjs`，调用真实MCP执行缺票→回复→补件重算和小规模非零税额；插件 `tests/structure.test.mjs`核验同一路径和技能可读。原始资料映射、状态与交接范围见该技能的`references/input-and-tools.md`。
- [调用记录器](../06-workbench/server/finance-call-chain.mjs)保存输入、结果及证据。[调用上下文](../06-workbench/server/finance-call-context.mjs)向底稿明细提供当次引用和注记入口。[调用记录回归](../06-workbench/test/finance-call-chain.test.mjs)
- 直接宿主入口：`hosts/shared/config.mjs`、四宿主 adapter、`pi/finance-direct.ts`；生成器默认 `plugins/finance/skills`，不支持外部插件路径；支持 `--audit-dir`；`quarter-workspace.mjs` 同样默认同仓库插件。
- 验证：`06-workbench/test/finance-host-config.test.mjs`、`host-dsh.test.mjs`、`host-zcode.test.mjs`；`scripts/direct-pi-probe.mjs`仅无模型程序加载。
- 人读顺序：账本金额→凭证/计算结果→规则依据→工具调用→输入与原件；日常前三项、异常按需深查，完整记录不裁剪。

## 按调用链阅读

- [四宿主配置与启动](../05-reconstruction/codex/hosts/START-HERE.md)绑定本机账套、账期、记忆文件和自动记录目录。
- [MCP stdio 入口](../05-reconstruction/codex/mcp/finance-mcp/server.mjs)发现并分派工具。原生写账与报表经本机 HTTP，其他 direct 计算与复核按工具合同调用对应领域模块。

## 服务与网页入口

- HTTP 路由：[server.mjs](../06-workbench/server/server.mjs) 的 `api`，包括 `/api/account-sets`、`/api/import/parse`、`/agent/tools/` 与 `/agent/model-tools/`；网页入口 [index.html](../06-workbench/public/index.html)、[app.js](../06-workbench/public/app.js)。
- 工具分派仍从 [agent-tools.mjs](../06-workbench/server/agent-tools.mjs) 导出 `AGENT_TOOL_NAMES`、`callAgentTool` 和 `callAgentModelTool`。原生注册表与执行在 [agent-tools-raw.mjs](../06-workbench/server/agent-tools-raw.mjs)，模型入口复用该模块的 `callAgentTool`。
- 依赖与 npm 命令：[package.json](../06-workbench/package.json)。CLI 参数见各脚本的帮助 / 参数解析；仅在明确任务与数据范围内执行。

<a id="account-import"></a>

## 企业接手、账套与账务导入

- 账套、凭证与导入：[accounting.mjs](../06-workbench/server/accounting.mjs) 的 `createAccountSet`、`createVoucher`、`parseImportTexts`、`validateImportPayload`、`importAccountSet`；[accounting-profiles.mjs](../06-workbench/server/accounting-profiles.mjs) 的 `getAccountingProfile`；[enterprise-identity.mjs](../06-workbench/server/enterprise-identity.mjs) 的 `normalizeEnterpriseIdentity`。
- 增量导入：[import-incremental.mjs](../06-workbench/server/import-incremental.mjs) 的 `importIncremental`；数据库与迁移：[db.mjs](../06-workbench/server/db.mjs)，科目：[coa.mjs](../06-workbench/server/coa.mjs)。
- 测试：[import-strict](../06-workbench/test/import-strict.test.mjs)、[import-incremental](../06-workbench/test/import-incremental.test.mjs)、[accounting-standard-profiles](../06-workbench/test/accounting-standard-profiles.test.mjs)、[enterprise-identity](../06-workbench/test/enterprise-identity.test.mjs)。

<a id="money-period-assets"></a>

## 金额、会计期间与资产

- 金额：[money.mjs](../06-workbench/server/money.mjs) 的 `parseMoney`、`requireCents`；期末约束：[period-end-controls.mjs](../06-workbench/server/period-end-controls.mjs) 的 `expectedDepreciationCents`、`assetCardPeriodStatus`。
- 期间与资产：[accounting.mjs](../06-workbench/server/accounting.mjs) 的 `periodEndCheck`、`setPeriodStatus`、`carryForwardProfit`、`addAssetCard`、`generateDepreciation`。
- 测试：[voucher-amount-guards](../06-workbench/test/voucher-amount-guards.test.mjs)、[accounting-period-integrity](../06-workbench/test/accounting-period-integrity.test.mjs)、[accounting-derived](../06-workbench/test/accounting-derived.test.mjs)。

<a id="bank-auxiliary"></a>

## 银行对账与辅助核算

四宿主通过 [MCP 工具登记](../05-reconstruction/codex/mcp/finance-mcp/tools.mjs)暂停了 15 个银行工具。[stdio 回归](../05-reconstruction/codex/mcp/finance-mcp/bank-disabled-test.mjs)核对目录、按名拒绝、零出站及工作台消费原草稿。

- 本机银行原件预检和人工确认导入由 [银行 CLI](../06-workbench/scripts/bank-reconcile.mjs) 的 `import-preview/import --statement` 提供。[原件映射](../06-workbench/server/bank-statement-source.mjs)将 [Excel 单元格](../06-workbench/server/bank-statement-excel.mjs)及 [PDF、照片](../06-workbench/server/bank-statement-visual.mjs)对回原位置。[账库预检和提交](../06-workbench/server/bank-statement-book.mjs)复用原有流水、批次、审计和事务。[多格式 CLI 验收](../06-workbench/test/bank-statement-cli.test.mjs)核对真实文件、取消、确认和重复导入。
- 本方账号、人民币元单位与已登记账户由[原件与实库核对](../06-workbench/server/bank-statement-comparison.mjs)校验。原件缺项时，[本机终端](../06-workbench/server/bank-statement-terminal.mjs)只询问须从完整资料补核的字段。
- Excel 读取保留 XLS、普通和严格 XLSX 的合并范围，分组内各行、各列据此核实声明归属。金额及余额按原件的单位、换算和小数位说明核对，回执记录计量依据的位置。[声明归属](../06-workbench/server/bank-statement-account.mjs) · [金额与余额计量](../06-workbench/server/bank-statement-units.mjs) · [Excel 分组实测](../06-workbench/test/bank-statement-excel.test.mjs) · [计量附注回归](../06-workbench/test/bank-statement-unit-declarations.test.mjs)

- 银行导入 / 对账：[bank-import.mjs](../06-workbench/server/bank-import.mjs) 的 `parseBankCsv`；[bank-reconciliation.mjs](../06-workbench/server/bank-reconciliation.mjs) 的 `previewBankImport`、`confirmMatch`；命令行入口（CLI）：[bank-reconcile.mjs](../06-workbench/scripts/bank-reconcile.mjs)。
- 辅助核算：[auxiliary-accounting.mjs](../06-workbench/server/auxiliary-accounting.mjs) 的 `auxiliaryLedger`、`replaceAuxiliaryAllocations`；命令行入口（CLI）：[local-auxiliary.mjs](../06-workbench/scripts/local-auxiliary.mjs)。
- 测试：[bank-import](../06-workbench/test/bank-import.test.mjs)、[bank-reconciliation](../06-workbench/test/bank-reconciliation.test.mjs)、[bank-http](../06-workbench/test/bank-http.test.mjs)、[auxiliary-accounting](../06-workbench/test/auxiliary-accounting.test.mjs)、[auxiliary-model-boundary](../06-workbench/test/auxiliary-model-boundary.test.mjs)。

<a id="reports"></a>

## 财务报表与导出

- 报表计算：[accounting.mjs](../06-workbench/server/accounting.mjs) 的 `trialBalance`、`balanceSheet`、`incomeStatement`、`cashFlowStatement`、`generalLedger`；口径注册：[accounting-report-rules.mjs](../06-workbench/server/accounting-report-rules.mjs)。
- 导出：[report-export.mjs](../06-workbench/server/report-export.mjs) 的 `buildReportExport`；[report-office-export.mjs](../06-workbench/server/report-office-export.mjs) 的 `buildOfficeExport`；税局格式入口：[tax-report-format.mjs](../06-workbench/server/tax-report-format.mjs) 的 `assessTaxReportReadiness`、`buildTaxReportExport`。
- 测试：[report-export](../06-workbench/test/report-export.test.mjs)、[report-office-export](../06-workbench/test/report-office-export.test.mjs)、[report-office-http](../06-workbench/test/report-office-http.test.mjs)、[tax-report-format](../06-workbench/test/tax-report-format.test.mjs)。

<a id="materials-planning-posting"></a>

## 原始资料、任务规划与记账

- 材料与持久化：[offline-materials.mjs](../06-workbench/server/offline-materials.mjs) 的 `preflightMaterials`；[offline-material-store.mjs](../06-workbench/server/offline-material-store.mjs) 的 `receiveMaterials`；命令行入口（CLI）：[offline-materials](../06-workbench/scripts/offline-materials.mjs)、[offline-material-store](../06-workbench/scripts/offline-material-store.mjs)。
- 规划：[offline-task-planner.mjs](../06-workbench/server/offline-task-planner.mjs) 的 `planOffline`；[offline-action-plan.mjs](../06-workbench/server/offline-action-plan.mjs) 的 `buildOfflineActionPlan`；[offline-period-plan.mjs](../06-workbench/server/offline-period-plan.mjs) 的 `runOfflinePeriodPlan`；命令行入口（CLI）：[offline-plan](../06-workbench/scripts/offline-plan.mjs)、[offline-action-plan](../06-workbench/scripts/offline-action-plan.mjs)、[offline-period-plan](../06-workbench/scripts/offline-period-plan.mjs)。
- 记账 / 过账：[offline-bookkeeping.mjs](../06-workbench/server/offline-bookkeeping.mjs) 的 `buildOfflineCandidates`；[offline-posting.mjs](../06-workbench/server/offline-posting.mjs) 的 `runOfflinePosting`；快照：[offline-ledger-snapshot.mjs](../06-workbench/server/offline-ledger-snapshot.mjs) 的 `captureLedgerSnapshot`；命令行入口（CLI）：[offline-bookkeeping](../06-workbench/scripts/offline-bookkeeping.mjs)、[offline-posting](../06-workbench/scripts/offline-posting.mjs)、[offline-ledger-snapshot](../06-workbench/scripts/offline-ledger-snapshot.mjs)。
- 测试：[offline-materials](../06-workbench/test/offline-materials.test.mjs)、[offline-material-store](../06-workbench/test/offline-material-store.test.mjs)、[offline-plan](../06-workbench/test/offline-plan.test.mjs)、[offline-period-plan](../06-workbench/test/offline-period-plan.test.mjs)、[offline-posting](../06-workbench/test/offline-posting.test.mjs)、[offline-business-golden](../06-workbench/test/offline-business-golden.test.mjs)。

<a id="agency-rules"></a>

## 代账业务与中国财税规则

- 规则说明与按需导航：[AGENCY-RULES.md](AGENCY-RULES.md)；统一登记/来源/修订/候选政策：[agency-rule-catalog.mjs](../06-workbench/server/agency-rule-catalog.mjs)，地区参数：[agency-regional-rules.mjs](../06-workbench/server/agency-regional-rules.mjs)。
- [agency-business.mjs](../06-workbench/server/agency-business.mjs) 的 `loadAgencyMaterials`、`buildAgencyWorkpaper`、`matchAgencyRules` 处理原件、底稿与规则匹配。[agency-tax-rules.mjs](../06-workbench/server/agency-tax-rules.mjs) 提供年度入口及原税费导出，由 [agency-business-rules.mjs](../06-workbench/server/agency-business-rules.mjs) 重放会计、成本和各月税额。税额算式见 [agency-tax-calculations.mjs](../06-workbench/server/agency-tax-calculations.mjs) 和 [agency-extended-tax-rules.mjs](../06-workbench/server/agency-extended-tax-rules.mjs)。
- 目录/详情/匹配和本机政策维护 命令行入口（CLI）：[agency-business.mjs](../06-workbench/scripts/agency-business.mjs)；测试：[agency-business](../06-workbench/test/agency-business.test.mjs)。`finance-capability/1` 仍复用三项 agency 能力；候选登记不自动激活、不执行申报缴费。

<a id="vat-history-q2"></a>

## 增值税与历史期间核对

- 增值税（VAT）计算：[tax-calculation.mjs](../06-workbench/server/tax-calculation.mjs) 的 `calculateOfflineVat`、`calculateOfflineVatQ2`；规则入口：[tax-rule-registry.mjs](../06-workbench/server/tax-rule-registry.mjs)。
- 历史 / 第二季度（Q2）：[offline-vat-history-context.mjs](../06-workbench/server/offline-vat-history-context.mjs) 的 `openOfflineVatPriorContext`；[offline-vat-q2.mjs](../06-workbench/server/offline-vat-q2.mjs) 的 `runOfflineVatQ2`；命令行入口（CLI）：[offline-vat](../06-workbench/scripts/offline-vat.mjs)、[offline-vat-history](../06-workbench/scripts/offline-vat-history.mjs)、[offline-vat-pair](../06-workbench/scripts/offline-vat-pair.mjs)、[offline-vat-q2](../06-workbench/scripts/offline-vat-q2.mjs)。
- 税务适配与采集入口：[tax-gateway.mjs](../06-workbench/server/tax-gateway.mjs) 的 `TaxGateway`；[tax-api-catalog.mjs](../06-workbench/server/tax-api-catalog.mjs) 的 `CATALOG`；[tax-history-collection.mjs](../06-workbench/server/tax-history-collection.mjs) 的 `TaxHistoryCollection`。接口可用性另见 MCP 的 [tax-tools.mjs](../05-reconstruction/codex/mcp/finance-mcp/tax-tools.mjs)。
- 测试：[offline-vat](../06-workbench/test/offline-vat.test.mjs)、[offline-vat-history-context](../06-workbench/test/offline-vat-history-context.test.mjs)、[offline-vat-pair](../06-workbench/test/offline-vat-pair.test.mjs)、[offline-vat-q2](../06-workbench/test/offline-vat-q2.test.mjs)、[offline-quarterly-golden](../06-workbench/test/offline-quarterly-golden.test.mjs)、[tax-history-collection](../06-workbench/test/tax-history-collection.test.mjs)。

<a id="review-feedback"></a>

## 会计复核、反馈与更正

- 复核包：[accountant-review.mjs](../06-workbench/server/accountant-review.mjs) 的 `createAccountantReview`；[accountant-review-store.mjs](../06-workbench/server/accountant-review-store.mjs) 的 `registerReview`、`recordReviewFeedback`；[accountant-review-feedback.mjs](../06-workbench/server/accountant-review-feedback.mjs) 的 `validateFeedback`；[accountant-review-q2.mjs](../06-workbench/server/accountant-review-q2.mjs) 的 `runAccountantReviewQ2`。
- 命令行入口（CLI）：[accountant-review](../06-workbench/scripts/accountant-review.mjs)、[accountant-review-feedback](../06-workbench/scripts/accountant-review-feedback.mjs)、[accountant-review-q2](../06-workbench/scripts/accountant-review-q2.mjs)。测试：[accountant-review](../06-workbench/test/accountant-review.test.mjs)、[accountant-review-feedback](../06-workbench/test/accountant-review-feedback.test.mjs)、[accountant-review-q2](../06-workbench/test/accountant-review-q2.test.mjs)。

<a id="annual-close"></a>

## 年度核算与复核

- `finance_annual_workpaper` 通过 [direct-finance.mjs](../06-workbench/server/direct-finance.mjs) 调用 [agency-business.mjs](../06-workbench/server/agency-business.mjs) 的原生年度工作底稿。全年账表另由 [accounting.mjs](../06-workbench/server/accounting.mjs) 读取。
- 月度与年度底稿的账本金额、按税种筛选的应纳、实缴与差额由 [workpaper-amounts.mjs](../06-workbench/server/workpaper-amounts.mjs) 提取。期间复核用同一函数核验历史年度底稿与当时的调用摘要。
- 按[财务报表](../plugins/finance/skills/financial-statements/SKILL.md)及[税费复核](../plugins/finance/skills/tax-review/SKILL.md)核对适用范围、缺件、报表和计算结果。

## 审计、写锁、批处理与备份恢复

提交前的写锁校验由 `assertWriteCommitFence` 执行。银行失败批次通过 `markBatchFailed` 写入，恢复计划通过 `validateRestorePlan` 核对目标实例、每项作业及输入。[提交校验](../06-workbench/server/local-commit-fence.mjs) · [银行失败写回](../06-workbench/server/bank-batch-failure.mjs) · [恢复计划](../06-workbench/server/local-restore-plan.mjs) · [四场景对账入口](../06-workbench/test/helpers/check-storage-recovery.mjs)

- 审计 / 锁：[local-audit.mjs](../06-workbench/server/local-audit.mjs) 的 `serializeAuditResult`；[local-audit-operation.mjs](../06-workbench/server/local-audit-operation.mjs)；[local-write-lock.mjs](../06-workbench/server/local-write-lock.mjs) 的 `acquireWriteResources`、`withDomainWrite`。
- 批处理：[local-batch-runner.mjs](../06-workbench/server/local-batch-runner.mjs) 的 `createAndRun`、`resumeJob`；备份恢复：[local-backup.mjs](../06-workbench/server/local-backup.mjs) 的 `activateRestoreTarget`；[local-restore-control.mjs](../06-workbench/server/local-restore-control.mjs) 的 `inspectRestoreControl`。
- 批量报表整套查询与回退：本机 CLI 用 `reports-current --data-dir <目录> --account-set-id <账套ID> --period <YYYY-MM>` 取回当前版本和文件，`reports-rollback` 额外要求提供该版本的 `--job-key`。[版本选择与回退](../06-workbench/server/local-batch-report-versions.mjs) · [跨进程功能测试](../06-workbench/test/local-batch-report-versions.test.mjs)
- 命令行入口（CLI）：[local-audit](../06-workbench/scripts/local-audit.mjs)、[local-batch](../06-workbench/scripts/local-batch.mjs)、[local-backup](../06-workbench/scripts/local-backup.mjs)。测试：[local-audit](../06-workbench/test/local-audit.test.mjs)、[local-write-lock](../06-workbench/test/local-write-lock.test.mjs)、[local-batch-domain](../06-workbench/test/local-batch-domain.test.mjs)、[local-backup](../06-workbench/test/local-backup.test.mjs)、[local-restore-domain](../06-workbench/test/local-restore-domain.test.mjs)。

<a id="model-output-boundary"></a>

## 模型输出与本机原文边界

- 输出策略：[finance-output-policy.mjs](../06-workbench/server/finance-output-policy.mjs) 的 `sanitizeProjection`、`summarizeQueryResult`；模型入口：[finance-model-entry.mjs](../06-workbench/server/finance-model-entry.mjs) 的 `callModelTool`、`readLocalReference`；HTTP 接线见 `server.mjs` 的 `/agent/model-tools/` 与 `/api/finance-output/read`。
- 测试：[finance-output-policy](../06-workbench/test/finance-output-policy.test.mjs)、[finance-model-entry](../06-workbench/test/finance-model-entry.test.mjs)、[finance-model-http](../06-workbench/test/finance-model-http.test.mjs)。MCP 信封：[finance-model-transport.mjs](../05-reconstruction/codex/mcp/finance-mcp/finance-model-transport.mjs)，测试：[finance-model-transport-test](../05-reconstruction/codex/mcp/finance-mcp/finance-model-transport-test.mjs)。

<a id="mcp"></a>

## direct 工具、Skill 与宿主接入

- [工具目录](../05-reconstruction/codex/mcp/finance-mcp/direct-tool-catalog.mjs)定义 direct 可见、可调用的工具。新工作区通过 `finance_query` 发现科目明细账。已有 `ledger_query` 继续按原合同执行。
- [业务工具合同](../05-reconstruction/codex/mcp/finance-mcp/direct-tools.mjs)、[模型工具合同](../05-reconstruction/codex/mcp/finance-mcp/tools.mjs)、[字段校验](../06-workbench/server/schema-validation.mjs)和 [HTTP 适配](../05-reconstruction/codex/mcp/finance-mcp/backend.mjs)分工。真实入口见 [stdio 正反例](../06-workbench/test/mcp-listed-contracts.test.mjs)和[四宿主测试](../06-workbench/test/finance-host-config.test.mjs)。
- `skills_read` 和 `resources/read` 共同使用[随包清单](../06-workbench/server/finance-skill-assets.mjs)。[财税 Skill](../plugins/finance/README.md)提供业务任务入口，支持通过登记的旧资源名继续读包内参考。
- 工程与验收依据见[Agent 工程规范](AGENT-TOOL-DESIGN.md)，跨模块引用见[direct 依赖体检](REPOSITORY-DEPENDENCIES.md)。
- [合成旧账示例](../05-reconstruction/examples/legacy-book/)与[转换工具](../05-reconstruction/tools/xlsx-to-csv.py)支持迁入历史账务。

<a id="windows"></a>

## Windows 运行与交付

Windows 完整源码包的第 4 版清单包含四宿主生成器、direct MCP、中文业务 Skill、模板和出处。解包后在 `06-workbench` 运行 `npm ci`，再按[宿主配置与启动](../05-reconstruction/codex/hosts/START-HERE.md)选择应用。第 1 版原生后端清单仍可核验。第 2、3 版由[旧版维护仓库](https://github.com/huxiaoyang-code/taxes-agent-legacy-harness)按发布时的清单核验和复制。

- 运行资格与目录探针：[windows-runtime-check.mjs](../06-workbench/scripts/windows-runtime-check.mjs) 的 `decideRuntimeVersion`、`runRuntimeCheck`；发布清单 / 验收：[windows-delivery-check.mjs](../06-workbench/scripts/windows-delivery-check.mjs) 的 `inspectReleaseBundle`、`copyReleaseWhitelist`、`main`。版本条件和阶段限制直接查看这些实现与 `--help`。
- 从 `06-workbench` 运行 `node scripts/windows-runtime-check.mjs --help`、`node scripts/windows-delivery-check.mjs --help` 查看参数。
- 启动：[windows-start.ps1](../06-workbench/scripts/windows-start.ps1)。从 `06-workbench` 运行 `powershell -NoProfile -File scripts\windows-start.ps1 -NodePath <node.exe绝对路径> -DataDir <显式数据目录> -Port 0`；脚本帮助包含手工启动方法。
- 测试：[windows-delivery](../06-workbench/test/windows-delivery.test.mjs)、[windows-release-manifest](../06-workbench/test/windows-release-manifest.test.mjs)。

<a id="tests"></a>

## 测试入口与独立预期

统一入口：[scripts/test-all.mjs](../06-workbench/scripts/test-all.mjs)，在 `06-workbench` 运行 `npm test`；单套件按索引路径使用 `node test/对应文件.test.mjs`。套件参数以统一入口为准，部分套件需要额外 Node 参数。

合成数据和独立预期保留在 [test/fixtures](../06-workbench/test/fixtures/)；测试辅助入口在 [test/helpers](../06-workbench/test/helpers/)。验证报告写实际运行结果与未验证范围，不以索引中的链接推断测试通过。

### 季度中文复核包

季度 CLI 拿到建账成功回执后，通过账套接续模块核实账套所属企业并启动绑定的 MCP 子进程。专项测试从同一终端调用建账、查账与跨月操作，并重开工作区验证绑定。[账套接续](../06-workbench/scripts/quarter-ledger-session.mjs) · [季度终端专项](../06-workbench/test/quarter-ledger-session.test.mjs)

- `06-workbench/server/business-evidence.mjs`：调用前原件结构及可信参数语义捕获、原值转换核对、汇总既有绑定自动复用；限制目录、链接、格式和读取总量。
- `06-workbench/server/quarter-review-worker.mjs`：独立只读进程，以一致事务导出真实月度账表和结转前重建口径。
- `06-workbench/server/quarter-cash-flow.mjs`：小企业22行现金流格式、逐凭证原件分类分配及未知/重复/不足校验；政策未确认单独保留。
- `06-workbench/server/quarter-review.mjs`：中文 HTML 复核入口和类型明确的账表数据包、实际调用及初读结构关联。
- `06-workbench/server/direct-finance-details.mjs`：本进程底稿的固定分页业务投影；范围、版本和时效校验，继续独立于正式写账。
- `06-workbench/test/quarter-review.test.mjs`：净价/含税参数语义错映、原值拒绝、边界读取、现金流拆分、真实临时账库月度报表及投影引用负例。

- 季度已知缺件呈现：`06-workbench/server/quarter-review.mjs` 独立于参数映射收集同范围可信核算问题，生成主复核项及“已知缺件及影响”；`06-workbench/test/quarter-review.test.mjs` 覆盖无字段映射、历史问题保留、跨企业/篡改回执排除、影响金额未知和首页展示。


### 通用计算执行与独立派生账表

- `06-workbench/server/finance-calculation.mjs`：自由Python/JavaScript脚本的实际执行、版本输入及中性来源快照、错误/时间/输出文件索引；中文计算记录页，不新增财务引擎或业务schema。
- `05-reconstruction/codex/mcp/finance-mcp/direct-tools.mjs`与`06-workbench/server/direct-finance.mjs`：正常direct发现及调用；非只读工具注解，配置支持可选`--source-root`、`--python`。
- `06-workbench/scripts/quarter-host.mjs`：通用脚本参数历史期不当作写账期间，实际凭证期间保护保留。
- `06-workbench/test/finance-calculation.test.mjs`：无账套/HTTP的真实stdio比例计算、Python中文产物、未知保留、结构留证、失败/超时、版本追加、边界拒绝及宿主注解。
- 业务方法与合同：`plugins/finance/skills/shared/references/calculation.md`；脚本输出是独立派生账表，原生季度导出不是唯一产物路径。

- 固定账务卡片：`06-workbench/server/finance-review-card.mjs` 的 `buildFinanceReviewCard` / `renderFinanceReviewCard`，明确季度JSON适配、独立流水/盘点比对、固定中文模板与按需追溯；由 `finance-calculation.mjs` 执行后自动生成并关联版本。测试 `06-workbench/test/finance-review-card.test.mjs` 覆盖真实执行、缺值/异常值、季度月份、越界路径、独立来源、重复汇总、税费点击和打印。


### 正式入账证据保护与红字

- `06-workbench/server/posting-evidence-guard.mjs`：校验前留证、真实日期及来源核对、候选版本绑定、本机审核、确定性纠正与结果未知分流。
- `06-workbench/server/posting-evidence-index.mjs`：把已提交、同企业且匹配当前账簿的原生证据接入季度复核，保留来源版本状态。
- `06-workbench/server/accounting.mjs`：所有凭证写入边界、按符号红字计算、私有折旧/结转依据、舍入前金额保留、现金流待核。
- `06-workbench/scripts/review-posting.mjs`：仅交互的本机审阅；输出绑定版本的 `approvedOperationId`，不直接入账。
- `06-workbench/test/posting-evidence-guard.test.mjs`：真实临时库、日期/数额/来源错误、审批边界、导入回滚、归一化、同操作重放、日志失败、红字财报手算。
- `06-workbench/test/posting-guard-mcp.test.mjs`：默认 direct 的真实 MCP → HTTP → 领域纠正/待审/补证及关联链。
- `06-workbench/test/helpers/synthetic-posting-evidence.mjs`：旧回归夹具显式生成合成原件并走同一生产守卫，不绕过保护或自动审批。

- `06-workbench/server/import-amount.mjs`：导入专用金额语法共用解析，保留原字符串与符号，普通凭证不据此放宽。
