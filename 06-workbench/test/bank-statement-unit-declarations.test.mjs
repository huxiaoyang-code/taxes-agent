import assert from 'node:assert/strict';
import {test} from 'node:test';
import ExcelJS from 'exceljs';
import {extractBankStatement, projectStatementTables} from '../server/bank-statement-source.mjs';
import {isStatementUnitLabel, statementConversionUnit, statementTitleUnit, statementScaleNote} from '../server/bank-statement-units.mjs';

const columns = ['日期','收入','支出','流水号','余额'];
const record = ['2026-01-08','819','','UNIT-019','8584'];
function project(note, {currency = '币种：人民币', end = false} = {}) {
  const parts = [['本方账号：009931660287'], ...(currency ? [[currency]] : [])];
  if (!end) parts.push([note]);
  parts.push(columns,record);
  if (end) parts.push([note]);
  const rows = parts.map((cells,i) => ({cells,location:{sheet:'交易明细',row:i+1}}));
  return projectStatementTables({tables:[{sheet:'交易明细',rows}]},{period:'2026-01'});
}

test('币种为人民币时另列的计量附注仍约束发生额和余额，不能发出元口径的流水', () => {
  for (const note of ['说明：本表金额和余额均以分为单位。','注：本表所有金额以美元计。',
    '本表金額及餘額均以萬元為單位。','本结单以人民币万元为列报单位。','本表金额按角列示','金额按元列示；余额按百元列示',
    '本期流水按万元记','币种人民币，记数口径为分','流水按仟元核算','计量口径：未知单位',
    '注：金额以本行内部计量单位列示。','单笔金额超过限额时金额按分记录。','交易数值均为人民币的分','All amounts and balances are in cents.',
    'Note: All figures are expressed in thousands of CNY.','Amounts shown in minor units.',
    'Amounts are reported in US dollars.','Amounts represent hundredths of a yuan.','Amounts are multiplied by 100.']) {
    for (const end of [false,true]) {
      const result = project(note,{end});
      assert.deepEqual(result.locations,[],note);
      assert.ok(result.errors.some(e => e.code === 'statement_currency_or_unit_unsupported' && e.location.row === (end ? 5 : 3)),note);
    }
  }
});

test('从独立附注核实人民币元的实际位置，阈值提示保留原义', () => {
  for (const note of ['说明：本表金额和余额均以人民币元为单位。','所有金额按元列示。',
    '本表金额均以人民币元计。','本期流水按元记','记数口径为人民币元','金额单位为人民币元，注：余额为交易日末余额。',
    'All amounts and balances are in Chinese yuan.','Note: Amounts are expressed in CNY.',
    'All amounts and balances in this statement are expressed in Chinese yuan (CNY).','本表所列收入、支出和余额均以人民币元计列。']) {
    for (const end of [false,true]) {
      const result = project(note,{currency:'',end});
      assert.deepEqual(result.errors,[],note);
      assert.deepEqual(result.unitLocation,{sheet:'交易明细',row:end?4:2},note);
      assert.equal(result.locations.length,1);
    }
  }
  for (const notice of ['单笔超过10万元须提供附单','本期利息已计入本金','请在下一页查看余额的显示明细','本行提供7×24小时自助服务']) {
    const separate = project(notice,{currency:''});
    assert.deepEqual(separate.errors,[]);
    assert.equal(separate.unitLocation,undefined);
  }
  for (const note of ['金额单位：人民币元 本方卡号：009931660287','本方卡号：009931660287 金额单位：人民币元']) {
    const paired = project(note,{currency:''});
    assert.deepEqual(paired.errors,[]);
    assert.deepEqual(paired.unitLocation,{sheet:'交易明细',row:2});
  }
});

test('Excel 明细上下方的真实附注均进入原件预检，发生额和余额同时拦截', async () => {
  for (const [note,end] of [['本表金额和余额均以分为单位。',true],['本表所有金额以美元计。',false]]) {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('交易明细');
    sheet.addRows([['本方账号：009931660287'],['币种：人民币']]);
    if (!end) sheet.addRow([note]);
    sheet.addRows([columns,['2026-01-08',819,null,'UNIT-019',8584]]);
    if (end) sheet.addRow([note]);
    const result = await extractBankStatement({bytes:Buffer.from(await book.xlsx.writeBuffer()),extension:'.xlsx'},{period:'2026-01'});
    assert.deepEqual(result.statement.locations,[]);
    assert.ok(result.errors.some(e=>e.code==='statement_currency_or_unit_unsupported'));
  }
});

