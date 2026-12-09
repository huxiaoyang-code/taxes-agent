# 中国财税 Agent：直接业务调用与自动记录

本项目面向在本机为多家企业工作的单个操作者，每家企业使用独立账套。本机工作台实现会计、税费、报表和 SQLite 账库。中文 Skill 引导 Agent 选用业务工具，借鉴 Anthropic 插件的任务和交付组织方式。税费适用性按实际规则、期间和业务资料核对。[技能来源与许可](../plugins/finance/SOURCES.md)

正式做账现场可在生成宿主时委托普通凭证自主更正。[自主更正](../plugins/finance/skills/reconciliation/references/voucher-correction.md)将委托时选定的原件、实际绑定账套和账期带入本机校验。成功回执及账簿读回支持接续重算；只读核对和报表测算仍可独立使用。

## 正常调用链

四种宿主管理本机文件权限，并通过 `server.mjs` 启动 direct stdio 服务。`server-runtime.mjs` 从实际开放清单构造 `tools/list`，在 `tools/call` 校验入参和账套绑定，并用 `withFinanceCall` 保存调用和结果。[stdio 运行时](../05-reconstruction/codex/mcp/finance-mcp/server-runtime.mjs) · [调用记录](../06-workbench/server/finance-call-chain.mjs)

账前核对、税费底稿、专项计算、期间复核和已授权的普通凭证更正经 `finance-mcp-facade.mjs` 调用本机业务模块。`finance_query_catalog` 在明确选用内置后端、账库和会话匹配且无令牌时在同进程执行。其余经工作台查询账簿、校验凭证或执行写账的工具走 `/agent/model-tools/`，MCP 校验其投影信封。工作台页面使用自己的 HTTP 路由。[内部门面](../06-workbench/server/finance-mcp-facade.mjs) · [内置查询目录](../06-workbench/server/finance-builtin-query-catalog.mjs) · [HTTP 适配](../05-reconstruction/codex/mcp/finance-mcp/backend.mjs)

```mermaid
flowchart TD
  U[业务目标与获准原件] --> A[Pi / Claude Code / dsh / ZCode]
  S[按需加载中文 Skill] --> A
  A --> M[direct MCP stdio]
  M --> F[工作台内部门面]
  F --> B[本机底稿、税费、计算与复核]
  F --> C[符合条件时读取内置查询目录]
  M --> H[工作台 HTTP 模型接口]
  H --> N[凭证、账簿及报表查询]
  B --> D[本机账库与业务底稿]
  N --> D
  M --> R[本机调用记录与产物索引]
```

四宿主的 15 个银行 MCP 工具已暂停。按旧名调用返回 `tool_not_available`。工作台签发的银行 `draftRef` 由该工作台验证和消费。本机银行 CLI 支持结单文件预览与确认导入，工作台可按流水编号核对结果。[银行工具登记](../05-reconstruction/codex/mcp/finance-mcp/tools.mjs) · [银行 CLI](../06-workbench/scripts/bank-reconcile.mjs)

### 从原件定位业务字段

宿主可以在 `06-workbench` 运行 `node server/source-read.mjs --kind bank --source "一月流水.xlsx"`。回执给出原件摘要、表序号、物理行列、能辨认的字段类型与合并范围。账号、金额、摘要和表名留在本机。回执里的 `text` 表示原文含义尚待核实。可用 `--offset`、`--limit` 继续查看同一份布局。[读取入口](../06-workbench/server/source-read.mjs)

Agent 依据这些位置提出 JSON 计划。比如原件第 1 张表第 4 行依次印有日期、收入、支出和流水号，计划可写为以下结构，摘要取自刚才的回执。

```json
{"kind":"bank","sourceSha256":"<原件的64位摘要>","table":1,"headerRow":4,"columns":{"date":1,"debit":2,"credit":3,"refId":4}}
```

用同一条命令加 `--plan 位置.json` 可先检查计划。业务入口会重新读取原件，核对摘要、表头归属、适用于明细的封面和表内声明。换文件后须重新核对。银行和发票按元办理时，原件明示的其他金额单位须先核实。发票上的“件”等数量单位和“元（列至角分）”等精度说明各按其含义处理。[字段校验](../06-workbench/server/source-read-plan.mjs)

| 资料 | 已接入的原件 | 计划如何进入实际业务 |
| --- | --- | --- |
| 银行结单 | XLS、XLSX、CSV、PDF、PNG、JPEG | 预览和本机确认导入使用相同的 `--statement 原件 --read-plan 位置.json`。程序按登记的本方账号、币种和金额单位核验，实际提交仍需操作者确认。 |
| 发票 | CSV、XLSX 票头及交付复核使用的票面明细 | 离线资料的发票使用 `mapping.readPlan`。期末交付将计划放在原件旁的 `原文件名.read-plan.json`，票头用 `invoice`，明细用 `invoice-lines`。 |
| 增值税申报表 | 一般纳税人原始 CSV 和可定位表头的文本 PDF | 将 `vat` 计划放在同目录的 `原文件名.read-plan.json`。期末复核实读纳税人、期间、栏次和一般项目本月数，返工、重新提交与归档走原交付入口。 |

旧账的预检和正式导入共用 CSV 校验。`paths` 先检查账务文件名与扩展名，再读取实际内容。路径、文本及编码文件三种输入均须通过 CSV 解析和资料槽核验。提供了账套信息 CSV 时，文件里须有可识别的账套字段。有表头的科目、期初或凭证表须具备对应资料槽的必要列。账套参数可以补充字段，原有合法无表头文件继续按列位读取。位置计划以小写、大写扩展名或改名提交时均返回 `source_read_plan_import_unavailable`。

交付签出在计算清单摘要之前，将暂存账簿切到 SQLite 的 `DELETE` 日志模式，普通只读连接即可打开归档账簿。复核历史保留原快照及其摘要，验包仍逐一核对签出文件和清单。

**申报表金额和单位分开定位。** Agent 阅读获准原件，用 `columns` 标出金额列，再用 `moneyUnits` 指向印有单位的原文，说明该声明适用于哪一栏或整张表。例如第 4 列是一般项目本月数，A7 写明“本表金额均以万元列示”，就在 `vat` 计划中填入 `columns.generalCurrent = 4`，并加上以下字段。

```json
{"moneyUnits":[{"table":1,"area":"body","row":7,"column":1,"appliesTo":"table"}]}
```

位置从 1 起算，`area` 取布局回执中的 `body` 或 `metadata`。印在某个金额列表头的声明用该列的字段名作为 `appliesTo`。本机按坐标重读同一原件，核实声明适用范围，将金额精确换算为分。例中原表的 18.64 对应 186,400 元，账面为 18.64 元时须列出差额。“元，列至角分”按元取值。原文与坐标、范围或其他适用声明冲突时，制单和复核均须退回核实。[申报原表读取](../06-workbench/server/return-read-plan.mjs) · [金额单位核验](../06-workbench/server/return-money-units.mjs)

