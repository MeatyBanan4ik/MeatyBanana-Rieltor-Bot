import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export class Store {
  constructor(path) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS scopes (scope TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS candidates (
        scope TEXT, source TEXT, id TEXT, url TEXT, notify INTEGER, processed INTEGER DEFAULT 0,
        PRIMARY KEY(scope,source,id));
      CREATE TABLE IF NOT EXISTS listings (
        source TEXT, id TEXT, data TEXT NOT NULL, updated_at INTEGER, PRIMARY KEY(source,id));
      CREATE TABLE IF NOT EXISTS deliveries (
        chat_id TEXT, source TEXT, id TEXT, status TEXT DEFAULT 'pending', progress TEXT,
        attempts INTEGER DEFAULT 0, next_attempt INTEGER DEFAULT 0, error TEXT,
        PRIMARY KEY(chat_id,source,id));`);
  }
  close() { this.db.close(); }
  get(key, fallback) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    return row ? JSON.parse(row.value) : fallback;
  }
  set(key, value) {
    this.db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value));
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  register(scope, source, refs, firstRun) {
    return this.transaction(() => {
      const initialized = this.db.prepare('SELECT 1 FROM scopes WHERE scope=?').get(scope);
      const notify = initialized || firstRun === 'notify' ? 1 : 0;
      const insert = this.db.prepare('INSERT OR IGNORE INTO candidates(scope,source,id,url,notify) VALUES(?,?,?,?,?)');
      for (const ref of refs) insert.run(scope, source, String(ref.id), ref.url, notify);
      this.db.prepare('INSERT OR IGNORE INTO scopes VALUES(?)').run(scope);
      return this.db.prepare('SELECT * FROM candidates WHERE scope=? AND processed=0').all(scope);
    });
  }
  ingest(candidate, listing, chatIds) {
    this.transaction(() => {
      this.db.prepare(`INSERT INTO listings VALUES(?,?,?,?) ON CONFLICT(source,id)
        DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at`).run(listing.source, String(listing.id), JSON.stringify(listing), Date.now());
      if (candidate.notify) for (const chat of chatIds) this.enqueue(chat, listing);
      this.db.prepare('UPDATE candidates SET processed=1 WHERE scope=? AND source=? AND id=?').run(candidate.scope,candidate.source,candidate.id);
    });
  }
  enqueue(chat, listing) {
    this.db.prepare(`INSERT INTO deliveries(chat_id,source,id) VALUES(?,?,?)
      ON CONFLICT(chat_id,source,id) DO UPDATE SET status='pending',next_attempt=0
      WHERE deliveries.status='skipped'`).run(String(chat), listing.source, String(listing.id));
  }
  recent(limit = 100) {
    return this.db.prepare('SELECT data FROM listings ORDER BY updated_at DESC LIMIT ?').all(limit).map(row => JSON.parse(row.data));
  }
  pending(limit = 30) {
    return this.db.prepare(`SELECT d.*, l.data FROM deliveries d JOIN listings l USING(source,id)
      WHERE d.status='pending' AND d.next_attempt<=? ORDER BY d.rowid LIMIT ?`).all(Date.now(),limit)
      .map(row => ({...row,listing:JSON.parse(row.data),progress:row.progress ? JSON.parse(row.progress) : undefined}));
  }
  updateDelivery(row, fields) {
    const allowed = ['status','progress','attempts','next_attempt','error'];
    const entries = Object.entries(fields).filter(([key]) => allowed.includes(key));
    if (!entries.length) return;
    this.db.prepare(`UPDATE deliveries SET ${entries.map(([key])=>`${key}=?`).join(',')} WHERE chat_id=? AND source=? AND id=?`)
      .run(...entries.map(([key,value])=>key==='progress' ? JSON.stringify(value) : value),row.chat_id,row.source,row.id);
  }
  counts() { return this.db.prepare('SELECT status,COUNT(*) AS count FROM deliveries GROUP BY status').all(); }
  recoverInterrupted() {
    for (const row of this.db.prepare("SELECT * FROM deliveries WHERE status='pending' AND progress IS NOT NULL").all()) {
      if (JSON.parse(row.progress)?.pending) this.updateDelivery(row,{status:'unknown',error:'Interrupted during Telegram request; check chat before retrying.'});
    }
  }
  retryUnknown() { return this.db.prepare("UPDATE deliveries SET status='pending',progress=NULL,error=NULL,next_attempt=0 WHERE status='unknown'").run().changes; }
}
