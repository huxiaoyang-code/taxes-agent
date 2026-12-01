// 辅助核算的表结构与组件核验。

export const AUX_TABLES = Object.freeze(['aux_component_migrations','aux_entities','aux_allocations','aux_receipts','aux_operations','aux_requirements'].sort());

export function auxError(code) { const error = new Error(code); error.code = code; return error; }

const quarantined = new WeakSet();

export function assertAuxiliaryConnection(db) { if (quarantined.has(db)) throw auxError('aux_connection_quarantined'); }

const dimensions = [['project_id','project'],['department_id','department'],['party_id','party']];

const mutableSql = (ref) => `
 SELECT CASE WHEN EXISTS (SELECT 1 FROM periods p WHERE p.account_set_id=${ref}.account_set_id AND p.status='closed'
 AND p.period >= COALESCE((SELECT v.period FROM voucher_entries e JOIN vouchers v ON v.id=e.voucher_id WHERE e.id=${ref}.entry_id),
 (SELECT start_period FROM account_sets WHERE id=${ref}.account_set_id))) THEN RAISE(ABORT,'aux_period_closed') END;`;

const allocationValidation = `
 SELECT CASE WHEN NEW.entry_id IS NOT NULL AND NOT EXISTS
 (SELECT 1 FROM voucher_entries e JOIN vouchers v ON v.id=e.voucher_id WHERE e.id=NEW.entry_id AND v.account_set_id=NEW.account_set_id AND e.code=NEW.code)
 THEN RAISE(ABORT,'aux_entry_owner_mismatch') END;
 ${dimensions.map(([column,kind]) => `SELECT CASE WHEN NEW.${column} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aux_entities d WHERE d.id=NEW.${column} AND d.account_set_id=NEW.account_set_id AND d.kind='${kind}' AND d.active=1) THEN RAISE(ABORT,'aux_dimension_invalid') END;`).join('\n')}
 SELECT CASE WHEN NEW.entry_id IS NOT NULL AND (
 NEW.debit_cents+COALESCE((SELECT SUM(debit_cents) FROM aux_allocations WHERE entry_id=NEW.entry_id),0) > (SELECT ROUND(debit*100) FROM voucher_entries WHERE id=NEW.entry_id)
 OR NEW.credit_cents+COALESCE((SELECT SUM(credit_cents) FROM aux_allocations WHERE entry_id=NEW.entry_id),0) > (SELECT ROUND(credit*100) FROM voucher_entries WHERE id=NEW.entry_id))
 THEN RAISE(ABORT,'aux_allocation_exceeds_entry') END;
 ${mutableSql('NEW')}`;