test('表格的金额或余额字段和交易对手、手续费各自的币种独立核对', () => {
  const parse = matrix => projectStatementTables({tables:[{sheet:'流水',rows:matrix.map((cells,i) =>
    ({cells, location:{sheet:'流水',row:i+1}}))}]},{period:'2026-01'});
  for (const field of ['收支单位','余额单位','入账金额显示单位','报表单位','Reporting unit','Original amount unit']) {
    const result = parse([[...columns,field],[...record,'分']]);
    assert.deepEqual(result.locations,[],field);
    assert.equal(result.errors[0].code,'statement_currency_or_unit_unsupported');
  }
  const merged = parse([['金额单位','','分'],columns,record]);
  assert.equal(merged.errors[0].code,'statement_currency_or_unit_unsupported');
  const number = parse([['金额单位：人民币元'],['手续费币种','USD'],['对手账户币种：USD'],columns,record]);
  assert.deepEqual(number.errors,[]);
  assert.deepEqual(number.unitLocation,{sheet:'流水',row:1});
  const independent = parse([['手续费币种：USD；本表收支以分计。'],columns,record]);
  assert.deepEqual(independent.locations,[]);
  assert.equal(independent.errors[0].code,'statement_currency_or_unit_unsupported');
});

test('缺日期或金额的交易行不能凭摘要中的计量说明被跳过', () => {
  const cells = [columns,record,['','','','REF','All amounts are in yuan.']];
  for (const visual of [false,true]) {
    const origin = visual ? {page:1} : {sheet:'流水'};
    const rows = cells.map((values,i) => ({cells:values,location:visual ? {...origin,line:i+1} : {...origin,row:i+1}}));
    const result = projectStatementTables({tables:[{...origin,rows}]},{period:'2026-01'});
    assert.equal(result.locations.length,1);
    assert.ok(result.errors.some(issue=>issue.location?.[visual ? 'line':'row']===3));
  }
});

test('标题各个位置明确属于本账户的计价物分别核实，陌生计量和矛盾声明整批待核', () => {
  const placements = unit => [
    unit + '活期存款账户对账单',
    '结算银行定期' + unit + '存款账户对账单',
    '活期账户对账单 - ' + unit,
    '账户交易明细（' + unit + '）',
  ];
  for (const [unit,expected] of [['人民币元','CNY'],['瑞士法郎','unsupported'],['XYZ','unsupported'],['本行筹码','unsupported']]) {
    for (const title of placements(unit)) {
      assert.equal(statementTitleUnit(title),expected,title);
      const check = project(title,{currency:''});
      if (expected === 'CNY') {
        assert.deepEqual(check.errors,[],title);
        assert.equal(check.unitLocation.row,2,title);
      } else {
        assert.deepEqual(check.locations,[],title);
        assert.equal(check.errors[0].code,'statement_currency_or_unit_unsupported',title);
      }
    }
  }
  for (const title of ['USD business checking account statement','Demand deposit account statement - ZXC',
    '人民币元活期存款账户对账单（实际金额单位：分）', '美元活期账户对账单；币种：人民币']) {
    assert.equal(project(title,{currency:''}).errors[0]?.code,'statement_currency_or_unit_unsupported',title);
  }
});

test('企业和银行名称、对手资料、索引与交易阈值都不能为本方证明金额单位', () => {
  for (const title of ['美元贸易有限公司活期存款账户对账单','Bank Statement – USD Trading Ltd.',
    '开户行：欧元商业银行','户名：CNY Accounting Ltd.','USD Savings Bank — Account Statement',
    '汇入活期账户交易明细','本次结单所属收款账户：009931660287','本次结单所属收款账户 (Statement holder’s receiving account)：009931660287',
    '结单封面','银行交易明细（广州分行）','账户对账单（对方币种：USD）','对账单单笔超过10万元须人工复核']) {
    assert.equal(statementTitleUnit(title),undefined,title);
    const result = project(title,{currency:''});
    assert.equal(result.unitLocation,undefined,title);
    assert.deepEqual(result.errors,[],title);
  }
  for (const title of ['美元贸易有限公司人民币元活期存款账户对账单',
    '人民币元活期存款账户对账单（对方币种：USD）','Bank Statement CNY – USD Trading Ltd.',
    '户名：USD Overseas Ltd.；本方金额单位：人民币元']) {
    const check = project(title,{currency:''});
    assert.deepEqual(check.errors,[],title);
    assert.equal(check.unitLocation?.row,2,title);
  }
  for (const title of ['CNY Trading Ltd. USD savings account statement','户名：人民币元商贸有限公司 本表计量单位：分',
    '美元活期存款账户对账单（对方币种：人民币元）']) {
    assert.equal(project(title,{currency:''}).errors[0]?.code,'statement_currency_or_unit_unsupported',title);
  }
});

