import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, type Db } from "../db";
import {
  enqueueAiDraftJob,
  getAiDraftJobStatus,
  listDraftVersionsForMessage,
  runAiDraftV2Once,
  selectDraftVersion,
} from "./aiDraftOrchestrator";

async function withTempDb(fn: (db: Db) => Promise<void> | void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "snailmail-ai-draft-v2-"));
  const settingsPath = path.join(dir, "settings.json");
  fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2), "utf8");
  const prevSettingsPath = process.env.RECRUIT_MAIL_SETTINGS_PATH;
  process.env.RECRUIT_MAIL_SETTINGS_PATH = settingsPath;
  const db = openDb(dir);
  try {
    await fn(db);
  } finally {
    db.close();
    if (typeof prevSettingsPath === "string") process.env.RECRUIT_MAIL_SETTINGS_PATH = prevSettingsPath;
    else delete process.env.RECRUIT_MAIL_SETTINGS_PATH;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function insertAccount(db: Db, id: string, email: string) {
  db.prepare(`INSERT INTO accounts (id, provider, email) VALUES (?, 'gmail', ?)`).run(id, email);
}

function insertMessage(db: Db, input: { uid: number; accountId: string; from: string; to: string; subject: string; body: string }) {
  db.prepare(
    `INSERT INTO messages (
       account_id, mailbox, uid, message_id, subject, from_address, from_name, to_json, cc_json,
       date_ms, flags_json, headers_json, text_body, html_body, category,
       recruiting_label, recruiting_updated_at, is_blocked, is_priority, created_at
     ) VALUES (?, 'INBOX', ?, ?, ?, ?, ?, ?, ?, ?, '[]', '{}', ?, NULL, 'mail', 'recruiting', ?, 0, 0, ?)`,
  ).run(
    input.accountId,
    input.uid,
    `<msg-${input.uid}@example.com>`,
    input.subject,
    input.from,
    "Candidate",
    JSON.stringify([{ address: input.to }]),
    JSON.stringify([]),
    Date.now(),
    input.body,
    Date.now(),
    Date.now(),
  );
}

test("runAiDraftV2Once stores a fallback version when no API key is configured", async () => {
  await withTempDb(async (db) => {
    insertAccount(db, "acct_1", "recruiter@example.com");
    insertMessage(db, {
      uid: 1,
      accountId: "acct_1",
      from: "candidate@example.com",
      to: "recruiter@example.com",
      subject: "Question about the role",
      body: "Hi, can you share more details?",
    });

    const msg = db.prepare(`SELECT id FROM messages WHERE uid=1`).get() as { id: number };
    const out = await runAiDraftV2Once(db, { message_id: msg.id });

    assert.equal(out.is_fallback, true);
    assert.equal(typeof out.text, "string");
    assert.ok(out.text.length > 20);

    const versions = listDraftVersionsForMessage(db, msg.id);
    assert.equal(versions.versions.length, 1);
    assert.equal(versions.versions[0].is_fallback, true);

    const selected = selectDraftVersion(db, versions.versions[0].id);
    assert.equal(selected.version_id, versions.versions[0].id);
    assert.equal(typeof selected.text, "string");
  });
});

test("enqueueAiDraftJob completes and exposes version result", async () => {
  await withTempDb(async (db) => {
    insertAccount(db, "acct_1", "recruiter@example.com");
    insertMessage(db, {
      uid: 2,
      accountId: "acct_1",
      from: "candidate2@example.com",
      to: "recruiter@example.com",
      subject: "Following up",
      body: "Could you share the next steps?",
    });

    const msg = db.prepare(`SELECT id FROM messages WHERE uid=2`).get() as { id: number };
    const enqueued = enqueueAiDraftJob(db, { message_id: msg.id, surface: "inline" });
    assert.ok(enqueued.job_id > 0);

    let final = null as ReturnType<typeof getAiDraftJobStatus>;
    for (let i = 0; i < 30; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      final = getAiDraftJobStatus(db, enqueued.job_id);
      if (final && (final.status === "completed" || final.status === "failed" || final.status === "cancelled")) break;
    }

    assert.ok(final);
    assert.equal(final?.status, "completed");
    assert.ok(final?.result && final.result.version_id > 0);
  });
});