const legacyDefinitions = [
 `CREATE TABLE aux_component_migrations (version INTEGER PRIMARY KEY CHECK(version=1), applied_at TEXT NOT NULL, backup_sha256 TEXT NOT NULL, backup_bytes INTEGER NOT NULL CHECK(backup_bytes>0))`,
 `CREATE TABLE aux_entities (id INTEGER PRIMARY KEY AUTOINCREMENT, account_set_id INTEGER NOT NULL REFERENCES account_sets(id) ON DELETE RESTRICT, kind TEXT NOT NULL CHECK(kind IN ('project','department','party')), code TEXT NOT NULL, name TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)), UNIQUE(account_set_id,kind,code))`,
 `CREATE TABLE aux_allocations (id INTEGER PRIMARY KEY AUTOINCREMENT, account_set_id INTEGER NOT NULL REFERENCES account_sets(id) ON DELETE RESTRICT, code TEXT NOT NULL, entry_id INTEGER REFERENCES voucher_entries(id) ON DELETE RESTRICT, opening_code TEXT, project_id INTEGER REFERENCES aux_entities(id) ON DELETE RESTRICT, department_id INTEGER REFERENCES aux_entities(id) ON DELETE RESTRICT, party_id INTEGER REFERENCES aux_entities(id) ON DELETE RESTRICT, debit_cents INTEGER NOT NULL CHECK(typeof(debit_cents)='integer' AND debit_cents>=0 AND debit_cents<=99999999999999), credit_cents INTEGER NOT NULL CHECK(typeof(credit_cents)='integer' AND credit_cents>=0 AND credit_cents<=99999999999999), CHECK((entry_id IS NOT NULL AND opening_code IS NULL) OR (entry_id IS NULL AND opening_code IS NOT NULL AND opening_code=code)), CHECK((debit_cents>0 AND credit_cents=0) OR (credit_cents>0 AND debit_cents=0)), CHECK(project_id IS NOT NULL OR department_id IS NOT NULL OR party_id IS NOT NULL), FOREIGN KEY(account_set_id,code) REFERENCES accounts(account_set_id,code) ON DELETE RESTRICT, FOREIGN KEY(account_set_id,opening_code) REFERENCES opening_balances(account_set_id,code) ON DELETE RESTRICT)`,
 `CREATE INDEX idx_aux_entry ON aux_allocations(entry_id)`,
 `CREATE INDEX idx_aux_opening ON aux_allocations(account_set_id,opening_code)`,
 `CREATE TABLE aux_receipts (account_set_id INTEGER NOT NULL REFERENCES account_sets(id) ON DELETE RESTRICT, request_id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version=1), fingerprint TEXT NOT NULL, target_json TEXT NOT NULL, result_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(account_set_id,request_id))`,
 `CREATE TABLE aux_operations (id INTEGER PRIMARY KEY AUTOINCREMENT, account_set_id INTEGER NOT NULL REFERENCES account_sets(id) ON DELETE RESTRICT, request_id TEXT NOT NULL, action TEXT NOT NULL, reason TEXT NOT NULL, before_json TEXT NOT NULL, after_json TEXT NOT NULL, created_at TEXT NOT NULL)`,
 `CREATE TABLE aux_requirements (account_set_id INTEGER NOT NULL, code TEXT NOT NULL, project INTEGER NOT NULL DEFAULT 0 CHECK(project IN (0,1)), department INTEGER NOT NULL DEFAULT 0 CHECK(department IN (0,1)), party INTEGER NOT NULL DEFAULT 0 CHECK(party IN (0,1)), PRIMARY KEY(account_set_id,code), FOREIGN KEY(account_set_id,code) REFERENCES accounts(account_set_id,code) ON DELETE RESTRICT)`,
 `CREATE TRIGGER aux_allocation_insert BEFORE INSERT ON aux_allocations BEGIN ${allocationValidation} END`,
 `CREATE TRIGGER aux_allocation_update BEFORE UPDATE ON aux_allocations BEGIN SELECT RAISE(ABORT,'aux_replace_required'); END`,
 `CREATE TRIGGER aux_allocation_delete BEFORE DELETE ON aux_allocations BEGIN ${mutableSql('OLD')} END`,
 `CREATE TRIGGER aux_entity_identity BEFORE UPDATE OF id,account_set_id,kind,code ON aux_entities WHEN NEW.id IS NOT OLD.id OR NEW.account_set_id IS NOT OLD.account_set_id OR NEW.kind IS NOT OLD.kind OR NEW.code IS NOT OLD.code BEGIN SELECT RAISE(ABORT,'aux_entity_identity_immutable'); END`,
 `CREATE TRIGGER aux_entry_update BEFORE UPDATE OF id,voucher_id,line_no,code,debit,credit ON voucher_entries WHEN EXISTS(SELECT 1 FROM aux_allocations WHERE entry_id=OLD.id) AND (NEW.id IS NOT OLD.id OR NEW.voucher_id IS NOT OLD.voucher_id OR NEW.line_no IS NOT OLD.line_no OR NEW.code IS NOT OLD.code OR NEW.debit IS NOT OLD.debit OR NEW.credit IS NOT OLD.credit) BEGIN SELECT RAISE(ABORT,'aux_entry_reallocation_required'); END`,
 `CREATE TRIGGER aux_entry_delete BEFORE DELETE ON voucher_entries WHEN EXISTS(SELECT 1 FROM aux_allocations WHERE entry_id=OLD.id) BEGIN SELECT RAISE(ABORT,'aux_entry_reallocation_required'); END`,
 `CREATE TRIGGER aux_voucher_update BEFORE UPDATE OF id,account_set_id,period ON vouchers WHEN EXISTS(SELECT 1 FROM aux_allocations a JOIN voucher_entries e ON e.id=a.entry_id WHERE e.voucher_id=OLD.id) AND (NEW.id IS NOT OLD.id OR NEW.account_set_id IS NOT OLD.account_set_id OR NEW.period IS NOT OLD.period) BEGIN SELECT RAISE(ABORT,'aux_entry_reallocation_required'); END`,
 `CREATE TRIGGER aux_voucher_delete BEFORE DELETE ON vouchers WHEN EXISTS(SELECT 1 FROM aux_allocations a JOIN voucher_entries e ON e.id=a.entry_id WHERE e.voucher_id=OLD.id) BEGIN SELECT RAISE(ABORT,'aux_entry_reallocation_required'); END`,
 `CREATE TRIGGER aux_opening_update BEFORE UPDATE ON opening_balances WHEN EXISTS(SELECT 1 FROM aux_allocations WHERE account_set_id=OLD.account_set_id AND opening_code=OLD.code) AND (NEW.account_set_id IS NOT OLD.account_set_id OR NEW.code IS NOT OLD.code OR NEW.debit IS NOT OLD.debit OR NEW.credit IS NOT OLD.credit) BEGIN SELECT RAISE(ABORT,'aux_opening_reallocation_required'); END`,
 `CREATE TRIGGER aux_opening_delete BEFORE DELETE ON opening_balances WHEN EXISTS(SELECT 1 FROM aux_allocations WHERE account_set_id=OLD.account_set_id AND opening_code=OLD.code) BEGIN SELECT RAISE(ABORT,'aux_opening_reallocation_required'); END`,
 `CREATE TRIGGER aux_account_update BEFORE UPDATE OF account_set_id,code,id ON accounts WHEN EXISTS(SELECT 1 FROM aux_allocations WHERE account_set_id=OLD.account_set_id AND code=OLD.code) AND (NEW.account_set_id IS NOT OLD.account_set_id OR NEW.code IS NOT OLD.code OR NEW.id IS NOT OLD.id) BEGIN SELECT RAISE(ABORT,'aux_account_reallocation_required'); END`,
 `CREATE TRIGGER aux_set_start_update BEFORE UPDATE OF start_period ON account_sets WHEN NEW.start_period IS NOT OLD.start_period AND EXISTS(SELECT 1 FROM aux_allocations WHERE account_set_id=OLD.id) BEGIN SELECT RAISE(ABORT,'aux_period_reallocation_required'); END`,
 `CREATE TRIGGER aux_receipts_insert BEFORE INSERT ON aux_receipts WHEN EXISTS(SELECT 1 FROM aux_receipts WHERE account_set_id=NEW.account_set_id AND request_id=NEW.request_id) BEGIN SELECT RAISE(ABORT,'aux_history_immutable'); END`,
 `CREATE TRIGGER aux_operations_insert BEFORE INSERT ON aux_operations WHEN EXISTS(SELECT 1 FROM aux_operations WHERE id=NEW.id) BEGIN SELECT RAISE(ABORT,'aux_history_immutable'); END`,
 ...['aux_receipts','aux_operations'].flatMap(table => ['UPDATE','DELETE'].map(action => `CREATE TRIGGER ${table}_${action.toLowerCase()} BEFORE ${action} ON ${table} BEGIN SELECT RAISE(ABORT,'aux_history_immutable'); END`)),
];

