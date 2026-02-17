import fs from "node:fs";
import path from "node:path";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { loadAccountsConfig, type AccountConfig } from "../config";
import { openDb, type Db } from "../db";
import { classifyMessage, type MessageCategory } from "../mail/classify";
import { getGoogleAccessToken, makeGoogleOAuthClientForAuth } from "../mail/googleOAuth";

const DAY_MS = 24 * 60 * 60 * 1000;
const HISTORY_DAYS = Math.max(1, Number.parseInt(String(process.env.HISTORY_BACKFILL_DAYS ?? "30"), 10) || 30);
const RECENT_ATTACHMENT_DAYS = Math.max(
  1,
  Number.parseInt(String(process.env.ATTACHMENT_BACKFILL_DAYS ?? String(HISTORY_DAYS)), 10) || HISTORY_DAYS,
);
const FETCH_CHUNK_SIZE = Math.max(20, Number.parseInt(String(process.env.BACKFILL_FETCH_CHUNK ?? "120"), 10) || 120);

type Address = { address?: string; name?: string };

type ImportCounters = {
  imported: number;
  skippedExisting: number;
  skippedTrash: number;
  parseFailures: number;
};

type AttachmentBackfillCounters = {
  checked: number;
  updated: number;
  parseFailures: number;
};

async function makeImapAuth(account: AccountConfig): Promise<{ user: string; pass?: string; accessToken?: string }> {
  if (account.auth.type === "password") {
    return { user: account.auth.user, pass: account.auth.pass };
  }
  const accessToken = await getGoogleAccessToken({
    accountId: account.id,
    oauth: makeGoogleOAuthClientForAuth({
      auth: account.auth,
      redirect_uri: "http://127.0.0.1:4242/auth/google/callback",
    }),
  });
  return { user: account.auth.user, accessToken };
}

function mailboxLooksLikeTrash(name: string): boolean {
  const s = String(name || "").toLowerCase();
  return s.includes("trash") || s.includes("deleted");
}

