# Step 0 功能基线

在 `06-workbench` 安装锁文件指定的依赖，使用支持 `node:sqlite` 的 Node 环境运行。已验证 Node 24.15.0。脚本通过 Git 读取已提交的版本，测试进程需要能连接本机回环地址。

```sh
node --test test/refactor-baseline-comparison.test.mjs
node scripts/check-refactor-baseline.mjs
node scripts/check-refactor-baseline.mjs --candidate <commit>
node scripts/check-refactor-baseline.mjs --candidate HEAD --same-seal-as <上一环提交>
node scripts/check-refactor-baseline.mjs --candidate HEAD --same-seal-as <上一环提交> --disabled-bank-mcp
```

标准答案来自 [expected.json](expected.json) 固定的主线提交和 26 份合成输入。默认候选是当前 `HEAD`。每轮从同一份合成种子库开始，固定合成进程的日期、审计耗时和 UUID，使凭证编号、调用引用及审计记录可逐项比较。

验收暂停银行 MCP 后的候选，功能对账与旧测试比较命令都加 `--disabled-bank-mcp`。原始清单仍有 70 项，候选须恰好移除[指定的 15 个名称](../../helpers/refactor-baseline-bank-tools.mjs)。其余工具的顺序、参数和返回数据逐项核对。功能报告的 `bankToolAvailability` 保留原始目录差异。

对于应当沿用上一环底稿封条的改造，`--same-seal-as` 会在固定基线验收完成后，另用同一份资料和种子库重放上一环。两环须有相同封条、摘要、原始底稿哈希和 SQLite 全表数据。新进程还须按上一环签发的月度和年度引用读回完全相同的响应。

每次运行在 `.agent-runs/step0-*/` 下保存独立结果。`input-inventory.json` 记录原件、事实和清单的逐文件 SHA-256。`A0/` 保存同一组输入经真实 MCP 得到的完整响应、两份原始底稿、入账回执及 SQLite 全库快照。`result.json` 记录每轮文件摘要、差异位置和门禁结论。

- **同版重放**。月度费用底稿、12 个月年度重放、70 个工具的契约、实际入账回执及 SQLite 全表逐项比对。重启后读回月度凭证和年度全部 12 条，连同三页的分页游标、文本和元数据一起核对。同一版本的原始摘要和两份底稿的文件哈希也必须一致。
- **版本封条**。脚本只在临时导出的主线代码中追加一行注释。用新版打开旧月度、年度底稿须得到 `finance_details_version_changed`。同一资料重算时，独立核验代码快照、依赖、底稿内容及文件摘要，比较全部业务字段。新进程重新打开当版月度底稿后，按凭证日期和三条分录的实际来源正式入账，再用本机回执读回并到 SQLite 核对。
- **严格对照**。同版重放要求 SQLite 全库零差异。临时注释对照保留 Step 0 原始严格检查，须检出 10 个 SQLite 审计、备份和记忆单元格及一项入账证据摘要的变化。
- **换版对账**。所有业务账务数据、表结构、行身份和其余字段要求零差异。只有实际换封条，才单列允许位置上的指纹更新。合成子进程把原生 SHA-256 的输入字节保存在 `hash-witnesses/`。父进程独立重算每个摘要，递归比较前后输入字节，只允许已验证的底稿代码清单指纹和记录器源码指纹逐级传递。业务记忆和审计的 JSON 字段还逐层核对键、语义位置及原始串。`result.json` 的 `comparisons` 保留原始差异，`fingerprintChanges` 标明每个变更的表、行、列、JSON 路径、前后指纹、推导关系及剩余差异。

此语料覆盖一个合成小企业、每月一笔未付费用、年度汇总和一张正式入账凭证。[历史测试实测结果](historical-tests.json)保存了基线提交上四项原有命令的退出状态、失败用例或套件名称，以及本机原始日志的 SHA-256。

旧测试比对使用同名的 `npm-test`、`claude-direct`、`smoke`、`office-export` 四组 `.log` 和 `.exit` 文件。用以下命令核验 Step 0 日志哈希，检查 Claude 工具发现，并比对其余命令的套件、日志中具名的失败用例及 Office 失败阶段。

```sh
node test/helpers/compare-refactor-tests.mjs --baseline <Step0日志目录> --candidate <本轮日志目录>
```

期间复核另按相同历史编号跨版本对照。在 `06-workbench` 下依次运行两条命令。第一条签发两份底稿和两版增值税交接，保存改造前的完整 MCP 响应。第二条复用原调用目录，对照原件齐全、原件改变、原件缺失及次月追溯时的完整响应，并核对 SQLite 全表。

```sh
node test/helpers/period-review-history.mjs record 5eb21ee
node test/helpers/period-review-history.mjs compare HEAD <第一条命令输出的目录>
```

模型与原生入口使用上一环对账产出的合成已入账库。两次调用分别读取同一张分录，核对投影、完整原文、错误及引用在同一进程与重启后的行为。对照保留所有字段，仅映射两个实际读回并核验绑定的随机引用。

```sh
node test/helpers/model-tools-parity.mjs record <上一环工作树> <上一环对账的step0目录>
node test/helpers/model-tools-parity.mjs compare <本环工作树> <第一条命令输出的目录>
```

年度税务迁移改变封条覆盖的源码。第一条命令从 Step 0 与上一环分别对账，核对旧月底稿、年度底稿遭拒的完整回包及新版签发后跨进程读回入账。第二条命令读取同一运行的两个提交归档，逐项核对 72 种原生记录、4 种专项契约、格式合法但未登记的类型、格式非法的输入及工具目录。只有[已确认的 59 处路径](annual-tax-code-references.json)可以变化，每条记录的引用位置、行号和源码行也须相符。

```sh
node scripts/check-refactor-baseline.mjs --candidate HEAD --changed-seal-from 6edc335
node test/helpers/check-annual-tax.mjs <第一条命令输出的step0目录>
```

专项材料的 25 个文件固定到改造前的 SHA-256 清单摘要。两版各签发 12 份月底稿、一份年度底稿，并重放缺少六月的请求。对账逐项覆盖完整 MCP 回包、经封条核验的底稿、税额调整、次年余额和 SQLite 终态。