例如 D2 的一般项目本月数为 18.64，E1 印有“即征即退项目本月数（元）”，第 7 行依次为“填表人”、空白单元格、“一般项目本月数以万元列示”。只给 E1 时，制单和复核都会提示补一般项目本月数的单位依据。补上 C7 并指向 `generalCurrent` 后，两端都按 186,400 元与账面核对。原件逐行印单位时，Agent 可以逐笔引用实际值格。每处引用只覆盖所在行或原件中纵向合并的行，空白单元格保留原坐标。

普通表名下方写有“本表金额均以人民币元列示”时，可以直接引用这条整表声明。表名若写有企业或年月，程序用同表实印的纳税人和税款所属期逐项核实。并排区域各按自己的抬头读取。如果引用指向上季度、其他企业、尚待批准或归属不明的声明，制单与复核都会退回。若同一笔的“各栏金额单位”印着万元，而“一般项目本月数单位”印着元，两处都管辖这笔一般项目金额。即使计划只引用其中一处，制单与复核仍会退回该原件。

同一段先写“其他纳税人上季度资料”，再印通用申报表名，后面的“本表”仍承接前段的企业和期间。后续标题写明本企业全称时可以重新确认主体，写明本期年月时可以重新确认期间。“填写说明”等排版标题延续所在段的归属。申报材料另有审批条件时，制单和复核还须核实该条件。

本期核对使用第 24、25、26、27、32 栏的一般项目本月数，还核查有填数的即征即退项目本月数（含零）。累计数另核原数格式。原件完全缺少金额单位时仍能预览布局，制单和复核保留待核，补齐依据后可重新提交。已有证据的栏次照常列出差额。[本期差额与签出检查](../06-workbench/server/delivery-vat-review.mjs)

银行账前预检读取带“金额、方向”两列的 CSV 或 XLSX，可用 `--kind bank-material` 形成位置计划并传入 `mapping.readPlan`。具名列与位置计划都要核对交易金额和本方表头。原件印有本方账号时，使用能核对银行登记账号的结单入口。该入口同时处理原件缺项的本机补核和正式入账。

期末交付重读发票和申报原件。发票行的单价、净额和税额按本票声明核对。同一工作簿中，能够按销方、票号及发票代码区分的独立票表各用本页口径，明示适用全册的声明约束各表。增值税表取原件的纳税人和税款所属期，并与绑定企业和交付期间核对。制单与复核使用同一份原件证据。[发票明细](../06-workbench/server/delivery-stock-invoices.mjs) · [增值税表](../06-workbench/server/return-read-plan.mjs)

