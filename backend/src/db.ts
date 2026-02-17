import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

export type Db = Database.Database;

export function openDb(cwd = process.cwd()): Db {
  const dataDir = path.join(cwd, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, "app.db");
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  migrate(db);
  return db;
}

function migrate(db: Db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      email TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mailbox_state (
      account_id TEXT NOT NULL,
      mailbox TEXT NOT NULL,
      last_uid INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (account_id, mailbox)
    );

    CREATE TABLE IF NOT EXISTS blocked_senders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sender_rules (
      email TEXT PRIMARY KEY,
      category_override TEXT,
      priority_override INTEGER,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      mailbox TEXT NOT NULL,
      uid INTEGER NOT NULL,
      message_id TEXT,
      subject TEXT,
      from_address TEXT,
      from_name TEXT,
      to_json TEXT,
      cc_json TEXT,
      date_ms INTEGER,
      flags_json TEXT,
      headers_json TEXT,
      text_body TEXT,
      html_body TEXT,
      attachments_json TEXT,
      category TEXT NOT NULL,
      recruiting_label TEXT NOT NULL DEFAULT 'important',
      recruiting_override TEXT,
      recruiting_confidence REAL,
      recruiting_reason_json TEXT,
      recruiting_updated_at INTEGER,
      archived_at INTEGER,
      is_archived INTEGER NOT NULL DEFAULT 0,
      is_trashed INTEGER NOT NULL DEFAULT 0,
      trashed_at INTEGER,
      is_blocked INTEGER NOT NULL DEFAULT 0,
      is_pinned INTEGER NOT NULL DEFAULT 0,
      is_priority INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      UNIQUE(account_id, mailbox, uid)
    );

    CREATE INDEX IF NOT EXISTS idx_messages_account_date ON messages(account_id, date_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_category ON messages(category, date_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_from ON messages(from_address);

    CREATE TABLE IF NOT EXISTS job_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      role_title TEXT,
      subject_contains TEXT NOT NULL,
      outgoing_subject TEXT NOT NULL,
      role_source_url TEXT,
      job_description TEXT NOT NULL,
      role_keywords TEXT,
      role_location TEXT,
      role_salary_range TEXT,
      role_work_policy TEXT,
      role_job_link TEXT,
      role_job_pdf_link TEXT,
      role_job_pdf_path TEXT,
      role_job_pdf_name TEXT,
      role_job_pdf_mime TEXT,
      role_interview_process TEXT,
      role_experience TEXT,
      role_equity TEXT,
      role_visa_policy TEXT,
      role_employment_type TEXT,
      role_hiring_manager TEXT,
      role_report_to TEXT,
      role_company_name TEXT,
      role_company_about TEXT,
      role_team_size TEXT,
      role_founded_year TEXT,
      role_company_website TEXT,
      role_company_linkedin TEXT,
      role_total_funding TEXT,
      role_company_locations TEXT,
      role_about_team TEXT,
      role_responsibilities TEXT,
      role_qualifications TEXT,
      role_tech_stack TEXT,
      role_product TEXT,
      role_benefits TEXT,
      extra_context TEXT,
      auto_draft_enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS drafts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      to_json TEXT NOT NULL,
      subject TEXT NOT NULL,
      body_text TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      source_message_rowid INTEGER,
      job_template_id INTEGER,
      origin TEXT NOT NULL DEFAULT 'manual',
      ai_confidence REAL,
      ai_context_json TEXT,
      status TEXT NOT NULL DEFAULT 'draft'
    );

    CREATE TABLE IF NOT EXISTS auto_draft_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL UNIQUE,
      account_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS draft_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_message_rowid INTEGER NOT NULL,
      draft_id INTEGER NOT NULL,
      version_index INTEGER NOT NULL,
      body_text TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      job_template_id INTEGER,
      is_fallback INTEGER NOT NULL DEFAULT 0,
      agent_trace_json TEXT,
      review_json TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_draft_versions_message ON draft_versions(source_message_rowid, version_index DESC);
    CREATE INDEX IF NOT EXISTS idx_draft_versions_draft ON draft_versions(draft_id, version_index DESC);

    CREATE TABLE IF NOT EXISTS ai_draft_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL,
      status TEXT NOT NULL,
      phase TEXT NOT NULL,
      error TEXT,
      result_version_id INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ai_draft_jobs_message ON ai_draft_jobs(message_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS style_learning_profiles (
      account_id TEXT NOT NULL,
      surface TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      events_total INTEGER NOT NULL DEFAULT 0,
      confidence REAL NOT NULL DEFAULT 0,
      ema_edit_ratio REAL NOT NULL DEFAULT 0.5,
      ema_len_ratio REAL NOT NULL DEFAULT 1,
      greeting_pref TEXT NOT NULL DEFAULT 'hi',
      closing_pref TEXT NOT NULL DEFAULT 'thanks',
      quality_score REAL NOT NULL DEFAULT 0.5,
      adaptive_enabled INTEGER NOT NULL DEFAULT 1,
      cooldown_until INTEGER,
      last_regression_at INTEGER,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (account_id, surface)
    );

    CREATE TABLE IF NOT EXISTS style_learning_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      surface TEXT NOT NULL,
      draft_id INTEGER NOT NULL,
      source_message_rowid INTEGER,
      ai_version_id INTEGER,
      ai_text_hash TEXT NOT NULL,
      sent_text_hash TEXT NOT NULL,
      ai_length INTEGER NOT NULL,
      sent_length INTEGER NOT NULL,
      edit_ratio REAL NOT NULL,
      len_ratio REAL NOT NULL,
      greeting_class TEXT NOT NULL,
      closing_class TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_style_learning_events_account_surface_time
      ON style_learning_events(account_id, surface, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_style_learning_events_draft
      ON style_learning_events(draft_id, created_at DESC);
  `);

  // Forward-compatible schema add for existing installs.
  const msgCols = db.prepare(`PRAGMA table_info(messages)`).all() as Array<{ name: string }>;
  if (!msgCols.some((c) => c.name === "cc_json")) {
    db.exec(`ALTER TABLE messages ADD COLUMN cc_json TEXT`);
  }
  if (!msgCols.some((c) => c.name === "attachments_json")) {
    db.exec(`ALTER TABLE messages ADD COLUMN attachments_json TEXT`);
  }
  if (!msgCols.some((c) => c.name === "recruiting_label")) {
    db.exec(`ALTER TABLE messages ADD COLUMN recruiting_label TEXT NOT NULL DEFAULT 'important'`);
  }
  if (!msgCols.some((c) => c.name === "recruiting_override")) {
    db.exec(`ALTER TABLE messages ADD COLUMN recruiting_override TEXT`);
  }
  if (!msgCols.some((c) => c.name === "recruiting_confidence")) {
    db.exec(`ALTER TABLE messages ADD COLUMN recruiting_confidence REAL`);
  }
  if (!msgCols.some((c) => c.name === "recruiting_reason_json")) {
    db.exec(`ALTER TABLE messages ADD COLUMN recruiting_reason_json TEXT`);
  }
  if (!msgCols.some((c) => c.name === "recruiting_updated_at")) {
    db.exec(`ALTER TABLE messages ADD COLUMN recruiting_updated_at INTEGER`);
  }
  if (!msgCols.some((c) => c.name === "is_archived")) {
    db.exec(`ALTER TABLE messages ADD COLUMN is_archived INTEGER NOT NULL DEFAULT 0`);
  }
  if (!msgCols.some((c) => c.name === "archived_at")) {
    db.exec(`ALTER TABLE messages ADD COLUMN archived_at INTEGER`);
  }
  if (!msgCols.some((c) => c.name === "is_trashed")) {
    db.exec(`ALTER TABLE messages ADD COLUMN is_trashed INTEGER NOT NULL DEFAULT 0`);
  }
  if (!msgCols.some((c) => c.name === "trashed_at")) {
    db.exec(`ALTER TABLE messages ADD COLUMN trashed_at INTEGER`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_recruiting_label_date ON messages(recruiting_label, date_ms DESC)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_archived_date ON messages(is_archived, date_ms DESC)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_archived_at ON messages(is_archived, archived_at DESC)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_trashed_date ON messages(is_trashed, trashed_at DESC)`);

  const jobCols = db.prepare(`PRAGMA table_info(job_templates)`).all() as Array<{ name: string }>;
  if (!jobCols.some((c) => c.name === "role_title")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_title TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_keywords")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_keywords TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_source_url")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_source_url TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_location")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_location TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_salary_range")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_salary_range TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_work_policy")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_work_policy TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_job_link")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_job_link TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_job_pdf_link")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_job_pdf_link TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_job_pdf_path")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_job_pdf_path TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_job_pdf_name")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_job_pdf_name TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_job_pdf_mime")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_job_pdf_mime TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_interview_process")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_interview_process TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_experience")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_experience TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_equity")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_equity TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_visa_policy")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_visa_policy TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_employment_type")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_employment_type TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_hiring_manager")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_hiring_manager TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_report_to")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_report_to TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_company_name")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_company_name TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_company_about")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_company_about TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_team_size")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_team_size TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_founded_year")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_founded_year TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_company_website")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_company_website TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_company_linkedin")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_company_linkedin TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_total_funding")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_total_funding TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_company_locations")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_company_locations TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_about_team")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_about_team TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_responsibilities")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_responsibilities TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_qualifications")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_qualifications TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_tech_stack")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_tech_stack TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_product")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_product TEXT`);
  }
  if (!jobCols.some((c) => c.name === "role_benefits")) {
    db.exec(`ALTER TABLE job_templates ADD COLUMN role_benefits TEXT`);
  }

  const draftCols = db.prepare(`PRAGMA table_info(drafts)`).all() as Array<{ name: string }>;
  if (!draftCols.some((c) => c.name === "origin")) {
    db.exec(`ALTER TABLE drafts ADD COLUMN origin TEXT NOT NULL DEFAULT 'manual'`);
  }
  if (!draftCols.some((c) => c.name === "ai_confidence")) {
    db.exec(`ALTER TABLE drafts ADD COLUMN ai_confidence REAL`);
  }
  if (!draftCols.some((c) => c.name === "ai_context_json")) {
    db.exec(`ALTER TABLE drafts ADD COLUMN ai_context_json TEXT`);
  }
}

export function upsertAccount(db: Db, a: { id: string; provider: string; email: string }) {
  db.prepare(
    `INSERT INTO accounts (id, provider, email)
     VALUES (@id, @provider, @email)
     ON CONFLICT(id) DO UPDATE SET provider=excluded.provider, email=excluded.email`,
  ).run(a);
}

export function getMailboxLastUid(db: Db, accountId: string, mailbox: string): number {
  const row = db
    .prepare(`SELECT last_uid FROM mailbox_state WHERE account_id=? AND mailbox=?`)
    .get(accountId, mailbox) as { last_uid: number } | undefined;
  return row?.last_uid ?? 0;
}

export function setMailboxLastUid(db: Db, accountId: string, mailbox: string, lastUid: number) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO mailbox_state (account_id, mailbox, last_uid, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(account_id, mailbox) DO UPDATE SET last_uid=excluded.last_uid, updated_at=excluded.updated_at`,
  ).run(accountId, mailbox, lastUid, now);
}
