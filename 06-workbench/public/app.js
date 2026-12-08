// app.js — 记账 + 报表 网页前端（零依赖）
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (n) => (Number(n) || 0).toFixed(2);
const today = () => new Date().toISOString().slice(0, 10);
const thisMonth = () => new Date().toISOString().slice(0, 7);

let META = { coa: [], standards: [] };
let SETS = [], SET_ID = null, SET = null, ACCOUNTS = [];

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { "content-type": "application/json" },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
let toastTimer;
function toast(msg, isErr) {
  const t = $("#toast");
  t.textContent = msg; t.className = "toast" + (isErr ? " err" : "");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add("hidden"), 3200);
}
const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };

// ------------------------------------------------------------------ 账套
async function loadMeta() { META = await api("/api/meta"); }
async function loadSets(selectId) {
  SETS = await api("/api/account-sets");
  const sel = $("#accountSetSelect");
  sel.innerHTML = SETS.length
    ? SETS.map((s) => `<option value="${s.id}">${esc(s.name)}（${esc(s.taxpayer_type)}）</option>`).join("")
    : `<option value="">（暂无账套）</option>`;
  if (selectId) sel.value = selectId;
  SET_ID = sel.value ? +sel.value : null;
  await selectSet();
}
async function selectSet() {
  bankClear();
  SET = SET_ID ? await api(`/api/account-sets/${SET_ID}`) : null;
  ACCOUNTS = SET_ID ? await api(`/api/account-sets/${SET_ID}/accounts`) : [];
  $("#setMeta").textContent = SET ? `启用期间 ${SET.start_period} · ${SET.accounting_standard}` : "请先新建账套";
  if (SET) {
    const info = $("#setMeta");
    info.append(document.createTextNode(SET.enterprise ? ' · 企业身份 ' + SET.enterprise.enterpriseKey : ' · 企业身份未关联'));
    if (!SET.enterprise) {
      const bind = document.createElement('button'); bind.id = 'btnBindEnterprise'; bind.textContent = '关联企业身份';
      bind.onclick = bindEnterpriseDialog; info.append(bind);
    }
  }
  for (const id of ["#vPeriod", "#rPeriod", "#aPeriod", "#pPeriod"]) { const el = $(id); if (!el.value) el.value = SET?.start_period || thisMonth(); }
  renderAccounts(); renderOpening(); await loadVouchers(); renderPeriods(); await renderAssets();
  fillCodeSelect();
  $("#btnExportReport").disabled = !SET_ID;
  $("#reportExportStatus").textContent = "";
  $("#reportOut").innerHTML = "";
  $("#reportWarnings").textContent = "";
}
function bindEnterpriseDialog() {
  if (!SET_ID || SET?.enterprise) return;
  const target = SET_ID;
  const d = document.createElement('dialog');
  d.innerHTML = '<h3>关联历史账套企业身份</h3><p>请核实这是本企业账套；确认关联不会改变原账务，也不能强制换绑。</p>'
    + '<label>稳定企业身份 <input id="bindKey" /></label>'
    + '<label><input type="checkbox" id="bindConfirm" />我已核实并确认此账套属于该企业</label>'
    + '<button id="bindCancel">取消</button><button id="bindOk">确认关联</button>';
  document.body.appendChild(d); d.showModal(); d.addEventListener('close', () => d.remove());
  $('#bindCancel', d).onclick = () => d.close();
  $('#bindOk', d).onclick = guard(async () => {
    await api('/api/account-sets/' + target + '/enterprise', { method: 'POST', body: {
      enterprise: { enterpriseKey: $('#bindKey', d).value }, confirmNewBinding: $('#bindConfirm', d).checked,
    } });
    d.close(); await loadSets(target); toast('企业身份已关联');
  });
}
function newSetDialog() {
  const d = document.createElement("dialog");
  d.innerHTML = `
    <h3>新建账套</h3>
    <div class="row"><label>稳定企业身份 <input id="nsEnterpriseKey" placeholder="统一社会信用代码或稳定的本机企业编号" required /></label></div>
    <p class="hint">一家企业一个账套。已有同企业账套请在首页账套列表选择；显示名称不参与身份判断。</p>
    <div class="row"><label>名称 <input id="nsName" placeholder="例：某某贸易有限公司" /></label></div>
    <div class="row"><label>纳税人性质 <select id="nsTax"><option>小规模纳税人</option><option>一般纳税人</option></select></label></div>
    <div class="row"><label>会计准则 <select id="nsStd">${META.standards.map((s) => `<option>${s}</option>`).join("")}</select></label></div>
    <div class="row"><label>启用期间 <input type="month" id="nsStart" value="${thisMonth()}" /></label></div>
    <div class="row" style="justify-content:flex-end">
      <button id="nsCancel">取消</button><button id="nsOk" class="primary">创建</button>
    </div>`;
  document.body.appendChild(d);
  d.showModal();
  $("#nsCancel", d).onclick = () => d.close();
  d.addEventListener("close", () => d.remove());
  $("#nsOk", d).onclick = guard(async () => {
    const set = await api("/api/account-sets", { method: "POST", body: {
      enterprise: { enterpriseKey: $("#nsEnterpriseKey", d).value },
      name: $("#nsName", d).value.trim(), taxpayer_type: $("#nsTax", d).value,
      accounting_standard: $("#nsStd", d).value, start_period: $("#nsStart", d).value } });
    d.close(); await loadSets(set.id); toast("账套已创建，已载入标准科目表");
  });
}