该设计借鉴了 Anthropic 在表单处理中先生成中间结构、再用程序对照原件检查的做法。账套归属、金额、入账与审批由本项目的本机程序核验。[Anthropic 表单处理示例](https://github.com/anthropics/skills/blob/main/skills/pdf/FORMS.md)

### 银行流水原件

会计在本机选定已登记的银行账户和期间。Excel 通过工作表及行号定位，PDF 和照片通过页、行及坐标定位。程序先预览新增、已存在、疑似重复和无法辨认的项目。金额或方向无法确定时整批待核。导入时终端展示同一份预览，操作者输入 `IMPORT` 后由现有银行事务落库。批次保留原件的 SHA-256 和各行位置，工作台随后可查询同一账套的流水。[原件读取](../06-workbench/server/bank-statement-source.mjs) · [账库核对](../06-workbench/server/bank-statement-book.mjs)

原件写明本方账号与人民币元、交易行清晰时，只需确认一次。拍照裁掉账号或结单省略单位时，预览列出缺项。会计可对照完整资料，在本机终端补输缺少的完整本方账号或确认金额单位为人民币元，再核对流水并提交。账号须与本账套登记号码相符，补核回执仅保存账号摘要。[本机终端](../06-workbench/server/bank-statement-terminal.mjs)

在 `06-workbench` 目录运行以下命令，将示例参数替换为所选账库、已登记来源和本机原件。将 `import-preview` 改为 `import` 即可在本机核对并提交。工作簿中有多张流水表时用 `--sheet` 指定表名。银行自定义表头可用 `--mapping` 指定日期、收入和支出或金额与方向的对应列。

```powershell
node scripts/bank-reconcile.mjs import-preview --db 'D:/账务/workbench.db' --account-set 1 --bank-account BANK01 --source STMT --period 2026-01 --statement 'D:/原件/一月流水.pdf' --format text
```

网银登录预留在资料获取端。未来取得的结单按同一输入约定提供原件字节和文件格式，读取器自行核对摘要。当前入口读取本地文件，原件及识别明细留在本机。

程序核对标题、表头、逐行单位、Excel 单元格格式、封面和打印页眉页脚，也读取 PDF 文字表格之外印有账号或单位的页边图片。原件明示外币、分、万元或其他本方账号时，预览标出原位置，整批待核。已印出的账号有遮挡或银行账户未登记完整号码时，须先核实完整号码。对方账号只用于识别交易对手。

预检先判断每条声明属于本方、交易对手还是整张结单，再分别核对账号、币种和计量单位。Excel 横向或纵向合并的“对手方信息”可覆盖多列或多行。该区里的账号、币种只用于对手，缺少本方资料时仍须补核。手续费单独注明的币种只适用于手续费。

表头或各笔金额已经注明“元”时，回执指向实际计量位置。结单标题写美元、金额列用分、数值省略小数点，或原件写有“100 格＝1 元”等换算关系时，预览标出相应声明并拦截整批。

原图数字的小数点可能被 OCR 漏读。图片或扫描件的非零发生额缺少两位小数时，终端请操作者对照原页重录金额。批次同时保存该位置的 OCR 读数与人工核实值。两次识别的流水行出现分歧，或日期、流水号、收支列无法辨认时，预检标出原图位置，须换用清晰原件后再办理。

`.xlsx` 使用工作台自带的 JavaScript 依赖。`.xls` 需要本机 Python 与 `xlrd`，PDF 和图片使用本机 Python、`pdfplumber`、`pypdfium2` 和 Pillow。照片及扫描页还需可用的本机 OCR 语言包。可用 `FINANCE_PYTHON_PATH` 指定已安装依赖的 Python。

### 整期交付

已绑定整期工作区用 `finance_period_review({delivery:{}})` 一次送审。服务从 SQLite 一致性快照读取已过账分录、库存和税费，重开 `outputs/` 并核授权原件。版本随账库、文件和规则变化。返工按角色与同类诊断归集，首屏有界，按版本、问题及偏移取证，重提自动复验。连续两次返工没有新依据且证据仍相同的项目转负责人。通过三项检查后在 `reviewed/<version>/` 原子发布可打开的本机复核包；账务签认由会计完成。

独立 Codex 可用同一绑定配置启动第二个 Direct stdio，并在该进程设置 `FINANCE_DIRECT_ROLE=delivery_reviewer`。该角色仅发现和调用期间复核、查询目录及受绑定约束的账务查询。案件队列的 `role` 是筛选条件；凭证更正与规则修改仍使用各自的实际授权。

做账会话送审通过后得到 `awaiting_independent_review`。交接只传版号。复核会话用 `delivery.reviewVersion` 再取同版账库、原件与文件。任一输入改变就退回重新送审。只有独立复核进程可发布同版交付包。

多个账套共用一库时，原件读取范围限定为已授权原件根下以绑定的 `enterpriseKey` 命名的目录，也可直接绑定该目录。原件范围无法确定会阻止交付，此时历史取证包只含本账套的账簿及本工作区的交付文件。单账套使用已绑定的原件目录。

MCP 的 `tools/list` 将根层的组合约束放入恒真条件的 `then` 中。Claude Code 2.1.309 因此可以发现含分支的工具，客户端也可校验原有的分支必填、互斥条件及取值范围。`tools/call` 按对应 profile、原始输入合同和账套委托执行。[MCP 工具协议](https://modelcontextprotocol.io/specification/2025-06-18/server/tools) · [JSON Schema 条件校验](https://json-schema.org/understanding-json-schema/reference/conditionals)

Agent 根据目标自主调查与选择工具；后台没有为它建立新的来源登记、事实登记、请求事实或任务 DAG。一次只读核对不要求先完成整套记账流程。正式写入继续调用原生会计能力，并保留人审、期间、防重复和结果未知时核查原操作等已有控制。

新生成的四宿主工作区通过 `finance_query` 的 `ledger.general` 查询科目明细账。旧工作区仍列出 `ledger_query`，保存的旧调用和会计方法沿用原有的参数、作用域校验和回执。

## 三类入口

| 入口 | 实现 | 职责 |
|---|---|---|
| Skill 与宿主 | `plugins/finance/skills/`、`05-reconstruction/codex/hosts/`、Pi `finance-direct.ts` | 业务方法与按需披露，选择计算载体与业务方法，明确规则来源和适用性 |
| 财税 MCP | [`05-reconstruction/codex/mcp/finance-mcp/`](../05-reconstruction/codex/mcp/finance-mcp/) | stdio 启动、工具发现、参数校验、调用记录与模型回执 |
| 本机业务 | [`finance-mcp-facade.mjs`](../06-workbench/server/finance-mcp-facade.mjs)、[`direct-finance.mjs`](../06-workbench/server/direct-finance.mjs)、[`accounting.mjs`](../06-workbench/server/accounting.mjs) | 提供业务接线、底稿与税费计算、凭证和账簿、报表与受控写入 |

工作台原有 `agent-tools.mjs` 入口从 `agent-tools-raw.mjs` 导出原生工具。模型调用按需加载 `finance-model-entry.mjs`，该入口复用原生执行，签发、读取与撤销本机引用共用同一进程内的引用池。

四宿主共用的 `finance_vat_plan` 从明确账套、决策日与本机来源映射构造逐票候选，按 Agent 给出的两个计划逐月调用一般计税算式。来源索引、预测条件和账期结果可按调用编号复核。模拟只读打开现库；正式确认、申报及缴款由业务的实际回执证明。

已绑定工作区的调用记录按账库文件、实例和账套隔离，换月后从同一目录取回会计交接。宿主会话及其 MCP 使用绑定中核实的 `auditDir`。既有明确目录和绑定前已产生的资料沿用原址，接续步骤见[启动指南](../05-reconstruction/codex/hosts/START-HERE.md)。

默认 direct 通过 `finance_rules` 查询政策。Agent 用 `action=search` 向中国政府网政策文件库、财政部和国家税务总局的公开检索入口提交公开关键词，按来源取得候选与状态。知道官方链接时可直接 `action=open`，按页读取正文并以 SHA 核对续页版本。实际引用以已读文件、条款、适用期间及本机业务事实为准。索引遗漏、关键附件未读或来源不可用时，相关结论保留待核。无 action 的历史调用继续读取本机计算规则目录，按 ruleId 和 revision 核实原生公式覆盖与历史版本。在线查询的内容和状态随调用保存，计算器版本沿用既有发布机制。见[官方政策核查](../plugins/finance/skills/tax-review/references/official-policy.md)。

`finance_record_contract` 按类型披露字段、已有示例及完整度，区分仅通用引用、已核字段和只能由原生生成的记录，不能据此假定所有类型都有完整示例。`finance_workpaper`、`finance_annual_workpaper` 与 `finance_tax_calculate` 直接调用原生计算。`finance_tax_summary_calculate` 是独立条件试算：汇总输入逐值绑定原件JSON位置，完整结果另存summary产物；不放宽原完整底稿路径，也不把试算当作已核完整账、资格或实缴。模型仍自主选择工具，无新增登记流程。

客户原件与 Agent 整理的业务记录必须区分。目录和字段示例不是客户事实；原件未提供的日期、资格、用途、收付关联不得猜填。工具返回缺件、条件受限或不支持时，保留实际状态，独立可核分支继续。

## 账前资料核对与做账交接

账前与月度方案的所属期增值税税负共用同一金额口径。一般计税按预缴抵减前应纳额除以可比不含税销售额，预计应补按可用预缴抵减后另列。方案接受同口径期初累计或连续逐月历史、本期未开票销项和逐票门户资料，再按已知的更正、收付及预测滚算。试算保留客户约定、实际与预测的边界，以及每个已提交方案的单月和累计结果。

`plugins/finance/skills/prebook-review` 将 small-business 的单据整理、采购收货匹配、资金起点、异常问询与报告方法适配到同仓库后端。它与既有做账流程共享资料来源和规则能力，但不要求本期账已完成，也不创建正式凭证或账库。

`finance_record_contract(recordType=prebook)` 披露当前账前合同。Agent 在获准的本机宿主读取原件，按实际来源、期间、身份、库存和业务语义组织 `finance-prebook-input/2`。整理件和回复文件写入审计根的 `agent-materials`。 `finance_prebook_review({inputPath,repliesPath?})` 接整理件路径，核实际原件 SHA、观察值与 `facts` 的绑定、声明的主体和期间。 `observedValue` 及原位置记为 Agent 观察。未绑定或不支持的内容保留具体缺口。 `valueMap` 用于合同允许的有限语义映射，`declarations` 记录提供者说明或操作者映射。

核对适配器在 `finance-prebook.mjs` 进行去重、显式业务关联、数量金额及资金衔接检查。一般纳税人和小规模增值税复用 `finance-summary-engine.mjs` 的条件计算，保留规则、条件和未知；销售范围不足不由开票合计替代。首版 VAT 税负按条件应纳／不含税销售额列示，不代表其他税种或实缴已核。其他税费继续使用现有独立工具。

问题使用稳定标识，老板回复绑定输入摘要及问题，作为声明保留，不修改事实或关闭证据缺口；补件更正后重算，旧回复失效。运行保存 `prebook.json`、中文 `review.html`、`handoff.json` 与 `evidence-index.json`，完整记录使用既有调用记录机制。模型投影仅返回固定核对摘要、状态和引用，原始字段／老板说明留在本机。交接资料用于后续按既有业务合同整理消费，不是凭证导入格式，`ready_for_bookkeeping_review` 不等于会计审定、正式入账或申报。源字节对应也不证明业务真实性。

两条流程为“上期及本期资料 → 账前核对／问询 → 补件重算 → 交接资料”和“业务资料 → 凭证／账簿／报表 → 原有复核及写账控制”。账前使用独立报告，不复用完整季度 `quarter-ledger/v1` 伪装月度账前结果。合成演示通过真实 MCP 覆盖两类纳税人及补件循环，入口见插件参考。

## 财务报表与凭证分录追溯

工作台生成月度资产负债表、利润表和现金流量表后，点金额查看该版的带符号贡献、全量合计及相差金额。已生成的月报和小企业季度复核包可按追溯版本重开。凭证可按编号或按期间及字号查找，原件关联可双向查看。期初列、期末列和累计列均沿各自取数期间展开。

出表和快照使用同一账簿事务。报表原金额取实际输出。重分类和小计沿原生计算选中的科目、方向和公式展开，现金流沿实际分类及分配记录展开。各槽位的分录金额以整数分计算，首屏和翻页共用全量合计。季度包先冻结账簿，再发布按原件分类得出的季度现金流和同版金额格。资产负债表的季度期初沿首个实有月份取数，缺月的月列及受影响的季度累计显示未知。同一格的分类覆盖某个收付方向的全部金额时，按实际现金分录逐笔归集。不同格的分类可用同版原件的同一字段唯一匹配现金分录。扣除已归属分录后，剩余金额全部属于同一格并与剩余分录对平时，逐笔列出这些分录。归属不明确时列出支持分录和缺口，分类金额仅归集一次。办公格式在渲染成功后发布版本。账库的 report-trace 组件随 SQLite 备份保存。

凭证创建、过账和更正的成功事务自动关联已采用的原件定位、取值和操作。既有 `businessEvidence` 在原金额映射中可使用 `proportional-allocation`。来源依次为母金额和各份基数，`part` 指向本分录采用份额，`remainderPart` 指向尾差份额，二者从 1 起算。第二份佐证放在同一映射的 `corroboratingSources` 中。PDF 或照片的观察可用 `visual` 指定页及以左上角为原点的归一化区域 `[left,top,right,bottom]`。该观察沿用既有人工复核流程。旧账路径导入、工作台文件选择及 MCP 的 CSV 文件字节输入自动保存当时文件的摘要、物理行列或原始 JSON 指针及输入值。JSON 中凭证字段的文件依据在既有过账校验通过后与分录关联。工作台可按原文件名和完整摘要在本账套资料目录核对并打开原版。只有上传字节时，保留查阅位置和当时取值，原件标记为原版当前不可复核。直接提供 CSV 文本仍可按账面核对金额，原件依据标为缺失。期初科目与金额分别核对，金额原值冲突时保留精确位置和原值。上传文件、业务主据和佐证可共同关联同一笔期初贡献。同一原件字段重复引用时合并，原件反查涵盖实际采用该文件的科目。期初写入时逐项读取可用原件。未能读取的主据或佐证保留请求定位并记录缺口，其他可读依据仍可反查。已留存的原件被替换或离线时，按摘要标记原版当前不可复核，已采用的输入和规则仍可回算。

`finance_report_trace` 经 direct stdio 在当前授权账套查询。查报表用 `action=cell`、`kind`、`period`、`row`、`column`。季度复核包用 `edition=quarterly`，月份列可用 `YYYY-MM`，季度累计列用 `quarter`。查分录用 `action=voucher_field`、凭证 ID 或字号、`lineNo` 和 `field`。带 `version` 时继承出表快照，用 `depth=explain`、`verify` 或 `recalculate` 可一步深查。程序返回金额、规则口径和证据状态。派生金额按所选借贷字段读取和复算。`evidenceStatus` 是基于表内已知缺口与本次覆盖范围的整格状态，`pageEvidenceStatus` 是当前页状态。`evidenceCoverage.unchecked` 列出本页尚未检查数量。`view=gaps` 只显示当前检查窗口已定位的缺口，仍按 `nextOffset` 翻页，整格金额与合计独立返回。

Agent 可读取实际科目编码、已记录的标准化用途值、分摊操作数、结构坐标及规则的本机精确引用。月度现金流的逐科目行在模型端按分类和科目编码标识，普通查询、候选与深查沿用相同投影。`localReview` 可打开同版报表格的原始名称。工作簿用一基工作表序号和行列定位。`localReview` 绑定账套、凭证、分录、字段和已有报表版本；工作台在该处显示摘要、辅助项目名称、原件字段及历史选择理由与规则原文。历史自由文本只经受信回环工作台读取。`reasonStatus=local_review` 表示原文需在本机查看。未记录的历史理由继续保留缺口，Agent 当次分析另行说明。

## 自动调用记录

`finance-call-context.mjs` 让记录器和底稿明细取得同一个异步调用引用。记录器继续负责注记的字段筛选、来源去重和脱敏。底稿明细只向当前调用补充取证信息。嵌套和并发调用各自保留自己的引用。

`finance-call-chain.mjs` 在最外层包裹每次 MCP 工具调用，记录参数拒绝、业务错误及成功返回。每次调用在 `FINANCE_AUDIT_DIR/<callId>/` 独立保存：

- `begin.json`：工具、时间、范围、输入文件摘要、观察到的原件摘要和记录器代码版本。
- `input.json`：业务工具在本机保存经认证字段脱敏的调用输入。在线政策查询只记录通过公开请求校验的规范化参数；被拒参数使用固定占位，记录不附账套范围或已配置的账库地址。
- `result.json` 或 `error.json`：完整返回或诊断，本机保存。
- `end.json`：结束时间、耗时、状态、结果摘要、规则/代码版本以及调用期间来源变化。

`_meta.financeCall.callId` 将 MCP 返回与本机记录关联。缺少结束文件明确为 incomplete；调用已返回但日志保存失败时，不宣称可以重复写入。独立记录避免并发工具互相覆盖，列表由文件目录重建，不新增任务状态库。

本机 `listFinanceCalls` / `readFinanceCall` / `verifyFinanceCalls` 供人工核查，不作为绕过模型投影的原值 MCP 通道。摘要核验只有每调用输入/结果哈希及 begin→end 绑定，没有外部可信锚点；不能声称不可篡改、原件真实、财税正确或已获人审。

已配置工作区或审计目录的 MCP stdio 会话由外层记录服务子进程的启动和退出。服务端追加握手、工具发现等协议请求、工具调用和业务回执关联，每个 MCP 进程分配一个会话号。可从 `06-workbench` 运行 `node scripts/finance-call-trace.mjs --workspace "<工作区绝对路径>"`，单独配置审计目录的进程可改用 `--audit-dir "<调用记录目录>"`。加 `--session-id`、`--tool` 或 `--call-id` 筛选，查询只读技术记录。标准错误正文由宿主接收，进程摘要保存字节计数和固定分类。没有结束回执或写入响应无法核验时，提交结果保留为未知，最终以原生账库回执为准。

原生 `local-audit-coordinator.mjs` / `local-audit-storage.mjs` 继续负责账库写入的操作身份、请求/结果摘要、凭证引用与事务恢复。它与自动 MCP 记录职责不同，既不替换原生写审计，也不要求 Agent 手工维护审计。

写入时，持锁者在同步作用域登记提交前的锁校验，审计和批量事务在提交边界执行它。银行导入回滚后，审计在新的事务内一并记录失败批次与失败回执。恢复到新库时，备份模块读取各组件的结构契约、核验恢复计划，并在私有凭据有效的事务内执行迁移和写入激活凭据。[提交前锁校验](../06-workbench/server/local-commit-fence.mjs) · [银行失败写回](../06-workbench/server/bank-batch-failure.mjs) · [恢复计划](../06-workbench/server/local-restore-plan.mjs)

## 本机批量报表的生成与回退

本机批量 CLI 按账套、月份归集同一作业的报表。整套开始生成后会运行到结束。该月份清单里全部报表和格式成功后，`reports-current` 才列出新一套的文件。生成中或生成失败时仍可取回上一套。

操作人用 `reports-rollback` 指定同一账套、月份和当前版本的作业键，恢复上一套仍有效的报表。首次出表后撤回，该账套当月的当前版本为空。补录凭证后，用新的 `jobKey` 出新版。旧作业即使因账务变化进入待复核，仍可按原发布回执和文件还原当时的报表。回退记录随账库保存，历次输出文件和已入账凭证保留。其他账套、月份各自取其当前版本。[本机批量 CLI](../06-workbench/scripts/local-batch.mjs)

## 人工核对顺序

1. **账本金额**：企业、账套、期间、科目与关键余额，明确草稿和已入账。
2. **凭证／计算结果**：对应分录、计算过程、差额与缺件，不能用模型推导冒充工具结果。
3. **规则依据**：规则版本、官方条款、适用期间及事实条件。
4. **工具调用**：按需查看 callId、工具、状态、时间和具体诊断。
5. **输入与原件**：按需追到整理记录、原始文件与页/表/行/字段。

正常报告展示前三项。严重错误、多项错误或人工追查时再展开后两项；后台完整记录始终保留。应纳、计提、实缴与差额按原生字段分别表述，缺失或null不补成0。

## 宿主与渐进披露

九个原生主技能各保留一个 `SKILL.md`。direct MCP 在 `FINANCE_SKILL_DISCOVERY=focused` 时从已登记的主入口读取名称和用途，按需通过完整目录查辅助方法、模板和共享参考。仍在使用的历史资源名通过登记的别名读取包内规范正文。MCP 与宿主分别说明工具发现和长期业务委托。原件核账与银行工作台保存操作的条件见[对账技能](../plugins/finance/skills/reconciliation/SKILL.md)。

`finance-host-config.mjs` 生成全新工作区，默认 profile=direct，技能来自同仓库 `plugins/finance/skills`；不接受外部插件路径，`--audit-dir` 可指定本机记录目录。Pi 使用原生 MCP 与 tool-search，初始只披露规则查询和 Skill 读取，其余工具按需加载；Claude Code、dsh、ZCode 使用各自原生 MCP/Skill 格式。工具面不是文件系统沙箱，生成配置不授予写账或资料外发权限。

## 账套记忆

已生成的 `start-business-session.mjs` 调用 `shared/business-session.mjs` 选择宿主。四个启动器和 Claude hook 共用 `shared/business-session-binding.mjs` 读写绑定，从实际账库验证企业、账套和本期。它按账库文件名、实例和账套定位 `<账库目录>/.finance-memory/<账库文件名>/<databaseInstanceId>/<accountSetId>/MEMORY.md`。绑定中的 `memoryPath` 跨月稳定，异名账库副本、其他实例和账套各用自己的目录。`--check` 核实已绑定范围和路径。`--prepare-only` 只准备目录和会话绑定，口径文件由实际使用的宿主管理。详见[宿主手册](../05-reconstruction/codex/hosts/BUSINESS-MEMORY.md)。

Claude Code 的[启动器](../05-reconstruction/codex/hosts/claude-code/launcher.mjs)使用原生 `--settings` 指定 `autoMemoryDirectory`，由 Claude 加载和维护文件。SessionStart 和 UserPromptSubmit hook 负责会话身份及恢复校验。Pi 与 dsh 在启动提示告知绑定路径，ZCode 按工作区 `AGENTS.md` 的指引读取绑定。各宿主使用本机文件工具读写同一份记忆。 [Claude Code 官方记忆文档](https://code.claude.com/docs/en/memory#storage-location)

[账套记忆技能](../plugins/finance/skills/company-baseline/SKILL.md)规定同一份 Markdown 结构和写后读回检查。条目按该账套已确认、跨月适用且会影响做账决定的标准筛选，必要时注明适用期。本期判断、缺件和证据明细在当期说明或底稿记录。具体账务审批按原有业务权限执行。

## 既有材料取数、方法与案例

需要结构化取数的任务可用 `finance_record_contract(recordType:"baseline")` 准备本机观察，按实际需求使用 `finance_baseline_materials` 的 `section:"tax"` 或 `section:"calculation"`。既有计算器利用材料回执的 `calculationReader` 验证范围、来源和版本后在本机取规范值，通过 `finance_calculation_run` 留下结果与来源。 [按需取数参考](../plugins/finance/skills/company-baseline/references/materials-and-save.md)

旧方法／案例能力继续按需可用。`business-memory-storage.mjs` 将企业主题、不可覆盖的方法版本和可重建案例索引保存在实际 SQLite，纳入组件迁移、账库只读检查及备份恢复；`business-memory-bootstrap.mjs` 从现库配置、历史凭证/分录、期间、资产、导入来源及已有计算记录建立目录，不复制账务数据库或重算所有财务数字。已过账/封账、草稿、失败、执行未审及非历史期分开；金额不能证明完整算法。`ledger_fact`、`observed_history`、`operator_decision` 与候选分开，方法保留适用范围、取数、日期/金额、去重、转换、科目、执行版本、依据及缺口。账面事实与来源当前性分别披露；已知 changed/missing 阻断依赖方法，当前授权根不可访问的 unavailable 不当作已变，也不能冒称已重新核验。换目录或重新准备不能洗掉已知来源失效。

正常 MCP 原生写入成功后后台同步企业目录；已绑定会话的 `finance_calculation_run` 自动核实实际scope，待完整调用记录落盘再同步，方法脚本执行同样留下可接续案例。未绑定计算保持未知；同步失败不把已执行结果改成可重复执行。读取通过 `live_readonly` 当前快照判断具体方法/对象/来源，不在读取时迁移、暗写索引或重算财务结果。缓存 stale 与业务方法失效分开；显式prepare用于初始化或主动维护，不要求Agent登记事实、维护技术状态或任务DAG。

`business-memory.mjs` 的直接 MCP 入口为 `finance_memory_prepare`、`finance_company_context`、`finance_method_read`、`finance_case_search`、`finance_memory_propose` 和 `finance_method_run`，继续固定模型投影、分页、显式target、实际账库隔离与自动调用记录。稳定 `objectRef` 区分同主题的不同对象，`objectScope=account_set|business_object` 及本机JSON `matchConditions` 给出机器适用条件；context/readMethod传本期sources，只披露 matched/not_matched/unresolved，执行时重新匹配。任何非空自由scope/conditions仍未决，即使另有typed match也不能忽略；解释放notes，确定性资产/结转使用结构化account_set。

对象匹配实际字节SHA在方法记录中固定，并交计算器校验实际采用的snapshot；匹配A1不能在取数时改用A2。采用不符拒绝子脚本执行该版本，后置来源/版本变化或可能副作用保留unknown并核原执行。原生business_object当前仅支持finance_tax_summary_calculate的originals分支：全部actual originals来自已匹配路径并强制SHA，bindings仅指这些originalId，不支持artifactRef派生分支；其他原生对象方法在context/read披露nativeObjectBinding=not_supported、executable=false。账套级native原路径不变，不把对象匹配能力泛化到全部原生工具。

模型只能保存候选；本机 `review-business-method.mjs` 的真实交互审阅展示受影响版本，新增选择并保留理由、生效/终止期、replacementPolicy/replaces。同一主题/对象在目标期间只采用最新revision，回溯或有限区间之外仍按旧选择范围判断。执行只用保存的methodRef、本期参数和来源；current_parameters不能以旧default补本期金额/日期/数量，constant必须采用保存值、caller异值拒绝，缺保存值保持不可执行。支持的VAT/季度等原生安全业务结果及产物索引继续可读；凭证人审、期间、防重复、来源及实际账库控制不放宽。readonly 进程拒绝账库方法写路径；版本不可独立改删，整账删除仅沿原生控制级联所属记忆。

[企业历史参考](../plugins/finance/skills/shared/references/business-memory.md)详述已选方法及来源核查。Markdown 记忆的验收应核四宿主是否定位同一账套文件、Claude 是否由原生载入，以及后续月份的实际应用。

## 整期任务入口与接续

月结按实际问题调用同一份[逐票抵扣规划](../plugins/finance/skills/tax-review/references/vat-planning.md)、[跨期现金简报](../plugins/finance/skills/tax-review/references/tax-cash-brief.md)和[当期及年度申报准备](../plugins/finance/skills/tax-review/references/tax-organizer.md)。角色、模板、示例和两个固定上游版本的改编位置列在[来源清单](../plugins/finance/SOURCES.md)。旧申报与顾问配置可按原资源名读回完整的共用正文，随后按返回的规范资源名解析相对链接，沿工作流读取同仓插件已发布的 Markdown 参考、角色、示例及其业务依赖。四宿主使用同一组主技能入口。

`tax-period/SKILL.md` 处理“完成本期账税/申报准备、接上次补件继续”的整期目标，五阶段表按实际资料和产物选择起点；单项税额、凭证或查询直接进入相应技能。它复用既有账前、凭证、对账、税费、报表技能，按需读取合法税费方案、租赁三口径及税后现金分支，不引入事实登记或任务 DAG。交付前先核真实扣除、优惠、亏损及法定选择的可行性，再区分本期/全年/合同全周期、永久减税/递延；不能按目标税负造成本或改既定事实。

`hosts/shared/task-routing.mjs` 提供四宿主同一短路由。Pi 的 `--append-system-prompt` 与 MCP 描述、Claude 的 `CLAUDE.md`、ZCode 的 `AGENTS.md`、dsh 的显式 `start-dsh.mjs` 任务前缀分别接入已知入口；dsh 不添加未经核实的提示配置 API。Pi 保留原生 tool-search、skills_read 初始可用和其余工具 deferred 注册。配置和提示装配的静态测试不证明模型已读 Skill；实际模型调用轨迹和业务产物另行验收。

`skills_list` 保留 files/labels 并从实际 frontmatter 提供 entries 元数据；`finance_period_review` 只读检查已有调用记录的固定投影。有账套按配置账库实际身份核同企业、账套、期间，分页披露覆盖与遗漏；未建库可显式指定 `unboundCalls.callIds` 逐条复查账前/计算执行记录，但 `scopeVerified=false`，不据此确认企业或汇总整期。来源变化、记录不完整、历史未决及未知均保留；调用 returned、摘要匹配和模型自述不等于业务完成，不因新调用成功关闭旧问题，也不新建任务状态库。

增值税规划可用 `plan: {strategy: "earliest_eligible"}` 与基准方案比较，保留已报所属期和已确认用票。新版本引用前次交接后，期间复核列出实际资料及预测月份、申报回执金额、付款月现金、重算后发生变化的所属期与产物。

年度结果按十二月账套目标读取。期间复核将原生年度工件的范围、版本、累计金额、年度调整与次年承接同调用摘要核对。生成摘要与复核历史记录均从 `workpaper-amounts.mjs` 读取账本金额和税种摘要。缺少全年经营月份或有未决税种时，年度结果保留原生状态。

年度入口 `agency-tax-rules.mjs` 调用 `agency-business-rules.mjs` 逐月重放，重放从 `agency-tax-calculations.mjs` 读取税额算式。原税务入口继续导出已有函数。原生记录说明中的税额源码引用指向实际算式，底稿版本核验同时覆盖年度入口和算式。

## 历史兼容与验证

有实际账套绑定的抵扣测算在本机生成按调用编号保留的会计交接包。包内列明逐票选择、月度税款及付款、已取得的申报和付款材料、政策引用、账表及差额。新进程通过期间复核按同一账套取回，检查来源和文件摘要；后来补件形成新版本，原方案和当时的依据可追溯。

九个业务 Skill、共享参考、官方插件清单、MCP 配置、许可和来源记录统一维护于 `plugins/finance`。MCP direct 及四宿主生成器均读取此目录。`skills_list` 的文件和标签来自仓库内已登记的技能根。direct 的 MCP 握手随 `instructions` 发送与四宿主相同的整期入口。独立连接该服务的 Codex 客户端也能收到这条路由。Claude 使用本仓库本地 marketplace 原位加载插件，`TAXES_AGENT_ROOT` 明确指向同一 clone 提供后端。

四宿主与季度 CLI 的技能资源固定为所选产品源码里的 `plugins/finance`。`FINANCE_SKILLS_DIR` 只接受该内置绝对路径。已生成的 direct 工作区继续使用原参数与账套绑定。

旧编排的任务状态、回执与批次恢复使用[独立维护仓库](https://github.com/huxiaoyang-code/taxes-agent-legacy-harness)里的历史入口。当前产品仅启动 direct，`FINANCE_MCP_PROFILE=harness` 或 `legacy` 会明确拒绝。已有旧批次的执行入口会在认领阶段之前拒绝，原状态和证据可留在受控本机位置供旧版复核。

## 季度账表复核与渐进披露

`finance_quarter_review` 读取同一只读账库事务快照，汇总一个季度的科目余额（期间及结转前后可筛选）、利润表、资产负债表和小企业格式现金流量表。结转前余额是剔除本月实际损益结转后的重建口径，不能冒称历史快照；缺月、未关闭期间、草稿、缺映射与现金流待分类保持异常。报告不写账、不申报、不自动批准。

资料初读由受限 `quarter-read.mjs` 自动留存原件字节、结构、返回范围及时间；正常业务调用的可选 `businessEvidence` 只表达业务字段来源、转换、规则选择及现金流用途。MCP 先检验工具及基础合同，再在执行前实读获准 `FINANCE_SOURCE_ROOT` 内的原件，捕获完整表头、对应原行、实际参数和固定合同含义，拒绝逐值不一致。原说明不能覆盖工具真实字段含义。原件多层表头当前支持 CSV；工作簿仅支持明确工作表及单行唯一表头，复杂结构不能声称已解析。汇总试算已有 `originals/bindings` 时，在配置原件目录的调用中自动复用直接原件绑定；可信引擎派生引用继续由原生汇总工具核验，不伪装原始事实。

中文 HTML 默认先显示总览，随后按业务展开规则与参数、原始表头，再查看四表与凭证明细；技术调用编号放在深入核查区。JSON 数据包来自同一实际账库快照和有效调用记录，原件初读按相同文件摘要、路径及先后时间关联；没有此前读取记录时明确缺少记录。规则适用声明与确定性引擎实际采用的规则分别列示，数值匹配不能证明语义正确。现金流按实际现金凭证核对收付，使用调用前有来源的项目分配，允许一笔付款拆货款和设备款，重复或不足分配保留待分类。现金流业务分类的适用性保持待人工复核，不因分类金额对上就判政策通过。

`finance_workpaper_details` 用本机底稿引用分页读回凭证、库存层和退货成本。重启后重新核对账库身份、原件、代码和底稿摘要，保留原业务记录次序。原件变化时返回原调用的期间复核参数；账库快照变化时标出原生计算须重算。正式写账保留原来的权限、时限和回执核对。


凭证金额映射可引用经签发记录核验的原生底稿固定分录：`sources:[{calculation:{artifactRef,voucherIndex,entryIndex,field:"debit"}}]`，`field` 只允许借方或贷方。此来源先校验同账库、主体、账套、期间、有效期、工件与原件版本，再校验实际传入金额；展示明确标注为计算结果，沿计算调用串回其规则及当时已记录的原件字段结构。它不支持任意 JSON 路径，也不把条件税费试算的所有结果自动当作凭证依据；未接通引用仍显示待核，不能复制派生文件冒充原件。凭证覆盖逐条检查非零金额，实际科目及选择方法随金额展示；零额与系统身份不要求重复绑定。报告关联使用后台实际观察的完整身份，HTTP 凭证写入还需本地同实例真实操作回执与目标凭证相符；配置地址与调用者身份声明不够。业务标识统一采用期间、凭证字、序号，数据库 ID 留在技术索引。原生数据包返回完整摘要与字节数供呈现端核验。


季度报告另行采集同一账库实例、企业、账套与期间的可信核算回执中的未完成状态及 `review.issues`，不以是否提供 `businessEvidence` 为前提。HTML 在总览后直接展开“已知缺件及影响”，工作簿保留同名表，核对项明确需要处理；库存不足等事项的成本、利润和计税基础影响金额保持未知，不补零或代算。传输返回与业务完成分开，历史问题不会仅因后一次调用返回而自动消除，也不据历史问题断言现账必然漏记。该层只呈现已记录问题，不调整业务规则、原件、账簿或执行顺序。

未完成事项表示工具处理状态，不能推断企业未认证、无扣除资格或原件一定缺失；需要区分资料事实、字段表达限制与真实缺件。有已知未解决事项时，报告将账内利润等结果标为暂列、尚不可定稿，影响金额仍为未知。


## 模型自主计算与执行记录

`finance_calculation_run`在正常direct工具面可发现，由`direct-finance.mjs`分派至`finance-calculation.mjs`，无需账套、HTTP后端或完整底稿。Agent自主选Python、JavaScript、表格或已有计算器，专用引擎的业务字段条件仅约束其自身。通用入口接受脚本、自由参数与获准原件引用，不为比例拆分/重分类新增财务schema；正式写账仍使用既有受控能力。

运行器在`FINANCE_AUDIT_DIR/calculations/<runId>/`保存请求、脚本、实际输入、来源文件字节和结构、运行时版本及摘要、stdout/stderr、时间、文件输出索引与失败。每次新版本独立保存，`rerunOf`只关联同目录中真实旧记录且核对旧脚本/输入摘要；不构成不可篡改日志或完整环境锁定。结束核对来源文件、副本、脚本与输入变化。所有路径快照统一为source_snapshot（输入文件快照，来源性质待核）；路径授权及哈希不证明原件，派生文件再次作为输入也不升级其来源性质。CSV默认首行、JSON根结构以及可选精确locator分别标明；没有解析的复杂格式仅保存字节，不声称已读表头。

结果身份为`derived_calculation`、业务状态为`unreviewed`，可独立交付，不是`finance_quarter_review`快照。中文业务账表、规则、参数和缺件影响由脚本或宿主表格产出；自动HTML只叫计算记录与文件索引，不能充当完成的业务报告。原生季度报告及其专用导出保留为可选路径。

脚本使用明确程序和参数，禁用shell字符串；子进程环境不继承模型凭据或 `FINANCE_*`。已配置实际账库时，父进程把可信 `dbPath/sourceRoot/auditDir/sessionPath` 写入本机 `input.financeContext` 供只读取数，caller parameters 不能覆盖，该上下文不经 MCP 回传。此工具按操作系统用户权限运行，不是安全沙箱；不保证任意脚本无副作用，超时也不约束后代进程和内存。记录器本身不调用写账接口，工具注解明确非只读。未通过此工具的宿主Python/表格操作不声称已被自动观测。具体配置与大小边界见[自主计算合同](../plugins/finance/skills/shared/references/calculation.md)。

## 固定账务卡片交付层

`finance-review-card.mjs` 位于业务计算之后：`finance_calculation_run` 接收可选 `reviewCard`，读取本次已索引输出 JSON、核对其完整摘要，独立读取指定银行/盘点/复核输入快照，形成 `cn-finance-review-card/1` 数据 spec 并用固定中文模板渲染。格式为 `quarter-ledger/v1`，支持完整自然季度、明确科目/月度发生/报表字段；不是任意文件解析器，也不是业务算法或做账前置。

固定卡片默认看科目余额、银行与现金、税费及三报表，规则参数和技术记录按需追查。后台自动比较借贷、余额滚算、凭证发生、税费滚算、银行及现金独立输入差额；不判断税法适用或宣称审计通过。外部人工复核记录明确区分，未提供保持未知。金额点击保留原字段值，无法逐格映射就显示缺口。打印保留金额和待核事项。

实际计算记录关联输入输出、模板版本、数据/渲染器/spec/HTML摘要及runId/callId；成功reviewPath只指主卡片，失败独立记录并回退执行索引。正式账库权限、人审、期间、防重复和审计控制继续独立。`quarter-review-worker.mjs` 的摘要覆盖实际scope、完整月份报表与结转前重建值，前期调账导致本季期初或累计变化时摘要随之变化；捕获时间不参与业务摘要。


## 正式入账的日期、金额与来源兜底

`voucher_create`、`voucher_post`、HTTP 及领域导入共用 `posting-evidence-guard.mjs`。它不建立任务 DAG，也不规定 Agent 的业务步骤。明确无效日期、跨期日期、非法金额、借贷不平、原件与参数不符返回 `correction_required / correct_input`；模型应根据原件修正，不能自动挪日期或配平。来源缺失、无法核对、业务选取尚未核实返回 `needs_review / human_review`。普通有源、数值匹配的凭证无需额外人工流程；大额不因金额大而被机械拒绝。

缺日期的草稿保存空日期并带待审信息，正式提交不会默认月初。直接要求正式入账而不满足条件时，业务库不写凭证；完整候选保存在尝试记录中。已经存在的草稿保持草稿。旧已过账凭证的幂等读取不回写，不据此宣称历史凭证已通过新增规则。

凭证借贷金额支持有符号红字，原方向与负号完整保存。单行借、贷不能同时非零；总借贷按有符号整数分相等。期初及其他业务工具仍遵循各自合同，不因红字支持而整体放宽。现金流遇到红字时保留实际现金余额变化并标记分类待核，不能把负数取绝对值、交换收付方向或自动配对。总账、损益和资产负债表按符号计算。

每次尝试在业务校验前向账库同目录的 `posting-attempts/<attemptId>/` 写入并刷新 `begin.json`，保留原始参数及非法数字的类型；`validation-*.json` 保存真实日期校验、原件位置/表头/原值、实际采用值、按分舍入规则和问题；`result.json` 保存结果、来源版本、原生操作 ID 和纠正关联。调用者的规则、理由均标为声明，不能冒充已核事实。记录只留本机；目录拒绝链接，单文件限制 20 MiB，独占创建，写入前记录失败即停止。业务成功后终态记录失败返回 `unknown / query_original_operation`，禁止换新操作 ID 盲目重做。

源金额 `1.005` 和实际采用的 `1.01` 分开保留。再过账继承旧来源时，仅当旧输入归一化后与当前凭证完全一致才复核旧原件；显式提供的新来源按当前提交核对。原件或凭证内容变化使旧审核失效。导入的每张凭证可提供自己的 `businessEvidence`；解析前金额通过 `amountInputEntries` 保留，只有按分等价才可使用，不能借此改变记账金额。

内部折旧和结转通过私有代码能力记录真实推导依据及月末日期规则，不能通过模型提交 `kind` 或 `reviewed` 冒充。外层事务未完成时内部尝试只记 `staged`；季度索引须再检查原生审计已提交且凭证与当前快照一致，才能采用其来源。MCP 创建调用仍保留原证据文件；HTTP、领域调用和补证过账由 `posting-evidence-index.mjs` 接入同一季度复核，稳定证据去重，真实规则或现金流分类变化不隐藏。

本机后台进程与 MCP 进程都必须配置获准原件目录 `FINANCE_SOURCE_ROOT`。后台独立实读原件，不接受模型传来“已经核对”的结果。仅给 MCP 配置来源目录不会给后台隐式授予读取范围。

人工接受通过本机交互命令进行：在同一 `WORKBENCH_DATA_DIR` 下执行 `node scripts/review-posting.mjs <账套ID> <attemptId>`。命令展示候选、问题和来源，要求操作者姓名声明、核对理由及完整确认文本。没有非交互 `--yes`、MCP 或 HTTP 审批接口。批准只绑定当前数据库、实际企业、账套、凭证内容和证据版本，并生成唯一 `approvedOperationId`；下一次提交必须显式使用该 ID，重试沿用该 ID，其他 ID 不能复用批准。无效日期、原值不符等硬错误不能批准；缺日期也不能用批准补成日期。新企业导入失败回滚后可审候选中的实际企业身份，不能将同一临时账套 ID 的批准转给另一企业。

这是现有本机单操作者的信任边界，不是身份认证平台或模型安全沙箱。拥有操作系统权限者仍能操作本机文件和命令。审核记录是操作者声明，正式入账仍须经过原有期间、权限、事务、幂等及业务校验。


导入金额单独复用 `import-amount.mjs` 的原有币符、规范千分位和正负号语法；普通凭证输入仍严格使用十进制格式。日志同时保存导入字符串、语法规则和实际采用的分金额，不改写原件制造匹配。后台还须与 MCP 显式使用同一受信 `FINANCE_AUDIT_DIR`，才能在不同进程核验原生底稿计算来源；实际目标账库由领域层传递，不能由模型声明。缺配置、来源变化或签发记录无法核验时保留待审。


原子导入含多张待审凭证时，本机审核以原生审计的完整请求摘要、数据库和真实企业身份绑定执行意图。后续审核会展示拟沿用的旧候选日期、金额、异常、旧理由和时间。只有旧审批组的执行已明确失败、事务无效果，才能由本次人工确认签发包含旧已审项与新项的不可变审批组及新的 `approvedOperationId`；旧失败回执不修改，不自动增加执行 attempt。未执行、待定、未知或已成功的旧组不能转签。每张实际候选仍须匹配自己受审的内容和原件版本，改其他凭证、来源、企业或完整请求不能复用审批。成功后使用同一组 ID 幂等回放，不重复入账。后台配置缺失、计算来源版本变化等技术问题不得靠人工接受绕过，须先恢复可核来源。
