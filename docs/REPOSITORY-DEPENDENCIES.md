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
  NATIVE["账簿、凭证、资产与报表"]
  DATA[("本机 SQLite · 账务和业务方法")]
  AUDIT["实际调用、来源、产物与操作身份"]
  BIND --> HOST
  SKILL --> HOST
  HOST -->|"宿主读写绑定文件"| MEMORY
  HOST --> MCP
  MCP -->|"skills_read / resources/read"| SKILL
  MCP --> FACADE["工作台内部门面"]
  FACADE --> DIRECT
  FACADE -->|启用且匹配时| CATALOG["内置查询目录"]
  MCP -->|"记账、查询等已有原生接口"| HTTP
  HTTP --> NATIVE
  NATIVE --> DATA
  DIRECT -->|"按业务权限和账套绑定"| DATA
  MCP --> AUDIT
```

`callTool` 按工具合同分派到本机业务、内置查询目录或工作台 HTTP。`executeRecordedTool` 在 MCP 运行时自动留痕。工作台的 `/api/business-baseline/materials` 复用 `finance_baseline_materials`，银行原件导入使用 Web 工作台或本机命令。[MCP 运行时](../05-reconstruction/codex/mcp/finance-mcp/server-runtime.mjs) · [工作台 HTTP](../06-workbench/server/server.mjs) · [架构与调用链](AGENT-ARCHITECTURE.md)

## 核心源码依赖

下图记录 Step 2A 收口前的依赖。当前 MCP 只从工作台内部门面导入，门面按调用场景加载具名绑定。[现行调用图](architecture-map.md#模块依赖关系) · [门面与门禁](CODE-INDEX.md)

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
  DIRECT -. 增值税交接 .-> VAT["vat-period-handoff"]
  VAT -->|"loadRecord / safeFile"| REVIEW
  REVIEW --> AMOUNTS["workpaper-amounts"]
  DIRECT --> AMOUNTS
  ANNUAL["agency-tax-rules"] -. 年度逐月重放 .-> REPLAY["agency-business-rules"]
  REPLAY --> TAX["agency-tax-calculations"]
  ANNUAL -->|保留原有导出| TAX
  AGENT["agent-tools"] -. 模型投影 .-> MODEL["finance-model-entry"]
  MODEL --> RAW["agent-tools-raw"]
  AGENT --> RAW
  LOG --> EVIDENCE["business-evidence"]
  EVIDENCE --> DETAILS["direct-finance-details"]
  DETAILS --> CTX["finance-call-context"]
  LOG --> CTX
```

[工具目录](../05-reconstruction/codex/mcp/finance-mcp/direct-tool-catalog.mjs) · [Skill 清单](../06-workbench/server/finance-skill-assets.mjs) · [会话绑定](../05-reconstruction/codex/hosts/shared/business-session.mjs) · [原生记忆](../06-workbench/server/business-memory.mjs)

## 源码循环

Step 0 有 2 组静态循环，纳入动态导入共 6 组。依次拆开调用取证、四宿主启动、期间复核、模型与原生工具、年度税务、存储与恢复后，总数分别为 5、4、3、2、1、0 组。全库门禁分别检查静态导入、字面量动态导入和枚举宿主后的完整图。

## 热点与维护范围

表中保留 `e2864f3` 基线的运行源码导入统计。入度是直接依赖该文件的模块数，出度是该文件直接依赖的模块数。MCP 运行时已拆至 `server-runtime.mjs`。

| 文件 | 入度 | 出度 | 主要职责 |
| --- | ---: | ---: | --- |
| [offline-material-adapters](../06-workbench/server/offline-material-adapters.mjs) | 36 | 4 | `fields`、`validateScope`、`normalizeMaterial` 跨领域复用。 |
| [money](../06-workbench/server/money.mjs) | 27 | 0 | `parseMoney` 等金额基础合同。 |
| [direct-finance](../06-workbench/server/direct-finance.mjs) | 2 | 25 | `callDirectFinanceTool` 汇集不同业务入口。 |
| [local-audit-storage](../06-workbench/server/local-audit-storage.mjs) | 16 | 12 | `executePreparedOperation`、`withAuditSavepoint` 负责审计事务和回滚。 |
| [business-session](../05-reconstruction/codex/hosts/shared/business-session.mjs) | 10 | 6 | 为已生成工作区提供稳定入口，按需加载各宿主启动器和 Claude hook。 |
| [business-session-binding](../05-reconstruction/codex/hosts/shared/business-session-binding.mjs) | 6 | 2 | 从实际账库核实会话身份、审计目录与记忆路径。 |
| MCP `server.mjs`（历史路径） | 0 | 21 | 工具校验、调用分派与留痕现在位于 [server-runtime.mjs](../05-reconstruction/codex/mcp/finance-mcp/server-runtime.mjs)。 |
| [business-memory](../06-workbench/server/business-memory.mjs) | 5 | 11 | 依据账套与版本准备、读取、审阅和执行方法。 |
| [finance-skill-assets](../06-workbench/server/finance-skill-assets.mjs) | 4 | 0 | 中文 Skill 与受控旧资源名的随包声明。 |

全仓体检位于工作台的独立开发包，Windows 冷拷贝沿用原有的工作台命令集。体检使用 TypeScript 5.9.3 的语法树解析运行源码，按文件对去重，再用 Tarjan 算法求强连通分量。默认命令只有在总环数为零时才返回成功。逐环命令另核对消失的成员组及所有剩余组的完整成员。

```sh
cd 06-workbench/tools/dependency-cycles
npm ci --ignore-scripts
npm run check:cycles
npm run check:mcp-boundary
npm test
npm run check:cycles -- --before f95646a --after HEAD --removed 06-workbench/server/local-audit-storage.mjs
```

在 `06-workbench` 目录运行 `npm --prefix tools/dependency-cycles run check:cycles` 也会检查整个仓库。

Step 0 共 262 个运行文件、734 条静态边和 827 条含字面量动态导入的边。第 6 环后共 280 个运行文件、776 条静态边、865 条含字面量动态导入的边。枚举四个宿主适配器后共有 869 条边。报告另列依赖操作者参数或外部 SDK 的运行时加载点。新增未能归类的加载点会使体检失败。