// ------------------------------------------------------------------ 导入账套
function readFileText(file, encoding) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = () => rej(new Error("文件读取失败"));
    r.readAsText(file, encoding);
  });
}
function readFileBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1));
    reader.onerror = () => reject(new Error("文件读取失败"));
    reader.readAsDataURL(file);
  });
}
function downloadText(name, text) {
  const blob = new Blob([text], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  URL.revokeObjectURL(a.href);
}
function importSetDialog() {
  const d = document.createElement("dialog");
  d.style.minWidth = "640px";
  d.innerHTML = `
    <h3>导入账套</h3>
    <div class="row"><label>稳定企业身份 <input id="impEnterpriseKey" required /></label></div>
    <p class="hint">首次导入会创建企业唯一账套；已有同企业账套时拒绝。已有绑定：${SETS.filter(s => s.enterprise).map(s => esc(s.enterprise.enterpriseKey) + ' → #' + s.id + ' ' + esc(s.name)).join('；') || '暂无'}</p>
    <p class="hint">两种方式：① 一个 JSON 文件（最稳）；② 四张 CSV（账套/科目/期初余额/凭证，Excel 另存为 CSV）。
    导入前先预检，借贷不平、科目不存在会明确报错。</p>
    <div class="row">
      <label>CSV 编码 <select id="impEnc"><option value="utf-8">UTF-8</option><option value="gbk">GBK / GB18030（中文 Excel 常见）</option></select></label>
      <button id="impTpl" class="ghost">下载 CSV 模板</button>
    </div>
    <div class="row"><label>① JSON 文件 <input type="file" id="impJson" accept=".json,application/json" /></label></div>
    <div class="row" style="gap:10px">
      <label>账套.csv <input type="file" id="impMeta" accept=".csv,.txt" /></label>
      <label>科目.csv <input type="file" id="impAccounts" accept=".csv,.txt" /></label>
    </div>
    <div class="row" style="gap:10px">
      <label>期初余额.csv <input type="file" id="impOpenings" accept=".csv,.txt" /></label>
      <label>凭证.csv <input type="file" id="impVouchers" accept=".csv,.txt" /></label>
    </div>
    <div id="impResult" class="card hidden" style="max-height:280px"></div>
    <div class="row" style="justify-content:flex-end">
      <button id="impCancel">取消</button>
      <button id="impPreview">预检</button>
      <button id="impConfirm" class="primary" disabled>确认导入</button>
    </div>`;
  document.body.appendChild(d); d.showModal();
  let importInput = null;
  const enterprise = () => ({ enterpriseKey: $("#impEnterpriseKey", d).value });
  d.addEventListener("input", () => { $("#impConfirm", d).disabled = true; });
  d.addEventListener("change", () => { $("#impConfirm", d).disabled = true; });
  d.addEventListener("close", () => d.remove());
  $("#impCancel", d).onclick = () => d.close();
  $("#impTpl", d).onclick = guard(async () => {
    const t = await api("/api/import/templates");
    downloadText("账套.csv", t.meta); downloadText("科目.csv", t.accounts);
    downloadText("期初余额.csv", t.openings); downloadText("凭证.csv", t.vouchers);
    toast("已下载 4 个 CSV 模板");
  });
  const showValidation = (v) => {
    const el = $("#impResult", d); el.classList.remove("hidden");
    el.innerHTML = `<div><b>${v.ok ? "✅ 预检通过" : "❌ 预检未通过"}</b></div>
      <div class="hint">账套：${esc(v.summary.account_set || "—")} · 启用 ${esc(v.summary.start_period || "—")} ·
      额外科目 ${v.summary.accounts} · 期初 ${v.summary.opening_balances} · 凭证 ${v.summary.vouchers}（${v.summary.entries} 分录）</div>
      ${v.errors.length ? `<div style="color:#d03050"><b>错误（${v.errors.length}）</b><ul>${v.errors.slice(0, 30).map((e) => `<li>${esc(e)}</li>`).join("")}</ul></div>` : ""}
      ${v.warnings.length ? `<div style="color:#e6a23c"><b>提示（${v.warnings.length}）</b><ul>${v.warnings.slice(0, 20).map((e) => `<li>${esc(e)}</li>`).join("")}</ul></div>` : ""}`;
  };
  $("#impPreview", d).onclick = guard(async () => {
    const enc = $("#impEnc", d).value;
    const jsonFile = $("#impJson", d).files[0];
    if (jsonFile) {
      importInput = { payload: JSON.parse(await readFileText(jsonFile, "utf-8")) };
      const r = await api("/api/import/account-set", { method: "POST", body: { ...importInput, enterprise: enterprise(), dryRun: true } });
      showValidation(r.validation); $("#impConfirm", d).disabled = !r.validation.ok; return;
    }
    const files = { meta: $("#impMeta", d).files[0], accounts: $("#impAccounts", d).files[0],
      openings: $("#impOpenings", d).files[0], vouchers: $("#impVouchers", d).files[0] };
    if (!Object.values(files).some(Boolean)) return toast("请选择 JSON 或至少一张 CSV", true);
    const selected = Object.entries(files).filter(([, file]) => file);
    const encoded = await Promise.all(selected.map(async ([slot, file]) => [slot, await readFileBase64(file)]));
    importInput = { files: Object.fromEntries(encoded), encoding: enc,
      fileNames: Object.fromEntries(selected.map(([slot, file]) => [slot, file.name])) };
    const r = await api("/api/import/parse", { method: "POST", body: { ...importInput, enterprise: enterprise() } });
    showValidation(r.validation); $("#impConfirm", d).disabled = !r.validation.ok;
    if (r.validation.ok) toast("预检通过，可确认导入"); else toast("预检未通过，见下方错误", true);
  });
  $("#impConfirm", d).onclick = guard(async () => {
    const r = await api("/api/import/account-set", { method: "POST", body: { ...importInput, enterprise: enterprise(), dryRun: false } });
    if (!r.created) { showValidation(r.validation); $("#impConfirm", d).disabled = true; return; }
    d.close(); await loadSets(r.created.id);
    toast(`账套已导入：${r.created.name}（凭证 ${r.created.vouchers} 张）`);
  });
}

// ------------------------------------------------------------------ 科目
function renderAccounts() {
  if (!SET_ID) return $("#accountList").innerHTML = `<p class="hint">请先新建账套</p>`;
  $("#accountList").innerHTML = `<table><thead><tr><th>编码</th><th>名称</th><th>类别</th><th>方向</th></tr></thead>
    <tbody>${ACCOUNTS.map((a) => `<tr><td>${esc(a.code)}</td><td>${esc(a.name)}</td><td>${esc(a.category)}</td>
      <td>${a.direction === "debit" ? "借" : "贷"}${a.contra ? "（备抵）" : ""}</td></tr>`).join("")}</tbody></table>`;
}
function addAccountDialog() {
  if (!SET_ID) return toast("请先新建账套", true);
  const d = document.createElement("dialog");
  d.innerHTML = `<h3>新增科目</h3>
    <div class="row"><label>编码 <input id="acCode" /></label><label>名称 <input id="acName" /></label></div>
    <div class="row"><label>类别 <select id="acCat"><option>资产</option><option>负债</option><option>权益</option><option>成本</option><option>损益</option></select></label>
      <label>方向 <select id="acDir"><option value="debit">借</option><option value="credit">贷</option></select></label></div>
    <div class="row" style="justify-content:flex-end"><button id="acCancel">取消</button><button id="acOk" class="primary">新增</button></div>`;
  document.body.appendChild(d); d.showModal();
  $("#acCancel", d).onclick = () => d.close(); d.addEventListener("close", () => d.remove());
  $("#acOk", d).onclick = guard(async () => {
    ACCOUNTS = await api(`/api/account-sets/${SET_ID}/accounts`, { method: "POST", body: {
      code: $("#acCode", d).value.trim(), name: $("#acName", d).value.trim(),
      category: $("#acCat", d).value, direction: $("#acDir", d).value } });
    d.close(); renderAccounts(); fillCodeSelect(); renderOpening(); toast("科目已新增");
  });
}

// ------------------------------------------------------------------ 期初
function renderOpening() {
  if (!SET_ID) return $("#openingList").innerHTML = "";
  api(`/api/account-sets/${SET_ID}/opening-balances`).then((obs) => {
    const map = new Map(obs.map((o) => [o.code, o]));
    $("#openingList").innerHTML = `<table><thead><tr><th>编码</th><th>名称</th><th class="num">借方期初</th><th class="num">贷方期初</th></tr></thead>
      <tbody>${ACCOUNTS.map((a) => { const o = map.get(a.code) || {};
        return `<tr><td>${esc(a.code)}</td><td>${esc(a.name)}</td>
          <td class="num"><input type="number" step="0.01" data-code="${a.code}" data-side="debit" value="${o.debit || ""}" /></td>
          <td class="num"><input type="number" step="0.01" data-code="${a.code}" data-side="credit" value="${o.credit || ""}" /></td></tr>`; }).join("")}</tbody></table>`;
  }).catch(() => {});
}
const saveOpening = guard(async () => {
  const map = new Map();
  $$("#openingList input").forEach((i) => {
    const e = map.get(i.dataset.code) || { code: i.dataset.code, debit: 0, credit: 0 };
    e[i.dataset.side] = Number(i.value) || 0; map.set(i.dataset.code, e);
  });
  const items = [...map.values()].filter((e) => e.debit || e.credit);
  await api(`/api/account-sets/${SET_ID}/opening-balances`, { method: "PUT", body: { items } });
  toast("期初余额已保存");
});

// ------------------------------------------------------------------ 凭证
async function loadVouchers(offset = 0) {
  if (!SET_ID) return $("#voucherList").innerHTML = "";
  const p = $("#vPeriod").value, s = $("#vStatus").value;
  const qs = new URLSearchParams(); if (p) qs.set("period", p); if (s) qs.set("status", s);
  const setId = SET_ID;
  qs.set('limit', 101);
  qs.set('offset', Number.isInteger(offset) ? offset : 0);
  const all = await api(`/api/account-sets/${setId}/vouchers?${qs}`);
  if (SET_ID !== setId || p !== $('#vPeriod').value || s !== $('#vStatus').value) return;
  const list = all.slice(0, 100);
  $("#voucherList").innerHTML = !list.length ? `<p class="hint">暂无凭证</p>` :
    `<table><thead><tr><th>期间</th><th>字号</th><th>日期</th><th>摘要</th><th class="num">借方</th><th class="num">贷方</th><th>状态</th><th>操作</th></tr></thead>
     <tbody>${list.map((v) => `<tr><td>${v.period}</td><td>${v.word}-${String(v.number).padStart(3, "0")}</td><td>${v.voucher_date}</td>
       <td>${esc(v.summary)}</td><td class="num">${money(v.total_debit)}</td><td class="num">${money(v.total_credit)}</td>
       <td><span class="badge ${v.status}">${v.status === "posted" ? "已过账" : "草稿"}</span></td>
       <td><button data-act="trace" data-id="${v.id}">查原件</button>${v.status === "posted"
          ? `<button data-act="unpost" data-id="${v.id}">反过账</button>`
          : `<button data-act="edit" data-id="${v.id}">编辑</button><button data-act="post" data-id="${v.id}">过账</button><button class="danger" data-act="del" data-id="${v.id}">删除</button>`}
       </td></tr>`).join("")}</tbody></table>`;
  if (offset > 0 || all.length > list.length) {
    const nav = document.createElement('div');
    nav.className = 'row';
    for (const [visible, label, next] of [[offset > 0, '上一页', offset - 100], [all.length > list.length, '下一页', offset + 100]]) {
      if (!visible) continue;
      const button = document.createElement('button');
      button.textContent = label;
      button.onclick = guard(() => loadVouchers(next));
      nav.append(button);
    }
    $('#voucherList').append(nav);
  }
}
function bindVoucherActions(root) {
  root.onclick = guard(async (ev) => {
    const b = ev.target.closest("button[data-act]"); if (!b) return;
    const id = +b.dataset.id, act = b.dataset.act;
    if (act === "trace") return showTraceVoucher(SET_ID, { voucherId: id });
    if (act === "post") { await api(`/api/account-sets/${SET_ID}/vouchers/${id}/post`, { method: "POST" }); toast("已过账"); }
    if (act === "unpost") { await api(`/api/account-sets/${SET_ID}/vouchers/${id}/unpost`, { method: "POST" }); toast("已反过账"); }
    if (act === "del") { if (!confirm("确认删除该草稿凭证？")) return; await api(`/api/account-sets/${SET_ID}/vouchers/${id}`, { method: "DELETE" }); toast("已删除"); }
    if (act === "edit") { const v = await api(`/api/account-sets/${SET_ID}/vouchers/${id}`); return openEditor(v); }
    await loadVouchers();
  });
}

function lineRow(e = {}) {
  return `<tr>
    <td class="code"><select class="l-code">${ACCOUNTS.map((a) =>
      `<option value="${a.code}" ${e.code === a.code ? "selected" : ""}>${a.code} ${esc(a.name)}</option>`).join("")}</select></td>
    <td><input class="l-sum" value="${esc(e.summary || "")}" placeholder="摘要" /></td>
    <td class="amt"><input class="l-debit" type="number" step="0.01" value="${e.debit ? money(e.debit) : ""}" /></td>
    <td class="amt"><input class="l-credit" type="number" step="0.01" value="${e.credit ? money(e.credit) : ""}" /></td>
    <td><button class="danger" data-del="1">×</button></td></tr>`;
}
function openEditor(v) {
  const wrap = $("#voucherEditor");
  wrap.classList.remove("hidden");
  wrap.innerHTML = `
    <div class="row">
      <strong>${v ? "编辑凭证" : "录入凭证"}</strong>
      <label>期间 <input type="month" id="ePeriod" value="${v?.period || $("#vPeriod").value || SET.start_period}" /></label>
      <label>日期 <input type="date" id="eDate" value="${v?.voucher_date || today()}" /></label>
      <label>字号 <input id="eWord" style="width:56px" value="${v?.word || "记"}" /> - <span>${v ? String(v.number).padStart(3, "0") : "自动"}</span></label>
    </div>
    <div class="row"><label style="flex:1">摘要 <input id="eSummary" style="width:100%" value="${esc(v?.summary || "")}" /></label></div>
    <table class="vlines"><thead><tr><th>科目</th><th>摘要</th><th class="num">借方</th><th class="num">贷方</th><th></th></tr></thead>
      <tbody id="eLines">${(v?.entries?.length ? v.entries : [{}, {}]).map(lineRow).join("")}</tbody></table>
    <div class="vtotals"><span>借方合计 <b id="tDebit">0.00</b></span><span>贷方合计 <b id="tCredit">0.00</b></span><span id="tDiff"></span></div>
    <div class="row" style="justify-content:flex-end">
      <button id="eAddLine">+ 加一行</button>
      <button id="eCancel">取消</button>
      <button id="eDraft">存草稿</button>
      <button id="ePost" class="primary">保存并过账</button>
    </div>`;
  wrap.dataset.vid = v?.id || "";
  const recalc = () => {
    let d = 0, c = 0;
    $$("#eLines tr").forEach((tr) => { d += Number($(".l-debit", tr).value) || 0; c += Number($(".l-credit", tr).value) || 0; });
    $("#tDebit").textContent = money(d); $("#tCredit").textContent = money(c);
    const diff = Math.round((d - c) * 100) / 100;
    $("#tDiff").innerHTML = `<span class="${diff === 0 ? "ok" : "diff"}">${diff === 0 ? "借贷平衡" : "差额 " + money(diff)}</span>`;
  };
  wrap.oninput = recalc;
  wrap.onclick = (ev) => {
    if (ev.target.id === "eAddLine") { $("#eLines").insertAdjacentHTML("beforeend", lineRow()); recalc(); }
    if (ev.target.dataset.del) { ev.target.closest("tr").remove(); recalc(); }
  };
  $("#eCancel").onclick = () => wrap.classList.add("hidden");
  const collect = () => ({
    period: $("#ePeriod").value, voucher_date: $("#eDate").value, word: $("#eWord").value.trim() || "记",
    summary: $("#eSummary").value.trim(),
    entries: $$("#eLines tr").map((tr) => ({
      code: $(".l-code", tr).value, summary: $(".l-sum", tr).value.trim(),
      debit: Number($(".l-debit", tr).value) || 0, credit: Number($(".l-credit", tr).value) || 0
    })).filter((e) => e.debit || e.credit)
  });
  const save = guard(async (post) => {
    const body = { ...collect(), status: post ? "posted" : "draft" };
    const vid = wrap.dataset.vid;
    if (vid) { await api(`/api/account-sets/${SET_ID}/vouchers/${vid}`, { method: "DELETE" }).catch(() => {}); }
    await api(`/api/account-sets/${SET_ID}/vouchers`, { method: "POST", body });
    wrap.classList.add("hidden"); $("#voucherList").onsubmit; await loadVouchers(); toast(post ? "凭证已过账" : "草稿已保存");
  });
  $("#eDraft").onclick = () => save(false);
  $("#ePost").onclick = () => save(true);
  recalc();
}

// ------------------------------------------------------------------ 资产
async function renderAssets() {
  if (!SET_ID) return $("#assetList").innerHTML = "";
  const list = await api(`/api/account-sets/${SET_ID}/assets`);
  $("#assetList").innerHTML = !list.length ? `<p class="hint">暂无资产卡片</p>` :
    `<table><thead><tr><th>ID</th><th>类型</th><th>名称</th><th class="num">原值</th><th class="num">残值率</th>
      <th class="num">月计提</th><th class="num">已提</th><th class="num">剩余</th><th>起提</th><th>操作</th></tr></thead><tbody>
      ${list.map((a) => `<tr><td>${a.id}</td><td>${a.kind === "fixed" ? "固定资产" : "无形资产"}</td><td>${esc(a.name)}</td>
        <td class="num">${money(a.original_cost)}</td><td class="num">${(a.residual_rate * 100).toFixed(0)}%</td>
        <td class="num">${money(a.monthly)}</td><td class="num">${money(a.accumulated)}</td><td class="num">${money(a.remaining)}</td>
        <td>${a.start_period}</td><td><button class="danger" data-del="${a.id}">删除</button></td></tr>`).join("")}</tbody></table>`;
  $("#assetList").onclick = guard(async (ev) => {
    const b = ev.target.closest("button[data-del]"); if (!b) return;
    if (!confirm("确认删除该资产卡片？")) return;
    await api(`/api/account-sets/${SET_ID}/assets/${b.dataset.del}`, { method: "DELETE" });
    await renderAssets(); toast("已删除");
  });
  await renderDepRuns();
}
async function renderDepRuns() {
  if (!SET_ID) return;
  const runs = await api(`/api/account-sets/${SET_ID}/depreciation-runs`);
  $("#depRunList").innerHTML = !runs.length ? "" :
    `<h4>计提记录</h4><table><thead><tr><th>期间</th><th>资产ID</th><th class="num">金额</th><th>凭证ID</th></tr></thead><tbody>
     ${runs.slice(0, 60).map((r) => `<tr><td>${r.period}</td><td>${r.asset_id}</td><td class="num">${money(r.amount)}</td><td>${r.voucher_id ?? ""}</td></tr>`).join("")}</tbody></table>`;
}
function addAssetDialog() {
  if (!SET_ID) return toast("请先新建账套", true);
  const d = document.createElement("dialog");
  d.innerHTML = `<h3>新增资产</h3>
    <div class="row"><label>类型 <select id="asKind"><option value="fixed">固定资产</option><option value="intangible">无形资产</option></select></label>
      <label>名称 <input id="asName" /></label></div>
    <div class="row"><label>原值 <input type="number" step="0.01" id="asCost" /></label>
      <label>残值率 <input type="number" step="0.01" id="asResidual" value="0.05" /></label>
      <label>使用月数 <input type="number" id="asLife" value="60" /></label></div>
    <div class="row"><label>起提期间 <input type="month" id="asStart" value="${$("#aPeriod").value || SET.start_period}" /></label>
      <label>费用科目 <select id="asExpense"></select></label></div>
    <div class="row" style="justify-content:flex-end"><button id="asCancel">取消</button><button id="asOk" class="primary">新增</button></div>`;
  document.body.appendChild(d); d.showModal();
  $("#asExpense", d).innerHTML = ACCOUNTS.filter((a) => a.category === "损益")
    .map((a) => `<option value="${a.code}">${a.code} ${esc(a.name)}</option>`).join("");
  $("#asExpense", d).value = "5602";
  $("#asCancel", d).onclick = () => d.close(); d.addEventListener("close", () => d.remove());
  $("#asOk", d).onclick = guard(async () => {
    await api(`/api/account-sets/${SET_ID}/assets`, { method: "POST", body: {
      kind: $("#asKind", d).value, name: $("#asName", d).value.trim(), original_cost: Number($("#asCost", d).value),
      residual_rate: Number($("#asResidual", d).value), useful_life_months: Number($("#asLife", d).value),
      start_period: $("#asStart", d).value, expense_account: $("#asExpense", d).value } });
    d.close(); await renderAssets(); toast("资产卡片已新增");
  });
}

// ------------------------------------------------------------------ 报表
const REPORT_FORMATS = {
  csv: {
    label: "CSV", extension: ".csv",
    mime: /^text\/csv\b/i,
    magic: (bytes) => bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf,
    magicError: "服务器返回的内容不是带 UTF-8 BOM 的 CSV，下载已取消",
  },
  xlsx: {
    label: "Excel 工作簿", extension: ".xlsx",
    mime: /^application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet$/i,
    magic: (bytes) => bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04,
    magicError: "服务器返回的内容不是有效的 Excel（XLSX）工作簿，下载已取消",
  },
  pdf: {
    label: "PDF", extension: ".pdf",
    mime: /^application\/pdf\b/i,
    magic: (bytes) => bytes.length >= 5 && String.fromCharCode(...bytes.subarray(0, 5)) === "%PDF-",
    magicError: "服务器返回的内容不是有效的 PDF 文档，下载已取消",
  },
};
// 固定的用户提示文字：绝不渲染服务端堆栈、环境详情或字体路径。
const REPORT_ERROR_MESSAGES = {
  period_required: "请选择报表期间", period_invalid: "报表期间格式不正确", period_before_start: "期间早于账套启用期间",
  period_not_registered: "该期间尚未登记，请先在期间页登记", account_set_not_found: "账套不存在，请重新选择",
  account_code_required: "请选择明细账科目", account_not_found: "所选科目不存在，请重新选择",
  report_kind_unsupported: "不支持此报表类型", report_format_unsupported: "不支持此导出格式",
  report_data_invalid: "报表金额数据异常（含非有限数值），已取消导出",
  office_text_too_long: "报表中有字段超过单格长度上限，无法生成该格式；请缩短账套名称、科目名称或摘要后重试",
  pdf_font_unavailable: "服务器缺少可嵌入的中文字体，暂时无法生成 PDF；请改用 CSV 或 Excel",
  pdf_font_glyph_missing: "当前中文字体缺少报表所需字符，无法生成 PDF；请改用 CSV 或 Excel",
  report_export_failed: "服务器生成报表失败，请稍后重试",
};
function reportErrorMessage(error, status) {
  if (error && typeof error.error === "string" && REPORT_ERROR_MESSAGES[error.error]) return REPORT_ERROR_MESSAGES[error.error];
  if (status >= 500 || !error?.message) return `导出失败（HTTP ${status}），请稍后重试`;
  return String(error.message);
}
function fillCodeSelect() { $("#rCode").innerHTML = ACCOUNTS.map((a) => `<option value="${a.code}">${a.code} ${esc(a.name)}</option>`).join(""); }
async function downloadReport() {
  const status = $("#reportExportStatus"), button = $("#btnExportReport"), formatSelect = $("#rFormat");
  status.textContent = "";
  if (!SET_ID) { status.textContent = "请先选择或新建账套"; return; }
  const kind = $("#rKind").value, period = $("#rPeriod").value, code = $("#rCode").value;
  const format = formatSelect.value, spec = REPORT_FORMATS[format];
  const source = `${SET?.name || `账套 ${SET_ID}`} · ${period}`;
  if (!spec) { status.textContent = "请选择导出格式"; return; }
  if (!period) { status.textContent = "请选择报表期间"; return; }
  if (kind === "ledger" && !code) { status.textContent = "请选择明细账科目"; return; }
  const query = new URLSearchParams({ period, format });
  if (kind === "ledger") query.set("code", code);
  button.disabled = true; formatSelect.disabled = true;
  status.textContent = `正在生成 ${spec.label}…`;
  try {
    const response = await fetch(`/api/account-sets/${SET_ID}/reports/${kind}/export?${query}`);
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(reportErrorMessage(error, response.status));
    }
    // 读取字节前检查声明类型：HTML/JSON 错误页绝不能另存为报告。
    const contentType = response.headers.get("content-type") || "";
    if (!spec.mime.test(contentType)) throw new Error(`服务器返回的类型不是 ${spec.label}，下载已取消`);
    const disposition = response.headers.get("content-disposition") || "";
    const encodedName = disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
    const filename = encodedName ? decodeURIComponent(encodedName) : `${kind}-${period}${spec.extension}`;
    if (!filename.toLowerCase().endsWith(spec.extension)) throw new Error(`服务器返回的文件名与所选格式（${spec.label}）不一致，下载已取消`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const lengthHeader = response.headers.get("content-length");
    if (lengthHeader !== null && Number(lengthHeader) !== bytes.length) throw new Error("下载内容不完整（长度与响应头不一致），已取消保存");
    if (!spec.magic(bytes)) throw new Error(spec.magicError);
    const blob = new Blob([bytes], { type: contentType });
    const url = URL.createObjectURL(blob), link = document.createElement("a");
    link.href = url; link.download = filename;
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    status.textContent = `${source}：${spec.label} 已生成并开始下载（仅供内部使用，非税局申报文件）`;
  } catch (e) {
    status.textContent = `${source}：导出失败：${e.message}`;
    toast(status.textContent, true);
  } finally {
    button.disabled = !SET_ID;
    formatSelect.disabled = false;
  }
}
/* 本机报表金额、凭证和原件查看 */
const traceStatus = {
  matched: '相符', difference: '有差额', not_calculable: '不可计算',
  reviewable: '可复核', unreviewed: '尚未查完', missing: '缺失', conflict: '冲突', original_unavailable: '原版原件当前不可复核',
};
const traceText = {
  report_trace_version_not_found: '没有找到该账套及期间的报表版本',
  report_trace_original_unavailable: '原版原件当前不可复核',
  voucher_not_found: '没有找到该账套的凭证',
  period_missing: '该月未生成原表金额',
  cash_flow_classification_missing: '存在待分类的现金收付',
  opening_evidence_conflict: '期初依据与账面字段冲突',
  opening_amount_evidence_missing: '缺少期初金额依据',
  cash_line_attribution_unresolved: '缺少分类金额与各现金分录的对应依据',
  historical_reason_missing: '当时未记录选取理由', amount_unknown: '存在未知贡献金额',
};
const traceCaption = value => traceStatus[value] ?? traceText[value] ?? value;
const traceGap = gap => typeof gap === 'string' ? traceCaption(gap)
  : [gap.accountCode, gap.reason ?? gap.code ?? gap.reasons?.join('、')].filter(Boolean).join(' ');
const traceAmount = value => value == null ? '未知' : String(value);
function tracePath(setId, action, options = {}) {
  const query = new URLSearchParams(Object.entries(options).filter(([, value]) => value != null && value !== ''));
  return `/api/account-sets/${setId}/report-trace/${action}?${query}`;
}
async function traceApi(setId, action, options) {
  try { return await api(tracePath(setId, action, options)); }
  catch (error) { throw new Error(traceText[error.message] ?? error.message); }
}
function traceDialog(title) {
  const dialog = document.createElement('dialog');
  dialog.className = 'trace-dialog';
  dialog.innerHTML = `<div class="trace-head"><h3>${esc(title)}</h3><form method="dialog"><button aria-label="关闭追溯">关闭</button></form></div><div data-trace-body></div>`;
  document.body.append(dialog);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  dialog.showModal();
  return { dialog, body: $('[data-trace-body]', dialog) };
}
function traceTable(columns, rows) {
  return `<div class="trace-table"><table><thead><tr>${columns.map(label => `<th>${esc(label)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
}
function traceSourceRenderer(root, setId, version) {
  const items = [];
  root.addEventListener('click', guard(async event => {
    const button = event.target.closest('[data-trace-source]');
    if (button) await showTraceOriginal(setId, version, items[Number(button.dataset.traceSource)]);
  }));
  return sources => sources.flatMap(source => [source, ...(source.dependencies ?? [])]).map(source => {
    const text = esc([source.fileName, source.location, traceCaption(source.status)].filter(Boolean).join(' · '));
    if (!source.originalId) return `<div>${text}</div>`;
    const index = items.push(source) - 1;
    return `<button class="trace-source" type="button" data-trace-source="${index}">${text}</button>`;
  }).join('');
}
function renderTraceGrid(setId, grid, kind) {
  const root = $('#reportOut');
  const sheet = grid.sheets.find(s => s.kind === kind) ?? grid.sheets[0];
  if (!sheet) { root.textContent = '该版没有生成这张报表。'; return; }
  root.innerHTML = `<h3>${esc(sheet.title)} · ${esc(grid.period)}</h3>
    <p class="hint trace-wrap">${grid.edition === 'quarterly' ? '季度复核包' : '月报'} · ${esc(sheet.form.profileId)} · 追溯版本 ${esc(grid.version)}</p>
    ${traceTable(['项目', ...sheet.columns.map(item => item.label)], sheet.rows.map((row, index) => `<tr><th scope="row">${esc(row.label)}</th>
    ${sheet.columns.map((column, col) => `<td class="num"><button class="trace-amount" data-trace-row="${index}" data-trace-column="${col}"
        aria-label="${esc(row.label + ' ' + column.label + ' ' + traceAmount(row.cells[column.key]))}">${esc(traceAmount(row.cells[column.key]))}</button></td>`).join('')}</tr>`))}`;
  root.onclick = guard(async event => {
    const cell = event.target.closest('[data-trace-row]');
    if (!cell) return;
    await showTraceCell(setId, { version: grid.version, period: grid.period, kind: sheet.kind,
      row: sheet.rows[Number(cell.dataset.traceRow)].id, column: sheet.columns[Number(cell.dataset.traceColumn)].key });
  });
}
async function showReportHistory() {
  if (!SET_ID) return;
  const setId = SET_ID, period = $('#rPeriod').value, kind = $('#rKind').value;
  const { dialog, body } = traceDialog('查看已生成的报表');
  body.innerHTML = `<form class="row" data-history><label>表式 <select name="edition"><option value="monthly">月报</option><option value="quarterly">季度复核包</option></select></label>
    <label>追溯版本 <input name="version" list="trace-versions" placeholder="当前版" size="36"></label>
    <datalist id="trace-versions"></datalist><button type="submit">打开</button></form>`;
  const form = $('[data-history]', body);
  async function fill() {
    const versions = await traceApi(setId, 'versions', { period, kind, edition: form.elements.edition.value });
    $('#trace-versions', body).innerHTML = versions.map(v => `<option value="${esc(v.version)}">${esc(v.generatedAt)}</option>`).join('');
  }
  form.elements.edition.onchange = guard(fill);
  form.onsubmit = guard(async event => {
    event.preventDefault();
    const version = form.elements.version.value.trim(), edition = form.elements.edition.value;
    const grid = await traceApi(setId, 'grid', version ? { version } : { period, kind, edition });
    if (SET_ID === setId) {
      $('#reportWarnings').textContent = '';
      renderTraceGrid(setId, grid, kind);
    }
    dialog.close();
  });
  await fill();
}
async function showTraceCell(setId, params) {
  const first = await traceApi(setId, 'cell', params);
  const { body } = traceDialog(first.label + ' · ' + first.columnLabel);
  const labels = [
    ['表式', first.table], ['期间', first.period], ['版本', first.version],
    ['报表金额（元）', traceAmount(first.reportAmount)], ['全量明细合计（元）', traceAmount(first.sum)],
    ['差额（元）', traceAmount(first.difference)], ['金额核对', traceCaption(first.amountStatus)],
  ];
  body.innerHTML = `<dl class="trace-summary">${labels.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd class="trace-wrap">${esc(value)}</dd></div>`).join('')}
    <div><dt>整格依据</dt><dd data-trace-evidence></dd></div><div><dt>本页依据</dt><dd data-trace-page-evidence></dd></div></dl>
    <p class="hint" data-trace-coverage></p><p class="hint" data-trace-gaps></p>
    <button type="button" data-trace-mode></button><div data-trace-items></div><p data-trace-pages></p>`;
  const request = { ...params, version: first.version };
  const sourceRoot = $('[data-trace-items]', body);
  function page(response) {
    const { items: vouchers, evidenceCoverage, totalCount, offset, limit, view } = response;
    const filter = view === 'gaps';
    $('[data-trace-evidence]', body).textContent = traceCaption(response.evidenceStatus);
    $('[data-trace-page-evidence]', body).textContent = traceCaption(response.pageEvidenceStatus);
    $('[data-trace-coverage]', body).textContent = `整格共 ${totalCount} 条，本页检查 ${evidenceCoverage.recheckedOnPage} 条`
      + (evidenceCoverage.unchecked ? `，其余 ${evidenceCoverage.unchecked} 条未在本页检查。` : '。');
    const gaps = $('[data-trace-gaps]', body);
    gaps.hidden = !response.gaps.length;
    gaps.textContent = '已知缺口 ' + response.gaps.map(traceGap).join(' · ');
    const mode = $('[data-trace-mode]', body);
    mode.textContent = filter ? '显示本页全部明细' : '查找证据缺口';
    mode.onclick = guard(async () => page(await traceApi(setId, 'cell', { ...request, offset: 0, view: filter ? 'all' : 'gaps' })));
    const rows = document.createElement('div');
    const sources = traceSourceRenderer(rows, setId, first.version);
    const html = vouchers.map((item, index) => {
      const label = item.voucher ? item.voucher.word + '-' + item.voucher.number : '建账期初';
      const button = item.voucher ? `<button data-trace-voucher="${index}">${esc(label)}</button>` : esc(label);
      const adopted = item.allocation?.original != null
        ? `<div>原始总额 ${esc(item.allocation.original)} 元 · 本格采用 ${esc(traceAmount(item.amount))} 元</div>` : '';
      const support = item.cashLines && !item.lineNo ? item.cashLines.map((line, j) =>
        `<div><button data-support-item="${index}" data-support-line="${j}">第${line.lineNo}行 ${esc(line.code)} ${esc(traceAmount(line.amount))} 元</button></div>`).join('') : '';
      const evidence = item.evidenceStatus !== 'reviewable' ? `<div>${esc(traceCaption(item.evidenceStatus))}</div>` : '';
      return `<tr><td>${esc(item.voucher?.period ?? first.sourcePeriods[0]?.from)}<br>${button}</td>
        <td>${esc(item.lineNo == null ? item.accountCode ?? '凭证级分配' : '第' + item.lineNo + '行 ' + (item.accountCode ?? ''))}
        ${support}${support ? '<div>以上为支持分录，分录金额未逐笔计入本格。</div>' : ''}</td>
        <td class="num">${esc(traceAmount(item.amount))}</td><td>${adopted}${evidence}${item.evidenceGaps.map(gap => `<div>${esc(traceGap(gap))}</div>`).join('')}${sources(item.sources)}</td></tr>`;
    });
    rows.innerHTML = html.length ? traceTable(['期间／凭证', '分录／科目', '贡献（元）', '依据'], html)
      : `<p>${filter ? '本页未发现可定位的分录证据缺口。' : '本格没有可列出的分录。'}</p>`;
    sourceRoot.replaceChildren(rows);
    $$('[data-trace-voucher]', rows).forEach(button => {
      button.onclick = guard(() => {
        const item = vouchers[Number(button.dataset.traceVoucher)];
        return showTraceVoucher(setId, { voucherId: item.voucher.voucherId, version: first.version }, item.lineNo);
      });
    });
    $$('[data-support-line]', rows).forEach(button => {
      button.onclick = guard(() => {
        const item = vouchers[Number(button.dataset.supportItem)], line = item.cashLines[Number(button.dataset.supportLine)];
        return showTraceField(setId, { voucherId: item.voucher.voucherId, version: first.version,
          lineNo: line.lineNo, entryId: line.entryId, field: line.field });
      });
    });
    const nav = $('[data-trace-pages]', body);
    const scanned = evidenceCoverage.recheckedOnPage;
    nav.innerHTML = `${scanned ? '第 ' + (offset + 1) + ' 至 ' + (offset + scanned) + ' 条' : '没有待查明细'}
      ${offset > 0 ? '<button data-prev>上一页</button>' : ''}${response.nextOffset == null ? '' : ' <button data-next>下一页</button>'}`;
    if ($('[data-prev]', nav)) $('[data-prev]', nav).onclick = guard(async () => page(await traceApi(setId, 'cell', { ...request, view, offset: Math.max(0, offset - limit) })));
    if ($('[data-next]', nav)) $('[data-next]', nav).onclick = guard(async () => page(await traceApi(setId, 'cell', { ...request, view, offset: response.nextOffset })));
  }
  page(first);
}
const traceFieldLabels = {
  summary: '分录摘要', voucher_summary: '凭证摘要', debit: '借方金额', credit: '贷方金额', amount: '分录金额',
  code: '科目编码', account_code: '科目编码', account_name: '科目名称', voucher_date: '凭证日期', direction: '借贷方向',
  auxiliary: '辅助核算', word: '凭证字', number: '凭证号', status: '凭证状态', kind: '凭证类型',
  period: '会计期间', line_no: '分录行号', entry_id: '分录编号', created_at: '制证时间',
};
async function showTraceField(setId, selector, fragment) {
  const result = await traceApi(setId, 'field', selector);
  const { voucher, field, value, version, lineNo } = result;
  const { body } = traceDialog(voucher.word + '-' + voucher.number + ' 第' + lineNo + '行 · ' + (traceFieldLabels[field] ?? field));
  const sources = traceSourceRenderer(body, setId, version);
  const displayValue = value == null ? '未知' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  body.innerHTML = `<p class="trace-wrap">${esc(voucher.period)}${version ? ' · 版本 ' + esc(version) : ' · 当前凭证'}</p>
    <dl class="trace-summary"><div><dt>字段原值</dt><dd class="trace-wrap" data-trace-field-value>${esc(displayValue)}${result.unit === 'CNY' && value != null ? ' 元' : ''}</dd></div>
    <div><dt>依据状态</dt><dd>${esc(traceCaption(result.status))}</dd></div></dl>
    <h4>当时采用的依据</h4><p id="trace-recorded-reason">${esc(result.reason ?? '未记录选取理由')}</p>
    ${result.gaps.length ? `<p class="hint">${esc(result.gaps.map(traceGap).join(' · '))}</p>` : ''}
    ${sources(result.sources)}
    ${result.rules?.length ? '<h4>当时记录的规则</h4><ol>' + result.rules.map((rule, index) =>
      `<li id="trace-rule-${index + 1}">${esc([rule.title, rule.locator, rule.reason].filter(Boolean).join(' · '))}</li>`).join('') + '</ol>' : ''}`;
  if (/^#trace-(?:recorded-reason|rule-\d+)$/.test(fragment ?? '')) $(fragment, body)?.scrollIntoView({ block: 'nearest' });
}
async function showTraceVoucher(setId, selector, selectedLine) {
  const result = await traceApi(setId, 'voucher', selector);
  const { body } = traceDialog(result.voucher ? result.voucher.word + '-' + result.voucher.number + ' · 凭证及原件' : '选择凭证');
  if (result.candidates) {
    for (const candidate of result.candidates) {
      const button = document.createElement('button');
      button.textContent = candidate.period + ' · ' + candidate.voucher_date + ' · ' + candidate.word + '-' + candidate.number + ' · ID ' + candidate.voucherId;
      button.onclick = guard(() => showTraceVoucher(setId, { voucherId: candidate.voucherId, version: selector.version }));
      body.append(button);
    }
    return;
  }
  const sources = traceSourceRenderer(body, setId, result.version);
  body.innerHTML = `<p>${esc(result.voucher.voucher_date)} · ${esc(result.voucher.summary)}${result.version ? ' · 版本 '+esc(result.version) : ''}</p>
    ${traceTable(['行', '科目', '摘要', '借方（元）', '贷方（元）', '依据'], result.entries.map(entry => `<tr id="trace-line-${entry.lineNo}" class="${entry.lineNo === selectedLine ? 'strong' : ''}">
      <td>${entry.lineNo}</td><td>${esc(entry.code)} ${esc(entry.account_name)}</td><td>${esc(entry.summary)}</td>
      <td class="num">${esc(traceAmount(entry.debit))}</td><td class="num">${esc(traceAmount(entry.credit))}</td>
      <td>${entry.amount.allocation ? `<div>原始总额 ${esc(entry.amount.allocation.original)} 元 · 采用 ${esc(entry.amount.allocation.adopted)} 元</div>` : ''}
        ${sources(entry.sources) || esc(traceCaption(entry.amount.status))}</td></tr>`))}
    ${result.sources.length ? '<h4>已关联原件</h4>' + sources(result.sources) : ''}`;
  if (selectedLine) body.querySelector('#trace-line-' + selectedLine)?.scrollIntoView({ block: 'nearest' });
}
async function showTraceOriginal(setId, version, source) {
  const result = await traceApi(setId, 'original', { version, originalId: source.originalId });
  const { body } = traceDialog(source.fileName ?? '原件');
  const path = tracePath(setId, 'original', { version, originalId: source.originalId, open: 1 });
  const fragment = source.page && source.format === 'pdf' ? '#page=' + source.page : '';
  const visual = result.original.status === 'reviewable' && ['png', 'jpg', 'jpeg'].includes(source.format) && source.region?.length === 4;
  const [left, top, right, bottom] = visual ? source.region.map(Number) : [];
  const preview = visual ? `<div class="trace-visual"><img alt="原件字段位置" src="${esc(path)}"><span aria-hidden="true"
    style="inset:${100 * top}% ${100 - 100 * right}% ${100 - 100 * bottom}% ${100 * left}%"></span></div>` : '';
  body.innerHTML = `<p>原件位置 ${esc(source.location ?? '未知')}</p>${preview}
    ${source.selectedValue === undefined ? '' : `<p class="trace-wrap">当时采用的原件字段 ${esc(typeof source.selectedValue === 'object' ? JSON.stringify(source.selectedValue) : source.selectedValue)}</p>`}
    ${result.original.status === 'reviewable' ? `<a href="${esc(path + fragment)}" target="_blank" rel="noopener">打开原件</a>` : `<p>${esc(traceCaption(result.original.status))}</p>`}
    ${result.openings?.length ? `<p>关联期初科目 ${esc(result.openings.join('、'))}</p>` : ''}
    <h4>关联凭证</h4>`;
  for (const voucher of result.vouchers) {
    const button = document.createElement('button');
    button.textContent = voucher.period + ' · ' + voucher.word + '-' + voucher.number;
    button.onclick = guard(() => showTraceVoucher(setId, { voucherId: voucher.voucherId, version }));
    body.append(button);
  }
}

async function runReport() {
  if (!SET_ID) return toast("请先新建账套", true);
  const kind = $("#rKind").value, period = $("#rPeriod").value;
  $("#rCodeWrap").classList.toggle("hidden", kind !== "ledger");
  $("#reportOut").innerHTML = "";
  $("#reportWarnings").textContent = "";
  const query = new URLSearchParams({ period });
  if (kind === "ledger") query.set("code", $("#rCode").value);
  const setId = SET_ID;
  const report = await api(`/api/account-sets/${setId}/reports/${kind}/export-data?${query}`);
  if (SET_ID !== setId) return;
  if (report.traceVersion) {
    const grid = await traceApi(setId, 'grid', { version: report.traceVersion });
    if (SET_ID !== setId) return;
    $('#reportWarnings').textContent = report.warnings.map(warning => warning.message).join(' ');
    renderTraceGrid(setId, grid, kind);
    return;
  }
  const d = report.data;
  $("#reportWarnings").textContent = report.warnings.map((warning) => warning.message).join(" ");
  if (kind === "ledger") {
    const summary = (label, values, balance = "") => `<tr class="strong"><td colspan="3">${label}</td><td class="num">${money(values.debit)}</td><td class="num">${money(values.credit)}</td><td class="num">${balance}</td></tr>`;
    $("#reportOut").innerHTML = `<h3>明细账 · ${esc(d.period)} · ${esc(d.code)} ${esc(d.name)}</h3>
      <table><thead><tr><th>日期 / 科目</th><th>凭证</th><th>摘要</th><th class="num">借方</th><th class="num">贷方</th><th class="num">余额（借正贷负）</th></tr></thead><tbody>
      ${summary("期间期初余额", d.opening, money(d.opening.debit - d.opening.credit))}
      ${d.items.map((it) => `<tr><td>${esc(it.voucher_date)} / ${esc(it.code)}</td><td>${esc(it.word)}-${esc(String(it.number).padStart(3, "0"))}</td><td>${esc(it.summary)}</td>
        <td class="num">${money(it.debit)}</td><td class="num">${money(it.credit)}</td><td class="num">${money(it.balance)}</td></tr>`).join("")}
      ${summary("本期发生合计", d.current)}${summary("本年累计发生", d.ytd)}${summary("期末余额", d.closing, money(d.closing.debit - d.closing.credit))}
      </tbody></table>`;
    return;
  }
  if (kind === "trial-balance") {
    $("#reportOut").innerHTML = `<h3>科目余额表 · ${esc(period)}</h3>
      <table><thead><tr><th>编码</th><th>名称</th><th class="num">期间期初借</th><th class="num">期间期初贷</th>
      <th class="num">本期借</th><th class="num">本期贷</th><th class="num">本年累计借</th><th class="num">本年累计贷</th><th class="num">期末借</th><th class="num">期末贷</th></tr></thead><tbody>
      ${d.lines.map((l) => `<tr><td>${esc(l.code)}</td><td>${esc(l.name)}</td><td class="num">${money(l.opening_debit)}</td><td class="num">${money(l.opening_credit)}</td>
        <td class="num">${money(l.period_debit)}</td><td class="num">${money(l.period_credit)}</td><td class="num">${money(l.ytd_debit)}</td><td class="num">${money(l.ytd_credit)}</td><td class="num">${money(l.closing_debit)}</td><td class="num">${money(l.closing_credit)}</td></tr>`).join("")}
      <tr class="total"><td colspan="2">合计</td><td class="num">${money(d.totals.opening_debit)}</td><td class="num">${money(d.totals.opening_credit)}</td>
        <td class="num">${money(d.totals.period_debit)}</td><td class="num">${money(d.totals.period_credit)}</td>
        <td class="num">${money(d.totals.ytd_debit)}</td><td class="num">${money(d.totals.ytd_credit)}</td>
        <td class="num">${money(d.totals.closing_debit)}</td><td class="num">${money(d.totals.closing_credit)}</td></tr></tbody></table>`;
    return;
  }
  if (kind === "balance-sheet") {
    const rowsOf = (arr) => arr.map((l) => `<tr class="${l.strong ? "strong" : ""}"><td>${esc(l.label)}</td><td class="num">${money(l.value)}</td></tr>`).join("");
    $("#reportOut").innerHTML = `<h3>资产负债表 · ${period} ${d.balanced ? "" : '<span style="color:#d03050">（不平衡，请检查期初/凭证）</span>'}</h3>
      <div class="two-col"><table><thead><tr><th>资产</th><th class="num">期末余额</th></tr></thead><tbody>${rowsOf(d.assets)}</tbody></table>
      <table><thead><tr><th>负债和所有者权益</th><th class="num">期末余额</th></tr></thead><tbody>${rowsOf(d.liabilities)}</tbody></table></div>`;
    return;
  }
  if (kind === "cash-flow-statement") {
    const rowsOf = (arr) => arr.map((l) => `<tr><td>${esc(l.code)} ${esc(l.name)}</td><td class="num">${money(l.value)}</td></tr>`).join("");
    const sec = (title, arr, total) => `<tr class="strong"><td colspan="2">${title}</td></tr>${rowsOf(arr)}
      <tr class="total"><td>小计</td><td class="num">${money(total)}</td></tr>`;
    $("#reportOut").innerHTML = `<h3>现金流量表 · ${period} · ${esc(d.method)}${d.reconciles ? "" : ' <span style="color:#d03050">（与货币资金变动不平）</span>'}</h3>
      <div class="two-col">
        <table><thead><tr><th>项目</th><th class="num">金额</th></tr></thead><tbody>
          ${sec("一、经营活动产生的现金流量", d.operating, d.totals.operating)}
          ${sec("二、投资活动产生的现金流量", d.investing, d.totals.investing)}
          ${sec("三、筹资活动产生的现金流量", d.financing, d.totals.financing)}
          <tr class="total"><td>四、现金及现金等价物净增加额</td><td class="num">${money(d.totals.net_increase)}</td></tr>
          <tr><td>期初现金及现金等价物余额</td><td class="num">${money(d.cash.begin)}</td></tr>
          <tr><td>期末现金及现金等价物余额</td><td class="num">${money(d.cash.end)}</td></tr>
        </tbody></table>
        <table><thead><tr><th>补充资料（间接法）</th><th class="num">金额</th></tr></thead><tbody>
          ${Object.entries(d.supplement_indirect).map(([k, v]) => `<tr><td>${esc(k.replace(/_/g, "："))}</td><td class="num">${money(v)}</td></tr>`).join("")}
        </tbody></table></div>`;
    return;
  }
  const R = (label, k) => `<tr><td>${label}</td><td class="num">${money(d.current[k])}</td><td class="num">${money(d.ytd[k])}</td></tr>`;
  $("#reportOut").innerHTML = `<h3>利润表 · ${period}</h3>
    <table><thead><tr><th>项目</th><th class="num">本期金额</th><th class="num">本年累计</th></tr></thead><tbody>
    ${R("一、营业收入", "营业收入")}${R("减：营业成本", "营业成本")}${R("税金及附加", "税金及附加")}
    ${R("销售费用", "销售费用")}${R("管理费用", "管理费用")}${R("财务费用", "财务费用")}
    ${R("加：投资收益", "投资收益")}<tr class="strong">${`<td>二、营业利润</td><td class="num">${money(d.current.营业利润)}</td><td class="num">${money(d.ytd.营业利润)}</td>`}</tr>
    ${R("加：营业外收入", "营业外收入")}${R("减：营业外支出", "营业外支出")}
    <tr class="strong"><td>三、利润总额</td><td class="num">${money(d.current.利润总额)}</td><td class="num">${money(d.ytd.利润总额)}</td></tr>
    ${R("减：所得税费用", "所得税费用")}
    <tr class="total"><td>四、净利润</td><td class="num">${money(d.current.净利润)}</td><td class="num">${money(d.ytd.净利润)}</td></tr>
    </tbody></table>`;
}

// ------------------------------------------------------------------ 期间
async function renderPeriods() {
  if (!SET_ID) return $("#periodList").innerHTML = "";
  const ps = await api(`/api/account-sets/${SET_ID}/periods`);
  $("#periodList").innerHTML = `<table><thead><tr><th>期间</th><th>状态</th><th>操作</th></tr></thead><tbody>
    ${ps.map((p) => `<tr><td>${p.period}</td><td><span class="badge ${p.status}">${p.status === "closed" ? "已结账" : "启用中"}</span></td>
      <td>${p.status === "closed" ? `<button data-p="${p.period}" data-s="open">反结账</button>` : `<button data-p="${p.period}" data-s="closed">结账</button>`}</td></tr>`).join("")}</tbody></table>`;
  $("#periodList").onclick = guard(async (ev) => {
    const b = ev.target.closest("button[data-p]"); if (!b) return;
    await api(`/api/account-sets/${SET_ID}/periods`, { method: "POST", body: { period: b.dataset.p, status: b.dataset.s } });
    await renderPeriods(); toast("期间状态已更新");
  });
}

// LOCAL04B：文件和粘贴共用 文本 -> 映射 -> 预览 -> 显式导入 链。
let BANK_GEN=0, BANK_PREVIEW=null, BANK_REFS=new Map();
function bankNode(tag,text) {const n=document.createElement(tag);if(text!==undefined)n.textContent=String(text);return n;}
function bankClear() {
 BANK_GEN++;
 for(const [ref,set]of BANK_REFS) api('/api/account-sets/'+set+'/bank-drafts/revoke',{method:'POST',body:{draftRef:ref}}).catch(()=>{});
 BANK_REFS.clear();BANK_PREVIEW=null;
 if(!$('#bankImport'))return;
 $('#bankImport').disabled=true;$('#bankAccount').replaceChildren();$('#bankFile').value='';$('#bankCsv').value='';
 for(const id of ['bankNewId','bankDisplay','bankPeriod','bankBatch','bankAsOf','bankCoverageFrom','bankCoverageTo','bankStatementOpen','bankStatementClose'])$('#'+id).value='';
 $('#bankSource').value='local-csv';$('#bankStatementSource').value='local-statement';$('#bankTolerance').value='0';$('#bankMapping').value=$('#bankMapping').defaultValue;
 for(const id of ['bankPreviewOut','bankState','bankTransactions','bankCandidates','bankAmbiguities','bankMatches','bankReconcileOut'])$('#'+id).replaceChildren();
}
function bankEdit() {
 BANK_GEN++;BANK_PREVIEW=null;$('#bankImport').disabled=true;
 for(const [ref,set]of BANK_REFS)api('/api/account-sets/'+set+'/bank-drafts/revoke',{method:'POST',body:{draftRef:ref}}).catch(()=>{});
 BANK_REFS.clear();$('#bankPreviewOut').textContent='输入已改变，请重新预检。';for(const id of ['bankCandidates','bankTransactions','bankAmbiguities','bankMatches','bankReconcileOut','bankState'])$('#'+id).replaceChildren();
}
const bankContext=()=>{if(!SET_ID)throw new Error('请先选择账套');return {set:SET_ID,gen:BANK_GEN};};
const bankCurrent=c=>c.set===SET_ID&&c.gen===BANK_GEN;
async function bankPrepare(tool,payload,confirm=false,c=bankContext()) {
 const d=await api('/api/account-sets/'+c.set+'/bank-drafts',{method:'POST',body:{tool,payload,...(confirm?{confirm:true}:{})}});
 if(!bankCurrent(c)){await api('/api/account-sets/'+c.set+'/bank-drafts/revoke',{method:'POST',body:{draftRef:d.draftRef}}).catch(()=>{});throw new Error('账套或输入已改变，请重选');}
 BANK_REFS.set(d.draftRef,c.set);return d;
}
async function bankExecute(tool,ref,c) {
 const action=tool.replace(/^bank_/,'').replaceAll('_','-');
 const value=await api('/api/account-sets/'+c.set+'/bank/'+action,{method:'POST',body:{draftRef:ref}});
 if(!bankCurrent(c))throw new Error('账套或输入已改变，请重选');return value.result;
}
async function bankRun(tool,payload,write=false,c=bankContext()) {
 if(write&&!window.confirm('确认执行本机银行操作？此操作会保存结果。'))return null;
 const d=await bankPrepare(tool,payload,write,c);
 try{return await bankExecute(tool,d.draftRef,c);}finally{BANK_REFS.delete(d.draftRef);api('/api/account-sets/'+c.set+'/bank-drafts/revoke',{method:'POST',body:{draftRef:d.draftRef}}).catch(()=>{});}
}
function bankScope(){const id=$('#bankAccount').value;if(!id)throw new Error('请先启用并选择银行账户');return {bankAccountId:id};}
function bankTable(target,headers,rows,cell) {
 const table=bankNode('table'),head=bankNode('tr');headers.forEach(h=>head.append(bankNode('th',h)));table.append(head);
 for(const row of rows){const tr=bankNode('tr');for(const value of cell(row)){const td=bankNode('td');td.append(value instanceof Node?value:document.createTextNode(String(value??'')));tr.append(td);}table.append(tr);}$('#'+target).replaceChildren(table);
}
function bankButton(label,fn){const b=bankNode('button',label);b.onclick=guard(fn);return b;}
async function bankLoadAccounts() {
 const c=bankContext(),r=await bankRun('bank_accounts',{},false,c);if(!bankCurrent(c))return;
 $('#bankAccount').replaceChildren(...r.items.map(a=>{const o=bankNode('option',a.display_name||a.bank_account_id);o.value=a.bank_account_id;return o;}));
 $('#bankPeriod').value=SETS.find(item=>item.id===c.set)?.start_period||thisMonth();$('#bankBatch').value='local-'+Date.now();$('#bankState').textContent='银行组件已启用，请选择账户。';
}
async function bankRefresh() {
 const c=bankContext(),s=bankScope();
 const t=await bankRun('bank_transactions',s,false,c),a=await bankRun('bank_ambiguities',{...s,status:'pending'},false,c),m=await bankRun('bank_matches',s,false,c),st=await bankRun('bank_status',s,false,c),b=await bankRun('bank_batches',s,false,c);
 if(!bankCurrent(c))return;
 $('#bankState').textContent='流水 '+st.transactions.total+'；已匹配 '+st.transactions.matched+'；未匹配 '+st.transactions.unmatched+'；待判重 '+st.ambiguities.pending+'；失效 '+st.matches.invalidated+'；批次 '+st.batches.total+(st.batches.itemsTruncated?'（列表截断）':'')+'；当前页批次 '+b.items.length;
 bankTable('bankTransactions',['日期','收付','金额','摘要','期间','状态','候选'],t.transactions,r=>[r.date,r.direction,r.amountText,r.summary,r.period,r.matchStatus,bankButton('查看候选',()=>bankCandidates(r.transactionId,c))]);
 bankTable('bankAmbiguities',['日期','金额','摘要','候选ID','人工判重'],a.ambiguities,r=>[r.date,r.amountText,r.summary,r.candidateTransactionIds.join(', '),bankButton('判定同笔/新笔',async()=>{
  const decision=window.prompt('输入 same（同笔）或 distinct（新笔）');if(!['same','distinct'].includes(decision))return;
  const transactionId=decision==='same'?Number(window.prompt('选择上列真实候选流水ID')):undefined,reason=window.prompt('人工判重理由');if(!reason)return;
  if(!bankCurrent(c))throw new Error('选择已失效');const payload={...s,ambiguityId:r.ambiguityId,decision,reason,...(transactionId?{transactionId}:{})};await bankRun('bank_ambiguity_resolve',payload,true,c);await bankRefresh();
 })]);
 bankTable('bankMatches',['流水ID','凭证/分录','状态','往来展示','取消'],m.matches,r=>[r.transactionId,r.voucherId+'/'+r.entryId,r.status,JSON.stringify(r.partyAllocation),bankButton('取消匹配',async()=>{const reason=window.prompt('取消理由');if(!reason)return;if(!bankCurrent(c))throw new Error('选择已失效');await bankRun('bank_cancel',{...s,matchId:r.matchId,reason},true,c);await bankRefresh();})]);
}
async function bankCandidates(transactionId,c=bankContext()) {
 const s=bankScope(),dateToleranceDays=Number($('#bankTolerance').value),r=await bankRun('bank_candidates',{...s,transactionId,period:$('#bankPeriod').value,dateToleranceDays},false,c);if(!bankCurrent(c))return;
 bankTable('bankCandidates',['凭证/分录','日期','金额','往来仅展示','确认'],r.candidates,row=>[row.voucherId+'/'+row.entryId,row.date||row.voucherDate,row.amountText||row.amountCents,JSON.stringify(row.partyAllocation),bankButton('人工确认此行',async()=>{const reason=window.prompt('确认匹配理由');if(!reason)return;if(!bankCurrent(c))throw new Error('选择已失效');await bankRun('bank_confirm',{...s,transactionId,voucherId:row.voucherId,entryId:row.entryId,reason,dateToleranceDays},true,c);await bankRefresh();})]);
 $('#bankCandidates').prepend(bankNode('p','候选状态 '+r.selection+'；组合匹配 '+JSON.stringify(r.groupMatch)+'。往来未知/歧义/已分配/停用均只展示，不是银行对方证明。'));
}
function bankInput(){return {...bankScope(),sourceId:$('#bankSource').value,batchId:$('#bankBatch').value,period:$('#bankPeriod').value,csvText:$('#bankCsv').value,mapping:JSON.parse($('#bankMapping').value)};}
$('#bankEnable').onclick=guard(bankLoadAccounts);
$('#bankRegister').onclick=guard(async()=>{const c=bankContext();await bankRun('bank_account_register',{bankAccountId:$('#bankNewId').value,sourceId:$('#bankSource').value,glAccountCode:$('#bankGl').value,displayName:$('#bankDisplay').value,currency:'CNY'},true,c);await bankLoadAccounts();});
for(const id of ['bankAccount','bankPeriod','bankSource','bankBatch','bankCsv','bankMapping','bankTolerance'])$('#'+id).addEventListener('input',bankEdit);
$('#bankFile').onchange=guard(async()=>{bankEdit();const c=bankContext(),f=$('#bankFile').files[0];if(!f)return;if(f.size>2*1024*1024)throw new Error('页面CSV上限2MiB');const text=await f.text();if(!bankCurrent(c))return;if(new TextEncoder().encode(text).byteLength>2*1024*1024)throw new Error('页面CSV上限2MiB');$('#bankCsv').value=text;});
$('#bankPreview').onclick=guard(async()=>{bankEdit();const c=bankContext(),payload=bankInput();if(new TextEncoder().encode(JSON.stringify(payload)).byteLength>2*1024*1024)throw new Error('输入和映射合计上限2MiB');const d=await bankPrepare('bank_import_preview',payload,false,c),r=await bankExecute('bank_import_preview',d.draftRef,c);if(!bankCurrent(c))return;$('#bankPreviewOut').textContent=JSON.stringify(r,null,2);if(r.preview.ok){BANK_PREVIEW={ref:d.draftRef,...c};$('#bankImport').disabled=false;}});
$('#bankImport').onclick=guard(async()=>{const c=bankContext(),v=BANK_PREVIEW;if(!v||v.set!==c.set||v.gen!==c.gen)throw new Error('请重新预检');if(!window.confirm('确认将本次已预检内容导入当前账套？'))return;$('#bankImport').disabled=true;const d=await api('/api/account-sets/'+c.set+'/bank-drafts/approve-import',{method:'POST',body:{previewRef:v.ref}});if(!bankCurrent(c)){await api('/api/account-sets/'+c.set+'/bank-drafts/revoke',{method:'POST',body:{draftRef:d.draftRef}});return;}BANK_REFS.set(d.draftRef,c.set);const r=await bankExecute('bank_import',d.draftRef,c);$('#bankPreviewOut').textContent=JSON.stringify(r,null,2);BANK_PREVIEW=null;await bankRefresh();});
$('#bankRefresh').onclick=guard(bankRefresh);
$('#bankReconcile').onclick=guard(async()=>{const c=bankContext(),r=await bankRun('bank_reconcile',{...bankScope(),period:$('#bankPeriod').value,asOf:$('#bankAsOf').value,coverageFrom:$('#bankCoverageFrom').value,coverageTo:$('#bankCoverageTo').value,statementSource:$('#bankStatementSource').value,statementOpenCents:$('#bankStatementOpen').value,statementCloseCents:$('#bankStatementClose').value,currency:'CNY'},true,c);if(!r||!bankCurrent(c))return;$('#bankReconcileOut').textContent=JSON.stringify({status:r.status,book:r.book,statement:r.statement,outstanding:r.outstanding,adjusted:r.adjusted,issues:r.issues,matches:r.matches},null,2);});

// ------------------------------------------------------------------ 事件
$$(".tabs button").forEach((b) => b.onclick = () => {
  $$(".tabs button").forEach((x) => x.classList.toggle("active", x === b));
  $$(".panel").forEach((p) => p.classList.toggle("active", p.id === "tab-" + b.dataset.tab));
});
$("#accountSetSelect").onchange = guard(async () => { SET_ID = +$("#accountSetSelect").value; await selectSet(); });
$("#btnNewSet").onclick = newSetDialog;
$("#btnImportSet").onclick = importSetDialog;
$("#btnLoadVouchers").onclick = guard(loadVouchers);
$("#btnNewVoucher").onclick = () => { if (!SET_ID) return toast("请先新建账套", true); openEditor(null); };
$("#btnAddAccount").onclick = addAccountDialog;
$("#btnAddAsset").onclick = addAssetDialog;
$("#btnDepreciate").onclick = guard(async () => {
  const p = $("#aPeriod").value; if (!p) return toast("请选择计提期间", true);
  const r = await api(`/api/account-sets/${SET_ID}/depreciation`, { method: "POST", body: { period: p } });
  await renderAssets(); await loadVouchers();
  toast(r.voucher ? `已计提，凭证 记-${r.voucher.number}` : (r.note || "无计提"));
});
$("#btnCarryForward").onclick = guard(async () => {
  const p = $("#pPeriod").value; if (!p) return toast("请选择期间", true);
  const r = await api(`/api/account-sets/${SET_ID}/carry-forward`, { method: "POST", body: { period: p } });
  await loadVouchers(); await renderPeriods();
  toast(r.voucher ? `已结转损益，净利润 ${money(r.profit)}` : (r.note || "无损益"));
});
$("#btnSaveOpening").onclick = saveOpening;
$("#btnRunReport").onclick = guard(runReport);
$("#btnReportHistory").onclick = guard(showReportHistory);
$("#traceFindVoucher").onsubmit = guard(async event => {
  event.preventDefault();
  if (!SET_ID) return;
  const form = new FormData(event.currentTarget);
  await showTraceVoucher(SET_ID, { word: form.get('word').trim(), number: form.get('number') });
});
$("#btnExportReport").onclick = guard(downloadReport);
$("#rKind").onchange = () => { $("#rCodeWrap").classList.toggle("hidden", $("#rKind").value !== "ledger"); };
$("#btnPrint").onclick = () => window.print();
$("#btnAddPeriod").onclick = guard(async () => {
  const p = $("#pPeriod").value; if (!p) return toast("请选择期间", true);
  await api(`/api/account-sets/${SET_ID}/periods`, { method: "POST", body: { period: p, status: "open" } });
  await renderPeriods(); toast("期间已登记");
});
bindVoucherActions($("#voucherList"));

(async function boot() {
  try {
    const request = new URLSearchParams(location.search);
    const ids = ['set', 'voucher', 'line'].map(key => Number(request.get(key)));
    const n = value => Number.isSafeInteger(value) && value > 0;
    const trace = request.get('trace'), version = request.get('version');
    const followVoucher = ['voucher', 'field'].includes(trace) && ids.every(n);
    const cell = { version, kind: request.get('kind'), row: request.get('row'), column: request.get('column') };
    const followCell = trace === 'cell' && n(ids[0]) && Object.values(cell).every(Boolean);
    await loadMeta();
    await loadSets(followVoucher || followCell ? ids[0] : undefined);
    if (SET_ID !== ids[0]) return;
    if (followCell) await showTraceCell(ids[0], cell);
    if (followVoucher) {
      const selector = { voucherId: ids[1], version };
      if (trace === 'field') await showTraceField(ids[0], { ...selector, lineNo: ids[2],
        entryId: request.get('entry'), field: request.get('field') }, location.hash);
      else await showTraceVoucher(ids[0], selector, ids[2]);
    }
  } catch (e) { toast(e.message, true); }
})();
