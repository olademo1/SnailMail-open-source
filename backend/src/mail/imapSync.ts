import fs from "node:fs";
import path from "node:path";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import type { Db } from "../db";
import type { AccountConfig } from "../config";
import { getMailboxLastUid, setMailboxLastUid } from "../db";
import { classifyMessage } from "./classify";
import type { MessageCategory } from "./classify";
import { getGoogleAccessToken, makeGoogleOAuthClientForAuth } from "./googleOAuth";
import { classifyHumanVsAutomated, getHumanFilterAiMaxPerSync } from "./humanClassifier";
import { enqueueAutoDraftForMessage } from "./aiAutoDraft";
import { classifyRecipientVisibility } from "./recipientTargeting";
import { classifyAndPersistRecruitingLaneWithAi } from "./recruitingLane";

const DEFAULT_SYNC_UID_LOOKBACK = 2000;
const DEFAULT_SENT_UID_LOOKBACK = 800;
const DEFAULT_FLAG_REFRESH_LOOKBACK_DAYS = 21;
const DEFAULT_FLAG_REFRESH_LIMIT = 2600;
const FLAG_FETCH_CHUNK_SIZE = 180;
const SENT_ARCHIVE_LOOKBACK_MS = 45 * 24 * 60 * 60 * 1000;
const SENT_ARCHIVE_FUTURE_GRACE_MS = 0;

function toPositiveInt(raw: unknown, fallback: number): number {
  const n = Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, n);
}

function normalizeEmail(raw: unknown): string {
  const text = String(raw ?? "").trim().toLowerCase();
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(text) ? text : "";
}

function normalizeThreadSubject(raw: unknown): string {
  return String(raw ?? "")
    .toLowerCase()
    .replace(/^(?:\s*(?:re|fw|fwd)\s*[:\-]\s*)+/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeMessageId(raw: unknown): string {
  return String(raw ?? "")
    .trim()
    .replace(/^<+|>+$/g, "")
    .toLowerCase();
}

function parseFlagsArray(raw: unknown): string[] {
  if (!raw) return [];
  if (raw instanceof Set) return Array.from(raw.values()).map((v) => String(v));
  if (Array.isArray(raw)) return raw.map((v) => String(v));
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!text) return [];
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.map((v) => String(v));
      return [];
    } catch {
      return [];
    }
  }
  return [];
}

function serializeFlags(raw: unknown): string {
  return JSON.stringify(parseFlagsArray(raw));
}