// v1 的完整 DDL 保留用于旧账库及备份验证；v2 只扩展分录辅助分配的符号。
const signedBudget = ['debit','credit'].map(side => {
 const target=`(SELECT ROUND(${side}*100) FROM voucher_entries WHERE id=NEW.entry_id)`;
 const total=`(NEW.${side}_cents+COALESCE((SELECT SUM(${side}_cents) FROM aux_allocations WHERE entry_id=NEW.entry_id),0))`;
 return `(NEW.${side}_cents<>0 AND (${target}=0 OR (NEW.${side}_cents<0)<>(${target}<0))) OR (${target}>=0 AND (${total}<0 OR ${total}>${target})) OR (${target}<0 AND (${total}>0 OR ${total}<${target}))`;
}).join(' OR ');

const signedValidation=allocationValidation.replace(/NEW\.debit_cents[\s\S]*?(?=\n THEN RAISE)/, `(${signedBudget}))`);

const definitions=legacyDefinitions.map(sql=>sql
 .replace('CHECK(version=1), applied_at','CHECK(version IN (1,2)), applied_at')
 .replaceAll('debit_cents>=0 AND debit_cents<=99999999999999','debit_cents>=-99999999999999 AND debit_cents<=99999999999999')
 .replaceAll('credit_cents>=0 AND credit_cents<=99999999999999','credit_cents>=-99999999999999 AND credit_cents<=99999999999999')
 .replace('CHECK((debit_cents>0 AND credit_cents=0) OR (credit_cents>0 AND debit_cents=0))','CHECK((debit_cents<>0 AND credit_cents=0) OR (credit_cents<>0 AND debit_cents=0)), CHECK(entry_id IS NOT NULL OR (debit_cents>=0 AND credit_cents>=0))')
 .replace(allocationValidation,signedValidation));

const normalize = sql => String(sql).replace(/\s+/g,' ').trim().replace(/;$/,'');

const expectedObjects = definitions.map(sql => ({name: /^CREATE (?:TABLE|INDEX|TRIGGER) (\w+)/.exec(sql)[1], sql:normalize(sql)})).sort((a,b)=>a.name.localeCompare(b.name));

const legacyObjects=legacyDefinitions.map(sql=>({name:/^CREATE (?:TABLE|INDEX|TRIGGER) (\w+)/.exec(sql)[1],sql:normalize(sql)})).sort((a,b)=>a.name.localeCompare(b.name));

export const AUX_COMPONENT_STRUCTURE = Object.freeze({name:'auxiliary',version:2, ddl:expectedObjects});