test('整表计量标签只接受当前作用域，合并格右侧或同列下方的实际值参与核验', () => {
  for (const label of ['本表计量单位','本结单列报口径','本方账户结算币别','整表金额计量单位','本次发生额计价货币',
    'Statement measurement unit','Reporting currency','定点精度']) assert.ok(isStatementUnitLabel(label),label);
  for (const label of ['单位名称','用人单位','开户单位','客户名称','对方账户计价货币','手续费币种','Counterparty currency',
    '未知单位','本次结单所属收款账户']) assert.equal(isStatementUnitLabel(label),false,label);
  const parse = cells => projectStatementTables({tables:[{sheet:'明细',rows:cells.map((row,i) =>
    ({cells:row,location:{sheet:'明细',row:i+1}}))}]},{period:'2026-01'});
  for (const values of [
    [['币种：人民币'],['本表计量单位','','分（人民币辅币）']],
    [['币种：人民币'],['本结单列报口径'],['内部计价格']],
    [['人民币元活期账户对账单'],['本次发生额计价货币','NZD']],
    [['币种：人民币'],['定点精度',2]],
  ]) {
    const check=parse([...values,columns,record]);
    assert.deepEqual(check.locations,[]);
    assert.equal(check.errors[0]?.code,'statement_currency_or_unit_unsupported');
  }
});

test('隐含小数位、编码比例和金额括注不能被人民币声明覆盖，显示精度不改变单位', () => {
  for (const note of [
    '数值说明：发生额和余额省略小数点，末两位为小数。','下列发生额及余额的最后两位为小数。',
    '金额和余额须还原小数点。','本表金额的最右三位代表小数部分。','本表金额采用定点整数编码。',
    '实际金额及余额 = 表列数值 / 100（元）。','金额取值说明：发生额（分）、余额（分）',
    'Amounts are fixed-point integers.','Amounts use an implied decimal point.',
    'The decimal separator is omitted.','The trailing two digits denote the fractional part.',
    'CNY amounts are printed without a decimal separator.','No decimal point is shown.',
    'The rightmost three positions encode the decimal part.','Monetary entries use the smallest currency unit (1/100 yuan).',
  ]) {
    assert.equal(statementScaleNote(note),'unsupported',note);
    for (const end of [true,false]) {
      const result=project(note,{end});
      assert.deepEqual(result.locations,[],note);
      assert.ok(result.errors.some(e=>e.code==='statement_currency_or_unit_unsupported'&&e.location.row===(end?5:3)),note);
    }
  }
  for (const note of ['实际数已按两位小数显示。','余额保留小数点后两位。','金额采用两位小数格式。','金额不省略小数点。','All amounts are shown to two decimal places.',
    'The decimal point is printed.','We do not omit the decimal point.','利率末两位为小数。']) assert.equal(statementScaleNote(note),undefined,note);
  for (const note of ['本期金额以人民币元列示并保留两位小数。','本表数据以“人民币元”表示。','Amounts are in yuan, rounded to two decimal places.']) {
    assert.equal(statementScaleNote(note),'CNY',note);
    assert.deepEqual(project(note,{currency:''}).errors,[]);
  }
  for (const note of ['存款金额为美元并保留两位小数。','Amounts are in euros, displayed to two decimal places.',
    '本期金额以人民币元列示，但实际发生额省略小数点。','小数点已省略；本表计量单位为人民币元']) {
    assert.equal(statementScaleNote(note),'unsupported',note);
  }
});

test('独立组合的发行人、计价位置和附注各自核验，正常阈值不能冲掉本方外币', () => {
  for (const issuer of ['瑞士法郎商贸有限公司','CNY Import Ltd.']) {
    for (const [currency,want] of [['人民币元','CNY'],['波兰兹罗提','unsupported'],['内部结算点','unsupported']]) {
      const title = issuer + ' ' + currency + '定期存款账户对账单';
      for (const note of ['','（对手方币种：USD）','；单笔超过5000元须附回单']) {
        const check = project(title + note,{currency:''});
        assert.equal(statementTitleUnit(title + note),want,title + note);
        assert.equal(check.locations.length,want==='CNY'?1:0,title + note);
      }
    }
  }
  for (const title of ['美元活期存款账户对账单（金额单位：人民币元）',
    '美元活期存款账户对账单 单笔超过10万元须附回单']) {
    assert.equal(statementTitleUnit(title),'unsupported',title);
  }
});

