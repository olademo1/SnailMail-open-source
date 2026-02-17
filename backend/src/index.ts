import pino from "pino";
import { loadAccountsConfig, loadEnv } from "./config";
import type { AccountConfig } from "./config";
import { openDb, upsertAccount } from "./db";
import { syncAccountInbox } from "./mail/imapSync";
import { enqueueAutoDraftBackfillOnce, processAutoDraftQueue } from "./mail/aiAutoDraft";
import { backfillRecruitingLaneOnce } from "./mail/recruitingLane";
import { makeServer } from "./server";
import open from "open";

const log = pino({ level: process.env.LOG_LEVEL ?? "info" });
const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_SYNC_ACCOUNT_TIMEOUT_MS = 120_000;

function parsePositiveMs(raw: unknown, fallbackMs: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallbackMs;
  return Math.max(1_000, Math.floor(n));
}

class TimeoutError extends Error {
  timeoutMs: number;
  constructor(timeoutMs: number) {
    super(`timeout_after_${timeoutMs}ms`);
    this.name = "TimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race<T>([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError(timeoutMs)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type AccountSyncState = {
  account_id: string;
  email: string;
  provider: string;
  status: "idle" | "running" | "ok" | "error" | "timeout" | "skipped_running";
  inflight: boolean;
  inflight_since_ms: number | null;
  last_start_ms: number | null;
  last_finish_ms: number | null;
  last_success_ms: number | null;
  last_error_ms: number | null;
  last_error: string | null;
  last_duration_ms: number | null;
  consecutive_failures: number;
  total_runs: number;
  total_success: number;
  total_failures: number;
};

function purgeExpiredTrash(db: ReturnType<typeof openDb>, now = Date.now()): number {
  const cutoff = now - TRASH_RETENTION_MS;
  const ids = db
    .prepare(
      `SELECT id
       FROM messages
       WHERE coalesce(is_trashed,0)=1
         AND coalesce(trashed_at, date_ms, created_at, 0) > 0
         AND coalesce(trashed_at, date_ms, created_at, 0) < ?
       LIMIT 1000`,
    )
    .all(cutoff) as Array<{ id: number }>;
  if (!ids.length) return 0;

  const runPurge = db.transaction((inputIds: number[]) => {
    const placeholders = inputIds.map(() => "?").join(", ");
    db.prepare(`DELETE FROM draft_versions WHERE source_message_rowid IN (${placeholders})`).run(...inputIds);
    db.prepare(`DELETE FROM drafts WHERE source_message_rowid IN (${placeholders})`).run(...inputIds);
    db.prepare(`DELETE FROM auto_draft_queue WHERE message_id IN (${placeholders})`).run(...inputIds);
    db.prepare(`DELETE FROM messages WHERE id IN (${placeholders})`).run(...inputIds);
  });

  runPurge(ids.map((r) => r.id));
  return ids.length;
}

async function main() {
  const env = loadEnv();
  const db = openDb();
  const syncAccountTimeoutMs = parsePositiveMs(process.env.SYNC_ACCOUNT_TIMEOUT_MS, DEFAULT_SYNC_ACCOUNT_TIMEOUT_MS);
  const bindHost = String(env.BIND_HOST ?? "127.0.0.1").trim() || "127.0.0.1";
  const loopbackBaseUrl = `http://127.0.0.1:${env.PORT}`;
  const publicBaseUrl = String(env.PUBLIC_BASE_URL ?? "").trim() || loopbackBaseUrl;

  let accounts: AccountConfig[] = [];
  const syncStateByAccount = new Map<string, AccountSyncState>();
  const inflightSyncByAccount = new Map<string, Promise<void>>();

  let syncBusy = false;
  let syncCycleCount = 0;
  let lastSyncTickStartedAt: number | null = null;
  let lastSyncTickFinishedAt: number | null = null;

  function ensureSyncState(account: AccountConfig): AccountSyncState {
    const existing = syncStateByAccount.get(account.id);
    if (existing) {
      existing.email = account.email;
      existing.provider = account.provider;
      return existing;
    }
    const created: AccountSyncState = {
      account_id: account.id,
      email: account.email,
      provider: account.provider,
      status: "idle",
      inflight: false,
      inflight_since_ms: null,
      last_start_ms: null,
      last_finish_ms: null,
      last_success_ms: null,
      last_error_ms: null,
      last_error: null,
      last_duration_ms: null,
      consecutive_failures: 0,
      total_runs: 0,
      total_success: 0,
      total_failures: 0,
    };
    syncStateByAccount.set(account.id, created);
    return created;
  }

  function dropMissingSyncStates() {
    const keep = new Set(accounts.map((a) => a.id));
    for (const id of Array.from(syncStateByAccount.keys())) {
      if (!keep.has(id)) syncStateByAccount.delete(id);
    }
  }

  function setAccounts(next: AccountConfig[]) {
    accounts = next;
    for (const a of accounts) {
      upsertAccount(db, { id: a.id, provider: a.provider, email: a.email });
      ensureSyncState(a);
    }
    dropMissingSyncStates();
  }

  function beginAccountSync(account: AccountConfig): Promise<void> {
    const existing = inflightSyncByAccount.get(account.id);
    if (existing) return existing;
    const state = ensureSyncState(account);
    const startedAt = Date.now();
    state.inflight = true;
    state.inflight_since_ms = startedAt;
    const work = syncAccountInbox(db, {
      ...account,
      oauthRedirectUri: `http://127.0.0.1:${env.PORT}/auth/google/callback`,
    });
    inflightSyncByAccount.set(account.id, work);
    // Avoid unhandled rejection from the promise returned by `.finally()`.
    // Account-level failures are handled by runSyncOnce().
    void work
      .catch(() => {})
      .finally(() => {
        if (inflightSyncByAccount.get(account.id) === work) inflightSyncByAccount.delete(account.id);
        state.inflight = false;
        state.inflight_since_ms = null;
      });
    return work;
  }

  async function runSyncOnce() {
    for (const a of accounts) {
      const state = ensureSyncState(a);
      const alreadyRunning = inflightSyncByAccount.get(a.id);
      if (alreadyRunning) {
        state.status = "skipped_running";
        log.warn({ account: a.id }, "sync skipped (already running)");
        continue;
      }
      const startedAt = Date.now();
      state.last_start_ms = startedAt;
      state.total_runs += 1;
      state.status = "running";
      log.info({ account: a.id, provider: a.provider }, "sync start");
      try {
        await withTimeout(beginAccountSync(a), syncAccountTimeoutMs);
        const doneAt = Date.now();
        state.status = "ok";
        state.last_finish_ms = doneAt;
        state.last_success_ms = doneAt;
        state.last_duration_ms = Math.max(0, doneAt - startedAt);
        state.last_error = null;
        state.last_error_ms = null;
        state.consecutive_failures = 0;
        state.total_success += 1;
        log.info({ account: a.id }, "sync done");
      } catch (e) {
        const doneAt = Date.now();
        const errMsg = String((e as Error)?.message ?? e);
        state.status = e instanceof TimeoutError ? "timeout" : "error";
        state.last_finish_ms = doneAt;
        state.last_duration_ms = Math.max(0, doneAt - startedAt);
        state.last_error_ms = doneAt;
        state.last_error = errMsg;
        state.consecutive_failures += 1;
        state.total_failures += 1;
        log.error(
          {
            account: a.id,
            timeout_ms: e instanceof TimeoutError ? e.timeoutMs : undefined,
            err: errMsg,
          },
          "sync failed",
        );
      }
    }
  }

  async function runSyncTick(source: "startup" | "interval" | "manual"): Promise<boolean> {
    if (syncBusy) return false;
    syncBusy = true;
    log.info({ source }, "sync tick start");
    syncCycleCount += 1;
    lastSyncTickStartedAt = Date.now();
    try {
      await runSyncOnce();
    } finally {
      lastSyncTickFinishedAt = Date.now();
      syncBusy = false;
      log.info({ source }, "sync tick done");
    }
    return true;
  }

  function getSyncDiagnosticsSnapshot() {
    const rows = accounts.map((account) => {
      const state = ensureSyncState(account);
      return {
        ...state,
        inflight: Boolean(state.inflight || inflightSyncByAccount.has(account.id)),
        inflight_since_ms:
          state.inflight_since_ms ??
          (inflightSyncByAccount.has(account.id) ? state.last_start_ms ?? Date.now() : null),
      };
    });
    return {
      sync_busy: syncBusy,
      sync_cycle_count: syncCycleCount,
      sync_interval_seconds: env.SYNC_INTERVAL_SECONDS,
      account_timeout_ms: syncAccountTimeoutMs,
      last_tick_started_at: lastSyncTickStartedAt,
      last_tick_finished_at: lastSyncTickFinishedAt,
      accounts: rows,
    };
  }

  function requestSyncNow(): boolean {
    if (syncBusy) return false;
    void runSyncTick("manual");
    return true;
  }

  let autoDraftWorkerBusy = false;
  async function runAutoDraftWorkerTick() {
    if (autoDraftWorkerBusy) return;
    autoDraftWorkerBusy = true;
    try {
      // Process a small batch per tick to keep drafts responsive.
      for (let i = 0; i < 3; i++) {
        const processed = await processAutoDraftQueue(db);
        if (!processed) break;
      }
    } catch (e) {
      log.error({ err: String((e as Error)?.message ?? e) }, "auto-draft worker failed");
    } finally {
      autoDraftWorkerBusy = false;
    }
  }

  const app = makeServer(db, {
    getAccounts: () => accounts,
    setAccounts,
    publicBaseUrl,
    getSyncDiagnostics: getSyncDiagnosticsSnapshot,
    requestSyncNow,
  });
  app.listen(env.PORT, bindHost, async () => {
    log.info({ port: env.PORT, host: bindHost }, "server listening");
    log.info(`Try: curl ${loopbackBaseUrl}/messages`);

    if (accounts.length === 0) {
      const url = `${loopbackBaseUrl}/setup`;
      log.info(`Open setup in your browser: ${url}`);
      void open(url).catch(() => {});
    }
  });

  // Load accounts from local Application Support config, if present.
  try {
    setAccounts(loadAccountsConfig());
  } catch (e) {
    log.warn({ err: String((e as Error)?.message ?? e) }, "accounts not configured yet");
  }

  // Start syncing in the background without blocking initial UI load.
  void runSyncTick("startup");
  const recruitingBackfilled = backfillRecruitingLaneOnce(db, 2000);
  if (recruitingBackfilled > 0) {
    log.info({ updated: recruitingBackfilled }, "recruiting-lane backfill completed");
  }
  const backfilled = enqueueAutoDraftBackfillOnce(db, 50);
  if (backfilled > 0) {
    log.info({ enqueued: backfilled }, "auto-draft backfill enqueued");
  }
  void runAutoDraftWorkerTick();
  setInterval(() => {
    void runAutoDraftWorkerTick();
  }, 2_000).unref();

  const purgedAtStart = purgeExpiredTrash(db);
  if (purgedAtStart > 0) {
    log.info({ purged: purgedAtStart }, "trash auto-purge completed");
  }
  setInterval(() => {
    const purged = purgeExpiredTrash(db);
    if (purged > 0) {
      log.info({ purged }, "trash auto-purge completed");
    }
  }, 60 * 60 * 1000).unref();

  setInterval(() => {
    void runSyncTick("interval");
  }, env.SYNC_INTERVAL_SECONDS * 1000).unref();
}

main().catch((err) => {
  // Keep errors readable for non-technical use.
  console.error(String(err?.stack ?? err));
  process.exitCode = 1;
});
