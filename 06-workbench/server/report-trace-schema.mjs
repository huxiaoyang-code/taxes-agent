
import { DatabaseSync } from 'node:sqlite';
import { sqlReferencesNamespace } from './local-audit-schema.mjs';
import { storedCents } from './money.mjs';

// 各追溯表与账簿走同一 SQLite 备份。历史版本拥有独立的凭证键，反过账或删除草稿不级联到历史。
const DDL = `
    CREATE TABLE IF NOT EXISTS report_trace_versions (
      id INTEGER PRIMARY KEY,
      version TEXT NOT NULL UNIQUE,
      account_set_id INTEGER NOT NULL REFERENCES account_sets(id) ON DELETE CASCADE,
      edition TEXT NOT NULL,
      period TEXT NOT NULL,
      created_at TEXT NOT NULL,
      reports TEXT
    );
    CREATE INDEX IF NOT EXISTS report_trace_current
      ON report_trace_versions(account_set_id, edition, period, id DESC) WHERE reports IS NOT NULL;
    CREATE TABLE IF NOT EXISTS report_trace_voucher_basis (
      account_set_id INTEGER NOT NULL REFERENCES account_sets(id) ON DELETE CASCADE,
      voucher_id INTEGER NOT NULL REFERENCES vouchers(id) ON DELETE CASCADE,
      basis TEXT NOT NULL,
      PRIMARY KEY(account_set_id, voucher_id)
    );
    CREATE TABLE IF NOT EXISTS report_trace_auxiliary_basis (
      account_set_id INTEGER NOT NULL REFERENCES account_sets(id) ON DELETE CASCADE,
      entry_id INTEGER NOT NULL REFERENCES voucher_entries(id) ON DELETE CASCADE,
      basis TEXT NOT NULL,
      PRIMARY KEY(account_set_id, entry_id)
    );
    CREATE TABLE IF NOT EXISTS report_trace_opening_basis (
      account_set_id INTEGER NOT NULL REFERENCES account_sets(id) ON DELETE CASCADE,
      code TEXT NOT NULL,
      basis TEXT NOT NULL,
      PRIMARY KEY(account_set_id, code)
    );
    CREATE TABLE IF NOT EXISTS report_trace_vouchers (
      snapshot_id INTEGER NOT NULL REFERENCES report_trace_versions(id) ON DELETE CASCADE,
      voucher_id INTEGER NOT NULL,
      period TEXT NOT NULL,
      voucher_date TEXT NOT NULL,
      word TEXT NOT NULL,
      number INTEGER NOT NULL,
      summary TEXT,
      status TEXT NOT NULL,
      kind TEXT NOT NULL,
      created_at TEXT NOT NULL,
      basis TEXT,
      PRIMARY KEY(snapshot_id, voucher_id)
    );
    CREATE INDEX IF NOT EXISTS report_trace_voucher_number
      ON report_trace_vouchers(snapshot_id, word, number, period);
    CREATE TABLE IF NOT EXISTS report_trace_entries (
      snapshot_id INTEGER NOT NULL REFERENCES report_trace_versions(id) ON DELETE CASCADE,
      entry_id INTEGER NOT NULL,
      voucher_id INTEGER NOT NULL,
      line_no INTEGER NOT NULL,
      code TEXT NOT NULL,
      period TEXT NOT NULL,
      bucket TEXT NOT NULL,
      debit INTEGER,
      credit INTEGER,
      summary TEXT,
      auxiliary TEXT,
      auxiliary_basis TEXT,
      PRIMARY KEY(snapshot_id, entry_id)
    );
    CREATE INDEX IF NOT EXISTS report_trace_slot
      ON report_trace_entries(snapshot_id, code, period, bucket, entry_id);
    CREATE INDEX IF NOT EXISTS report_trace_voucher_line
      ON report_trace_entries(snapshot_id, voucher_id, line_no);
    CREATE TABLE IF NOT EXISTS report_trace_openings (
      snapshot_id INTEGER NOT NULL REFERENCES report_trace_versions(id) ON DELETE CASCADE,
      code TEXT NOT NULL,
      debit INTEGER,
      credit INTEGER,
      basis TEXT,
      PRIMARY KEY(snapshot_id, code)
    );
    CREATE TRIGGER IF NOT EXISTS report_trace_final_version
      BEFORE UPDATE ON report_trace_versions WHEN OLD.reports IS NOT NULL
      BEGIN SELECT RAISE(ABORT,'report_trace_version_final'); END;
    CREATE TABLE IF NOT EXISTS report_trace_accounts (
      snapshot_id INTEGER NOT NULL REFERENCES report_trace_versions(id) ON DELETE CASCADE,
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      PRIMARY KEY(snapshot_id, code)
    );
    CREATE TABLE IF NOT EXISTS report_trace_flows (
      id INTEGER PRIMARY KEY,
      snapshot_id INTEGER NOT NULL REFERENCES report_trace_versions(id) ON DELETE CASCADE,
      row_key TEXT NOT NULL,
      period TEXT NOT NULL,
      voucher_id INTEGER NOT NULL,
      entry_id INTEGER,
      amount INTEGER,
      basis TEXT
    );
    CREATE INDEX IF NOT EXISTS report_trace_flow_slot
      ON report_trace_flows(snapshot_id, row_key, period, id);
    CREATE TABLE IF NOT EXISTS report_trace_originals (
      account_set_id INTEGER NOT NULL REFERENCES account_sets(id) ON DELETE CASCADE,
      snapshot_id INTEGER NOT NULL,
      original_id TEXT NOT NULL,
      voucher_id INTEGER NOT NULL,
      source TEXT NOT NULL,
      PRIMARY KEY(account_set_id, snapshot_id, original_id, voucher_id)
    );
    CREATE INDEX IF NOT EXISTS report_trace_original_voucher
      ON report_trace_originals(account_set_id, snapshot_id, voucher_id);
    CREATE TRIGGER IF NOT EXISTS report_trace_remove_snapshot_originals
      AFTER DELETE ON report_trace_versions BEGIN
        DELETE FROM report_trace_originals WHERE account_set_id=OLD.account_set_id AND snapshot_id=OLD.id;
      END;
  `;