export function auxiliaryComponentContract(version) { if(![1,2].includes(version))throw auxError('aux_version_invalid');return {name:'auxiliary',version,tables:AUX_TABLES,structure:version===2?AUX_COMPONENT_STRUCTURE:{name:'auxiliary',version:1,ddl:legacyObjects}}; }

export function auxiliarySchemaFacts(db) {
 assertAuxiliaryConnection(db); return db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY name").all().filter(r => r.name.startsWith('aux_') || r.name.startsWith('idx_aux_') || AUX_TABLES.includes(r.tbl_name) || /\baux_[a-z_]+\b/i.test(r.sql??''));
}

export function inspectAuxiliarySchema(db, coreVersion=5) {
 const objects=auxiliarySchemaFacts(db); if(!objects.length) return {present:false,problems:[],tables:[]};
 const explicit=objects.filter(o=>o.sql!==null).map(o=>({name:o.name,sql:normalize(o.sql)})).sort((a,b)=>a.name.localeCompare(b.name));
 const problems=[];
 if(coreVersion!==5) problems.push({kind:'aux_core_unsupported'});
 const schemaVersion=JSON.stringify(explicit)===JSON.stringify(expectedObjects)?2:JSON.stringify(explicit)===JSON.stringify(legacyObjects)?1:null;
 if(!schemaVersion) problems.push({kind:'aux_structure_mismatch'});
 // 精确 DDL 固定字段、默认值、主键/rowid、CHECK、外键行为及全部索引键/排序规则/顺序。
 // 自动索引名称与所属表也须精确一致，不允许额外 UNIQUE 结构。
 const auto=objects.filter(o=>o.sql===null).map(o=>o.name).sort();
 const wantAuto=['sqlite_autoindex_aux_entities_1','sqlite_autoindex_aux_receipts_1','sqlite_autoindex_aux_requirements_1'].sort();
 if(JSON.stringify(auto)!==JSON.stringify(wantAuto)) problems.push({kind:'aux_indexes_mismatch'});
 if(!problems.length) {
  const rows=db.prepare('SELECT * FROM aux_component_migrations').all();
  const versions=rows.map(r=>r.version).sort();
  if(!(schemaVersion===1?JSON.stringify(versions)==='[1]':['[2]','[1,2]'].includes(JSON.stringify(versions)))||rows.some(r=>!/^[a-f0-9]{64}$/.test(r.backup_sha256)||!Number.isSafeInteger(r.backup_bytes)||r.backup_bytes<=0||Number.isNaN(Date.parse(r.applied_at))))problems.push({kind:'aux_version_invalid'});
  const invalid=db.prepare(`SELECT COUNT(*) n FROM aux_allocations a LEFT JOIN voucher_entries e ON e.id=a.entry_id LEFT JOIN vouchers v ON v.id=e.voucher_id WHERE
    (a.entry_id IS NOT NULL AND (v.account_set_id IS NOT a.account_set_id OR e.code IS NOT a.code))
    OR EXISTS(SELECT 1 FROM aux_entities d WHERE (d.id=a.project_id AND (d.kind!='project' OR d.account_set_id!=a.account_set_id)) OR (d.id=a.department_id AND (d.kind!='department' OR d.account_set_id!=a.account_set_id)) OR (d.id=a.party_id AND (d.kind!='party' OR d.account_set_id!=a.account_set_id)))`).get().n;
  const over=db.prepare(`SELECT a.entry_id FROM aux_allocations a JOIN voucher_entries e ON e.id=a.entry_id GROUP BY a.entry_id HAVING (ROUND(e.debit*100)>=0 AND (SUM(a.debit_cents)<0 OR SUM(a.debit_cents)>ROUND(e.debit*100))) OR (ROUND(e.debit*100)<0 AND (SUM(a.debit_cents)>0 OR SUM(a.debit_cents)<ROUND(e.debit*100))) OR (ROUND(e.credit*100)>=0 AND (SUM(a.credit_cents)<0 OR SUM(a.credit_cents)>ROUND(e.credit*100))) OR (ROUND(e.credit*100)<0 AND (SUM(a.credit_cents)>0 OR SUM(a.credit_cents)<ROUND(e.credit*100))) OR SUM(CASE WHEN a.debit_cents<>0 AND (a.debit_cents<0)<>(e.debit<0) OR a.credit_cents<>0 AND (a.credit_cents<0)<>(e.credit<0) THEN 1 ELSE 0 END)>0`).all();
  if(invalid||over.length)problems.push({kind:'aux_allocation_invalid'});

 }
 return {present:true,version:schemaVersion,name:'auxiliary',problems,tables:AUX_TABLES,objects};
}

export function quarantineConnection(db) { quarantined.add(db); return auxError('aux_commit_unknown'); }

export const AUX_DDL=Object.freeze(definitions);
export const AUX_V1_DDL=Object.freeze(legacyDefinitions);