function mailboxLooksLikeAllMail(name: string): boolean {
  const s = String(name || "").toLowerCase();
  return s.includes("all mail") || (s.includes("[gmail]") && s.includes("all"));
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
  const root = path.join(process.cwd(), "data", "message_attachments");
  fs.mkdirSync(root, { recursive: true });
  const accountFolder = safePathPart(input.accountId, "account");
  const mailboxFolder = safePathPart(input.mailbox, "inbox");
  const uidFolder = String(Math.max(0, Number(input.uid || 0)));
  const targetDir = path.join(root, accountFolder, mailboxFolder, uidFolder);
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

function extractAddressList(input: unknown): Address[] {
  if (Array.isArray(input)) {
    const out: Address[] = [];
    for (const item of input) {
      const vals = (item as { value?: Address[] } | null | undefined)?.value;
      if (Array.isArray(vals)) out.push(...vals);
    }
    return out;
  }
  const vals = (input as { value?: Address[] } | null | undefined)?.value;
  return Array.isArray(vals) ? vals : [];
}

function parseCategoryOverride(value: string | null): MessageCategory | null {
  if (!value) return null;
  const normalized = String(value).trim();
  if (!normalized) return null;
  const allowed = new Set<MessageCategory>(["invitation", "notification", "newsletter", "mail", "warmup", "automated"]);
  return allowed.has(normalized as MessageCategory) ? (normalized as MessageCategory) : null;
}

function getSenderRule(
  db: Db,
  fromAddress: string,
): { category_override: string | null; priority_override: number | null } | null {
  const email = String(fromAddress ?? "").trim().toLowerCase();
  if (!email) return null;
  const row = db
    .prepare(`SELECT category_override, priority_override FROM sender_rules WHERE email=?`)
    .get(email) as { category_override: string | null; priority_override: number | null } | undefined;
  return row ?? null;
}

function isSenderBlocked(db: Db, fromAddress: string): boolean {
  const email = String(fromAddress ?? "").trim().toLowerCase();
  if (!email) return false;
  const row = db.prepare(`SELECT 1 FROM blocked_senders WHERE email=?`).get(email) as { 1: 1 } | undefined;
  return Boolean(row);
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function hasExistingByFallback(db: Db, accountId: string, fromAddress: string | null, subject: string | null, dateMs: number | null): boolean {
  if (!fromAddress && !subject && !dateMs) return false;
  const row = db
    .prepare(
      `SELECT 1
       FROM messages
       WHERE account_id=?
         AND lower(coalesce(from_address,''))=lower(?)
         AND coalesce(subject,'')=coalesce(?, '')
         AND abs(coalesce(date_ms,0) - coalesce(?,0)) <= 120000
       LIMIT 1`,
    )
    .get(accountId, fromAddress ?? "", subject ?? null, dateMs ?? null) as { 1: 1 } | undefined;
  return Boolean(row);
}

async function importHistoricalWindowForAccount(db: Db, account: AccountConfig): Promise<ImportCounters> {
  const counters: ImportCounters = { imported: 0, skippedExisting: 0, skippedTrash: 0, parseFailures: 0 };
  const auth = await makeImapAuth(account);
  const client = new ImapFlow({
    host: account.imap.host,
    port: account.imap.port,
    secure: account.imap.secure,
    auth,
    logger: false,
  });

  await client.connect();
  try {
    const startRow = db
      .prepare(`SELECT min(created_at) AS min_created_at FROM messages WHERE account_id=?`)
      .get(account.id) as { min_created_at: number | null } | undefined;
    const firstCreatedAt = Number(startRow?.min_created_at ?? Date.now());
    const windowEnd = Math.max(0, firstCreatedAt - 1);
    const windowStart = Math.max(0, windowEnd - HISTORY_DAYS * DAY_MS + 1);
    if (!Number.isFinite(windowStart) || !Number.isFinite(windowEnd) || windowEnd <= windowStart) return counters;

    const boxes = await client.list();
    const names = boxes.map((b: any) => String(b.path || b.name || ""));
    const allMail = names.find((n) => mailboxLooksLikeAllMail(n)) || null;
    const inbox = names.find((n) => String(n).toUpperCase() === "INBOX") || "INBOX";
    const mailboxes = Array.from(new Set<string>(allMail ? [allMail] : [inbox]));

    for (const mailbox of mailboxes) {
      if (mailboxLooksLikeTrash(mailbox)) continue;
      const lock = await client.getMailboxLock(mailbox);
      try {
        const uids = (await client.search(
          {
            since: new Date(windowStart),
            before: new Date(windowEnd + 1),
          } as any,
          { uid: true },
        )) as number[];
        if (!Array.isArray(uids) || !uids.length) continue;

        for (const uidBatch of chunk(uids, FETCH_CHUNK_SIZE)) {
          for await (const msg of client.fetch(
            uidBatch,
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
            if (Array.isArray(msg.flags) && msg.flags.some((f: any) => String(f).toLowerCase() === "\\deleted")) {
              counters.skippedTrash += 1;
              continue;
            }
            try {
              const parsed = await simpleParser(msg.source);
              const parsedDateMs =
                parsed.date instanceof Date ? parsed.date.getTime() : typeof parsed.date === "string" ? Date.parse(parsed.date) : NaN;
              const internalDateMs = msg.internalDate instanceof Date ? msg.internalDate.getTime() : NaN;
              const dateMs = Number.isFinite(parsedDateMs) ? parsedDateMs : Number.isFinite(internalDateMs) ? internalDateMs : null;
              if (!dateMs || dateMs < windowStart || dateMs > windowEnd) continue;

              const messageId = parsed.messageId ?? null;
              if (messageId) {
                const existingById = db
                  .prepare(`SELECT 1 FROM messages WHERE account_id=? AND message_id=? LIMIT 1`)
                  .get(account.id, messageId) as { 1: 1 } | undefined;
                if (existingById) {
                  counters.skippedExisting += 1;
                  continue;
                }
              }

              const fromAddress = parsed.from?.value?.[0]?.address ?? msg.envelope?.from?.[0]?.address ?? null;
              const fromName = parsed.from?.value?.[0]?.name ?? null;
              const subject = parsed.subject ?? null;
              if (!messageId && hasExistingByFallback(db, account.id, fromAddress, subject, dateMs)) {
                counters.skippedExisting += 1;
                continue;
              }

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
                accountId: account.id,
                mailbox,
                uid: msg.uid,
                attachments: parsedAttachments,
              });

              const baseClassification = classifyMessage({
                subject,
                from: fromAddress,
                fromName,
                messageId,
                textBody: parsed.text ?? null,
                htmlBody: parsed.html ? String(parsed.html) : null,
                headers,
                hasCalendarAttachment: hasCalendar,
              });
              const rule = getSenderRule(db, fromAddress ?? "");
              const overrideCategory = parseCategoryOverride(rule?.category_override ?? null);
              const finalCategory: MessageCategory =
                baseClassification.category === "warmup" ? "warmup" : overrideCategory ?? baseClassification.category;
              const isPriority = rule?.priority_override === 1 ? 1 : 0;
              const isBlocked = isSenderBlocked(db, fromAddress ?? "");

              db.prepare(
                `INSERT INTO messages (
                  account_id, mailbox, uid, message_id, subject, from_address, from_name, to_json, cc_json,
                  date_ms, flags_json, headers_json, text_body, html_body, attachments_json, category,
                  is_blocked, is_priority, is_archived, archived_at, is_trashed, trashed_at, created_at
                ) VALUES (
                  @account_id, @mailbox, @uid, @message_id, @subject, @from_address, @from_name, @to_json, @cc_json,
                  @date_ms, @flags_json, @headers_json, @text_body, @html_body, @attachments_json, @category,
                  @is_blocked, @is_priority, 1, @archived_at, 0, NULL, @created_at
                )
                ON CONFLICT(account_id, mailbox, uid) DO NOTHING`,
              ).run({
                account_id: account.id,
                mailbox,
                uid: msg.uid,
                message_id: messageId,
                subject,
                from_address: fromAddress,
                from_name: fromName,
                to_json: JSON.stringify(toValues),
                cc_json: JSON.stringify(ccValues),
                date_ms: dateMs,
                flags_json: JSON.stringify(msg.flags ?? []),
                headers_json: JSON.stringify(headers),
                text_body: parsed.text ?? null,
                html_body: parsed.html ? String(parsed.html) : null,
                attachments_json: attachmentsJson,
                category: finalCategory,
                is_blocked: isBlocked ? 1 : 0,
                is_priority: isPriority,
                archived_at: Date.now(),
                created_at: Date.now(),
              });
              counters.imported += 1;
            } catch {
              counters.parseFailures += 1;
            }
          }
        }
      } finally {
        lock.release();
      }
    }
  } finally {
    await client.logout().catch(() => {});
  }
  return counters;
}

async function backfillRecentAttachmentsForAccount(db: Db, account: AccountConfig): Promise<AttachmentBackfillCounters> {
  const counters: AttachmentBackfillCounters = { checked: 0, updated: 0, parseFailures: 0 };
  const recentSince = Date.now() - RECENT_ATTACHMENT_DAYS * DAY_MS;
  const targets = db
    .prepare(
      `SELECT id, mailbox, uid
       FROM messages
       WHERE account_id=?
         AND coalesce(is_trashed,0)=0
         AND coalesce(is_archived,0)=0
         AND coalesce(date_ms,0) >= ?
         AND coalesce(attachments_json,'')=''
       ORDER BY date_ms DESC`,
    )
    .all(account.id, recentSince) as Array<{ id: number; mailbox: string; uid: number }>;
  if (!targets.length) return counters;

  const byMailbox = new Map<string, number[]>();
  for (const t of targets) {
    const mailbox = String(t.mailbox || "").trim();
    const uid = Number(t.uid || 0);
    if (!mailbox || uid <= 0) continue;
    if (!byMailbox.has(mailbox)) byMailbox.set(mailbox, []);
    byMailbox.get(mailbox)!.push(uid);
  }
  if (!byMailbox.size) return counters;

  const auth = await makeImapAuth(account);
  const client = new ImapFlow({
    host: account.imap.host,
    port: account.imap.port,
    secure: account.imap.secure,
    auth,
    logger: false,
  });
  await client.connect();
  try {
    for (const [mailbox, uidListRaw] of byMailbox.entries()) {
      const uidList = Array.from(new Set(uidListRaw)).filter((x) => x > 0);
      if (!uidList.length) continue;
      const lock = await client.getMailboxLock(mailbox);
      try {
        for (const uidBatch of chunk(uidList, FETCH_CHUNK_SIZE)) {
          for await (const msg of client.fetch(uidBatch, { uid: true, source: true }, { uid: true })) {
            counters.checked += 1;
            if (!msg.uid || !msg.source) continue;
            try {
              const parsed = await simpleParser(msg.source);
              const parsedAttachments = Array.isArray(parsed.attachments) ? parsed.attachments : [];
              const attachmentsJson = persistParsedAttachments({
                accountId: account.id,
                mailbox,
                uid: msg.uid,
                attachments: parsedAttachments,
              });
              if (!attachmentsJson && !parsed.html && !parsed.text) continue;
              const out = db
                .prepare(
                  `UPDATE messages
                   SET attachments_json=CASE WHEN coalesce(attachments_json,'')='' THEN @attachments_json ELSE attachments_json END,
                       text_body=CASE WHEN coalesce(text_body,'')='' THEN @text_body ELSE text_body END,
                       html_body=CASE WHEN coalesce(html_body,'')='' THEN @html_body ELSE html_body END
                   WHERE account_id=@account_id AND mailbox=@mailbox AND uid=@uid`,
                )
                .run({
                  attachments_json: attachmentsJson,
                  text_body: parsed.text ?? null,
                  html_body: parsed.html ? String(parsed.html) : null,
                  account_id: account.id,
                  mailbox,
                  uid: msg.uid,
                });
              if (Number(out.changes || 0) > 0) counters.updated += 1;
            } catch {
              counters.parseFailures += 1;
            }
          }
        }
      } finally {
        lock.release();
      }
    }
  } finally {
    await client.logout().catch(() => {});
  }
  return counters;
}

async function main() {
  const db = openDb();
  const accounts = loadAccountsConfig();
  const started = Date.now();
  const summary: Array<{
    account: string;
    imported: ImportCounters;
    attachments: AttachmentBackfillCounters;
  }> = [];

  for (const account of accounts) {
    const label = `${account.email} (${account.id})`;
    console.log(`[backfill] account start: ${label}`);
    const imported = await importHistoricalWindowForAccount(db, account);
    const attachments = await backfillRecentAttachmentsForAccount(db, account);
    summary.push({ account: label, imported, attachments });
    console.log(
      `[backfill] account done: ${label} imported=${imported.imported} skipped_existing=${imported.skippedExisting} skipped_trash=${imported.skippedTrash} parse_fail=${imported.parseFailures} attachments_updated=${attachments.updated}`,
    );
  }

  const totalImported = summary.reduce((sum, s) => sum + s.imported.imported, 0);
  const totalAttachmentUpdated = summary.reduce((sum, s) => sum + s.attachments.updated, 0);
  const elapsedMs = Date.now() - started;
  console.log(`[backfill] done accounts=${summary.length} imported=${totalImported} attachments_updated=${totalAttachmentUpdated} ms=${elapsedMs}`);
}

main().catch((e) => {
  console.error(String((e as Error)?.stack ?? e));
  process.exitCode = 1;
});