export const REPORT_TRACE_COMPONENT = 'report-trace';
const namespace = 'report_trace_';
const tables = Object.freeze([...DDL.matchAll(/CREATE TABLE IF NOT EXISTS (report_trace_\w+)/g)].map(match => match[1]).sort());
export const REPORT_TRACE_CONTRACT = Object.freeze({
  name: REPORT_TRACE_COMPONENT, version: 1, tables, structure: { ddl: DDL },
});
const schemaFacts = db => db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY name').all()
  .filter(row => row.name.startsWith(namespace) || row.tbl_name.startsWith(namespace) || sqlReferencesNamespace(row.sql, namespace));
let expectedSchema;
export function inspectReportTraceSchema(db, coreVersion) {
  const facts = schemaFacts(db);
  const present = facts.filter(row => row.type === 'table').map(row => row.name);
  if (!facts.length) return { present, facts, ok: false };
  if (!expectedSchema) {
    const template = new DatabaseSync(':memory:');
    try {
      template.exec('CREATE TABLE account_sets(id INTEGER PRIMARY KEY); CREATE TABLE vouchers(id INTEGER PRIMARY KEY)');
      template.exec(DDL);
      expectedSchema = JSON.stringify(schemaFacts(template));
    }
    finally { template.close(); }
  }
  return { present, facts, ok: coreVersion === 5 && JSON.stringify(facts) === expectedSchema };
}

export const traceInstalled = db => Boolean(db.prepare(
  "SELECT 1 FROM sqlite_master WHERE type='table' AND name='report_trace_versions'").get());

const registeredConversion = new WeakSet();
export function installReportTrace(db) {
  if (!traceInstalled(db)) {
    db.exec('SAVEPOINT install_report_trace');
    try {
      db.exec(DDL);
      db.exec('RELEASE install_report_trace');
    } catch (error) {
      db.exec('ROLLBACK TO install_report_trace; RELEASE install_report_trace');
      throw error;
    }
  }
  if (registeredConversion.has(db)) return;
  db.function('report_trace_cents', { deterministic: true }, value => {
    try { return value == null ? null : storedCents(value); }
    catch { return null; }
  });
  registeredConversion.add(db);
}

const configured = new WeakSet();
export function configureReportTraceTotals(db) {
  if (configured.has(db)) return;
  db.aggregate('report_trace_sum', {
    start: 0n, useBigIntArguments: true,
    step: (state, amount) => state + (amount ?? 0n),
    result: state => String(state),
  });
  configured.add(db);
}