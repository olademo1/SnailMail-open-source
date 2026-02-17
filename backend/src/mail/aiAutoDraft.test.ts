import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, type Db } from "../db";
import { enqueueAutoDraftBackfillOnce, processAutoDraftQueue } from "./aiAutoDraft";

async function withTempDb(fn: (db: Db) => Promise<void> | void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "snailmail-ai-autodraft-"));
  const db = openDb(dir);
  try {
    await fn(db);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function insertAccount(db: Db, id: string, email: string) {
  db.prepare(`INSERT INTO accounts (id, provider, email) VALUES (?, 'gmail', ?)`).run(id, email);
}

function insertMessage(db: Db, input: { uid: number; accountId: string; from: string; to: string; lane: "recruiting" | "important" }) {
  db.prepare(
    `INSERT INTO messages (
       account_id, mailbox, uid, message_id, subject, from_address, from_name, to_json, cc_json,
       date_ms, flags_json, headers_json, text_body, html_body, category,
       recruiting_label, recruiting_updated_at, is_blocked, is_priority, created_at
     ) VALUES (?, 'INBOX', ?, ?, ?, ?, ?, ?, ?, ?, '[]', '{}', ?, NULL, 'mail', ?, ?, 0, 0, ?)`,
  ).run(
    input.accountId,
    input.uid,
    `<msg-${input.uid}@example.com>`,
    `Re: Candidate ${input.uid}`,
    input.from,
    "Candidate",
    JSON.stringify([{ address: input.to }]),
    JSON.stringify([]),
    Date.now(),
    "Interested in the role",
    input.lane,
    Date.now(),
    Date.now(),
  );
}

test("enqueueAutoDraftBackfillOnce enqueues only recruiting-lane messages", async () => {
  await withTempDb((db) => {
    insertAccount(db, "acct_1", "recruiter@example.com");
    insertMessage(db, { uid: 101, accountId: "acct_1", from: "candidate1@example.com", to: "recruiter@example.com", lane: "recruiting" });
    insertMessage(db, { uid: 102, accountId: "acct_1", from: "candidate2@example.com", to: "recruiter@example.com", lane: "important" });

    const enqueued = enqueueAutoDraftBackfillOnce(db, 50);
    assert.equal(enqueued, 1);

    const rows = db
      .prepare(`SELECT message_id FROM auto_draft_queue ORDER BY message_id ASC`)
      .all() as Array<{ message_id: number }>;
    assert.equal(rows.length, 1);
  });
});

test("processAutoDraftQueue skips queued messages outside recruiting lane", async () => {
  await withTempDb(async (db) => {
    insertAccount(db, "acct_1", "recruiter@example.com");
    insertMessage(db, { uid: 201, accountId: "acct_1", from: "candidate3@example.com", to: "recruiter@example.com", lane: "important" });
    const message = db
      .prepare(`SELECT id FROM messages WHERE uid=201`)
      .get() as { id: number };
    db.prepare(
      `INSERT INTO auto_draft_queue (message_id, account_id, status, attempts, created_at, updated_at)
       VALUES (?, 'acct_1', 'pending', 0, ?, ?)`,
    ).run(message.id, Date.now(), Date.now());

    const processed = await processAutoDraftQueue(db);
    assert.equal(processed, true);

    const drafts = db.prepare(`SELECT id FROM drafts WHERE source_message_rowid=?`).all(message.id) as Array<{ id: number }>;
    assert.equal(drafts.length, 0);
  });
});
