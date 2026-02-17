import { createHash } from "node:crypto";
import type { Db } from "../db";

export type LearningSurface = "reply" | "compose";

type LearningProfileRow = {
  account_id: string;
  surface: LearningSurface;
  version: number;
  events_total: number;
  confidence: number;
  ema_edit_ratio: number;
  ema_len_ratio: number;
  greeting_pref: string;
  closing_pref: string;
  quality_score: number;
  adaptive_enabled: number;
  cooldown_until: number | null;
  last_regression_at: number | null;
  updated_at: number;
};

type LearningEventRow = {
  greeting_class: string;
  closing_class: string;
  edit_ratio: number;
};

export type AdaptiveStylePolicy = {
  enabled: boolean;
  account_id: string;
  surface: LearningSurface;
  confidence: number;
  events_total: number;
  notes: string;
  reason: string;
  min_score_delta: number;
  preferred_greeting: string;
  preferred_closing: string;
};

export type LearningCaptureResult = {
  recorded: boolean;
  reason: string;
  edit_ratio?: number;
  confidence?: number;
  cooldown_until?: number | null;
};

const PROFILE_ALPHA = 0.22;
const MIN_EVENTS_FOR_ADAPTIVE = 8;
const MIN_CONFIDENCE_FOR_ADAPTIVE = 0.35;
const REGRESSION_WINDOW = 8;
const REGRESSION_MIN_EVENTS = 14;
const REGRESSION_DELTA = 0.16;
const REGRESSION_ABS_FLOOR = 0.58;
const COOLDOWN_MS = 72 * 60 * 60 * 1000;

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

function normalizeForCompare(input: string): string {
  return String(input ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim()
    .slice(0, 3500);
}

function stableTextHash(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 24);
}

function levenshteinRatio(a: string, b: string): number {
  const left = normalizeForCompare(a);
  const right = normalizeForCompare(b);
  if (!left && !right) return 0;
  if (!left || !right) return 1;
  if (left === right) return 0;

  const n = left.length;
  const m = right.length;
  const prev = new Array<number>(m + 1);
  const curr = new Array<number>(m + 1);
  for (let j = 0; j <= m; j += 1) prev[j] = j;
  for (let i = 1; i <= n; i += 1) {
    curr[0] = i;
    const ca = left.charCodeAt(i - 1);
    for (let j = 1; j <= m; j += 1) {
      const cb = right.charCodeAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= m; j += 1) prev[j] = curr[j];
  }
  return clamp01(prev[m] / Math.max(n, m));
}

