// 宿主负责装配长期业务委托及已绑定的账套环境。具体工序在触发的技能中维护。
const bankWorkbenchRouting = '宿主的银行 MCP 工具已暂停。宿主可用原件、凭证和科目明细核账。Skill 中的 bank_* 是工作台操作，由操作者在页面办理，draftRef 由签发草稿的工作台消费。结单文件也可用本机银行 CLI 预览并确认导入。';

export const PERIOD_TASK_ROUTING = [
  '以真实业务、当期适用规则和客户已确认的约定为依据，完成本次委托。',
  '核实本次绑定的企业、账套与期间，沿用账套记忆中本期有效的约定。',
  '存在合法选择时，比较本期支付和全年税后现金影响，给出可解释的推荐。',
  '交付前读回实际账簿和产物，能在委托内修正的差异自行修正。',
  bankWorkbenchRouting,
].join('');

export const FINANCE_MCP_DISCOVERY = '本机财税工具支持账套和记忆、账前资料、凭证账簿、资产往来、税费、报表及期间复核。' +
  bankWorkbenchRouting + '按当前业务搜索所需工具并查看其参数与权限。需要查阅业务方法时，可用 skills_list 查看目录，skills_read 读取所选正文或参考。';
