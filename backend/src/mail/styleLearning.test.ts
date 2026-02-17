import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, type Db } from "../db";
import { getAdaptiveStylePolicy, recordStyleLearningFromDraftSend } from "./styleLearning";

async function withTempDb(fn: (db: Db) => Promise<void> | void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "snailmail-style-learning-"));
  const db = openDb(dir);
  try {
    await fn(db);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function seedAccountAndMessage(db: Db): { accountId: string; messageId: number } {
  const accountId = "acct_1";
  db.prepare(`INSERT INTO accounts (id, provider, email) VALUES (?, 'gmail', ?)`).run(accountId, "owner@example.com");
  const now = Date.now();
  const info = db
    .prepare(
      `INSERT INTO messages (
         account_id, mailbox, uid, message_id, subject, from_address, from_name, to_json, cc_json,
         date_ms, flags_json, headers_json, text_body, html_body, category,
         recruiting_label, recruiting_updated_at, is_blocked, is_priority, created_at
       ) VALUES (?, 'INBOX', 1, '<m1@example.com>', 'Hello', 'candidate@example.com', 'Candidate', ?, ?, ?, '[]', '{}', ?, NULL, 'mail', 'important', ?, 0, 0, ?)`,
    )
    .run(accountId, JSON.stringify([{ address: "owner@example.com" }]), JSON.stringify([]), now, "Initial", now, now);
  return { accountId, messageId: Number(info.lastInsertRowid) };
}

function createDraftWithAiVersion(db: Db, input: { accountId: string; messageId: number; aiText: string }): number {
  const now = Date.now();
  const draftInfo = db
    .prepare(
      `INSERT INTO drafts (account_id, to_json, subject, body_text, created_at, updated_at, source_message_rowid, status)
       VALUES (?, ?, 'Re: Hello', ?, ?, ?, ?, 'draft')`,
    )
    .run(input.accountId, JSON.stringify([{ address: "candidate@example.com" }]), input.aiText, now, now, input.messageId);
  const draftId = Number(draftInfo.lastInsertRowid);
  db.prepare(
    `INSERT INTO draft_versions (
       source_message_rowid, draft_id, version_index, body_text, created_at,
       job_template_id, is_fallback, agent_trace_json, review_json
     ) VALUES (?, ?, 1, ?, ?, NULL, 0, '{}', '{}')`,
  ).run(input.messageId, draftId, input.aiText, now);
  return draftId;
}

test("records learning event and keeps adaptive policy off until enough history", async () => {
  await withTempDb(async (db) => {
    const seeded = seedAccountAndMessage(db);
    const draftId = createDraftWithAiVersion(db, {
      accountId: seeded.accountId,
      messageId: seeded.messageId,
      aiText: "Hi Alex,\n\nThanks for your note.\n\nBest,\nRecruiter",
    });
    const capture = recordStyleLearningFromDraftSend(db, {
      account_id: seeded.accountId,
      surface: "reply",
      draft_id: draftId,
      source_message_rowid: seeded.messageId,
      sent_body_text: "Hi Alex,\n\nThanks for reaching out.\n\nBest,\nRecruiter",
    });

    assert.equal(capture.recorded, true);
    assert.equal(capture.reason, "ok");
    assert.equal(typeof capture.edit_ratio, "number");

    const policy = getAdaptiveStylePolicy(db, { account_id: seeded.accountId, surface: "reply" });
    assert.equal(policy.enabled, false);
    assert.equal(policy.reason, "insufficient_history");
  });
});

test("enables adaptive policy after sufficient stable learning history", async () => {
  await withTempDb(async (db) => {
    const seeded = seedAccountAndMessage(db);
    for (let i = 0; i < 10; i += 1) {
      const aiText = `Hi Alex,\n\nThanks for your note ${i}.\n\nBest,\nRecruiter`;
      const sentText = `Hi Alex,\n\nThanks for your note ${i}, happy to connect.\n\nBest,\nRecruiter`;
      const draftId = createDraftWithAiVersion(db, {
        accountId: seeded.accountId,
        messageId: seeded.messageId,
        aiText,
      });
      const capture = recordStyleLearningFromDraftSend(db, {
        account_id: seeded.accountId,
        surface: "reply",
        draft_id: draftId,
        source_message_rowid: seeded.messageId,
        sent_body_text: sentText,
      });
      assert.equal(capture.recorded, true);
    }

    const policy = getAdaptiveStylePolicy(db, { account_id: seeded.accountId, surface: "reply" });
    assert.equal(policy.enabled, true);
    assert.equal(policy.reason, "ready");
    assert.ok(policy.confidence >= 0.35);
    assert.ok(policy.events_total >= 8);
    assert.ok(policy.notes.length > 10);
  });
});

test("auto-disables adaptive policy when recent quality regresses", async () => {
  await withTempDb(async (db) => {
    const seeded = seedAccountAndMessage(db);

    for (let i = 0; i < 8; i += 1) {
      const aiText = `Hi Alex,\n\nThanks for your note ${i}.\n\nBest,\nRecruiter`;
      const sentText = `Hi Alex,\n\nThanks for your note ${i}.\n\nBest,\nRecruiter`;
      const draftId = createDraftWithAiVersion(db, {
        accountId: seeded.accountId,
        messageId: seeded.messageId,
        aiText,
      });
      recordStyleLearningFromDraftSend(db, {
        account_id: seeded.accountId,
        surface: "reply",
        draft_id: draftId,
        source_message_rowid: seeded.messageId,
        sent_body_text: sentText,
      });
    }

    for (let i = 0; i < 8; i += 1) {
      const aiText = `Hi Alex,\n\nThanks for your note ${i + 10}.\n\nBest,\nRecruiter`;
      const draftId = createDraftWithAiVersion(db, {
        accountId: seeded.accountId,
        messageId: seeded.messageId,
        aiText,
      });
      const capture = recordStyleLearningFromDraftSend(db, {
        account_id: seeded.accountId,
        surface: "reply",
        draft_id: draftId,
        source_message_rowid: seeded.messageId,
        sent_body_text: `Please close this out. Different response body variant ${i}.`,
      });
      assert.equal(capture.recorded, true);
    }

    const policy = getAdaptiveStylePolicy(db, { account_id: seeded.accountId, surface: "reply" });
    assert.equal(policy.enabled, false);
    assert.equal(policy.reason, "cooldown");
  });
});