test('本方保留小数点和对手省略小数点分别按原声明判断', async () => {
  const printed = '金额和余额保留小数点，按两位小数列示。';
  const implied = '金额和余额省略小数点，末两位为小数。';
  for (const [ours, theirs, accepted] of [[printed, implied, true], [implied, printed, false]]) {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('原始明细');
    sheet.addRows([['账户交易明细'], ['本方账号','006058971234'], ['金额单位','人民币元'],
      ['本方信息'], ['数值格式',ours], ['对手方信息'], ['数值格式',theirs],
      ['交易日期','收入','支出','余额','流水号'], ['2026-01-13',73.58,null,382.41,'MIR-DOT']]);
    const bytes = Buffer.from(await book.xlsx.writeBuffer());
    const result = await extractBankStatement({bytes, extension:'.xlsx'}, {period:'2026-01'});
    if (accepted) {
      assert.deepEqual(result.errors,[]);
      assert.deepEqual(result.statement.unitLocation,{sheet:'原始明细',row:3});
      assert.deepEqual(result.statement.locations,[{sheet:'原始明细',row:9}]);
      assert.match(result.csvText,/"73\.58","MIR-DOT","","382\.41"/u);
    } else {
      assert.ok(result.errors.some(e => e.code === 'statement_currency_or_unit_unsupported' && e.location.row === 5));
      assert.deepEqual(result.statement.locations,[]);
    }
  }
  for (const note of ['金额未保留小数点。','金额需要手工保留小数点。','保留小数点仅供示例。',
    '金额和余额保留小数点，末两位为小数。','金额以分列示，余额保留小数点。']) {
    assert.equal(statementScaleNote(note),'unsupported',note);
  }
});

test('只接受可核实的实际显示精度，未明的小数或比例说明无需另有金额主语就能拦截', () => {
  for (const note of ['本期金额未打印小数点。','The amount field has two decimal places implied.',
    'The final two digits of each amount are the fractional part.','小数点的落位参见导出协议。',
    '精度由上传字典确定。','Precision: see the data layout.','Fractional field follows the file definition.',
    'Raw scale is implementation-defined.','本期金额未按两位小数显示。','小数点显示异常。',
    'Decimal separator is shown only for totals.','Decimal places are not printed.',
    '显示精度：未知，但其余数据保留两位小数。','日期和发生额均采用待定的定点精度。']) {
    assert.equal(statementScaleNote(note),'unsupported',note);
    for (const end of [false,true]) {
      const check=project(note,{end});
      assert.deepEqual(check.locations,[],note);
      assert.ok(check.errors.some(e=>e.code==='statement_currency_or_unit_unsupported'&&e.location.row===(end?5:3)),note);
    }
  }
  for (const note of ['显示精度：金额保留两位小数。','两位小数已实际显示。','Two decimal places are explicitly printed.',
    'The decimal point is always included.','金额小数位超过两位须附单。','时间戳使用定点精度。',
    '日期用小数点分隔年月日。','流水号采用固定精度编码。','Counterparty amounts have implicit decimal places.',
    '交易对手余额小数位未打印。']) {
    assert.equal(statementScaleNote(note),undefined,note);
    assert.deepEqual(project(note).errors,[],note);
  }
  assert.equal(statementScaleNote('对手金额保留两位小数；本方数值精度不明。'),'unsupported');
  assert.equal(statementScaleNote('交易对手发生额隐含小数点；本方金额单位：人民币元。'),'CNY');
});

