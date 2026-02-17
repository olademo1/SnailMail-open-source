import { ImapFlow } from "imapflow";
import type { AccountConfig } from "../config";
import { getGoogleAccessToken, makeGoogleOAuthClientForAuth } from "./googleOAuth";

type Action = "mark_read" | "mark_unread" | "archive" | "unarchive" | "trash" | "restore" | "delete";

export type ProviderMessageRef = {
  account_id: string;
  mailbox: string;
  uid: number | null;
  message_id: string | null;
};

type SpecialPaths = {
  inbox: string;
  sent: string | null;
  trash: string | null;
  archive: string | null;
  all: string | null;
};

function normalizePath(value: unknown): string {
  return String(value ?? "").trim();
}

function pathEquals(a: string | null | undefined, b: string | null | undefined): boolean {
  return normalizePath(a).toLowerCase() === normalizePath(b).toLowerCase();
}

function normalizeMessageId(raw: unknown): string {
  return String(raw ?? "")
    .trim()
    .replace(/^<+|>+$/g, "")
    .toLowerCase();
}

function toUid(n: unknown): number | null {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? Math.trunc(v) : null;
}

async function withImapClient<T>(
  account: AccountConfig,
  redirectUri: string,
  fn: (client: ImapFlow) => Promise<T>,
): Promise<T> {
  const auth =
    account.auth.type === "password"
      ? { user: account.auth.user, pass: account.auth.pass }
      : {
          user: account.auth.user,
          accessToken: await getGoogleAccessToken({
            accountId: account.id,
            oauth: makeGoogleOAuthClientForAuth({
              auth: account.auth,
              redirect_uri: redirectUri,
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
    return await fn(client);
  } finally {
    await client.logout().catch(() => {});
  }
}

async function detectSpecialPaths(client: ImapFlow): Promise<SpecialPaths> {
  const list = (await client.list().catch(() => [])) as Array<{ path?: string; specialUse?: string }>;
  const byUse = new Map<string, string>();
  for (const entry of list) {
    const path = normalizePath(entry?.path);
    const use = String(entry?.specialUse ?? "").toLowerCase();
    if (!path || !use) continue;
    if (!byUse.has(use)) byUse.set(use, path);
  }

  const byName = (pred: (p: string) => boolean): string | null => {
    for (const entry of list) {
      const path = normalizePath(entry?.path);
      if (!path) continue;
      if (pred(path.toLowerCase())) return path;
    }
    return null;
  };

  const inbox = byUse.get("\\inbox") || "INBOX";
  const sent = byUse.get("\\sent") || byName((p) => p === "sent" || p === "sent items" || p.endsWith("/sent"));
  const trash = byUse.get("\\trash") || byName((p) => p === "trash" || p === "deleted items" || p.endsWith("/trash"));
  const archive = byUse.get("\\archive") || byName((p) => p === "archive" || p.endsWith("/archive"));
  const all = byUse.get("\\all") || byName((p) => p.includes("all mail") || p === "all");
  return {
    inbox: inbox || "INBOX",
    sent: sent || null,
    trash: trash || null,
    archive: archive || null,
    all: all || null,
  };
}

async function withMailboxLock<T>(client: ImapFlow, mailbox: string, fn: () => Promise<T>): Promise<T> {
  const lock = await client.getMailboxLock(mailbox);
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

async function fetchMailboxMessageIdIndex(client: ImapFlow, mailbox: string, lookbackUids = 2200): Promise<Map<string, number>> {
  return withMailboxLock(client, mailbox, async () => {
    const status = await client.status(mailbox, { uidNext: true }).catch(() => null);
    const uidNext = Number(status?.uidNext ?? 0);
    const start = Math.max(1, uidNext - lookbackUids);
    const range = `${start}:*`;
    const out = new Map<string, number>();
    for await (const msg of client.fetch(
      range,
      { uid: true, envelope: true },
      { uid: true },
    )) {
      const uid = toUid(msg.uid);
      if (!uid) continue;
      const mid = normalizeMessageId(msg.envelope?.messageId);
      if (!mid) continue;
      out.set(mid, uid);
    }
    return out;
  });
}

async function resolveUidForRef(
  client: ImapFlow,
  mailbox: string,
  ref: ProviderMessageRef,
  indexCache: Map<string, Map<string, number>>,
): Promise<number | null> {
  const direct = toUid(ref.uid);
  if (direct) return direct;
  const normalizedMessageId = normalizeMessageId(ref.message_id);
  if (!normalizedMessageId) return null;
  const key = normalizePath(mailbox).toLowerCase();
  if (!indexCache.has(key)) {
    indexCache.set(key, await fetchMailboxMessageIdIndex(client, mailbox));
  }
  const idx = indexCache.get(key);
  return idx?.get(normalizedMessageId) ?? null;
}

function dedupeRefs(refs: ProviderMessageRef[]): ProviderMessageRef[] {
  const out: ProviderMessageRef[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const mailbox = normalizePath(ref.mailbox);
    const uid = toUid(ref.uid);
    const messageId = normalizeMessageId(ref.message_id);
    const key = `${mailbox.toLowerCase()}|${uid ?? "no_uid"}|${messageId || "no_mid"}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      account_id: String(ref.account_id || ""),
      mailbox,
      uid,
      message_id: messageId || null,
    });
  }
  return out;
}

export async function applyProviderAction(input: {
  account: AccountConfig;
  refs: ProviderMessageRef[];
  action: Action;
  redirectUri: string;
}): Promise<{ attempted: number; changed: number }> {
  const refs = dedupeRefs(input.refs).filter((r) => Boolean(normalizePath(r.mailbox)));
  if (!refs.length) return { attempted: 0, changed: 0 };

  return withImapClient(input.account, input.redirectUri, async (client) => {
    const special = await detectSpecialPaths(client);
    const indexCache = new Map<string, Map<string, number>>();
    let changed = 0;

    for (const ref of refs) {
      const sourceMailbox = normalizePath(ref.mailbox) || special.inbox;
      try {
        if (input.action === "mark_read" || input.action === "mark_unread") {
          const uid = await resolveUidForRef(client, sourceMailbox, ref, indexCache);
          if (!uid) continue;
          await withMailboxLock(client, sourceMailbox, async () => {
            if (input.action === "mark_read") {
              await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
            } else {
              await client.messageFlagsRemove(String(uid), ["\\Seen"], { uid: true });
            }
          });
          changed += 1;
          continue;
        }

        if (input.action === "archive") {
          const dest = special.archive || special.all;
          if (!dest || pathEquals(sourceMailbox, dest)) continue;
          const uid = await resolveUidForRef(client, sourceMailbox, ref, indexCache);
          if (!uid) continue;
          await withMailboxLock(client, sourceMailbox, async () => {
            await client.messageMove(String(uid), dest, { uid: true });
          });
          changed += 1;
          continue;
        }

        if (input.action === "unarchive") {
          const inboxPath = special.inbox || "INBOX";
          const candidates = [special.archive, special.all, sourceMailbox]
            .map((x) => normalizePath(x))
            .filter(Boolean)
            .filter((x, i, arr) => arr.findIndex((v) => pathEquals(v, x)) === i)
            .filter((x) => !pathEquals(x, inboxPath));
          let moved = false;
          for (const candidate of candidates) {
            const uid = await resolveUidForRef(
              client,
              candidate,
              { ...ref, uid: null },
              indexCache,
            );
            if (!uid) continue;
            await withMailboxLock(client, candidate, async () => {
              await client.messageMove(String(uid), inboxPath, { uid: true });
            });
            moved = true;
            changed += 1;
            break;
          }
          if (moved) continue;
        }

        if (input.action === "trash") {
          const dest = special.trash;
          if (!dest || pathEquals(sourceMailbox, dest)) continue;
          const uid = await resolveUidForRef(client, sourceMailbox, ref, indexCache);
          if (!uid) continue;
          await withMailboxLock(client, sourceMailbox, async () => {
            await client.messageMove(String(uid), dest, { uid: true });
          });
          changed += 1;
          continue;
        }

        if (input.action === "restore") {
          const trashPath = special.trash;
          if (!trashPath) continue;
          const restoreMailbox = special.inbox || "INBOX";
          const uid = await resolveUidForRef(client, trashPath, ref, indexCache);
          if (!uid) continue;
          await withMailboxLock(client, trashPath, async () => {
            await client.messageMove(String(uid), restoreMailbox, { uid: true });
          });
          changed += 1;
          continue;
        }

        if (input.action === "delete") {
          const deleteMailbox = special.trash || sourceMailbox || special.inbox;
          const uid = await resolveUidForRef(client, deleteMailbox, ref, indexCache);
          if (!uid) continue;
          await withMailboxLock(client, deleteMailbox, async () => {
            await client.messageDelete(String(uid), { uid: true });
          });
          changed += 1;
        }
      } catch {
        // Best-effort sync parity only; local action remains source of truth.
      }
    }

    return { attempted: refs.length, changed };
  });
}
