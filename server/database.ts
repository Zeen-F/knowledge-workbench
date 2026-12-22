import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export function openDatabase(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, "workbench.sqlite"));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS notes(path TEXT PRIMARY KEY, id TEXT NOT NULL, title TEXT NOT NULL, note_type TEXT, domain TEXT, status TEXT, hash TEXT NOT NULL, updated_at TEXT NOT NULL, tags TEXT NOT NULL, owner TEXT NOT NULL, missing INTEGER DEFAULT 0, parent_path TEXT);
    CREATE INDEX IF NOT EXISTS notes_id ON notes(id);
    CREATE TABLE IF NOT EXISTS assets(hash TEXT PRIMARY KEY,path TEXT NOT NULL,mime TEXT NOT NULL,size INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY,path TEXT NOT NULL,ref TEXT NOT NULL,text TEXT NOT NULL,transfer_id TEXT UNIQUE);
    CREATE TABLE IF NOT EXISTS collection_tasks(id TEXT PRIMARY KEY,name TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,ended INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS capture_trash(source_id TEXT PRIMARY KEY,deleted_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS relations(from_path TEXT NOT NULL,to_ref TEXT NOT NULL,kind TEXT NOT NULL,PRIMARY KEY(from_path,to_ref,kind));
    CREATE TABLE IF NOT EXISTS extractions(path TEXT PRIMARY KEY,source_id TEXT NOT NULL,source_hash TEXT NOT NULL,body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,state TEXT NOT NULL,executor TEXT NOT NULL,created_at TEXT NOT NULL,error TEXT,snapshot TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS codex_threads(root_job_id TEXT PRIMARY KEY REFERENCES jobs(id),thread_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ai_threads(root_job_id TEXT NOT NULL REFERENCES jobs(id),executor TEXT NOT NULL,thread_id TEXT NOT NULL,PRIMARY KEY(root_job_id,executor));
    CREATE TABLE IF NOT EXISTS codex_review_turns(job_id TEXT PRIMARY KEY REFERENCES jobs(id),turn_id TEXT,text TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS job_items(job_id TEXT NOT NULL REFERENCES jobs(id),source_id TEXT NOT NULL,state TEXT NOT NULL,output TEXT,error TEXT,PRIMARY KEY(job_id,source_id));
    CREATE TABLE IF NOT EXISTS proposals(id TEXT PRIMARY KEY,job_id TEXT NOT NULL,status TEXT NOT NULL,path TEXT NOT NULL,body TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE,accepted_path TEXT);
    CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(path UNINDEXED,title,body,tags,tokenize='trigram');
    PRAGMA user_version=1;`);
  db.exec("BEGIN IMMEDIATE");
  try {
    if (
      !db
        .prepare("PRAGMA table_info(notes)")
        .all()
        .some((column) => column.name === "parent_path")
    )
      db.exec("ALTER TABLE notes ADD COLUMN parent_path TEXT");
    db.exec(
      "CREATE INDEX IF NOT EXISTS notes_parent_path ON notes(parent_path)",
    );
    migrateSourceReviews(db);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    db.close();
    throw error;
  }
  db.prepare(
    "UPDATE jobs SET state='paused',error='上次处理被中断，已完成分项保留。' WHERE state='running'",
  ).run();
  db.prepare(
    "UPDATE job_items SET state='pending' WHERE state='running'",
  ).run();
  return db;
}

// Run in the same transaction as the marker. Older clients reset user_version
// and use positional INSERTs into jobs, job_items and proposals.
function migrateSourceReviews(db: DatabaseSync) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS source_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)",
  );
  if (db.prepare("SELECT 1 FROM source_migrations WHERE version=1").get())
    return;
  db.exec(`
    CREATE TABLE source_receipts(
      vault_id TEXT NOT NULL, transfer_id TEXT NOT NULL, source_id TEXT,
      original_path TEXT, baseline TEXT, state TEXT NOT NULL, reason TEXT NOT NULL,
      version TEXT, conflict INTEGER NOT NULL DEFAULT 0, approved TEXT,
      revision INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(vault_id, transfer_id), UNIQUE(vault_id, source_id)
    );
    CREATE TABLE source_versions(
      vault_id TEXT NOT NULL, transfer_id TEXT NOT NULL, version TEXT NOT NULL,
      evidence TEXT NOT NULL, recorded_at TEXT NOT NULL,
      PRIMARY KEY(vault_id, transfer_id, version)
    );
    CREATE TABLE source_review_events(
      sequence INTEGER PRIMARY KEY, vault_id TEXT NOT NULL, transfer_id TEXT NOT NULL,
      source_id TEXT, version TEXT, state TEXT NOT NULL, reason TEXT NOT NULL,
      recorded_at TEXT NOT NULL, action TEXT NOT NULL
    );
    CREATE INDEX source_review_history ON source_review_events(vault_id,transfer_id,sequence);
    CREATE INDEX source_original_path ON source_receipts(vault_id,original_path);
    INSERT INTO source_migrations VALUES(1,datetime('now'));
  `);
}