test('原件等式两侧的显示数量和人民币元数量须同时成立，同值才能证明按元列示', () => {
  for (const label of ['单位换算','本表金额换算关系','单位折算比例','Unit conversion factor','Reporting unit equivalence']) {
    assert.equal(isStatementUnitLabel(label),true,label);
    assert.equal(statementConversionUnit(label),'unsupported',label);
  }
  for (const note of ['本表所列金额及余额，每一个显示单位相当于0.01元。','单位换算：100格 = 1元。',
    '每表内单位；相当于；人民币0.01元。','人民币元与显示值的换算关系：1人民币元对应200个表内单位。',
    '一元折合100格。','每一个表列单位近似一元。','每十个刻度折为若干元。','每个显示单位所代表的数额参见附页。',
    'Each displayed unit is equivalent to 0.01 yuan.','CNY 1 corresponds to 20 reported units.',
    'One yuan per 100 displayed ticks.','200 units = 200 euros.','1元 = 1个不明口径。',
    '0格 = 0元。','每个单位约等于1元。','One raw unit is not equal to one yuan.',
    '每一个显示单位是参照另附口径安排的。','本表单位换算：人民币','Unit conversion: CNY',
    '币种：人民币元；单位换算','单位换算；金额单位：人民币元',
    '单位换算：元（分）','每100个表内单位对应1元；每个显示单位等于1元。']) {
    assert.equal(statementConversionUnit(note),'unsupported',note);
    assert.equal(statementScaleNote(note),'unsupported',note);
    const result=project(note);
    assert.ok(result.errors.some(e=>e.code==='statement_currency_or_unit_unsupported'&&e.location.row===3),note);
    assert.deepEqual(result.locations,[],note);
  }
  for (const note of ['本表所列金额及余额，每一显示单位相当于1.00元。','1元 = 一格。',
    '单位折算：人民币1元对应1个表内单位。','100格 = 100.00人民币元。',
    'One displayed unit corresponds to one yuan.','CNY 1 equals one reported unit.',
    '本方每个显示单位为1元。','1.00人民币元/格','One yuan per displayed unit.','单位换算：人民币元']) {
    assert.equal(statementConversionUnit(note),'CNY',note);
    assert.equal(statementScaleNote(note),'CNY',note);
    const result=project(note,{currency:''});
    assert.deepEqual(result.errors,[],note);
    assert.equal(result.unitLocation?.row,2,note);
  }
});

test('换算标准只约束本方原件，业务阈值和另列的对手、手续费不能提供计量证明', () => {
  for (const note of ['对方金额，每一个显示单位相当于0.01元。','手续费单位换算：100格 = 1元。',
    '手续费换算，0.02元等于一个显示单位。','Counterparty amounts, each printed unit equals 0.1 yuan.',
    '汇率：100美元等于720元。','单笔金额超过100元需复核。','一笔超过900元即触发复核。']) {
    assert.equal(statementConversionUnit(note),undefined,note);
    assert.equal(statementScaleNote(note),undefined,note);
    assert.deepEqual(project(note).errors,[],note);
  }
  for (const note of ['对手金额，每个显示单位相当于0.01元；本表单位换算：100格等于1元。',
    '本方每个显示单位相当于0.01元；手续费以元计。','若金额超过500元，实际每个显示单位代表0.01元。',
    '本表金额已打印小数点，100个显示单位等于1元。']) {
    assert.equal(statementScaleNote(note),'unsupported',note);
  }
  assert.equal(statementScaleNote('对手金额，每个显示单位相当于0.01元；本方金额单位：人民币元。'),'CNY');
  for (const mixed of ['One displayed unit corresponds to one yuan; Currency: USD.',
    'Unit conversion: CNY 1 equals one reported unit; actual balances are in cents.',
    '每个显示单位等于人民币1元；余额实际以分计。','发生额按分计；1格等于1元。']) {
    assert.equal(statementScaleNote(mixed),'unsupported',mixed);
    assert.deepEqual(project(mixed).locations,[],mixed);
  }
});

test('同一换算字段在右侧、下方及逐笔明细按相同原值规则核实', () => {
  const basics=[['本方账号：009931660287'],['币种','人民币']];
  const label='单位换算';
  for (const [value, canUse] of [['1单位 = 1元',true],['人民币元',true],['100格 = 1元',false],
    ['CNY',false],['人民币',false],['元（分）',false],['',false]]) {
    for (const matrix of [
      [...basics,[label,'',value],columns,record],
      [...basics,[label],[value],columns,record],
      [...basics,[...columns,label],[...record,value]],
    ]) {
      const rows=matrix.map((cells,i)=>({cells,location:{sheet:'明细',row:i+1}}));
      const result=projectStatementTables({tables:[{sheet:'明细',rows}]},{period:'2026-01'});
      if (canUse) {
        assert.deepEqual(result.errors,[],JSON.stringify(matrix));
        assert.equal(result.locations.length,1);
      } else {
        assert.deepEqual(result.locations,[],JSON.stringify(matrix));
        assert.ok(result.errors.some(e=>e.code==='statement_currency_or_unit_unsupported'),JSON.stringify(matrix));
      }
    }
  }
});
