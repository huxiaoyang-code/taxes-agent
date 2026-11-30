# direct 依赖体检

依赖边表示源码文件引用另一个文件。循环和入度用来定位改动波及范围。业务入口、读写和授权由实际工具合同、宿主绑定和原生领域接口决定。本文以 `e2864f3` 为拆分基线，统计范围为本次拆分后的主仓库。

## 正常业务调用

这张图按运行时调用画。宿主原生加载九个业务 Skill，MCP 也可按需披露同一份随包正文。`MEMORY.md` 保存账套口径，已选业务方法及案例另走本机领域存储。四宿主共用账套绑定。Claude Code 使用原生 Auto Memory，Pi、dsh 和 ZCode 使用各自的文件工具。

```mermaid
flowchart TD
  HOST["Pi / Claude Code / dsh / ZCode"]
  BIND["会话绑定 · 实际库 / 企业 / 账套 / 期间"]
  MEMORY["账套 MEMORY.md"]
  SKILL["九个中文业务 Skill 及共享方法"]
  MCP["direct MCP stdio"]
  DIRECT["原生底稿、取材、计算、复核和方法工具"]
  HTTP["本机模型工具 HTTP · 固定投影"]
  NATIVE["账簿、凭证、银行、资产与报表"]
  DATA[("本机 SQLite · 账务和业务方法")]
  AUDIT["实际调用、来源、产物与操作身份"]
  BIND --> HOST
  SKILL --> HOST
  HOST -->|"宿主读写绑定文件"| MEMORY
  HOST --> MCP
  MCP -->|"skills_read / resources/read"| SKILL
  MCP --> DIRECT
  MCP -->|"记账、查询等已有原生接口"| HTTP
  HTTP --> NATIVE
  NATIVE --> DATA
  DIRECT -->|"按业务权限和账套绑定"| DATA
  MCP --> AUDIT
```

`callTool` 按工具名选择 `callDirectFinanceTool` 或 `callBackend`，`executeRecordedTool` 自动留痕。工作台 HTTP 的 `/api/business-baseline/materials` 只复用 `finance_baseline_materials`，stdio 仍是其余 direct 领域工具的发现和分派入口。 [MCP 服务](../05-reconstruction/codex/mcp/finance-mcp/server.mjs) · [本机 HTTP](../06-workbench/server/server.mjs) · [架构与调用链](AGENT-ARCHITECTURE.md)

## 核心源码依赖

实线为静态导入，虚线为已定位的字面量 `import()`。下图聚焦宿主、工具合约、技能清单、自动留痕和账套记忆。跨进程调用和实际读写见上图。

```mermaid
flowchart LR
  STDIO["MCP server.mjs"] --> CATALOG["direct-tool-catalog"]
  CATALOG --> TOOLS["tools / direct-tools"]
  STDIO --> SKILLS["finance-skill-assets"]
  STDIO --> DIRECT["direct-finance"]
  STDIO --> LOG["finance-call-chain"]
  STDIO --> METHODS["business-memory"]
  DIRECT --> METHODS
  STDIO -. 读取会话绑定 .-> SCOPE["business-session"]
  METHODS -. 按需读取 .-> METHOD_DB["business-memory-storage"]
  SCOPE --> BINDING["business-session-binding"]
  SCOPE -. 启动与接续 .-> CLAUDE["Claude launcher"]
  CLAUDE --> BINDING
  DIRECT -. 期间复核 .-> REVIEW["finance-period-review"]
  REVIEW -->|"taxSummary / workpaperLedgerAmounts"| DIRECT
  LOG --> EVIDENCE["business-evidence"]
  EVIDENCE --> DETAILS["direct-finance-details"]
  DETAILS --> CTX["finance-call-context"]
  LOG --> CTX
```

[工具目录](../05-reconstruction/codex/mcp/finance-mcp/direct-tool-catalog.mjs) · [Skill 清单](../06-workbench/server/finance-skill-assets.mjs) · [会话绑定](../05-reconstruction/codex/hosts/shared/business-session.mjs) · [原生记忆](../06-workbench/server/business-memory.mjs)