function classifyGreeting(text: string): string {
  const line = String(text ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((x) => x.trim().toLowerCase())
    .find(Boolean);
  if (!line) return "none";
  if (/^hi\b/.test(line)) return "hi";
  if (/^hey\b/.test(line)) return "hey";
  if (/^hello\b/.test(line)) return "hello";
  if (/^good (morning|afternoon|evening)\b/.test(line)) return "daypart";
  return "none";
}

function classifyClosing(text: string): string {
  const lines = String(text ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0 && i >= lines.length - 6; i -= 1) {
    const line = lines[i];
    if (/^recruiter$/.test(line)) continue;
    if (/^best[,!]?$/.test(line)) return "best";
    if (/^thanks?[,!]?$/.test(line)) return "thanks";
    if (/^regards[,!]?$/.test(line)) return "regards";
    if (/^cheers[,!]?$/.test(line)) return "cheers";
  }
  return "none";
}

function average(values: number[]): number {
  if (!values.length) return 0;
  return values.reduce((acc, n) => acc + n, 0) / values.length;
}

function pickMostCommon(rows: LearningEventRow[], key: "greeting_class" | "closing_class", fallback: string): string {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const value = String(row[key] ?? "").trim().toLowerCase();
    if (!value) continue;
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  let best = fallback;
  let bestCount = -1;
  for (const [value, count] of counts.entries()) {
    if (count > bestCount) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

function profileRow(db: Db, accountId: string, surface: LearningSurface): LearningProfileRow | null {
  const row = db
    .prepare(
      `SELECT account_id, surface, version, events_total, confidence, ema_edit_ratio, ema_len_ratio,
              greeting_pref, closing_pref, quality_score, adaptive_enabled, cooldown_until, last_regression_at, updated_at
       FROM style_learning_profiles
       WHERE account_id=? AND surface=?`,
    )
    .get(accountId, surface) as LearningProfileRow | undefined;
  return row ?? null;
}

function recentEvents(db: Db, accountId: string, surface: LearningSurface, limit: number): LearningEventRow[] {
  return db
    .prepare(
      `SELECT greeting_class, closing_class, edit_ratio
       FROM style_learning_events
       WHERE account_id=? AND surface=?
       ORDER BY created_at DESC
       LIMIT ?`,
    )
    .all(accountId, surface, limit) as LearningEventRow[];
}

export function getAdaptiveStylePolicy(db: Db, input: { account_id: string; surface: LearningSurface }): AdaptiveStylePolicy {
  const row = profileRow(db, input.account_id, input.surface);
  if (!row) {
    return {
      enabled: false,
      account_id: input.account_id,
      surface: input.surface,
      confidence: 0,
      events_total: 0,
      notes: "",
      reason: "no_history",
      min_score_delta: 0.14,
      preferred_greeting: "hi",
      preferred_closing: "thanks",
    };
  }

  const now = Date.now();
  if (Number(row.adaptive_enabled || 0) !== 1) {
    if (row.cooldown_until && row.cooldown_until > now) {
      return {
        enabled: false,
        account_id: row.account_id,
        surface: row.surface,
        confidence: clamp01(Number(row.confidence ?? 0)),
        events_total: Number(row.events_total ?? 0),
        notes: "",
        reason: "cooldown",
        min_score_delta: 0.16,
        preferred_greeting: String(row.greeting_pref ?? "hi"),
        preferred_closing: String(row.closing_pref ?? "thanks"),
      };
    }
  }

  const eventsTotal = Number(row.events_total ?? 0);
  const confidence = clamp01(Number(row.confidence ?? 0));
  if (eventsTotal < MIN_EVENTS_FOR_ADAPTIVE || confidence < MIN_CONFIDENCE_FOR_ADAPTIVE) {
    return {
      enabled: false,
      account_id: row.account_id,
      surface: row.surface,
      confidence,
      events_total: eventsTotal,
      notes: "",
      reason: "insufficient_history",
      min_score_delta: 0.14,
      preferred_greeting: String(row.greeting_pref ?? "hi"),
      preferred_closing: String(row.closing_pref ?? "thanks"),
    };
  }

  const greeting = String(row.greeting_pref ?? "hi").trim().toLowerCase() || "hi";
  const closing = String(row.closing_pref ?? "thanks").trim().toLowerCase() || "thanks";
  const notes: string[] = [];
  if (greeting !== "none") {
    const mapped = greeting === "daypart" ? "Good morning/afternoon" : greeting.charAt(0).toUpperCase() + greeting.slice(1);
    notes.push(`Prefer opening with "${mapped}" when natural.`);
  }
  if (closing !== "none") {
    const mapped = closing.charAt(0).toUpperCase() + closing.slice(1);
    notes.push(`Prefer a "${mapped}," sign-off when natural.`);
  }
  const emaLen = Number(row.ema_len_ratio ?? 1);
  if (emaLen < 0.95) notes.push("Keep replies a bit tighter than baseline.");
  else if (emaLen > 1.08) notes.push("Allow slightly more context when useful.");
  notes.push("Do not change facts. Prioritize clarity over flair.");

  const minScoreDelta = confidence >= 0.75 ? 0.08 : confidence >= 0.55 ? 0.1 : 0.12;
  return {
    enabled: true,
    account_id: row.account_id,
    surface: row.surface,
    confidence,
    events_total: eventsTotal,
    notes: notes.join(" "),
    reason: "ready",
    min_score_delta: minScoreDelta,
    preferred_greeting: greeting,
    preferred_closing: closing,
  };
}

export function scoreDraftStyleFit(text: string, policy: Pick<AdaptiveStylePolicy, "preferred_greeting" | "preferred_closing">): number {
  const greeting = classifyGreeting(text);
  const closing = classifyClosing(text);
  let score = 0.5;
  if (policy.preferred_greeting && policy.preferred_greeting !== "none") {
    score += greeting === policy.preferred_greeting ? 0.22 : -0.06;
  }
  if (policy.preferred_closing && policy.preferred_closing !== "none") {
    score += closing === policy.preferred_closing ? 0.14 : -0.04;
  }
  const lines = String(text ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((x) => x.trim().length > 0).length;
  if (lines >= 3 && lines <= 8) score += 0.06;
  if (/\[[^\]]+\]\(https?:\/\/[^\s)]+\)/i.test(text)) score -= 0.3;
  return score;
}

export function recordStyleLearningFromDraftSend(
  db: Db,
  input: {
    account_id: string;
    surface: LearningSurface;
    draft_id: number;
    source_message_rowid: number | null;
    sent_body_text: string;
  },
): LearningCaptureResult {
  const draftId = Number(input.draft_id);
  if (!Number.isFinite(draftId) || draftId <= 0) return { recorded: false, reason: "invalid_draft_id" };

  const already = db.prepare(`SELECT id FROM style_learning_events WHERE draft_id=? LIMIT 1`).get(draftId) as { id: number } | undefined;
  if (already?.id) return { recorded: false, reason: "already_recorded" };

  const version = db
    .prepare(
      `SELECT id, body_text
       FROM draft_versions
       WHERE draft_id=?
       ORDER BY created_at DESC
       LIMIT 1`,
    )
    .get(draftId) as { id: number; body_text: string } | undefined;
  if (!version?.id) return { recorded: false, reason: "no_ai_version" };

  const aiText = normalizeForCompare(String(version.body_text ?? ""));
  const sentText = normalizeForCompare(String(input.sent_body_text ?? ""));
  if (!aiText || !sentText) return { recorded: false, reason: "empty_text" };

  const aiLength = aiText.length;
  const sentLength = sentText.length;
  const editRatio = levenshteinRatio(aiText, sentText);
  const lenRatio = aiLength > 0 ? sentLength / aiLength : 1;
  const greetingClass = classifyGreeting(sentText);
  const closingClass = classifyClosing(sentText);
  const now = Date.now();

  db.prepare(
    `INSERT INTO style_learning_events (
       account_id, surface, draft_id, source_message_rowid, ai_version_id,
       ai_text_hash, sent_text_hash, ai_length, sent_length, edit_ratio, len_ratio,
       greeting_class, closing_class, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.account_id,
    input.surface,
    draftId,
    input.source_message_rowid,
    version.id,
    stableTextHash(aiText),
    stableTextHash(sentText),
    aiLength,
    sentLength,
    editRatio,
    lenRatio,
    greetingClass,
    closingClass,
    now,
  );

  const previous = profileRow(db, input.account_id, input.surface);
  const eventsTotal = Number(previous?.events_total ?? 0) + 1;
  const prevEdit = Number(previous?.ema_edit_ratio ?? editRatio);
  const prevLen = Number(previous?.ema_len_ratio ?? lenRatio);
  const emaEdit = prevEdit * (1 - PROFILE_ALPHA) + editRatio * PROFILE_ALPHA;
  const emaLen = prevLen * (1 - PROFILE_ALPHA) + lenRatio * PROFILE_ALPHA;
  const confidence = clamp01(eventsTotal / 22);
  const qualityScore = clamp01(1 - emaEdit);

  const rows = recentEvents(db, input.account_id, input.surface, 40);
  const greetingPref = pickMostCommon(rows, "greeting_class", previous?.greeting_pref ?? "hi");
  const closingPref = pickMostCommon(rows, "closing_class", previous?.closing_pref ?? "thanks");

  const recentEditRatios = rows.slice(0, REGRESSION_WINDOW).map((r) => Number(r.edit_ratio ?? 0));
  const priorEditRatios = rows.slice(REGRESSION_WINDOW, REGRESSION_WINDOW * 2).map((r) => Number(r.edit_ratio ?? 0));
  let adaptiveEnabled = previous ? Number(previous.adaptive_enabled || 0) : 1;
  let cooldownUntil = previous?.cooldown_until ?? null;
  let lastRegressionAt = previous?.last_regression_at ?? null;
  let versionNo = Number(previous?.version ?? 1);

  if (
    eventsTotal >= REGRESSION_MIN_EVENTS &&
    recentEditRatios.length >= 6 &&
    priorEditRatios.length >= 6 &&
    average(recentEditRatios) > average(priorEditRatios) + REGRESSION_DELTA &&
    average(recentEditRatios) > REGRESSION_ABS_FLOOR
  ) {
    adaptiveEnabled = 0;
    cooldownUntil = now + COOLDOWN_MS;
    lastRegressionAt = now;
    versionNo += 1;
  } else if (cooldownUntil && now >= cooldownUntil) {
    adaptiveEnabled = 1;
    cooldownUntil = null;
  } else if (!cooldownUntil) {
    adaptiveEnabled = 1;
  }

  db.prepare(
    `INSERT INTO style_learning_profiles (
       account_id, surface, version, events_total, confidence, ema_edit_ratio, ema_len_ratio,
       greeting_pref, closing_pref, quality_score, adaptive_enabled, cooldown_until, last_regression_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_id, surface) DO UPDATE SET
       version=excluded.version,
       events_total=excluded.events_total,
       confidence=excluded.confidence,
       ema_edit_ratio=excluded.ema_edit_ratio,
       ema_len_ratio=excluded.ema_len_ratio,
       greeting_pref=excluded.greeting_pref,
       closing_pref=excluded.closing_pref,
       quality_score=excluded.quality_score,
       adaptive_enabled=excluded.adaptive_enabled,
       cooldown_until=excluded.cooldown_until,
       last_regression_at=excluded.last_regression_at,
       updated_at=excluded.updated_at`,
  ).run(
    input.account_id,
    input.surface,
    versionNo,
    eventsTotal,
    confidence,
    emaEdit,
    emaLen,
    greetingPref,
    closingPref,
    qualityScore,
    adaptiveEnabled,
    cooldownUntil,
    lastRegressionAt,
    now,
  );

  return {
    recorded: true,
    reason: "ok",
    edit_ratio: editRatio,
    confidence,
    cooldown_until: cooldownUntil,
  };
}