function splitIntoChunks<T>(arr: T[], size: number): T[][] {
  if (!arr.length) return [];
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

export async function syncAccountInbox(db: Db, account: AccountConfig & { oauthRedirectUri?: string }) {
  const inboxMailbox = "INBOX";
  const attachmentsRootDir = path.join(process.cwd(), "data", "message_attachments");
  const uidLookback = toPositiveInt(process.env.SYNC_UID_LOOKBACK, DEFAULT_SYNC_UID_LOOKBACK);
  const sentUidLookback = toPositiveInt(process.env.SYNC_SENT_UID_LOOKBACK, DEFAULT_SENT_UID_LOOKBACK);
  const syncSentEnabled = String(process.env.SYNC_SENT_ENABLED ?? "0").trim() !== "0";
  const providerParityEnabled = String(process.env.PROVIDER_PARITY_ENABLED ?? "0").trim() !== "0";
  fs.mkdirSync(attachmentsRootDir, { recursive: true });

  const auth =
    account.auth.type === "password"
      ? { user: account.auth.user, pass: account.auth.pass }
      : {
          user: account.auth.user,
          accessToken: await getGoogleAccessToken({
            accountId: account.id,
            oauth: makeGoogleOAuthClientForAuth({
              auth: account.auth,
              redirect_uri: account.oauthRedirectUri ?? "http://127.0.0.1:4242/auth/google/callback",
            }),
          }),
        };

  const client = new ImapFlow({
    host: account.imap.host,
    port: account.imap.port,
    secure: account.imap.secure,
    auth,
    logger: false,
  });

  await client.connect();
  try {
    await syncInboxMailbox({
      db,
      account,
      client,
      mailbox: inboxMailbox,
      attachmentsRootDir,
      uidLookback,
      providerParityEnabled,
    });

    if (syncSentEnabled) {
      const sentMailbox = await resolveSentMailboxPath(client, inboxMailbox);
      if (sentMailbox) {
        await syncSentRepliesMailbox({
          db,
          account,
          client,
          mailbox: sentMailbox,
          uidLookback: sentUidLookback,
        });
      }
    }
  } finally {
    await client.logout().catch(() => {});
  }
}

async function syncInboxMailbox(input: {
  db: Db;
  account: AccountConfig;
  client: ImapFlow;
  mailbox: string;
  attachmentsRootDir: string;
  uidLookback: number;
  providerParityEnabled: boolean;
}) {
  const { db, account, client, mailbox } = input;
  const lastUid = getMailboxLastUid(db, account.id, mailbox);
  let maxSeenUid = lastUid;
  const aiCap = getHumanFilterAiMaxPerSync();
  let aiCalls = 0;

  const upsertStmt = db.prepare(
    `INSERT INTO messages (
      account_id, mailbox, uid, message_id, subject, from_address, from_name, to_json, cc_json,
      date_ms, flags_json, headers_json, text_body, html_body, attachments_json, category, is_blocked, is_priority, created_at
    ) VALUES (
      @account_id, @mailbox, @uid, @message_id, @subject, @from_address, @from_name, @to_json, @cc_json,
      @date_ms, @flags_json, @headers_json, @text_body, @html_body, @attachments_json, @category, @is_blocked, @is_priority, @created_at
    )
    ON CONFLICT(account_id, mailbox, uid) DO UPDATE SET
      message_id=coalesce(messages.message_id, excluded.message_id),
      subject=coalesce(messages.subject, excluded.subject),
      from_address=coalesce(messages.from_address, excluded.from_address),
      from_name=coalesce(messages.from_name, excluded.from_name),
      ${
        input.providerParityEnabled
          ? "is_archived=0, archived_at=NULL, is_trashed=0, trashed_at=NULL,"
          : ""
      }
      to_json=CASE WHEN coalesce(messages.to_json,'')='' THEN excluded.to_json ELSE messages.to_json END,
      cc_json=CASE WHEN coalesce(messages.cc_json,'')='' THEN excluded.cc_json ELSE messages.cc_json END,
      date_ms=coalesce(messages.date_ms, excluded.date_ms),
      flags_json=excluded.flags_json,
      headers_json=CASE WHEN coalesce(messages.headers_json,'')='' THEN excluded.headers_json ELSE messages.headers_json END,
      text_body=CASE WHEN coalesce(messages.text_body,'')='' THEN excluded.text_body ELSE messages.text_body END,
      html_body=CASE WHEN coalesce(messages.html_body,'')='' THEN excluded.html_body ELSE messages.html_body END,
      attachments_json=CASE WHEN coalesce(messages.attachments_json,'')='' THEN excluded.attachments_json ELSE messages.attachments_json END`,
  );
  const rowByUidStmt = db.prepare(`SELECT id FROM messages WHERE account_id=? AND mailbox=? AND uid=?`);

  const lock = await client.getMailboxLock(mailbox);
  try {
    const fetchStartUid = lastUid > 0 ? Math.max(1, lastUid - input.uidLookback + 1) : 1;
    const range = `${fetchStartUid}:*`;

    for await (const msg of client.fetch(
      range,
      {
        uid: true,
        flags: true,
        envelope: true,
        internalDate: true,
        source: true,
      },
      { uid: true },
    )) {
      if (!msg.uid || !msg.source) continue;
      const isNewUid = msg.uid > lastUid;
      try {
        const parsed = await simpleParser(msg.source);
        const fromAddress = parsed.from?.value?.[0]?.address ?? msg.envelope?.from?.[0]?.address ?? null;
        const fromName = parsed.from?.value?.[0]?.name ?? null;
        const toValues = extractAddressList(parsed.to);
        const ccValues = extractAddressList(parsed.cc);

        const headers: Record<string, string | string[]> = {};
        for (const [k, v] of parsed.headers) {
          const key = String(k).toLowerCase();
          if (typeof v === "string") headers[key] = v;
          else if (Array.isArray(v)) headers[key] = v.map(String);
          else headers[key] = String(v);
        }

        const parsedAttachments = Array.isArray(parsed.attachments) ? parsed.attachments : [];
        const hasCalendar = parsedAttachments.some((a: { contentType?: string }) => a.contentType === "text/calendar");
        const attachmentsJson = persistParsedAttachments({
          attachmentsRootDir: input.attachmentsRootDir,
          accountId: account.id,
          mailbox,
          uid: msg.uid,
          attachments: parsedAttachments,
        });

        const baseClassification = classifyMessage({
          subject: parsed.subject,
          from: fromAddress,
          fromName,
          messageId: parsed.messageId ?? null,
          textBody: parsed.text ?? null,
          htmlBody: parsed.html ? String(parsed.html) : null,
          headers,
          hasCalendarAttachment: hasCalendar,
        });

        let category = baseClassification.category;
        if (isNewUid && baseClassification.needsAi && aiCalls < aiCap) {
          aiCalls += 1;
          const ai = await classifyHumanVsAutomated({
            fromAddress,
            fromName,
            subject: parsed.subject ?? null,
            headers,
          });
          if (ai?.accepted) category = ai.label;
        }

        const isBlocked = isSenderBlocked(db, fromAddress ?? "");
        const rule = getSenderRule(db, fromAddress ?? "");
        const overrideCategory = parseCategoryOverride(rule?.category_override ?? null);
        const finalCategory: MessageCategory = category === "warmup" ? "warmup" : overrideCategory ?? category;
        const priorityOverride = rule?.priority_override;
        const isPriority = priorityOverride === 1 ? 1 : 0;

        const parsedDateMs =
          parsed.date instanceof Date ? parsed.date.getTime() : typeof parsed.date === "string" ? Date.parse(parsed.date) : NaN;
        const internalDateMs = msg.internalDate instanceof Date ? msg.internalDate.getTime() : NaN;
        const dateMs = Number.isFinite(parsedDateMs) ? parsedDateMs : Number.isFinite(internalDateMs) ? internalDateMs : null;

        upsertStmt.run({
          account_id: account.id,
          mailbox,
          uid: msg.uid,
          message_id: parsed.messageId ?? null,
          subject: parsed.subject ?? null,
          from_address: fromAddress,
          from_name: fromName,
          to_json: JSON.stringify(toValues),
          cc_json: JSON.stringify(ccValues),
          date_ms: dateMs,
          flags_json: serializeFlags(msg.flags),
          headers_json: JSON.stringify(headers),
          text_body: parsed.text ?? null,
          html_body: parsed.html ? String(parsed.html) : null,
          attachments_json: attachmentsJson,
          category: finalCategory,
          is_blocked: isBlocked ? 1 : 0,
          is_priority: isPriority,
          created_at: Date.now(),
        });

        if (isNewUid) {
          const row = rowByUidStmt.get(account.id, mailbox, msg.uid) as { id: number } | undefined;
          if (row?.id) {
            const laneResult = await classifyAndPersistRecruitingLaneWithAi(db, row.id, { accountEmail: account.email });
            if (!isBlocked && finalCategory === "mail") {
              const recipientVisibility = classifyRecipientVisibility({
                accountEmail: account.email,
                to: toValues,
                cc: ccValues,
                headers,
              });
              if (recipientVisibility === "direct" && laneResult?.effective === "recruiting") {
                enqueueAutoDraftForMessage(db, row.id, account.id);
              }
            }
          }
        }
        maxSeenUid = Math.max(maxSeenUid, msg.uid);
      } catch (e) {
        const err = String((e as Error)?.message ?? e);
        console.warn(
          `[sync] account=${account.id} mailbox=${mailbox} uid=${String(msg.uid)} failed: ${err}${isNewUid ? " (will retry next cycle)" : ""}`,
        );
        if (isNewUid) break;
      }
    }
  } finally {
    lock.release();
  }

  if (maxSeenUid > 0) {
    setMailboxLastUid(db, account.id, mailbox, Math.max(lastUid, maxSeenUid));
  }
  await refreshRecentFlagsForMailbox(client, db, account.id, mailbox, input.providerParityEnabled);
}

async function resolveSentMailboxPath(client: ImapFlow, inboxMailbox: string): Promise<string | null> {
  const list = (await client.list().catch(() => [])) as Array<{ path?: string; specialUse?: string }>;
  if (!Array.isArray(list) || !list.length) return null;

  const sentByFlag = list.find((m) => String(m?.specialUse ?? "").toLowerCase() === "\\sent");
  if (sentByFlag?.path && String(sentByFlag.path).toUpperCase() !== String(inboxMailbox).toUpperCase()) {
    return String(sentByFlag.path);
  }

  const byName = list.find((m) => {
    const p = String(m?.path ?? "").trim().toLowerCase();
    return p === "sent" || p === "sent mail" || p === "sent items" || p.endsWith("/sent") || p.endsWith(".sent");
  });
  if (byName?.path && String(byName.path).toUpperCase() !== String(inboxMailbox).toUpperCase()) {
    return String(byName.path);
  }

  return null;
}

async function syncSentRepliesMailbox(input: {
  db: Db;
  account: AccountConfig;
  client: ImapFlow;
  mailbox: string;
  uidLookback: number;
}) {
  const { db, account, client, mailbox } = input;
  const lastUid = getMailboxLastUid(db, account.id, mailbox);
  const status = await client.status(mailbox, { uidNext: true }).catch(() => null);
  const uidNext = Number(status?.uidNext ?? 0);
  const fetchStartUid = lastUid > 0 ? lastUid + 1 : Math.max(1, uidNext - input.uidLookback + 1);
  let maxSeenUid = lastUid;

  const lock = await client.getMailboxLock(mailbox);
  try {
    const range = `${fetchStartUid}:*`;
    for await (const msg of client.fetch(
      range,
      {
        uid: true,
        envelope: true,
        internalDate: true,
        source: true,
      },
      { uid: true },
    )) {
      if (!msg.uid) continue;
      try {
        let subject = msg.envelope?.subject ? String(msg.envelope.subject) : "";
        let toValues: Array<{ address?: string; name?: string }> = (msg.envelope?.to ?? []).map((a) => ({
          address: a.address ?? undefined,
          name: a.name ?? undefined,
        }));
        let ccValues: Array<{ address?: string; name?: string }> = [];
        let messageRefIds: string[] = [];
        let sentDateMs = msg.internalDate instanceof Date ? msg.internalDate.getTime() : Date.now();

        if (msg.source) {
          const parsed = await simpleParser(msg.source);
          if (parsed.subject) subject = String(parsed.subject);
          const parsedTo = extractAddressList(parsed.to);
          const parsedCc = extractAddressList(parsed.cc);
          if (parsedTo.length) toValues = parsedTo;
          if (parsedCc.length) ccValues = parsedCc;
          const parsedDateMs = parsed.date instanceof Date ? parsed.date.getTime() : NaN;
          if (Number.isFinite(parsedDateMs)) sentDateMs = parsedDateMs;
          messageRefIds = extractReferencedMessageIds(parsed);
        }

        archiveInboxThreadForSentReply(db, {
          account_id: account.id,
          account_email: account.email,
          subject,
          to: toValues,
          cc: ccValues,
          reference_message_ids: messageRefIds,
          sent_date_ms: sentDateMs,
        });

        maxSeenUid = Math.max(maxSeenUid, msg.uid);
      } catch (e) {
        const err = String((e as Error)?.message ?? e);
        console.warn(`[sync] account=${account.id} mailbox=${mailbox} uid=${String(msg.uid)} sent-reply reconcile failed: ${err}`);
      }
    }
  } finally {
    lock.release();
  }

  if (maxSeenUid > 0) {
    setMailboxLastUid(db, account.id, mailbox, Math.max(lastUid, maxSeenUid));
  }
}

async function refreshRecentFlagsForMailbox(
  client: ImapFlow,
  db: Db,
  accountId: string,
  mailbox: string,
  providerParityEnabled: boolean,
) {
  const days = toPositiveInt(process.env.SYNC_FLAG_REFRESH_DAYS, DEFAULT_FLAG_REFRESH_LOOKBACK_DAYS);
  const maxRows = toPositiveInt(process.env.SYNC_FLAG_REFRESH_MAX_UIDS, DEFAULT_FLAG_REFRESH_LIMIT);
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const localRows = db
    .prepare(
      `SELECT id, uid, message_id
       FROM messages
       WHERE account_id=?
         AND mailbox=?
         AND uid > 0
         AND coalesce(is_trashed,0)=0
         AND coalesce(date_ms, created_at, 0) >= ?
       ORDER BY coalesce(date_ms, created_at, 0) DESC
       LIMIT ?`,
    )
    .all(accountId, mailbox, cutoff, maxRows) as Array<{ id: number; uid: number; message_id: string | null }>;
  if (!localRows.length) return;

  const uniqueUids = Array.from(new Set(localRows.map((r) => Number(r.uid)).filter((n) => Number.isFinite(n) && n > 0)));
  if (!uniqueUids.length) return;

  const updateStmt = db.prepare(
    `UPDATE messages
     SET flags_json=?
     ${
       providerParityEnabled
         ? ", is_archived=0, archived_at=NULL, is_trashed=0, trashed_at=NULL"
         : ""
     }
     WHERE account_id=? AND mailbox=? AND uid=?`,
  );
  const rowsByUid = new Map<number, { id: number; uid: number; message_id: string | null }>();
  for (const row of localRows) rowsByUid.set(Number(row.uid), row);
  const missingRows: Array<{ id: number; message_id: string | null }> = [];

  const lock = await client.getMailboxLock(mailbox);
  try {
    for (const chunk of splitIntoChunks(uniqueUids, FLAG_FETCH_CHUNK_SIZE)) {
      const querySet = chunk.map((uid) => String(uid)).join(",");
      const seen = new Set<number>();
      let chunkFailed = false;
      try {
        for await (const msg of client.fetch(querySet, { uid: true, flags: true }, { uid: true })) {
          if (!msg.uid) continue;
          seen.add(Number(msg.uid));
          updateStmt.run(serializeFlags(msg.flags), accountId, mailbox, msg.uid);
        }
      } catch (e) {
        chunkFailed = true;
        const err = String((e as Error)?.message ?? e);
        console.warn(`[sync] account=${accountId} mailbox=${mailbox} flag refresh chunk failed: ${err}`);
      }
      if (chunkFailed) continue;
      for (const uid of chunk) {
        if (seen.has(Number(uid))) continue;
        const row = rowsByUid.get(Number(uid));
        if (!row) continue;
        missingRows.push({ id: Number(row.id), message_id: row.message_id ? String(row.message_id) : null });
      }
    }
  } finally {
    lock.release();
  }

  if (missingRows.length > 0 && String(mailbox).toUpperCase() === "INBOX") {
    const trashIds = await buildRecentTrashMessageIdSet(client);
    reconcileMissingInboxRows(db, missingRows, trashIds);
  }
}

async function buildRecentTrashMessageIdSet(client: ImapFlow): Promise<Set<string>> {
  const list = (await client.list().catch(() => [])) as Array<{ path?: string; specialUse?: string }>;
  const byFlag = list.find((m) => String(m?.specialUse ?? "").toLowerCase() === "\\trash");
  const byName = list.find((m) => {
    const p = String(m?.path ?? "").trim().toLowerCase();
    return p === "trash" || p === "deleted items" || p.endsWith("/trash");
  });
  const trashPath = String(byFlag?.path ?? byName?.path ?? "").trim();
  if (!trashPath) return new Set();

  const lock = await client.getMailboxLock(trashPath);
  try {
    const status = await client.status(trashPath, { uidNext: true }).catch(() => null);
    const uidNext = Number(status?.uidNext ?? 0);
    const lookback = toPositiveInt(process.env.SYNC_TRASH_UID_LOOKBACK, 1800);
    const start = Math.max(1, uidNext - lookback);
    const range = `${start}:*`;
    const out = new Set<string>();
    for await (const msg of client.fetch(range, { uid: true, envelope: true }, { uid: true })) {
      const mid = normalizeMessageId(msg.envelope?.messageId);
      if (mid) out.add(mid);
    }
    return out;
  } catch {
    return new Set();
  } finally {
    lock.release();
  }
}

function reconcileMissingInboxRows(
  db: Db,
  rows: Array<{ id: number; message_id: string | null }>,
  trashMessageIds: Set<string>,
) {
  const now = Date.now();
  const markArchived = db.prepare(
    `UPDATE messages
     SET is_archived=1, archived_at=?, is_pinned=0, is_priority=0
     WHERE id=? AND coalesce(is_trashed,0)=0`,
  );
  const markTrashed = db.prepare(
    `UPDATE messages
     SET is_trashed=1, trashed_at=?, is_archived=0, archived_at=NULL, is_pinned=0, is_priority=0
     WHERE id=?`,
  );
  for (const row of rows) {
    const mid = normalizeMessageId(row.message_id);
    if (mid && trashMessageIds.has(mid)) {
      markTrashed.run(now, row.id);
      continue;
    }
    markArchived.run(now, row.id);
  }
}

function extractReferencedMessageIds(parsed: any): string[] {
  const values: string[] = [];
  const add = (raw: unknown) => {
    if (Array.isArray(raw)) {
      for (const item of raw) add(item);
      return;
    }
    const text = String(raw ?? "").trim();
    if (!text) return;
    for (const token of text.split(/[\s,]+/g)) {
      const normalized = normalizeMessageId(token);
      if (normalized) values.push(normalized);
    }
  };
  add(parsed?.inReplyTo);
  add(parsed?.references);
  return Array.from(new Set(values));
}

function archiveInboxThreadForSentReply(
  db: Db,
  input: {
    account_id: string;
    account_email: string;
    subject: string;
    to: Array<{ address?: string; name?: string }>;
    cc: Array<{ address?: string; name?: string }>;
    reference_message_ids: string[];
    sent_date_ms: number;
  },
) {
  const accountEmail = normalizeEmail(input.account_email);
  const subjectKey = normalizeThreadSubject(input.subject);
  const sentDateMs = Number.isFinite(Number(input.sent_date_ms)) ? Number(input.sent_date_ms) : Date.now();
  const windowStart = sentDateMs - SENT_ARCHIVE_LOOKBACK_MS;
  const windowEnd = sentDateMs + SENT_ARCHIVE_FUTURE_GRACE_MS;

  const recipients = [...input.to, ...input.cc]
    .map((x) => normalizeEmail(x?.address))
    .filter((x) => Boolean(x) && x !== accountEmail);
  const recipientSet = new Set(recipients);

  const candidateIds = new Set<number>();
  const referenced = new Set((input.reference_message_ids ?? []).map((v) => normalizeMessageId(v)).filter(Boolean));

  if (referenced.size > 0) {
    const rows = db
      .prepare(
        `SELECT id, message_id
         FROM messages
         WHERE account_id=?
           AND mailbox='INBOX'
           AND coalesce(is_trashed,0)=0
           AND message_id IS NOT NULL
           AND coalesce(date_ms, created_at, 0) BETWEEN ? AND ?`,
      )
      .all(input.account_id, windowStart, windowEnd) as Array<{ id: number; message_id: string | null }>;
    for (const row of rows) {
      if (referenced.has(normalizeMessageId(row.message_id))) candidateIds.add(Number(row.id));
    }
  }

  if (recipientSet.size > 0 && subjectKey) {
    for (const recipient of recipientSet) {
      const rows = db
        .prepare(
          `SELECT id, subject
           FROM messages
           WHERE account_id=?
             AND mailbox='INBOX'
             AND lower(coalesce(from_address,''))=?
             AND coalesce(is_trashed,0)=0
             AND coalesce(date_ms, created_at, 0) BETWEEN ? AND ?`,
        )
        .all(input.account_id, recipient, windowStart, windowEnd) as Array<{ id: number; subject: string | null }>;
      for (const row of rows) {
        if (normalizeThreadSubject(row.subject) === subjectKey) candidateIds.add(Number(row.id));
      }
    }
  }

  const ids = Array.from(candidateIds).filter((n) => Number.isFinite(n) && n > 0);
  if (!ids.length) return;

  const placeholders = ids.map(() => "?").join(", ");
  db.prepare(
    `UPDATE messages
     SET is_archived=1, archived_at=?, is_trashed=0, trashed_at=NULL, is_pinned=0, is_priority=0
     WHERE id IN (${placeholders})`,
  ).run(Date.now(), ...ids);
}

function sanitizeAttachmentFilename(name: string | null | undefined, fallback = "attachment.bin") {
  const cleaned = String(name ?? "")
    .replace(/[^\w.\- ]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

function safePathPart(value: string | null | undefined, fallback: string) {
  const text = String(value ?? "")
    .replace(/[^\w.\-]+/g, "_")
    .trim();
  return text || fallback;
}

function normalizeContentId(raw: string | null | undefined) {
  return String(raw ?? "")
    .trim()
    .replace(/^<+|>+$/g, "");
}

function persistParsedAttachments(input: {
  attachmentsRootDir: string;
  accountId: string;
  mailbox: string;
  uid: number;
  attachments: Array<{
    content?: Buffer;
    contentType?: string;
    contentDisposition?: string;
    filename?: string;
    size?: number;
    contentId?: string;
    cid?: string;
    related?: boolean;
  }>;
}): string | null {
  if (!Array.isArray(input.attachments) || input.attachments.length === 0) return null;
  const accountFolder = safePathPart(input.accountId, "account");
  const mailboxFolder = safePathPart(input.mailbox, "inbox");
  const uidFolder = String(Math.max(0, Number(input.uid || 0)));
  const targetDir = path.join(input.attachmentsRootDir, accountFolder, mailboxFolder, uidFolder);
  fs.mkdirSync(targetDir, { recursive: true });

  const out: Array<{
    filename: string;
    content_type: string;
    size: number;
    disposition: string;
    content_id: string | null;
    cid: string | null;
    related: boolean;
    inline: boolean;
    path: string;
  }> = [];

  for (let i = 0; i < input.attachments.length; i++) {
    const a = input.attachments[i];
    const content = a && Buffer.isBuffer(a.content) ? a.content : null;
    if (!content || content.length === 0) continue;

    const filename = sanitizeAttachmentFilename(a.filename, `attachment-${i + 1}.bin`);
    const storedName = `${String(i + 1).padStart(3, "0")}_${filename}`;
    const fullPath = path.join(targetDir, storedName);
    fs.writeFileSync(fullPath, content);

    const disposition = String(a.contentDisposition ?? "").trim().toLowerCase();
    const contentType = String(a.contentType ?? "application/octet-stream").trim().toLowerCase() || "application/octet-stream";
    const cid = normalizeContentId(a.cid);
    const contentId = normalizeContentId(a.contentId);
    const inline = disposition === "inline" || Boolean(cid) || Boolean(contentId) || Boolean(a.related);

    out.push({
      filename,
      content_type: contentType,
      size: Number.isFinite(Number(a.size)) && Number(a.size) > 0 ? Number(a.size) : content.length,
      disposition: disposition || "attachment",
      content_id: contentId || null,
      cid: cid || null,
      related: Boolean(a.related),
      inline,
      path: fullPath,
    });
  }

  return out.length ? JSON.stringify(out) : null;
}

function extractAddressList(input: unknown): Array<{ address?: string; name?: string }> {
  if (Array.isArray(input)) {
    const out: Array<{ address?: string; name?: string }> = [];
    for (const item of input) {
      const vals = (item as { value?: Array<{ address?: string; name?: string }> } | null | undefined)?.value;
      if (Array.isArray(vals)) out.push(...vals);
    }
    return out;
  }
  const vals = (input as { value?: Array<{ address?: string; name?: string }> } | null | undefined)?.value;
  return Array.isArray(vals) ? vals : [];
}

function isSenderBlocked(db: Db, fromAddress: string): boolean {
  const email = (fromAddress ?? "").trim().toLowerCase();
  if (!email) return false;
  const row = db.prepare(`SELECT 1 FROM blocked_senders WHERE email=?`).get(email) as { 1: 1 } | undefined;
  return !!row;
}

function getSenderRule(
  db: Db,
  fromAddress: string,
): { category_override: string | null; priority_override: number | null } | null {
  const email = (fromAddress ?? "").trim().toLowerCase();
  if (!email) return null;
  const row = db
    .prepare(`SELECT category_override, priority_override FROM sender_rules WHERE email=?`)
    .get(email) as { category_override: string | null; priority_override: number | null } | undefined;
  return row ?? null;
}

function parseCategoryOverride(value: string | null): MessageCategory | null {
  if (!value) return null;
  const normalized = String(value).trim();
  if (!normalized) return null;
  const allowed = new Set<MessageCategory>(["invitation", "notification", "newsletter", "mail", "warmup", "automated"]);
  return allowed.has(normalized as MessageCategory) ? (normalized as MessageCategory) : null;
}