## 源码循环

Step 0 的静态导入有 2 组循环，纳入动态导入共 6 组。调用取证改造后分别剩 1 组和 5 组，宿主启动改造后分别剩 **1 组**和 **4 组**。下表列出尚存的强连通分量。

| 类型 | 闭环与代表符号 |
| --- | --- |
| 静态 7 文件 · 扩展后 10 文件 | `local-audit-storage` 与 `local-backup` 双向导入。另一支经 `local-write-lock`、`local-batch-storage` 回到审计。静态成员还含 `auxiliary-storage`、`bank-storage`、`business-memory-storage`。动态边并入 `db`、`import-storage`、`local-restore-batch`。 |
| 延迟 · 2 文件 | `agency-business-rules` 引用 `agency-tax-rules`，`calculateAgencyAnnualAdjustments` 再动态读取 `replayAgencyFinancials`。 |
| 延迟 · 3 文件 | `direct-finance` 动态进入 `finance-period-review`，后者回用金额投影。`vat-period-handoff` 经 `loadRecord` / `safeFile` 连入同组。 |
| 延迟 · 2 文件 | `agent-tools` 在请求时取 `finance-model-entry.callModelTool`，模型入口将 `callAgentTool` 作为默认原生调用。 |

## 热点与维护范围

表中为运行源码去重后的直接本地导入。入度反映直接依赖该文件的模块数，出度反映该文件直接依赖的模块数。宿主绑定、记忆及技能清单在下表单列，便于定位当前产品入口。

| 文件 | 入度 | 出度 | 主要职责 |
| --- | ---: | ---: | --- |
| [offline-material-adapters](../06-workbench/server/offline-material-adapters.mjs) | 35 | 4 | `fields`、`validateScope`、`normalizeMaterial` 跨领域复用。 |
| [money](../06-workbench/server/money.mjs) | 27 | 0 | `parseMoney` 等金额基础合同。 |
| [direct-finance](../06-workbench/server/direct-finance.mjs) | 3 | 24 | `callDirectFinanceTool` 汇集不同业务入口。 |
| [local-audit-storage](../06-workbench/server/local-audit-storage.mjs) | 18 | 8 | `executePreparedOperation`、`withAuditSavepoint` 连接事务与恢复。 |
| [business-session](../05-reconstruction/codex/hosts/shared/business-session.mjs) | 10 | 6 | 为已生成工作区提供稳定入口，按需加载各宿主启动器和 Claude hook。 |
| [business-session-binding](../05-reconstruction/codex/hosts/shared/business-session-binding.mjs) | 6 | 2 | 从实际账库核实会话身份、审计目录与记忆路径。 |
| [MCP server](../05-reconstruction/codex/mcp/finance-mcp/server.mjs) | 0 | 21 | `callTool`、`executeRecordedTool` 组合目录、验证、分派与记录。 |
| [business-memory](../06-workbench/server/business-memory.mjs) | 5 | 11 | 依据账套与版本准备、读取、审阅和执行方法。 |
| [finance-skill-assets](../06-workbench/server/finance-skill-assets.mjs) | 4 | 0 | 中文 Skill 与受控旧资源名的随包声明。 |

从仓库根运行以下命令。体检使用 TypeScript 5.9.3 的语法树解析运行源码，按文件对去重，再用 Tarjan 算法求强连通分量。默认命令只有在总环数为零时才返回成功。逐环命令另核对消失的成员组及所有剩余组的完整成员。

```sh
npm ci --prefix tools/dependency-cycles --ignore-scripts
node tools/dependency-cycles/check.mjs
node tools/dependency-cycles/check.mjs --before 23ae166 --after HEAD --removed 05-reconstruction/codex/hosts/shared/business-session.mjs
```

Step 0 共 262 个文件、734 条静态边和 827 条含字面量动态导入的边。第 2 环后为 264 个文件、736 条静态边及 829 条含字面量动态导入的边。枚举四个宿主适配器后共有 833 条边。报告另列依赖操作者参数或外部 SDK 的运行时加载点。新增未能归类的加载点会使体检失败。
