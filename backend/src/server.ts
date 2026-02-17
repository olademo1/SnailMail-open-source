import express from "express";
import multer from "multer";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ImapFlow } from "imapflow";
import type { Db } from "./db";
import {
  deleteGoogleRefreshToken,
  fetchGoogleAccountEmail,
  googleAuthUrl,
  getGoogleOAuthAppConfig,
  makeGoogleOAuthClientForAuth,
  makeGoogleOAuthClient,
  newStateNonce,
  storeGoogleRefreshToken,
  hasGoogleRefreshToken,
} from "./mail/googleOAuth";
import type { AccountConfig } from "./config";
import { saveAccountsConfig } from "./config";
import { sendMailFromDraft } from "./mail/send";
import { WARMUP_TOKEN, classifyMessage } from "./mail/classify";
import type { MessageCategory } from "./mail/classify";
import { classifyHumanVsAutomated, getHumanFilterAiMaxPerSync } from "./mail/humanClassifier";
import { isRoleMatchReliable, matchBestRoleTemplate, type RoleTemplate } from "./mail/roleMatcher";
import { buildDirectRoleAnswerDraft } from "./mail/roleFacts";
import { ensureRecruiterSignature } from "./mail/draftSignature";
import { prefillRoleFromJobLink } from "./mail/jobPrefill";
import {
  enqueueAiDraftJob,
  getAiDraftJobStatus,
  listDraftVersionsForMessage,
  runAiDraftV2Once,
  selectDraftVersion,
  shouldUseAiDraftV2,
} from "./mail/aiDraftOrchestrator";
import { recordStyleLearningFromDraftSend } from "./mail/styleLearning";
import {
  classifyAndPersistRecruitingLane,
  classifyAndPersistRecruitingLaneWithAi,
  effectiveLane,
  refreshStaleRecruitingLaneLabels,
} from "./mail/recruitingLane";
import { applyProviderAction } from "./mail/imapMutations";
import { readSettings, writeSettings } from "./settings";

export function makeServer(
  db: Db,
  opts: {
    getAccounts: () => AccountConfig[];
    setAccounts: (accounts: AccountConfig[]) => void;
    publicBaseUrl: string;
    getSyncDiagnostics?: () => unknown;
    requestSyncNow?: () => boolean;
  },
) {
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { files: 8, fileSize: 20 * 1024 * 1024 },
  });
  const rolePdfDir = path.join(process.cwd(), "data", "job_pdfs");
  const messageAttachmentsDir = path.join(process.cwd(), "data", "message_attachments");
  fs.mkdirSync(rolePdfDir, { recursive: true });
  fs.mkdirSync(messageAttachmentsDir, { recursive: true });
  const useSimpleSetup = String(process.env.USE_SIMPLE_SETUP ?? "1").trim() !== "0";
  const providerParityEnabled = String(process.env.PROVIDER_PARITY_ENABLED ?? "0").trim() !== "0";
  const uiPollIntervalMsRaw = Number.parseInt(String(process.env.UI_POLL_INTERVAL_MS ?? "45000"), 10);
  const uiPollIntervalMs =
    Number.isFinite(uiPollIntervalMsRaw) && uiPollIntervalMsRaw >= 15000 ? uiPollIntervalMsRaw : 45000;
  const appAccessPassword = String(process.env.APP_ACCESS_PASSWORD ?? "").trim();
  const appAuthEnabled = appAccessPassword.length > 0;
  const authCookieName = "snailmail_auth";
  const appAccessSessionHoursRaw = Number.parseInt(String(process.env.APP_ACCESS_SESSION_HOURS ?? "168"), 10);
  const appAccessSessionHours =
    Number.isFinite(appAccessSessionHoursRaw) && appAccessSessionHoursRaw > 0 && appAccessSessionHoursRaw <= 24 * 365
      ? appAccessSessionHoursRaw
      : 168;
  const appAccessSessionTtlMs = appAccessSessionHours * 60 * 60 * 1000;
  const appAuthSessions = new Map<string, number>();
  const warmupTokenLower = String(WARMUP_TOKEN).toLowerCase();

  function sanitizeFilename(name: string, fallback = "attachment.pdf"): string {
    const cleaned = String(name ?? "")
      .replace(/[^\w.\- ]+/g, "_")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);
    if (!cleaned) return fallback;
    return cleaned;
  }

  function parseTruthy(value: unknown): boolean {
    const text = String(value ?? "").trim().toLowerCase();
    return text === "1" || text === "true" || text === "yes" || text === "on";
  }

  function parseCookieHeader(raw: unknown): Record<string, string> {
    const text = String(raw ?? "").trim();
    if (!text) return {};
    const out: Record<string, string> = {};
    for (const pair of text.split(";")) {
      const idx = pair.indexOf("=");
      if (idx <= 0) continue;
      const key = pair.slice(0, idx).trim();
      const value = pair.slice(idx + 1).trim();
      if (!key) continue;
      out[key] = value;
    }
    return out;
  }

  function readCookieValue(rawHeader: unknown, name: string): string {
    const cookies = parseCookieHeader(rawHeader);
    return String(cookies[name] ?? "").trim();
  }

  function sanitizeNextPath(raw: unknown): string {
    const text = String(raw ?? "").trim();
    if (!text.startsWith("/") || text.startsWith("//")) return "/ui";
    if (text.startsWith("/auth/login")) return "/ui";
    return text;
  }

  function pruneExpiredAuthSessions(now = Date.now()) {
    for (const [token, expiresAt] of appAuthSessions.entries()) {
      if (!Number.isFinite(expiresAt) || expiresAt <= now) appAuthSessions.delete(token);
    }
  }

  function isValidAuthSession(token: string): boolean {
    if (!token) return false;
    pruneExpiredAuthSessions();
    const expiresAt = Number(appAuthSessions.get(token) ?? 0);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      appAuthSessions.delete(token);
      return false;
    }
    return true;
  }

  function isLikelyApiPath(pathname: string): boolean {
    const p = String(pathname ?? "").trim();
    if (!p) return false;
    if (
      p.startsWith("/messages") ||
      p.startsWith("/sync") ||
      p.startsWith("/ai") ||
      p.startsWith("/drafts") ||
      p.startsWith("/jobs") ||
      p.startsWith("/blocklist") ||
      p.startsWith("/sender-rules") ||
      p.startsWith("/recipients")
    ) {
      return true;
    }
    return false;
  }

  function shouldSkipAuthForPath(pathname: string): boolean {
    const p = String(pathname ?? "").trim();
    if (!p) return false;
    return (
      p === "/health" ||
      p === "/auth/login" ||
      p === "/auth/logout" ||
      p === "/manifest.webmanifest" ||
      p === "/sw.js" ||
      p === "/app-icon.png"
    );
  }

  function removeStoredRolePdf(filePath: string | null | undefined) {
    const p = String(filePath ?? "").trim();
    if (!p) return;
    const resolved = path.resolve(p);
    const root = path.resolve(rolePdfDir) + path.sep;
    if (!resolved.startsWith(root)) return;
    fs.rmSync(resolved, { force: true });
  }

  type StoredMessageAttachment = {
    filename: string;
    content_type: string;
    size: number;
    disposition: string;
    content_id: string | null;
    cid: string | null;
    related: boolean;
    inline: boolean;
    path: string;
  };

  function parseStoredAttachmentsJson(raw: unknown): StoredMessageAttachment[] {
    if (typeof raw !== "string" || !raw.trim()) return [];
    try {
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      return arr
        .map((x) => ({
          filename: String(x?.filename ?? "attachment.bin"),
          content_type: String(x?.content_type ?? "application/octet-stream"),
          size: Number(x?.size ?? 0),
          disposition: String(x?.disposition ?? "attachment"),
          content_id: x?.content_id ? String(x.content_id) : null,
          cid: x?.cid ? String(x.cid) : null,
          related: Boolean(x?.related),
          inline: Boolean(x?.inline),
          path: String(x?.path ?? ""),
        }))
        .filter((x) => Boolean(x.path));
    } catch {
      return [];
    }
  }

  function persistRolePdfUpload(
    file: Express.Multer.File | undefined,
  ): { role_job_pdf_path: string; role_job_pdf_name: string; role_job_pdf_mime: string } | null {
    if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) return null;

    const original = sanitizeFilename(file.originalname || "job-description.pdf", "job-description.pdf");
    const ext = path.extname(original).toLowerCase();
    const finalExt = ext || ".pdf";
    const storedName = `${Date.now()}_${randomUUID().slice(0, 8)}${finalExt}`;
    const fullPath = path.join(rolePdfDir, storedName);
    fs.writeFileSync(fullPath, file.buffer);

    const mime = String(file.mimetype || "").trim() || "application/pdf";
    return {
      role_job_pdf_path: fullPath,
      role_job_pdf_name: original,
      role_job_pdf_mime: mime,
    };
  }

  function shouldAttachRolePdf(bodyText: string): boolean {
    return /\b(job description|jd|pdf|attached pdf|attachment)\b/i.test(String(bodyText ?? ""));
  }

  function getRoleTemplatesForMatching(): RoleTemplate[] {
    return db
      .prepare(
        `SELECT
           id, name, role_title, subject_contains, outgoing_subject, role_source_url, job_description, role_keywords,
           role_location, role_salary_range, role_work_policy, role_job_link, role_job_pdf_link,
           role_job_pdf_path, role_job_pdf_name, role_job_pdf_mime, role_interview_process,
           role_experience, role_equity, role_visa_policy, role_employment_type,
           role_hiring_manager, role_report_to, role_company_name, role_company_about,
           role_team_size, role_founded_year, role_company_website, role_company_linkedin,
           role_total_funding, role_company_locations, role_about_team, role_responsibilities,
           role_qualifications, role_tech_stack, role_product, role_benefits,
           extra_context, created_at
         FROM job_templates
         WHERE auto_draft_enabled=1
         ORDER BY created_at DESC`,
      )
      .all() as RoleTemplate[];
  }

  function backfillWarmupCategory() {
    db.prepare(
      `UPDATE messages
       SET category='warmup'
       WHERE category <> 'warmup'
         AND (
           instr(lower(coalesce(subject, '')), ?) > 0 OR
           instr(lower(coalesce(from_address, '')), ?) > 0 OR
           instr(lower(coalesce(from_name, '')), ?) > 0 OR
           instr(lower(coalesce(text_body, '')), ?) > 0 OR
           instr(lower(coalesce(html_body, '')), ?) > 0 OR
           instr(lower(coalesce(message_id, '')), ?) > 0 OR
           instr(lower(coalesce(headers_json, '')), ?) > 0 OR
           instr(lower(coalesce(to_json, '')), ?) > 0 OR
           instr(lower(coalesce(cc_json, '')), ?) > 0
         )`,
    ).run(
      warmupTokenLower,
      warmupTokenLower,
      warmupTokenLower,
      warmupTokenLower,
      warmupTokenLower,
      warmupTokenLower,
      warmupTokenLower,
      warmupTokenLower,
      warmupTokenLower,
    );
  }

  // Keep existing messages in the same warmup bucket logic as new syncs.
  backfillWarmupCategory();
  const HUMAN_FILTER_VERSION = "v1_strict_hybrid";

  function readMetaValue(key: string): string | null {
    const row = db.prepare(`SELECT value FROM meta WHERE key=?`).get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  function writeMetaValue(key: string, value: string) {
    db.prepare(
      `INSERT INTO meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    ).run(key, value);
  }

  function readMetaNumber(key: string): number {
    const raw = readMetaValue(key);
    const parsed = Number(raw ?? NaN);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function parseHeadersJson(raw: unknown): Record<string, string | string[]> {
    if (typeof raw !== "string" || !raw.trim()) return {};
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const out: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(parsed)) {
        const key = String(k).toLowerCase();
        if (typeof v === "string") out[key] = v;
        else if (Array.isArray(v)) out[key] = v.map((x) => String(x));
      }
      return out;
    } catch {
      return {};
    }
  }

  function parseMessageCategory(raw: unknown): MessageCategory | null {
    const normalized = String(raw ?? "").trim();
    if (!normalized) return null;
    const allowed = new Set<MessageCategory>(["invitation", "notification", "newsletter", "mail", "warmup", "automated"]);
    return allowed.has(normalized as MessageCategory) ? (normalized as MessageCategory) : null;
  }

  type ShortcutAction =
    | "pin"
    | "priority"
    | "reply"
    | "archive"
    | "delete"
    | "block"
    | "tag"
    | "move_recruiting"
    | "move_invitation"
    | "move_notification"
    | "view_important"
    | "view_newsletter";

  const DEFAULT_SHORTCUT_KEYS: Record<ShortcutAction, string> = {
    pin: "f",
    priority: "s",
    reply: "o",
    archive: "a",
    delete: "d",
    block: "b",
    tag: "t",
    move_recruiting: "r",
    move_invitation: "i",
    move_notification: "n",
    view_important: "p",
    view_newsletter: "e",
  };

  function normalizeShortcutKey(raw: unknown): string {
    const text = String(raw ?? "")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, "");
    if (!text) return "";
    const key = text[0];
    return /^[a-z0-9]$/.test(key) ? key : "";
  }

  function nextFreeShortcutKey(used: Set<string>): string {
    const preferredOrder = "asdfghjklqwertyuiopzxcvbnm1234567890";
    for (const ch of preferredOrder) {
      if (!used.has(ch)) return ch;
    }
    return "z";
  }

  function readShortcutKeyMap(): Record<ShortcutAction, string> {
    const current = readSettings();
    const raw = { ...((current.shortcut_keys ?? {}) as Record<string, string>) };
    const out = {} as Record<ShortcutAction, string>;
    const used = new Set<string>();

    // Backward-compatibility migration:
    // - Old mapping used R for "reply". R now means "move to recruiting".
    // - Old mapping commonly used P for pin. Pin is now "follow up" on F.
    const oldOpen = normalizeShortcutKey(raw.open);
    if (!normalizeShortcutKey(raw.reply) && oldOpen) raw.reply = oldOpen;
    if (normalizeShortcutKey(raw.reply) === "r") raw.reply = "o";
    if (!normalizeShortcutKey(raw.move_recruiting)) raw.move_recruiting = "r";
    if (normalizeShortcutKey(raw.pin) === "p") raw.pin = "f";

    for (const action of Object.keys(DEFAULT_SHORTCUT_KEYS) as ShortcutAction[]) {
      const requested = normalizeShortcutKey(raw[action]);
      const preferred = requested || DEFAULT_SHORTCUT_KEYS[action];
      if (!used.has(preferred)) {
        out[action] = preferred;
        used.add(preferred);
        continue;
      }
      const fallback = DEFAULT_SHORTCUT_KEYS[action];
      if (!used.has(fallback)) {
        out[action] = fallback;
        used.add(fallback);
        continue;
      }
      const freeKey = nextFreeShortcutKey(used);
      out[action] = freeKey;
      used.add(freeKey);
    }
    return out;
  }

  function hasCalendarSignal(headers: Record<string, string | string[]>, textBody: unknown, htmlBody: unknown): boolean {
    const contentType = String(headers["content-type"] ?? "").toLowerCase();
    if (contentType.includes("text/calendar")) return true;
    const text = String(textBody ?? "").toLowerCase();
    const html = String(htmlBody ?? "").toLowerCase();
    return text.includes("begin:vcalendar") || html.includes("begin:vcalendar");
  }

  function decodeBasicHtmlEntities(input: string): string {
    return String(input ?? "")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'");
  }

  function htmlToTextSnippet(html: string | null | undefined, maxChars = 3000): string {
    const raw = String(html ?? "").trim();
    if (!raw) return "";
    const noScripts = raw
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ");
    const spaced = noScripts
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/p>/gi, "\n")
      .replace(/<\/div>/gi, "\n")
      .replace(/<\/li>/gi, "\n");
    const text = decodeBasicHtmlEntities(spaced.replace(/<[^>]+>/g, " "))
      .replace(/\r\n/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .replace(/[ \t]{2,}/g, " ")
      .trim();
    return text.slice(0, maxChars);
  }

  function bestMessageText(textBody: string | null | undefined, htmlBody: string | null | undefined, maxChars = 3000): string {
    const text = String(textBody ?? "").trim();
    if (text) return text.slice(0, maxChars);
    return htmlToTextSnippet(htmlBody, maxChars);
  }

  async function backfillHumanFilterCategory() {
    if (readMetaValue("human_filter_version") === HUMAN_FILTER_VERSION) return;

    const aiCap = getHumanFilterAiMaxPerSync();
    let aiCalls = 0;
    const getRuleStmt = db.prepare(`SELECT category_override FROM sender_rules WHERE email=?`);
    const updateStmt = db.prepare(`UPDATE messages SET category=? WHERE id=?`);
    const rows = db
      .prepare(
        `SELECT id, category, subject, from_address, from_name, message_id, text_body, html_body, headers_json
         FROM messages
         WHERE category='mail'
         ORDER BY date_ms DESC
         LIMIT 5000`,
      )
      .all() as Array<{
      id: number;
      category: string;
      subject: string | null;
      from_address: string | null;
      from_name: string | null;
      message_id: string | null;
      text_body: string | null;
      html_body: string | null;
      headers_json: string | null;
    }>;

    for (const row of rows) {
      const headers = parseHeadersJson(row.headers_json);
      const base = classifyMessage({
        subject: row.subject,
        from: row.from_address,
        fromName: row.from_name,
        messageId: row.message_id,
        textBody: row.text_body,
        htmlBody: row.html_body,
        headers,
        hasCalendarAttachment: hasCalendarSignal(headers, row.text_body, row.html_body),
      });

      let nextCategory: MessageCategory = base.category;
      if (base.needsAi && aiCalls < aiCap) {
        aiCalls += 1;
        const ai = await classifyHumanVsAutomated({
          fromAddress: row.from_address,
          fromName: row.from_name,
          subject: row.subject,
          headers,
        });
        if (ai?.accepted) nextCategory = ai.label;
      }

      const sender = String(row.from_address ?? "").trim().toLowerCase();
      if (nextCategory !== "warmup" && sender) {
        const rule = getRuleStmt.get(sender) as { category_override: string | null } | undefined;
        const override = parseMessageCategory(rule?.category_override);
        if (override) nextCategory = override;
      }

      if (nextCategory !== row.category) {
        updateStmt.run(nextCategory, row.id);
      }
    }

    writeMetaValue("human_filter_version", HUMAN_FILTER_VERSION);
  }

  // Keep existing "mail" category aligned with strict human-only defaults.
  void backfillHumanFilterCategory().catch(() => {});

  function getOpenAIKey() {
    const s = readSettings();
    return (s.openai_api_key ?? "").trim();
  }

  function getGlobalCalendarLink() {
    const s = readSettings();
    const raw = String(s.global_calendar_link ?? "").trim();
    if (/^https?:\/\//i.test(raw)) return raw;
    return "";
  }

  function getDraftModel() {
    const fromEnv = String(process.env.MANUAL_DRAFT_AI_MODEL ?? "").trim();
    const topModel = String(process.env.TOP_AI_MODEL ?? "gpt-5").trim() || "gpt-5";
    return fromEnv || topModel;
  }

  function getDraftFallbackModel() {
    const fromEnv = String(process.env.MANUAL_DRAFT_AI_FALLBACK_MODEL ?? "").trim();
    const topFallback = String(process.env.TOP_AI_FALLBACK_MODEL ?? "gpt-4o-mini").trim() || "gpt-4o-mini";
    return fromEnv || topFallback;
  }

  function getDraftReviewModel() {
    const fromEnv = String(process.env.MANUAL_DRAFT_REVIEW_MODEL ?? "").trim();
    return fromEnv || getDraftModel();
  }

  function getDraftReviewFallbackModel() {
    const fromEnv = String(process.env.MANUAL_DRAFT_REVIEW_FALLBACK_MODEL ?? "").trim();
    return fromEnv || getDraftFallbackModel();
  }

  function shouldRetryWithFallbackModel(status: number, message: string, code: string): boolean {
    const lowerMsg = String(message ?? "").toLowerCase();
    const lowerCode = String(code ?? "").toLowerCase();
    if (status === 404) return true;
    if (status !== 400 && status !== 403) return false;
    if (lowerCode.includes("model")) return true;
    return (
      lowerMsg.includes("model") &&
      (lowerMsg.includes("not found") ||
        lowerMsg.includes("does not exist") ||
        lowerMsg.includes("unsupported") ||
        lowerMsg.includes("not available") ||
        lowerMsg.includes("access") ||
        lowerMsg.includes("permission") ||
        lowerMsg.includes("invalid"))
    );
  }

  async function postOpenAiResponsesWithFallback(input: {
    apiKey: string;
    model: string;
    fallbackModel: string;
    temperature: number;
    max_output_tokens: number;
    payloadInput: Array<{ role: string; content: Array<{ type: "input_text"; text: string }> }>;
  }): Promise<{ ok: true; data: any } | { ok: false; status: number; message: string; code: string }> {
    const models = [input.model];
    if (input.fallbackModel && input.fallbackModel !== input.model) models.push(input.fallbackModel);
    for (let i = 0; i < models.length; i += 1) {
      const usedModel = models[i];
      const r = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: {
          authorization: `Bearer ${input.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: usedModel,
          input: input.payloadInput,
          temperature: input.temperature,
          max_output_tokens: input.max_output_tokens,
        }),
      });
      const data = await r.json().catch(() => null);
      if (r.ok) return { ok: true, data };
      const message = String(data?.error?.message ?? `openai_error_${r.status}`);
      const code = String(data?.error?.code ?? "");
      const canFallback = i === 0 && shouldRetryWithFallbackModel(r.status, message, code);
      if (!canFallback) return { ok: false, status: r.status, message, code };
    }
    return { ok: false, status: 500, message: "openai_fallback_exhausted", code: "fallback_exhausted" };
  }

  async function polishDraftForRecruiterVoice(input: {
    apiKey: string;
    candidateName: string | null;
    subject: string | null;
    candidateText?: string | null;
    threadText?: string | null;
    roleName?: string | null;
    calendarLink?: string | null;
    draftBody: string;
  }): Promise<string | null> {
    const sys = [
      "You rewrite recruiter draft emails to sound natural and human.",
      "Keep all factual claims and links unchanged. Do not invent details.",
      "Use concise, friendly recruiter tone.",
      "Use first name only in greeting when available; avoid full legal names.",
      "Answer only what the candidate asked in their latest message.",
      "Do not volunteer unrelated details (hiring manager, process, team, funding, benefits, visa, location, comp) unless explicitly asked.",
      "If the candidate asks to schedule and a calendar link is provided, include the link directly in a short response.",
      "If thread context already confirms a booked/scheduled time, do not include the calendar link again.",
      "Return only the email body text (no subject line, no headers).",
    ].join("\n");
    const user = [
      `Candidate name: ${input.candidateName ?? ""}`,
      `Subject: ${input.subject ?? ""}`,
      "Latest candidate message:",
      String(input.candidateText ?? "").slice(0, 1800),
      "Thread context (recent candidate + recruiter messages):",
      String(input.threadText ?? "").slice(0, 2400),
      `Matched role (if any): ${input.roleName ?? "none"}`,
      `Global calendar link (if any): ${input.calendarLink ?? ""}`,
      "",
      "Draft to polish:",
      String(input.draftBody ?? "").slice(0, 2600),
    ].join("\n");
    const out = await postOpenAiResponsesWithFallback({
      apiKey: input.apiKey,
      model: getDraftReviewModel(),
      fallbackModel: getDraftReviewFallbackModel(),
      temperature: 0.1,
      max_output_tokens: 360,
      payloadInput: [
        { role: "system", content: [{ type: "input_text", text: sys }] },
        { role: "user", content: [{ type: "input_text", text: user }] },
      ],
    });
    if (!out.ok) return null;
    const text =
      (typeof out.data?.output_text === "string" && out.data.output_text) ||
      extractOutputText(out.data) ||
      "";
    const cleaned = stripLeadingEmailHeaders(String(text));
    return cleaned.trim() ? cleaned : null;
  }

  function gmailAccountIdForEmail(email: string) {
    return `gmail:${String(email).trim().toLowerCase()}`;
  }

  function buildManagedGmailAccount(email: string): AccountConfig {
    const normalized = String(email).trim().toLowerCase();
    return {
      id: gmailAccountIdForEmail(normalized),
      provider: "gmail",
      email: normalized,
      imap: { host: "imap.gmail.com", port: 993, secure: true },
      smtp: { host: "smtp.gmail.com", port: 587, secure: false },
      auth: { type: "google_oauth_managed", user: normalized },
    };
  }

  function parseRecipientInput(raw: unknown): Array<{ address: string; name?: string }> {
    const text = String(raw ?? "");
    if (!text.trim()) return [];
    const chunks = text
      .split(/[,\n;]+/g)
      .map((v) => String(v).trim())
      .filter(Boolean);
    const seen = new Set<string>();
    const out: Array<{ address: string; name?: string }> = [];
    for (const chunk of chunks) {
      let addressPart = chunk;
      let namePart = "";
      const m = chunk.match(/^(.*)<([^<>]+)>$/);
      if (m) {
        namePart = String(m[1] ?? "").trim().replace(/^"|"$/g, "");
        addressPart = String(m[2] ?? "").trim();
      }
      const address = addressPart.replace(/^mailto:/i, "").trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+$/.test(address)) continue;
      if (seen.has(address)) continue;
      seen.add(address);
      out.push(namePart ? { address, name: namePart } : { address });
    }
    return out;
  }

  function extractUploadedAttachments(files: unknown): Array<{ filename: string; content: Buffer; contentType?: string }> {
    if (!Array.isArray(files)) return [];
    const out: Array<{ filename: string; content: Buffer; contentType?: string }> = [];
    for (const f of files as Express.Multer.File[]) {
      if (!f || !Buffer.isBuffer(f.buffer) || f.buffer.length === 0) continue;
      const safeName = String(f.originalname ?? "attachment")
        .replace(/[\/\\]/g, "_")
        .trim()
        .slice(0, 180) || "attachment";
      out.push({
        filename: safeName,
        content: f.buffer,
        contentType: f.mimetype ? String(f.mimetype) : undefined,
      });
    }
    return out;
  }

  function ensureDraftForMessage(messageId: number) {
    const msg = db
      .prepare(
        `SELECT id, account_id, subject, from_address, from_name
         FROM messages
         WHERE id=?`,
      )
      .get(messageId) as
      | { id: number; account_id: string; subject: string | null; from_address: string | null; from_name: string | null }
      | undefined;
    if (!msg) return { status: 404 as const, error: "not_found" as const };
    if (!msg.from_address) return { status: 400 as const, error: "missing_from" as const };

    const existing = db
      .prepare(
        `SELECT id, account_id, to_json, subject, body_text, status, created_at, updated_at
         FROM drafts
         WHERE source_message_rowid=? AND status='draft'
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(messageId) as any;
    if (existing) return { status: 200 as const, id: existing.id as number, draft: existing };

    const to = [{ address: msg.from_address, name: msg.from_name ?? undefined }];
    const subject = msg.subject ? `Re: ${msg.subject.replace(/^re:\\s*/i, "")}` : "Re:";
    // Start new replies empty. (User can type immediately or click "AI draft".)
    // We intentionally avoid storing a boilerplate greeting to keep the compose box clean.
    const body = "";

    const now = Date.now();
    const info = db
      .prepare(
        `INSERT INTO drafts (account_id, to_json, subject, body_text, created_at, updated_at, source_message_rowid, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'draft')`,
      )
      .run(msg.account_id, JSON.stringify(to), subject, body, now, now, msg.id);

    const id = Number(info.lastInsertRowid);
    const draft = db
      .prepare(
        `SELECT id, account_id, to_json, subject, body_text, status, created_at, updated_at
         FROM drafts
         WHERE id=?`,
      )
      .get(id);
    return { status: 200 as const, id, draft };
  }

  function getLatestDraftForMessage(messageId: number) {
    const draft = db
      .prepare(
        `SELECT id, account_id, to_json, subject, body_text, status, created_at, updated_at, origin, ai_confidence, job_template_id
         FROM drafts
         WHERE source_message_rowid=? AND status='draft'
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(messageId) as
      | {
          id: number;
          account_id: string;
          to_json: string;
          subject: string;
          body_text: string;
          status: string;
          created_at: number;
          updated_at: number;
          origin: string;
          ai_confidence: number | null;
          job_template_id: number | null;
        }
      | undefined;

    const queue = db
      .prepare(
        `SELECT status, attempts, last_error, updated_at
         FROM auto_draft_queue
         WHERE message_id=?
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(messageId) as { status: string; attempts: number; last_error: string | null; updated_at: number } | undefined;

    return { draft: draft ?? null, queue: queue ?? null };
  }

  function renderShell(input: {
    title: string;
    active:
      | "recruiting"
      | "important"
      | "sent"
      | "archived"
      | "trash"
      | "inbox"
      | "all"
      | "automated"
      | "warmup"
      | "invitation"
      | "notification"
      | "newsletter"
      | "drafts"
      | "jobs"
      | "setup";
    body: string;
    extraHead?: string;
    extraScript?: string;
  }) {
    const navIcon = (id: string) => {
      if (id === "recruiting")
        return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 11a4 4 0 1 0-4-4 4 4 0 0 0 4 4z"></path><path d="M6 20v-1a4 4 0 0 1 4-4h2"></path><path d="M18.5 21l-1.8-1.8"></path><circle cx="15.5" cy="18" r="3.5"></circle></svg>`;
      if (id === "important")
        return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l3 7h7l-5.5 4 2.5 7-7-4.5L5 21l2.5-7L2 10h7z"></path></svg>`;
      if (id === "sent")
        return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M22 2 11 13"></path><path d="m22 2-7 20-4-9-9-4 20-7z"></path></svg>`;
      if (id === "archived")
        return `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="4" rx="1"></rect><rect x="4" y="8" width="16" height="12" rx="2"></rect><path d="M10 13h4"></path></svg>`;
      if (id === "trash")
        return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18"></path><path d="M8 6V4h8v2"></path><path d="M6 6l1 14h10l1-14"></path></svg>`;
      if (id === "all")
        return `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3"></rect><path d="M8 9h8M8 13h8M8 17h5"></path></svg>`;
      if (id === "automated")
        return `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="9" width="14" height="10" rx="2"></rect><path d="M9 9V7a3 3 0 0 1 6 0v2M12 13v2"></path></svg>`;
      if (id === "warmup")
        return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3c2 3 4 5.4 4 8a4 4 0 1 1-8 0c0-2.6 2-5 4-8z"></path><path d="M12 15.5v0"></path></svg>`;
      if (id === "invitation")
        return `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"></rect><path d="m4 7 8 6 8-6"></path></svg>`;
      if (id === "notification")
        return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9a6 6 0 0 1 12 0c0 6 2 7 2 7H4s2-1 2-7"></path><path d="M10 19a2 2 0 0 0 4 0"></path></svg>`;
      if (id === "newsletter")
        return `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="2"></rect><path d="M8 8h8M8 12h8M8 16h5"></path></svg>`;
      if (id === "drafts")
        return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20h9"></path><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"></path></svg>`;
      if (id === "jobs")
        return `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="7" width="18" height="13" rx="2"></rect><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>`;
      if (id === "setup")
        return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z"></path><path d="M19.4 15a1 1 0 0 0 .2 1.1l.1.1a2 2 0 0 1-2.8 2.8l-.1-.1a1 1 0 0 0-1.1-.2 1 1 0 0 0-.6.9V20a2 2 0 0 1-4 0v-.2a1 1 0 0 0-.6-.9 1 1 0 0 0-1.1.2l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1 1 0 0 0 .2-1.1 1 1 0 0 0-.9-.6H4a2 2 0 0 1 0-4h.2a1 1 0 0 0 .9-.6 1 1 0 0 0-.2-1.1l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1 1 0 0 0 1.1.2 1 1 0 0 0 .6-.9V4a2 2 0 0 1 4 0v.2a1 1 0 0 0 .6.9 1 1 0 0 0 1.1-.2l.1-.1a2 2 0 0 1 2.8 2.8l-.1.1a1 1 0 0 0-.2 1.1 1 1 0 0 0 .9.6H20a2 2 0 0 1 0 4h-.2a1 1 0 0 0-.9.6z"></path></svg>`;
      if (id === "folders")
        return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 8h18"></path><path d="M4 8V6a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"></path></svg>`;
      return `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"></circle></svg>`;
    };

    const navMain = [
      { id: "recruiting", href: "/ui?filter=recruiting", label: "Recruiting" },
      { id: "important", href: "/ui?filter=important", label: "Important" },
      { id: "sent", href: "/ui?filter=sent", label: "Sent" },
      { id: "archived", href: "/ui?filter=archived", label: "Archived" },
      { id: "trash", href: "/ui?filter=trash", label: "Trash" },
      { id: "drafts", href: "/drafts-ui", label: "Drafts" },
      { id: "jobs", href: "/jobs-ui", label: "Jobs" },
      { id: "setup", href: "/setup", label: "Setup" },
    ];
    const navFolders = [
      { id: "all", href: "/ui?filter=all", label: "All" },
      { id: "automated", href: "/ui?filter=automated", label: "Automated" },
      { id: "warmup", href: "/ui?filter=warmup", label: "Warmup" },
      { id: "invitation", href: "/ui?filter=invitation", label: "Invitations" },
      { id: "notification", href: "/ui?filter=notification", label: "Notifications" },
      { id: "newsletter", href: "/ui?filter=newsletter", label: "Newsletters" },
    ];
    const navShortcutConfig = readShortcutKeyMap();
    const navShortcutById: Record<string, string> = {
      recruiting: navShortcutConfig.move_recruiting,
      important: navShortcutConfig.view_important,
      archived: navShortcutConfig.archive,
      trash: navShortcutConfig.delete,
      invitation: navShortcutConfig.move_invitation,
      notification: navShortcutConfig.move_notification,
      newsletter: navShortcutConfig.view_newsletter,
    };
    const navShortcutText = (id: string) => String(navShortcutById[id] ?? "").trim().toLowerCase();
    const folderIds = new Set(navFolders.map((n) => String(n.id)));
    const folderActive = folderIds.has(String(input.active));
    const links = navMain
      .map(
        (n) => `
          <a class="navItem ${input.active === n.id ? "active" : ""}" href="${n.href}" title="${escapeHtml(
            n.label,
          )}">
            <span class="navIcon">${navIcon(String(n.id))}</span>
            <span class="navLabel">${escapeHtml(n.label)}</span>
            ${
              navShortcutText(String(n.id))
                ? `<span class="navKey" title="Shortcut: ${escapeHtml(navShortcutText(String(n.id)))}">${escapeHtml(
                    navShortcutText(String(n.id)),
                  )}</span>`
                : ""
            }
          </a>`,
      )
      .join("") +
      `
        <details class="navGroup" ${folderActive ? "open" : ""}>
          <summary class="navItem ${folderActive ? "active" : ""}" title="Folders">
            <span class="navIcon">${navIcon("folders")}</span>
            <span class="navLabel">Folders</span>
            <span class="navCaret">▾</span>
          </summary>
          <div class="navGroupList">
            ${navFolders
              .map(
                (n) => `
                  <a class="navItem ${input.active === n.id ? "active" : ""}" href="${n.href}" title="${escapeHtml(
                    n.label,
                  )}">
                    <span class="navIcon">${navIcon(String(n.id))}</span>
                    <span class="navLabel">${escapeHtml(n.label)}</span>
                    ${
                      navShortcutText(String(n.id))
                        ? `<span class="navKey" title="Shortcut: ${escapeHtml(navShortcutText(String(n.id)))}">${escapeHtml(
                            navShortcutText(String(n.id)),
                          )}</span>`
                        : ""
                    }
                  </a>`,
              )
              .join("")}
          </div>
        </details>
      `;

    return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <meta name="theme-color" content="#0b1020" />
    <meta name="apple-mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
    <meta name="apple-mobile-web-app-title" content="Snail Mail" />
    <link rel="manifest" href="/manifest.webmanifest" />
    <link rel="apple-touch-icon" href="/app-icon.png" />
    <title>${escapeHtml(input.title)}</title>
    <style>
      :root {
        --bg: #0b1020;
        --panel: rgba(255,255,255,0.06);
        --panel2: rgba(255,255,255,0.10);
        --text: rgba(255,255,255,0.92);
        --muted: rgba(255,255,255,0.70);
        --line: rgba(255,255,255,0.12);
        --accent: #53d0b3;
        --danger: #ff5c7a;
        --warn: #ffcc66;
        --shadow: 0 18px 40px rgba(0,0,0,0.35);
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        font-family: -apple-system, system-ui, Segoe UI, Roboto, Arial, sans-serif;
        background: radial-gradient(1200px 700px at 20% -10%, rgba(83,208,179,0.35), transparent 60%),
                    radial-gradient(900px 600px at 90% 10%, rgba(255,204,102,0.30), transparent 55%),
                    radial-gradient(900px 700px at 60% 120%, rgba(255,92,122,0.18), transparent 60%),
                    var(--bg);
        color: var(--text);
      }
      a { color: var(--accent); text-decoration: none; }
      a:hover { text-decoration: underline; }
      .app {
        display: grid;
        grid-template-columns: 250px 1fr;
        min-height: 100vh;
      }
      body.sidebarCollapsed .app {
        grid-template-columns: 74px 1fr;
      }
      .sidebar {
        border-right: 1px solid var(--line);
        background: rgba(11,16,32,0.55);
        backdrop-filter: blur(10px);
        padding: 16px 14px;
        display: flex;
        flex-direction: column;
      }
      body.sidebarCollapsed .sidebar { padding: 16px 10px; }
      .brand {
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 10px 10px 14px;
      }
      body.sidebarCollapsed .brand { padding: 10px 6px 14px; }
      .logo {
        width: 50px;
        height: 50px;
        border-radius: 12px;
        background: transparent;
        box-shadow: none;
        border: 0;
        overflow: hidden;
      }
      .logo img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        transform: scale(1.2);
        transform-origin: center;
        display: block;
      }
      .brandTitle { font-size: 14px; font-weight: 700; letter-spacing: 0.2px; }
      .brandSub { font-size: 12px; color: var(--muted); margin-top: 2px; }
      body.sidebarCollapsed .brandTitle, body.sidebarCollapsed .brandSub { display: none; }
      .nav { margin-top: 6px; display: flex; flex-direction: column; gap: 6px; }
      .navItem {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 10px 10px;
        border-radius: 12px;
        border: 1px solid transparent;
        color: var(--text);
        background: transparent;
      }
      body.sidebarCollapsed .navItem { justify-content: center; padding: 10px 8px; }
      body.sidebarCollapsed .navLabel,
      body.sidebarCollapsed .navKey,
      body.sidebarCollapsed .navCaret { display: none !important; }
      .navItem:hover { background: var(--panel); border-color: var(--line); text-decoration: none; }
      .navItem.active { background: var(--panel2); border-color: rgba(83,208,179,0.35); }
      .navLabel {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .navKey {
        margin-left: auto;
        font-size: 11px;
        line-height: 1;
        letter-spacing: 0.15px;
        border: 1px solid rgba(255,255,255,0.18);
        color: rgba(255,255,255,0.72);
        background: rgba(255,255,255,0.05);
        border-radius: 999px;
        padding: 3px 7px;
      }
      .navItem.active .navKey {
        border-color: rgba(83,208,179,0.45);
        color: rgba(83,208,179,0.96);
        background: rgba(83,208,179,0.10);
      }
      .navIcon {
        width: 20px;
        height: 20px;
        display: inline-grid;
        place-items: center;
        color: rgba(255,255,255,0.72);
        flex: 0 0 auto;
      }
      .navIcon svg {
        width: 20px;
        height: 20px;
        stroke: currentColor;
        fill: none;
        stroke-width: 2;
        stroke-linecap: round;
        stroke-linejoin: round;
      }
      .navItem.active .navIcon { color: rgba(83,208,179,0.96); }
      body.sidebarCollapsed .navIcon { width: 22px; height: 22px; }
      body.sidebarCollapsed .navIcon svg { width: 22px; height: 22px; }
      .navGroup {
        border: 0;
        margin: 0;
        padding: 0;
      }
      .navGroup summary {
        list-style: none;
        cursor: pointer;
      }
      .navGroup summary::-webkit-details-marker { display: none; }
      .navCaret {
        margin-left: 8px;
        color: var(--muted);
        font-size: 12px;
      }
      .navGroup[open] .navCaret { transform: rotate(180deg); }
      .navGroupList {
        display: flex;
        flex-direction: column;
        gap: 6px;
        margin-left: 10px;
        padding-left: 10px;
        border-left: 1px solid rgba(255,255,255,0.12);
      }
      .navGroupList .navItem { padding: 8px 10px; border-radius: 10px; }
      body.sidebarCollapsed .navCaret,
      body.sidebarCollapsed .navGroupList { display: none !important; }
      body.sidebarCollapsed .navGroup summary span:nth-child(2) { display: none; }
      .sideFooter {
        margin-top: auto;
        padding-top: 12px;
      }
      .sideFooter form { margin: 8px 0 0; }
      .collapseBtn {
        width: 100%;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 10px 10px;
        border-radius: 12px;
        border: 1px solid var(--line);
        background: rgba(0,0,0,0.18);
        color: var(--text);
        cursor: pointer;
        font-size: 13px;
      }
      .collapseBtn:hover { background: rgba(255,255,255,0.08); }
      body.sidebarCollapsed .collapseBtn { justify-content: center; padding: 10px 8px; }
      body.sidebarCollapsed .collapseBtn span:last-child { display: none; }
      .logoutBtn {
        border-color: rgba(255,92,122,0.4);
        background: rgba(255,92,122,0.08);
      }
      .logoutBtn:hover {
        background: rgba(255,92,122,0.14);
      }
      .content {
        padding: 18px 20px 28px;
        min-width: 0;
        overflow-x: hidden;
      }
      .topbar {
        position: sticky;
        top: 0;
        z-index: 10;
        padding: 14px 16px;
        border: 1px solid var(--line);
        border-radius: 16px;
        background: rgba(11,16,32,0.55);
        backdrop-filter: blur(10px);
        box-shadow: var(--shadow);
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
      }
      .title { font-size: 16px; font-weight: 800; letter-spacing: 0.2px; margin: 0; }
      .sub { font-size: 12px; color: var(--muted); margin-top: 4px; }
      .actions { display: flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
      .btn {
        background: var(--panel);
        border: 1px solid var(--line);
        color: var(--text);
        padding: 8px 10px;
        border-radius: 12px;
        cursor: pointer;
        font-size: 13px;
      }
      .btn:hover { background: var(--panel2); }
      .btn.primary { border-color: rgba(83,208,179,0.4); }
      .btn.danger { border-color: rgba(255,92,122,0.5); }
      .pill {
        font-size: 11px;
        padding: 4px 8px;
        border-radius: 999px;
        border: 1px solid var(--line);
        color: var(--muted);
      }
      .card {
        margin-top: 14px;
        border: 1px solid var(--line);
        background: rgba(255,255,255,0.03);
        border-radius: 16px;
        padding: 14px;
      }
      .note {
        margin-top: 10px;
        padding: 12px;
        background: rgba(255,204,102,0.14);
        border: 1px solid rgba(255,204,102,0.35);
        border-radius: 14px;
        color: var(--text);
      }
      label { display: block; margin-top: 12px; font-weight: 700; font-size: 12px; color: var(--muted); }
      input, textarea, select {
        width: 100%;
        padding: 10px;
        margin-top: 6px;
        font-size: 14px;
        border-radius: 12px;
        border: 1px solid var(--line);
        background: rgba(0,0,0,0.20);
        color: var(--text);
        outline: none;
      }
      input::placeholder, textarea::placeholder { color: rgba(255,255,255,0.45); }
      textarea { min-height: 120px; resize: vertical; }
      .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
      .muted { color: var(--muted); font-size: 13px; }
      .list { margin-top: 14px; border: 1px solid var(--line); border-radius: 16px; overflow: hidden; }
      .empty { padding: 18px; color: var(--muted); }
      .mobileMenuBtn,
      .mobileNavScrim { display: none; }
      @media (max-width: 900px) {
        .app { grid-template-columns: 1fr; }
        .sidebar {
          position: fixed;
          left: 0;
          top: 0;
          bottom: 0;
          width: min(86vw, 320px);
          z-index: 40;
          border-right: 1px solid var(--line);
          border-bottom: none;
          box-shadow: 0 18px 38px rgba(0,0,0,0.40);
          transform: translateX(-110%);
          transition: transform 180ms ease;
        }
        body.mobileNavOpen .sidebar { transform: translateX(0); }
        .content { padding: 14px 12px 22px; }
        .mobileMenuBtn {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          position: fixed;
          left: 12px;
          bottom: 16px;
          width: 50px;
          height: 50px;
          border-radius: 999px;
          border: 1px solid rgba(255,255,255,0.22);
          background: rgba(11,16,32,0.92);
          color: rgba(255,255,255,0.95);
          font-size: 22px;
          line-height: 1;
          z-index: 45;
          box-shadow: 0 12px 24px rgba(0,0,0,0.35);
        }
        .mobileNavScrim {
          display: block;
          position: fixed;
          inset: 0;
          background: rgba(0,0,0,0.46);
          z-index: 35;
          opacity: 0;
          pointer-events: none;
          transition: opacity 180ms ease;
        }
        body.mobileNavOpen .mobileNavScrim {
          opacity: 1;
          pointer-events: auto;
        }
        .grid2 { grid-template-columns: 1fr; }
      }
    </style>
    ${input.extraHead ?? ""}
  </head>
  <body>
    <div class="app">
      <aside class="sidebar">
        <div class="brand">
          <div class="logo"><img src="/app-icon.png" alt="Snail Mail icon" /></div>
          <div>
            <div class="brandTitle">Snail Mail</div>
            <div class="brandSub">Local-only</div>
          </div>
        </div>
        <nav class="nav">
          ${links}
        </nav>
        <div class="sideFooter">
          <button class="collapseBtn" id="toggleSidebar" type="button" title="Collapse sidebar">
            <span style="font-weight:900;">⟷</span>
            <span>Collapse</span>
          </button>
          ${
            appAuthEnabled
              ? `<form method="post" action="/auth/logout">
            <button class="collapseBtn logoutBtn" type="submit" title="Sign out">
              <span style="font-weight:900;">⇦</span>
              <span>Sign out</span>
            </button>
          </form>`
              : ""
          }
        </div>
      </aside>
      <button class="mobileMenuBtn" id="mobileMenuBtn" type="button" aria-label="Open menu">☰</button>
      <div class="mobileNavScrim" id="mobileNavScrim"></div>
      <main class="content">
        ${input.body}
      </main>
    </div>
    <script>
      // Sidebar collapse (persisted).
      (function(){
        const key = 'rm_sidebar_collapsed';
        const collapsed = localStorage.getItem(key) === '1';
        if (collapsed) document.body.classList.add('sidebarCollapsed');
        const btn = document.getElementById('toggleSidebar');
        if (btn) {
          btn.addEventListener('click', () => {
            const next = !document.body.classList.contains('sidebarCollapsed');
            document.body.classList.toggle('sidebarCollapsed', next);
            localStorage.setItem(key, next ? '1' : '0');
            btn.setAttribute('title', next ? 'Expand sidebar' : 'Collapse sidebar');
            const label = btn.querySelector('span:last-child');
            if (label) label.textContent = next ? 'Expand' : 'Collapse';
          });
        }
      })();

      // Mobile sidebar drawer.
      (function(){
        const menuBtn = document.getElementById('mobileMenuBtn');
        const scrim = document.getElementById('mobileNavScrim');
        const closeMobile = () => document.body.classList.remove('mobileNavOpen');
        if (menuBtn) menuBtn.addEventListener('click', () => document.body.classList.add('mobileNavOpen'));
        if (scrim) scrim.addEventListener('click', closeMobile);
        document.addEventListener('click', (e) => {
          const t = e.target;
          if (!t || !t.closest) return;
          if (t.closest('.navItem')) closeMobile();
        });
        window.addEventListener('resize', () => {
          if (window.innerWidth > 900) closeMobile();
        });
      })();

      // PWA service worker registration.
      if ('serviceWorker' in navigator) {
        window.addEventListener('load', () => {
          navigator.serviceWorker.register('/sw.js').catch(() => {});
        });
      }

      // Simple "Back" behavior for pages that need it.
      document.addEventListener('click', (e) => {
        const t = e.target;
        if (t && t.dataset && t.dataset.action === 'back') {
          e.preventDefault();
          history.back();
        }
      });
    </script>
    ${input.extraScript ?? ""}
  </body>
</html>`;
  }

  app.get("/health", (_req, res) => res.json({ ok: true }));
  app.get("/sync/diagnostics", (_req, res) => {
    try {
      const payload = typeof opts.getSyncDiagnostics === "function" ? opts.getSyncDiagnostics() : null;
      return res.json({ ok: true, diagnostics: payload });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String((e as Error)?.message ?? e) });
    }
  });
  app.post("/sync/run", (_req, res) => {
    try {
      if (typeof opts.requestSyncNow !== "function") return res.status(501).json({ ok: false, error: "not_available" });
      const started = Boolean(opts.requestSyncNow());
      return res.json({ ok: true, started, status: started ? "started" : "busy" });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String((e as Error)?.message ?? e) });
    }
  });
  app.get("/sync/run", (_req, res) => {
    try {
      if (typeof opts.requestSyncNow !== "function") return res.status(501).json({ ok: false, error: "not_available" });
      const started = Boolean(opts.requestSyncNow());
      return res.json({ ok: true, started, status: started ? "started" : "busy" });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String((e as Error)?.message ?? e) });
    }
  });
  app.get("/app-icon.png", (_req, res) => {
    const candidates = [
      path.join(process.cwd(), "assets", "snailmail-icon.png"),
      path.join(process.cwd(), "assets", "Snail Mail Icon.png"),
      path.join(process.cwd(), "..", "assets", "snailmail-icon.png"),
      path.join(process.cwd(), "..", "assets", "Snail Mail Icon.png"),
    ];
    const iconPath = candidates.find((p) => fs.existsSync(p));
    if (!iconPath) return res.status(404).send("missing_icon");
    res.sendFile(path.resolve(iconPath));
  });

  app.get("/manifest.webmanifest", (_req, res) => {
    res.type("application/manifest+json").send(
      JSON.stringify(
        {
          name: "Snail Mail",
          short_name: "Snail Mail",
          description: "Private inbox workspace for Snail Mail",
          start_url: "/ui",
          scope: "/",
          display: "standalone",
          background_color: "#0b1020",
          theme_color: "#0b1020",
          icons: [
            {
              src: "/app-icon.png",
              sizes: "512x512",
              type: "image/png",
              purpose: "any maskable",
            },
          ],
        },
        null,
        2,
      ),
    );
  });

  app.get("/sw.js", (_req, res) => {
    res.type("application/javascript").send(`const CACHE_VERSION = "snailmail-v1";
const APP_SHELL = ["/ui", "/setup", "/app-icon.png", "/manifest.webmanifest"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_VERSION)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
      .catch(() => {})
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE_VERSION).map((key) => caches.delete(key)))
      )
      .then(() => self.clients.claim())
      .catch(() => {})
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE_VERSION).then((cache) => cache.put("/ui", copy)).catch(() => {});
          return res;
        })
        .catch(() => caches.match(req).then((cached) => cached || caches.match("/ui")))
    );
    return;
  }

  if (url.pathname === "/app-icon.png" || url.pathname === "/manifest.webmanifest") {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          const copy = res.clone();
          caches.open(CACHE_VERSION).then((cache) => cache.put(req, copy)).catch(() => {});
          return res;
        });
      })
    );
  }
});`);
  });

  app.get("/auth/login", (req, res) => {
    if (!appAuthEnabled) return res.redirect(303, "/ui");
    const nextPath = sanitizeNextPath(req.query.next);
    const existingToken = readCookieValue(req.headers.cookie, authCookieName);
    if (isValidAuthSession(existingToken)) {
      appAuthSessions.set(existingToken, Date.now() + appAccessSessionTtlMs);
      return res.redirect(303, nextPath);
    }
    const signedOut = String(req.query.signed_out ?? "").trim() === "1";

    res
      .type("html")
      .send(
        renderShell({
          title: "Snail Mail - Sign In",
          active: "setup",
          body: `
          <div class="topbar">
            <div>
              <h1 class="title">Unlock Snail Mail</h1>
              <div class="sub">Enter your app password to continue.</div>
            </div>
          </div>
          <div class="card" style="max-width: 480px;">
            ${signedOut ? `<div class="note" style="margin-top:0; margin-bottom:10px;">Signed out.</div>` : ""}
            <form id="loginForm" autocomplete="on">
              <input type="hidden" id="nextPath" value="${escapeHtml(nextPath)}" />
              <label for="passwordInput">Password</label>
              <input id="passwordInput" type="password" autocomplete="current-password" required />
              <div id="loginError" class="muted" style="margin-top:10px; color: #ff9fb0; display:none;"></div>
              <div style="margin-top:12px; display:flex; gap:8px; align-items:center;">
                <button class="btn primary" id="loginSubmit" type="submit">Unlock</button>
              </div>
            </form>
          </div>`,
          extraScript: `<script>
            (function () {
              const form = document.getElementById('loginForm');
              const passEl = document.getElementById('passwordInput');
              const nextEl = document.getElementById('nextPath');
              const errEl = document.getElementById('loginError');
              const submitEl = document.getElementById('loginSubmit');
              if (!form || !passEl || !nextEl) return;
              form.addEventListener('submit', async (e) => {
                e.preventDefault();
                const password = String(passEl.value || '');
                const next = String(nextEl.value || '/ui');
                if (errEl) { errEl.style.display = 'none'; errEl.textContent = ''; }
                if (submitEl) { submitEl.disabled = true; submitEl.textContent = 'Unlocking...'; }
                try {
                  const r = await fetch('/auth/login', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ password, next }),
                  });
                  const out = await r.json().catch(() => ({}));
                  if (!r.ok || !out || !out.ok) {
                    throw new Error(String((out && out.error) || 'Invalid password'));
                  }
                  location.href = String(out.redirect || '/ui');
                } catch (err) {
                  if (errEl) {
                    errEl.style.display = 'block';
                    errEl.textContent = String(err && err.message ? err.message : err);
                  }
                } finally {
                  if (submitEl) { submitEl.disabled = false; submitEl.textContent = 'Unlock'; }
                }
              });
            })();
          </script>`,
        }),
      );
  });

  app.post("/auth/login", (req, res) => {
    if (!appAuthEnabled) return res.json({ ok: true, redirect: "/ui" });
    const body = (req as unknown as { body?: Record<string, unknown> }).body ?? {};
    const password = String(body.password ?? "").trim();
    const nextPath = sanitizeNextPath(body.next);
    if (!password || password !== appAccessPassword) {
      return res.status(401).json({ ok: false, error: "Invalid password." });
    }
    const token = `${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "")}`;
    appAuthSessions.set(token, Date.now() + appAccessSessionTtlMs);
    const maxAgeSec = Math.max(60, Math.floor(appAccessSessionTtlMs / 1000));
    res.setHeader("Set-Cookie", `${authCookieName}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`);
    return res.json({ ok: true, redirect: nextPath });
  });

  app.post("/auth/logout", (req, res) => {
    const token = readCookieValue(req.headers.cookie, authCookieName);
    if (token) appAuthSessions.delete(token);
    res.setHeader("Set-Cookie", `${authCookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    if (appAuthEnabled) return res.redirect(303, "/auth/login?signed_out=1");
    return res.redirect(303, "/ui");
  });

  app.use((req, res, next) => {
    if (!appAuthEnabled) return next();
    const reqPath = String(req.path ?? "").trim();
    if (shouldSkipAuthForPath(reqPath)) return next();
    const token = readCookieValue(req.headers.cookie, authCookieName);
    if (isValidAuthSession(token)) {
      appAuthSessions.set(token, Date.now() + appAccessSessionTtlMs);
      return next();
    }
    const wantsJson = String(req.headers.accept ?? "")
      .toLowerCase()
      .includes("application/json");
    const isApi = wantsJson || isLikelyApiPath(reqPath);
    if (isApi) return res.status(401).json({ ok: false, error: "unauthorized" });
    const nextPath = encodeURIComponent(sanitizeNextPath(req.originalUrl ?? req.url));
    return res.redirect(303, `/auth/login?next=${nextPath}`);
  });

  app.get("/", (_req, res) => res.redirect("/ui"));

  // Minimal UI so you don't need curl/Terminal to see results.
  app.get("/ui", (req, res) => {
    res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.set("Pragma", "no-cache");
    res.set("Expires", "0");
    const requestedFilter = typeof req.query.filter === "string" ? String(req.query.filter).trim().toLowerCase() : "";
    const sidebarCategoryFilters = new Set([
      "recruiting",
      "important",
      "sent",
      "archived",
      "trash",
      "all",
      "automated",
      "warmup",
      "invitation",
      "notification",
      "newsletter",
    ]);
    const startInSpecial = sidebarCategoryFilters.has(requestedFilter);
    const uiShortcutKeys = readShortcutKeyMap();
    res
      .type("html")
      .send(
        renderShell({
          title: "Snail Mail - Inbox",
          active: startInSpecial
            ? (requestedFilter as
                | "recruiting"
                | "important"
                | "sent"
                | "archived"
                | "trash"
                | "all"
                | "automated"
                | "warmup"
                | "invitation"
                | "notification"
                | "newsletter")
            : "recruiting",
          extraHead: `<style>
            .split {
              margin-top: 0;
              display: flex;
              gap: 12px;
              align-items: stretch;
              height: calc(100vh - 56px);
              width: 100%;
              min-width: 0;
            }
            .splitter {
              width: 14px;
              flex: 0 0 auto;
              cursor: col-resize;
              position: relative;
              touch-action: none;
              border-radius: 10px;
              background: rgba(255,255,255,0.015);
              border: 1px solid rgba(255,255,255,0.07);
              align-self: stretch;
            }
            /* Center "grabber" so it's discoverable. */
            .splitter:after {
              content: "";
              position: absolute;
              top: 50%;
              left: 50%;
              width: 4px;
              height: 56px;
              transform: translate(-50%, -50%);
              border-radius: 999px;
              background: rgba(255,255,255,0.10);
            }
            .splitter:before {
              content: "";
              position: absolute;
              top: 50%;
              left: 50%;
              width: 8px;
              height: 34px;
              transform: translate(-50%, -50%);
              border-radius: 999px;
              background:
                radial-gradient(circle, rgba(255,255,255,0.28) 0 1.2px, transparent 1.4px) center/8px 10px repeat-y;
              opacity: 0.75;
              pointer-events: none;
            }
            .splitter:hover { background: rgba(255,255,255,0.05); border-color: rgba(255,255,255,0.12); }
            .splitter:hover:after { background: rgba(255,255,255,0.16); }
            .splitter:hover:before { opacity: 1; }
            .splitter.dragging { background: rgba(83,208,179,0.10); border-color: rgba(83,208,179,0.25); }
            .paneLeft {
              flex: 0 0 auto;
              width: 520px;
              min-width: 320px;
            }
            .paneRight { flex: 1 1 auto; min-width: 0; }
            .pane {
              border: 1px solid var(--line);
              border-radius: 16px;
              background: rgba(255,255,255,0.03);
              overflow: hidden;
              height: 100%;
              display: flex;
              flex-direction: column;
              min-height: 0;
            }
            .paneHeader {
		              padding: 10px 12px;
		              border-bottom: 1px solid var(--line);
		              display: flex;
	              align-items: center;
	              justify-content: space-between;
		              gap: 10px;
		              background: rgba(255,255,255,0.02);
		            }
            .paneRight > .paneHeader {
              background: transparent;
            }
            .paneHeaderRight {
              display: inline-flex;
              align-items: center;
              gap: 5px;
              min-width: 0;
              max-width: 100%;
              overflow: visible;
            }
		            .filtersTop {
		              display: flex;
		              gap: 8px;
		              align-items: center;
		              justify-content: flex-start;
		              margin-left: auto;
		              flex: 0 1 440px;
		              min-width: 0; /* critical: allow flex item to shrink so we can scroll instead of clipping */
		              overflow-x: auto;
		              overscroll-behavior-inline: contain;
		              -webkit-overflow-scrolling: touch;
		              padding: 2px 2px;
		            }
		            .filtersTop::-webkit-scrollbar { height: 6px; }
		            .filtersTop::-webkit-scrollbar-thumb {
		              background: rgba(255,255,255,0.14);
		              border-radius: 999px;
		            }
	            /* Top filter buttons: icon-only to save space */
	            .btn.chip {
	              width: 41px;
	              height: 41px;
	              padding: 0;
	              border-radius: 999px;
	              display: grid;
	              place-items: center;
	              flex: 0 0 auto;
	            }
		            .btn.chip svg { width: 19px; height: 19px; }
		            .composeBtn {
		              margin-left: 10px;
		              flex: 0 0 auto;
		              border-color: rgba(91, 157, 255, 0.9);
		              background: linear-gradient(180deg, rgba(84, 158, 255, 0.98), rgba(53, 118, 232, 0.98));
		              color: #fff;
		              font-weight: 900;
		              letter-spacing: 0.2px;
		              box-shadow: 0 10px 22px rgba(37, 96, 208, 0.35), inset 0 1px 0 rgba(255,255,255,0.25);
		            }
		            .composeBtn:hover {
		              background: linear-gradient(180deg, rgba(98, 168, 255, 1), rgba(61, 126, 240, 1));
		              border-color: rgba(120, 178, 255, 1);
		            }
		            .btn.chip.warmupChip {
		              width: auto;
		              min-width: 34px;
		              padding: 0 10px;
		              display: inline-flex;
		              align-items: center;
		              justify-content: center;
		              gap: 6px;
		            }
		            .btn.chip.warmupChip span {
		              font-size: 12px;
		              font-weight: 800;
		              white-space: nowrap;
		            }
	            .selectBar {
              padding: 10px 12px;
              border-bottom: 1px solid var(--line);
              background: rgba(0,0,0,0.16);
              display: none;
              align-items: center;
              justify-content: space-between;
              gap: 10px;
            }
	            .selectBar .selMeta { font-size: 12px; color: var(--muted); }
	            .selectBar .actions { display:flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
	            .paneLeft.selectMode .selectBar { display: flex; }
	            .listTopBar {
	              padding: 8px 12px;
	              border-bottom: 1px solid var(--line);
	              background: rgba(0,0,0,0.12);
	              display: flex;
	              align-items: center;
	              justify-content: space-between;
	              gap: 10px;
	            }
	            .listTopActions {
	              display: inline-flex;
	              align-items: center;
	              gap: 8px;
	              flex-wrap: wrap;
	              justify-content: flex-end;
	            }
	            .listTitle {
	              font-size: 13px;
	              color: rgba(255,255,255,0.75);
	              font-weight: 700;
	              letter-spacing: 0.2px;
	            }
            .paneTitle { font-weight: 800; letter-spacing: 0.2px; font-size: 13px; }
            .search {
              width: 100%;
              padding: 9px 10px;
              border-radius: 999px;
              border: 1px solid var(--line);
              background: rgba(0,0,0,0.22);
              color: var(--text);
              outline: none;
              flex: 1 1 auto;
              min-width: 0;
              width: auto;
            }
	            .searchOverlay {
	              margin: 6px 10px 0;
	              border: 1px solid var(--line);
	              border-radius: 12px;
	              background: rgba(11,16,32,0.96);
	              box-shadow: 0 16px 32px rgba(0,0,0,0.36);
	              max-height: 340px;
	              overflow: auto;
	              z-index: 12;
	            }
	            .searchOverlay[hidden] { display: none; }
	            .searchEmpty {
	              padding: 10px 12px;
	              color: var(--muted);
	              font-size: 12px;
	            }
	            .searchResult {
	              width: 100%;
	              border: 0;
	              text-align: left;
	              background: transparent;
	              color: var(--text);
	              border-top: 1px solid rgba(255,255,255,0.08);
	              padding: 9px 10px;
	              cursor: pointer;
	            }
	            .searchResult:first-child { border-top: 0; }
	            .searchResult:hover { background: rgba(83,208,179,0.12); }
	            .searchResultTop {
	              display: flex;
	              align-items: center;
	              gap: 8px;
	              justify-content: space-between;
	            }
	            .searchResultTitle {
	              font-size: 12px;
	              font-weight: 800;
	              overflow: hidden;
	              text-overflow: ellipsis;
	              white-space: nowrap;
	            }
	            .searchResultMeta {
	              margin-top: 3px;
	              font-size: 11px;
	              color: var(--muted);
	              overflow: hidden;
	              text-overflow: ellipsis;
	              white-space: nowrap;
	            }
            .msgList { flex: 1; min-height: 0; overflow: auto; }
            .sectionHdr {
              padding: 10px 12px;
              border-top: 1px solid var(--line);
              border-bottom: 1px solid var(--line);
              background: rgba(0,0,0,0.18);
              color: var(--muted);
              font-size: 12px;
              letter-spacing: 0.2px;
              display:flex;
              align-items:center;
              gap:8px;
            }
            .msgRow {
              display: grid;
              grid-template-columns: 44px minmax(0, 1fr) auto;
              gap: 10px;
              padding: 12px 12px;
              border-top: 1px solid var(--line);
              cursor: pointer;
              position: relative;
            }
            .msgRow:hover { background: rgba(255,255,255,0.045); }
            .msgRow:not(.selected):not(.hot) {
              opacity: 0.72;
            }
            .msgRow.hot {
              background: rgba(83,208,179,0.08);
              box-shadow: inset 2px 0 0 rgba(83,208,179,0.75);
            }
            .msgRow.selected { background: rgba(83,208,179,0.12); border-top-color: rgba(83,208,179,0.35); }
            .msgRow.picked { background: rgba(83,208,179,0.08); }
            .avatar {
              width: 38px;
              height: 38px;
              border-radius: 999px;
              display: grid;
              place-items: center;
              font-weight: 900;
              letter-spacing: 0.4px;
              color: rgba(255,255,255,0.92);
              border: 1px solid rgba(255,255,255,0.12);
              user-select: none;
            }
            .avatarWrap { width: 38px; height: 38px; position: relative; }
            .rowSel {
              position: absolute;
              top: -6px;
              left: -6px;
              width: 18px;
              height: 18px;
              opacity: 0;
              cursor: pointer;
            }
            /* Checkboxes are only for multi-select mode; avoid overlapping avatars on hover. */
            .paneLeft.selectMode .rowSel { opacity: 1; }
            .paneLeft.selectMode .msgRow { grid-template-columns: 66px minmax(0, 1fr) auto; }
            .paneLeft.selectMode .avatarWrap {
              width: auto;
              height: 38px;
              position: static;
              display: flex;
              align-items: center;
              gap: 10px;
            }
            .paneLeft.selectMode .rowSel {
              position: static;
              top: auto;
              left: auto;
            }
	            .rowMain { min-width: 0; }
            .rowTop {
              display: flex;
              align-items: baseline;
              justify-content: space-between;
              gap: 10px;
            }
            .sender {
              font-size: 13px;
              font-weight: 700;
              overflow: hidden;
              text-overflow: ellipsis;
              white-space: nowrap;
            }
            .time {
              font-size: 12px;
              color: var(--muted);
              white-space: nowrap;
              pointer-events: none;
            }
            .rowMid {
              display: flex;
              align-items: center;
              gap: 8px;
              margin-top: 4px;
              min-width: 0;
            }
            .subject {
              font-size: 13px;
              color: var(--text);
              font-weight: 560;
              overflow: hidden;
              text-overflow: ellipsis;
              white-space: nowrap;
              min-width: 0;
            }
            .catPill {
              font-size: 10px;
              padding: 2px 7px;
              border-radius: 999px;
              border: 1px solid var(--line);
              color: var(--muted);
              flex: 0 0 auto;
            }
            .preview {
              margin-top: 4px;
              font-size: 12px;
              color: rgba(255,255,255,0.62);
              overflow: hidden;
              text-overflow: ellipsis;
              white-space: nowrap;
            }
            .toSummary {
              margin-top: 2px;
              font-size: 11px;
              color: rgba(255,255,255,0.50);
              overflow: hidden;
              text-overflow: ellipsis;
              white-space: nowrap;
            }
            .rowRight { display:flex; flex-direction: column; align-items: flex-end; gap: 6px; min-width: 0; }
            .rowRightTop {
              position: relative;
              width: 100%;
              min-height: 22px;
              display:flex;
              align-items: center;
              justify-content: flex-end;
              gap: 6px;
            }
            .badges { display:flex; gap: 6px; align-items: center; justify-content: flex-end; }
            .badge {
              width: 10px;
              height: 10px;
              border-radius: 999px;
              border: 1px solid var(--line);
              background: rgba(255,255,255,0.10);
            }
            .badge.pin { background: rgba(83,208,179,0.7); border-color: rgba(83,208,179,0.85); }
            .badge.pri { background: rgba(255,204,102,0.75); border-color: rgba(255,204,102,0.9); }

            .reader { padding: 8px; flex: 1; min-height: 0; display:flex; flex-direction: column; }
            /* Right pane (message) layout */
            .msgHeadRow {
              display: flex;
              align-items: flex-start;
              justify-content: space-between;
              gap: 8px;
              min-width: 0;
            }
            .msgHeadRow .msgSubject { flex: 1 1 auto; min-width: 0; }
            .msgToolbar {
              display:flex;
              gap: 3px;
              align-items:center;
              justify-content: flex-start;
              flex-wrap: nowrap;
              padding: 3px;
              border-radius: 999px;
              border: 1px solid rgba(255,255,255,0.10);
              background: rgba(0,0,0,0.14);
              backdrop-filter: blur(10px);
              box-shadow: 0 8px 18px rgba(0,0,0,0.22);
              max-width: 100%;
              flex: 0 0 auto;
              overflow: hidden;
            }
            .tIcon {
              width: 28px;
              height: 28px;
              border-radius: 999px;
              border: 1px solid rgba(255,255,255,0.12);
              background: rgba(255,255,255,0.04);
              color: rgba(255,255,255,0.90);
              display: grid;
              place-items: center;
              cursor: pointer;
              padding: 0;
            }
            .tIcon:hover { background: rgba(255,255,255,0.10); border-color: rgba(255,255,255,0.20); }
            .tIcon svg { width: 14px; height: 14px; }
            .tIcon.onPin { border-color: rgba(83,208,179,0.55); background: rgba(83,208,179,0.08); color: rgba(83,208,179,0.95); }
            .tIcon.onPri { border-color: rgba(255,204,102,0.55); background: rgba(255,204,102,0.09); color: rgba(255,204,102,0.95); }
            .tIcon.onArchive { border-color: rgba(120,190,255,0.55); background: rgba(120,190,255,0.10); color: rgba(160,220,255,0.98); }
            .tIcon.danger { border-color: rgba(255,92,122,0.55); background: rgba(255,92,122,0.08); color: rgba(255,92,122,0.95); }
            .tIcon.primary { border-color: rgba(83,208,179,0.50); background: rgba(83,208,179,0.10); }
            .rolePicker {
              margin-top: 5px;
              padding: 7px 8px;
              border: 1px solid rgba(255,255,255,0.10);
              border-radius: 12px;
              background: rgba(0,0,0,0.16);
              display: flex;
              align-items: center;
              gap: 8px;
            }
            .rolePicker label {
              margin: 0;
              font-size: 12px;
              color: var(--muted);
              white-space: nowrap;
            }
            .rolePicker select {
              margin-top: 0;
              min-width: 0;
              flex: 1 1 auto;
            }

            .msgHeader { margin-top: 0; min-width: 0; }
            .msgSubject {
              font-size: 14px;
              font-weight: 900;
              margin: 0;
              letter-spacing: 0.2px;
              line-height: 1.2;
              white-space: normal;
              overflow: visible;
              text-overflow: clip;
            }
            .msgMetaRow {
              margin-top: 2px;
              color: var(--muted);
              font-size: 12px;
              display:flex;
              gap: 8px;
              align-items: center;
              flex-wrap: wrap;
              min-width: 0;
            }
            .msgFrom, .msgDate {
              overflow: hidden;
              text-overflow: ellipsis;
              min-width: 0;
              max-width: 100%;
            }
            .msgDate { white-space: nowrap; }
            .msgFrom {
              white-space: normal;
              overflow: visible;
              text-overflow: clip;
              word-break: break-word;
            }
            .msgFromEmail {
              margin-top: 2px;
              color: var(--muted);
              font-size: 12px;
              word-break: break-all;
            }
            .msgToEmail {
              margin-top: 2px;
              color: var(--muted);
              font-size: 12px;
              word-break: break-word;
            }
            .msgDot { opacity: 0.55; }
            .recipientBadge {
              font-size: 11px;
              font-weight: 800;
              padding: 2px 8px;
              border-radius: 999px;
              border: 1px solid var(--line);
              white-space: nowrap;
            }
            .recipientBadge.to {
              color: rgba(83,208,179,0.98);
              border-color: rgba(83,208,179,0.45);
              background: rgba(83,208,179,0.12);
            }
            .recipientBadge.cc {
              color: rgba(255,204,102,0.98);
              border-color: rgba(255,204,102,0.45);
              background: rgba(255,204,102,0.11);
            }
            .recipientBadge.bcc {
              color: rgba(255,144,191,0.98);
              border-color: rgba(255,144,191,0.45);
              background: rgba(255,144,191,0.10);
            }
            .recipientBadge.unknown {
              color: var(--muted);
              border-color: rgba(255,255,255,0.22);
              background: rgba(255,255,255,0.04);
            }
            .readerBody {
              margin-top: 5px;
              padding: 9px;
              border: 1px solid var(--line);
              border-radius: 18px;
              background: rgba(0,0,0,0.16);
              color: rgba(255,255,255,0.88);
              font-size: 13px;
              white-space: pre-wrap;
              overflow-wrap: anywhere;
              word-break: break-word;
              line-height: 1.25;
              flex: 1;
              min-height: 0;
              overflow: auto;
              overflow-x: hidden;
              user-select: text;
              -webkit-user-select: text;
            }
            .readerBody.rich {
              white-space: normal;
              line-height: 1.42;
              overflow-x: hidden;
            }
            .readerBody.rich img {
              max-width: 100%;
              height: auto;
              border-radius: 10px;
            }
            .readerBody.rich table {
              max-width: 100%;
              border-collapse: collapse;
            }
            .readerBody.rich td,
            .readerBody.rich th {
              vertical-align: top;
            }
            .readerBody.rich pre,
            .readerBody.rich code {
              white-space: pre-wrap;
              overflow-wrap: anywhere;
            }
            .attachList {
              margin-top: 8px;
              display: flex;
              flex-wrap: wrap;
              gap: 8px;
            }
            .attachItem {
              display: inline-flex;
              align-items: center;
              gap: 6px;
              max-width: 100%;
              padding: 6px 10px;
              border-radius: 999px;
              border: 1px solid rgba(255,255,255,0.16);
              background: rgba(255,255,255,0.06);
              color: var(--text);
              text-decoration: none;
              font-size: 12px;
            }
            .attachItem:hover {
              border-color: rgba(83,208,179,0.45);
              background: rgba(83,208,179,0.12);
            }

            .composer {
              margin-top: 5px;
              padding: 0;
              border: none;
              border-radius: 0;
              background: transparent;
            }
            .composerRow {
              display:flex;
              align-items: stretch;
              padding: 6px;
              border-radius: 18px;
              border: 1px solid rgba(255,255,255,0.10);
              background: rgba(0,0,0,0.16);
            }
            .composer textarea {
              min-height: 130px;
              max-height: 230px;
              resize: vertical;
              flex: 1;
              min-width: 0;
              width: auto;
              border-radius: 14px;
              background: transparent;
              border: 1px solid transparent;
              padding: 8px 8px;
              margin: 0;
            }
            .laneRecruiting .composer textarea {
              min-height: 140px;
              max-height: 250px;
            }
            .laneRecruiting,
            .laneImportant {
              display: flex;
              flex-direction: column;
              min-height: 0;
              height: 100%;
            }
            .laneMeta {
              display: inline-flex;
              align-items: center;
              gap: 8px;
              font-size: 12px;
              color: var(--muted);
            }
            .lanePill {
              font-size: 11px;
              font-weight: 800;
              border-radius: 999px;
              border: 1px solid var(--line);
              padding: 3px 8px;
            }
            .lanePill.recruiting {
              border-color: rgba(83,208,179,0.55);
              color: rgba(83,208,179,0.95);
              background: rgba(83,208,179,0.12);
            }
            .lanePill.important {
              border-color: rgba(255,204,102,0.5);
              color: rgba(255,220,150,0.95);
              background: rgba(255,204,102,0.12);
            }
            .laneButtons {
              display: inline-flex;
              gap: 6px;
              align-items: center;
              flex-wrap: nowrap;
              overflow-x: auto;
              max-width: 100%;
            }
            .laneButtons .btn {
              font-size: 12px;
              padding: 6px 9px;
              white-space: nowrap;
            }
            .attachBtn {
              width: 48px;
              height: 48px;
              border-radius: 12px;
              border: 1px solid rgba(255,255,255,0.16);
              background: rgba(255,255,255,0.05);
              color: rgba(255,255,255,0.9);
              display: grid;
              place-items: center;
              cursor: pointer;
              flex: 0 0 auto;
            }
            .attachBtn:hover { background: rgba(255,255,255,0.1); border-color: rgba(255,255,255,0.24); }
            .attachBtn svg { width: 20px; height: 20px; }
            .sendCircle {
              width: 56px;
              height: 56px;
              border-radius: 999px;
              border: 1px solid rgba(83,208,179,0.60);
              background: radial-gradient(80px 60px at 30% 20%, rgba(83,208,179,0.30), rgba(83,208,179,0.12));
              color: rgba(255,255,255,0.95);
              cursor: pointer;
              display: grid;
              place-items: center;
              box-shadow: 0 14px 30px rgba(0,0,0,0.28);
              flex: 0 0 auto;
            }
            .sendCircle:hover { background: radial-gradient(80px 60px at 30% 20%, rgba(83,208,179,0.38), rgba(83,208,179,0.16)); }
            .sendCircle:disabled { opacity: 0.45; cursor: default; }
            .sendCircle svg { width: 24px; height: 24px; }
            .composerFoot {
              margin-top: 6px;
              display:flex;
              gap: 8px;
              align-items: center;
              justify-content: space-between;
              flex-wrap: nowrap;
              min-width: 0;
            }
            .composerActions {
              display: inline-flex;
              align-items: center;
              gap: 8px;
              flex-wrap: nowrap;
              min-width: 0;
              overflow-x: auto;
            }
            .quickSnippets {
              margin-top: 6px;
              display: inline-flex;
              align-items: center;
              gap: 6px;
              flex-wrap: wrap;
            }
            .quickChip {
              width: 26px;
              height: 26px;
              border-radius: 999px;
              border: 1px solid rgba(255,255,255,0.20);
              background: rgba(255,255,255,0.04);
              color: rgba(255,255,255,0.88);
              font-weight: 800;
              font-size: 12px;
              line-height: 1;
              display: grid;
              place-items: center;
              cursor: pointer;
              padding: 0;
            }
            .quickChip:hover { border-color: rgba(83,208,179,0.46); background: rgba(83,208,179,0.12); color: rgba(83,208,179,0.96); }
            .ctxMenu {
              position: fixed;
              z-index: 9999;
              min-width: 200px;
              max-width: 280px;
              padding: 6px;
              border-radius: 12px;
              border: 1px solid rgba(255,255,255,0.14);
              background: rgba(11,16,32,0.96);
              box-shadow: 0 22px 44px rgba(0,0,0,0.42);
              backdrop-filter: blur(8px);
            }
            .ctxMenu[hidden] { display: none; }
            .ctxItem {
              width: 100%;
              text-align: left;
              border: 0;
              border-radius: 9px;
              padding: 8px 10px;
              background: transparent;
              color: var(--text);
              cursor: pointer;
              font-size: 12px;
            }
            .ctxItem:hover { background: rgba(255,255,255,0.10); }
            .ctxItem.danger { color: rgba(255,92,122,0.98); }
            .ctxSep {
              margin: 6px 2px;
              height: 1px;
              background: rgba(255,255,255,0.11);
            }
            .composerMeta {
              display: inline-flex;
              align-items: center;
              gap: 8px;
              flex-wrap: nowrap;
              min-width: 0;
              margin-left: auto;
            }
            .composerHint { color: var(--muted); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 320px; }
            .rulePanel {
              margin-top: 12px;
              padding: 12px;
              border: 1px solid rgba(255,255,255,0.10);
              border-radius: 18px;
              background: rgba(0,0,0,0.14);
            }
            .ruleTitle { font-weight: 900; font-size: 12px; letter-spacing: 0.2px; }
            .ruleSub { color: var(--muted); font-size: 12px; margin-top: 6px; overflow-wrap: anywhere; }
            .ruleGrid { margin-top: 10px; display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
            .ruleLabel { color: var(--muted); font-size: 12px; font-weight: 800; margin-bottom: 6px; }
            .ruleCheck { display:flex; align-items:center; }
            .ruleBtns { margin-top: 12px; display:flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
            @media (max-width: 520px) { .ruleGrid { grid-template-columns: 1fr; } }
            @media (max-width: 520px) {
              .sendCircle { width: 60px; height: 60px; }
            }
            @media (max-width: 1100px) {
              .split { flex-direction: column; height: auto; }
              .splitter { display: none; }
              .paneLeft { width: auto !important; min-width: 0; }
              .msgList { max-height: none; }
              .readerBody { max-height: none; }
            }
          </style>`,
          body: `
      <div class="split">
	        <div class="pane paneLeft" id="paneLeft">
	          <div class="paneHeader">
	            <input id="q" class="search" placeholder="Search (subject/sender)..." />
		            <a class="btn composeBtn" href="/compose-new" data-action="compose_new_popup" title="Compose new email">Compose</a>
		          </div>
	          <div class="searchOverlay" id="searchOverlay" hidden></div>
	          <div class="selectBar" id="selectBar">
	            <div class="selMeta"><span id="selCount">0</span> selected</div>
	            <div class="actions">
	              <button class="btn" id="selAllBtn" type="button">Select all</button>
	              <button class="btn" id="selClearBtn" type="button">Clear</button>
	              <button class="btn" id="selArchiveBtn" type="button">Archive</button>
	              <button class="btn danger" id="selDeleteBtn" type="button">Trash</button>
	            </div>
	          </div>
	          <div class="listTopBar">
	            <div class="listTitle" id="listTitle">Today - 0</div>
	            <div class="listTopActions">
	              <button class="btn" id="jumpTopBtn" type="button">Top</button>
	              <button class="btn" id="archiveUnmarkedBtn" type="button">Archive unmarked</button>
	              <button class="btn" id="selectModeBtn" type="button">Select</button>
	            </div>
	          </div>
	          <div id="list" class="msgList"><div class="empty">Loading…</div></div>
	        </div>
        <div class="splitter" id="splitter" title="Drag to resize"></div>
        <div class="pane paneRight" id="paneRight">
          <div class="paneHeader">
            <div class="paneTitle">Message</div>
            <div class="paneHeaderRight" id="msgTopActions"></div>
          </div>
          <div class="reader" id="reader">
            <div class="muted">Select a message on the left.</div>
          </div>
        </div>
      </div>
      <div class="ctxMenu" id="rowCtxMenu" hidden>
        <button class="ctxItem" data-ctx-act="reply">Open in window</button>
        <div class="ctxSep"></div>
        <button class="ctxItem" data-ctx-act="pin">Follow up / Clear follow up</button>
        <button class="ctxItem" data-ctx-act="priority">Priority / Unpriority</button>
        <button class="ctxItem" data-ctx-act="archive">Archive</button>
        <button class="ctxItem" data-ctx-act="restore">Restore from Trash</button>
        <button class="ctxItem" data-ctx-act="tag">Tag sender</button>
        <button class="ctxItem" data-ctx-act="lane_recruiting">Move to Recruiting</button>
        <button class="ctxItem" data-ctx-act="lane_important">Move to Important</button>
        <button class="ctxItem" data-ctx-act="lane_auto">Lane: Auto</button>
        <div class="ctxSep"></div>
        <button class="ctxItem" data-ctx-act="move_invitation">Move to Invitations</button>
        <button class="ctxItem" data-ctx-act="move_notification">Move to Notifications</button>
        <div class="ctxSep"></div>
        <button class="ctxItem danger" data-ctx-act="delete">Delete</button>
        <button class="ctxItem danger" data-ctx-act="block">Block sender</button>
      </div>
      <div class="ctxMenu" id="textCtxMenu" hidden>
        <button class="ctxItem" data-text-ctx-act="copy">Copy</button>
      </div>
    `,
          extraScript: `<script>
      const allowedFilters = new Set([
        'recruiting',
        'important',
        'sent',
        'archived',
        'trash',
        'mail',
        'warmup',
        'automated',
        'priority',
        'pinned',
        'all',
        'invitation',
        'notification',
        'newsletter',
      ]);
      const urlFilter = new URLSearchParams(window.location.search).get('filter');
      const initialFilter = (urlFilter && allowedFilters.has(String(urlFilter))) ? String(urlFilter) : 'recruiting';
      const shortcutKeys = ${JSON.stringify(uiShortcutKeys)};
      const globalCalendarLink = ${JSON.stringify(getGlobalCalendarLink())};
        const state = {
          filter: initialFilter,
          q: '',
          selectedId: null,
        hoveredId: null,
        rows: [],
        selected: null,
        draftId: null,
        selectedIds: new Set(),
        selectMode: false,
        draftPollTimer: null,
          jobTemplates: [],
          jobOverrideByMessageId: {},
          aiInlineRunSeq: 0,
          aiInlineBusy: false,
          aiInlineJobId: null,
          aiInlinePollTimer: null,
          composerSendBusy: false,
          globalSearchRows: [],
          globalSearchBusy: false,
        };
      const listTitleEl = document.getElementById('listTitle');
      const listEl = document.getElementById('list');
      const readerEl = document.getElementById('reader');
      const msgTopActionsEl = document.getElementById('msgTopActions');
      const qEl = document.getElementById('q');
      const searchOverlayEl = document.getElementById('searchOverlay');
      const paneLeftEl = document.getElementById('paneLeft');
      const paneRightEl = document.getElementById('paneRight');
      const splitterEl = document.getElementById('splitter');
      const selectModeBtn = document.getElementById('selectModeBtn');
      const selectBarEl = document.getElementById('selectBar');
      const selCountEl = document.getElementById('selCount');
      const selAllBtn = document.getElementById('selAllBtn');
      const selClearBtn = document.getElementById('selClearBtn');
      const selArchiveBtn = document.getElementById('selArchiveBtn');
      const selDeleteBtn = document.getElementById('selDeleteBtn');
      const jumpTopBtn = document.getElementById('jumpTopBtn');
      const archiveUnmarkedBtn = document.getElementById('archiveUnmarkedBtn');
      const rowCtxMenuEl = document.getElementById('rowCtxMenu');
      const textCtxMenuEl = document.getElementById('textCtxMenu');
      let ctxTargetId = 0;
      let textCtxValue = '';

      function setMsgTopActionsHtml(html) {
        if (!msgTopActionsEl) return;
        msgTopActionsEl.innerHTML = String(html || '');
      }

      function clearDraftPollTimer() {
        if (state.draftPollTimer) {
          clearTimeout(state.draftPollTimer);
          state.draftPollTimer = null;
        }
      }

      function clearAiInlinePollTimer() {
        if (state.aiInlinePollTimer) {
          clearTimeout(state.aiInlinePollTimer);
          state.aiInlinePollTimer = null;
        }
      }

      function setAiInlineBusy(nextBusy) {
        state.aiInlineBusy = Boolean(nextBusy);
        const aiBtn = document.querySelector('[data-action="ai_inline"]');
        if (aiBtn) {
          aiBtn.disabled = false;
          if (state.aiInlineBusy) aiBtn.dataset.busy = '1';
          else delete aiBtn.dataset.busy;
        }
        const saveBtn = document.querySelector('[data-action="composer_save"]');
        if (saveBtn) saveBtn.disabled = state.aiInlineBusy;
        const sendBtn = document.querySelector('[data-action="composer_send"]');
        if (sendBtn) {
          if (state.aiInlineBusy) {
            sendBtn.dataset.aiLocked = '1';
            sendBtn.disabled = true;
          } else {
            delete sendBtn.dataset.aiLocked;
            updateSendEnabled();
          }
        }
      }

      function setComposerSendBusy(nextBusy) {
        state.composerSendBusy = Boolean(nextBusy);
        const sendBtn = document.querySelector('[data-action="composer_send"]');
        if (sendBtn) {
          if (state.composerSendBusy) {
            sendBtn.dataset.sendingLocked = '1';
            sendBtn.disabled = true;
          } else {
            delete sendBtn.dataset.sendingLocked;
            updateSendEnabled();
          }
        }
        const saveBtn = document.querySelector('[data-action="composer_save"]');
        if (saveBtn) saveBtn.disabled = state.composerSendBusy || state.aiInlineBusy;
      }

      function setActiveFilterButton(filterName) {
        for (const b of document.querySelectorAll('[data-filter]')) {
          b.classList.toggle('primary', b.dataset && b.dataset.filter === filterName);
        }
      }
      setActiveFilterButton(state.filter);

      (function initSplitter(){
        if (!paneLeftEl || !paneRightEl || !splitterEl) return;
        const key = 'rm_split_leftw';

        function clamp(n, min, max) { return Math.max(min, Math.min(max, n)); }
        function isStackedLayout() {
          return Boolean(window.matchMedia && window.matchMedia('(max-width: 1100px)').matches);
        }
        function maxLeftWidth() {
          const totalW = paneLeftEl.parentElement ? paneLeftEl.parentElement.getBoundingClientRect().width : 980;
          return Math.max(320, totalW - 340);
        }
        function applyWidth(px) {
          const next = clamp(px, 320, maxLeftWidth());
          paneLeftEl.style.width = String(Math.round(next)) + 'px';
        }
        function applyResponsiveWidth() {
          if (isStackedLayout()) {
            paneLeftEl.style.width = '';
            return;
          }
          const rawSaved = Number(localStorage.getItem(key) || '');
          const fallback = paneLeftEl.getBoundingClientRect().width || 520;
          const next = Number.isFinite(rawSaved) && rawSaved > 0 ? rawSaved : fallback;
          applyWidth(next);
        }

        const saved = Number(localStorage.getItem(key) || '');
        if (Number.isFinite(saved) && saved > 0 && !isStackedLayout()) applyWidth(saved);
        else applyResponsiveWidth();

        splitterEl.addEventListener('dblclick', () => {
          localStorage.removeItem(key);
          applyResponsiveWidth();
        });

        splitterEl.addEventListener('pointerdown', (ev) => {
          if (isStackedLayout()) return;
          if (typeof ev.button === 'number' && ev.button !== 0) return;
          ev.preventDefault();
          try { splitterEl.setPointerCapture(ev.pointerId); } catch {}
          splitterEl.classList.add('dragging');
          document.body.style.userSelect = 'none';
          document.body.style.cursor = 'col-resize';

          const startX = ev.clientX;
          const startW = paneLeftEl.getBoundingClientRect().width;

          function onMove(e) {
            if (e.pointerId !== ev.pointerId) return;
            const dx = e.clientX - startX;
            applyWidth(startW + dx);
          }
          function onUp(e) {
            if (e.pointerId !== ev.pointerId) return;
            splitterEl.classList.remove('dragging');
            document.body.style.userSelect = '';
            document.body.style.cursor = '';
            const w = paneLeftEl.getBoundingClientRect().width;
            localStorage.setItem(key, String(Math.round(w)));
            try { splitterEl.releasePointerCapture(ev.pointerId); } catch {}
            splitterEl.removeEventListener('pointermove', onMove);
            splitterEl.removeEventListener('pointerup', onUp);
            splitterEl.removeEventListener('pointercancel', onUp);
          }
          splitterEl.addEventListener('pointermove', onMove);
          splitterEl.addEventListener('pointerup', onUp);
          splitterEl.addEventListener('pointercancel', onUp);
        });

        window.addEventListener('resize', applyResponsiveWidth);
      })();

      function updateSelectUi() {
        const count = state.selectedIds.size;
        if (selCountEl) selCountEl.textContent = String(count);
        const show = Boolean(state.selectMode || count > 0);
        if (paneLeftEl) paneLeftEl.classList.toggle('selectMode', show);
        if (selectBarEl) selectBarEl.style.display = show ? 'flex' : 'none';
        if (selectModeBtn) selectModeBtn.textContent = show ? 'Done' : 'Select';
        if (selDeleteBtn) selDeleteBtn.disabled = count === 0;
        if (selArchiveBtn) selArchiveBtn.disabled = count === 0;
        if (selClearBtn) selClearBtn.disabled = count === 0;
      }

      function clearSelection() {
        state.selectedIds.clear();
        for (const el of document.querySelectorAll('.rowSel')) {
          try { el.checked = false; } catch {}
          const row = el.closest && el.closest('.msgRow');
          if (row) row.classList.remove('picked');
        }
        updateSelectUi();
      }

      function selectAllVisible() {
        const rows = (state.rows || []).filter(matchesQuery);
        for (const r of rows) state.selectedIds.add(r.id);
        for (const el of document.querySelectorAll('.rowSel')) {
          const id = Number(el.dataset.id || '0');
          if (id && state.selectedIds.has(id)) {
            el.checked = true;
            const row = el.closest && el.closest('.msgRow');
            if (row) row.classList.add('picked');
          }
        }
        updateSelectUi();
      }

      function pruneSelection() {
        const keep = new Set((state.rows || []).map(r => r.id));
        for (const id of Array.from(state.selectedIds)) {
          if (!keep.has(id)) state.selectedIds.delete(id);
        }
        updateSelectUi();
      }

      if (selectModeBtn) {
        selectModeBtn.addEventListener('click', () => {
          state.selectMode = !state.selectMode;
          if (!state.selectMode && state.selectedIds.size === 0) updateSelectUi();
          else updateSelectUi();
        });
      }
      if (jumpTopBtn) {
        jumpTopBtn.addEventListener('click', () => {
          try { listEl.scrollTo({ top: 0, behavior: 'smooth' }); } catch { listEl.scrollTop = 0; }
        });
      }
      if (selAllBtn) selAllBtn.addEventListener('click', () => selectAllVisible());
      if (selClearBtn) selClearBtn.addEventListener('click', () => clearSelection());
      if (selArchiveBtn) selArchiveBtn.addEventListener('click', async () => {
        try {
          const ids = Array.from(state.selectedIds || []);
          if (!ids.length) return;
          if (!confirm('Archive ' + ids.length + ' selected messages?')) return;
          const out = await postJson('/messages/bulk-archive', { ids });
          clearSelection();
          await load();
          const archived = Number(out && out.archived ? out.archived : 0);
          const failedCount = out && Array.isArray(out.failed) ? out.failed.length : 0;
          const parts = [archived ? ('Archived: ' + archived) : 'No messages changed.'];
          if (out && Array.isArray(out.failed) && out.failed.length) {
            alert(parts.join('\\n') + '\\nFailed: ' + failedCount);
          } else {
            alert(parts.join('\\n'));
          }
        } catch (err) {
          alert(String(err && err.message ? err.message : err));
        }
      });
      if (selDeleteBtn) selDeleteBtn.addEventListener('click', async () => {
        try {
          const ids = Array.from(state.selectedIds || []);
          if (!ids.length) return;
          const inTrashView = state.filter === 'trash';
          if (!confirm(inTrashView ? ('Delete ' + ids.length + ' trashed messages permanently?') : ('Move ' + ids.length + ' messages to Trash?'))) return;
          const out = await postJson('/messages/bulk-delete', { ids });
          clearSelection();
          await load();
          const movedToTrash = Number(out && out.trashed ? out.trashed : 0);
          const permanentlyDeleted = Number(out && out.deleted ? out.deleted : 0);
          const failedCount = out && Array.isArray(out.failed) ? out.failed.length : 0;
          const parts = [];
          if (movedToTrash) parts.push('Moved to Trash: ' + movedToTrash);
          if (permanentlyDeleted) parts.push('Deleted permanently: ' + permanentlyDeleted);
          if (!parts.length) parts.push('No messages changed.');
          if (out && Array.isArray(out.failed) && out.failed.length) {
            alert(parts.join('\\n') + '\\nFailed: ' + failedCount);
          } else {
            alert(parts.join('\\n'));
          }
        } catch (err) {
          alert(String(err && err.message ? err.message : err));
        }
      });
      if (archiveUnmarkedBtn) archiveUnmarkedBtn.addEventListener('click', async () => {
        try {
          const ids = (state.rows || [])
            .filter(matchesQuery)
            .filter((row) => Number(row.is_pinned || 0) !== 1 && Number(row.is_priority || 0) !== 1)
            .map((row) => Number(row.id))
            .filter((id) => Number.isFinite(id) && id > 0);
          if (!ids.length) {
            alert('No unmarked messages to archive in this view.');
            return;
          }
          if (!confirm('Archive ' + ids.length + ' unmarked messages in this folder?')) return;
          const out = await postJson('/messages/bulk-archive', { ids });
          const archived = Number(out && out.archived ? out.archived : 0);
          const failedCount = out && Array.isArray(out.failed) ? out.failed.length : 0;
          await load();
          if (failedCount > 0) alert('Archived: ' + archived + '\\nFailed: ' + failedCount);
          else alert('Archived: ' + archived);
        } catch (err) {
          alert(String(err && err.message ? err.message : err));
        }
      });

      function fmtDate(ms) {
        if (!ms) return '';
        try { return new Date(ms).toLocaleString(); } catch { return ''; }
      }

      function fmtTimeShort(ms) {
        if (!ms) return '';
        try { return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); } catch { return ''; }
      }

      function dayLabel(ms) {
        if (!ms) return 'Earlier';
        const d = new Date(ms);
        const now = new Date();
        const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
        const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
        const diffDays = Math.round((today - start) / 86400000);
        if (diffDays === 0) return 'Today';
        if (diffDays === 1) return 'Yesterday';
        return d.toLocaleDateString();
      }

      function resolveFilterForSearchRow(row) {
        if (!row) return 'all';
        if (Number(row.is_archived || 0) === 1) return 'archived';
        const lane = String(row.recruiting_effective || '').trim().toLowerCase();
        if (lane === 'recruiting') return 'recruiting';
        const category = String(row.category || '').trim().toLowerCase();
        if (['invitation', 'notification', 'newsletter', 'mail', 'warmup', 'automated'].includes(category)) return category;
        if (lane === 'important') return 'important';
        return 'all';
      }

      function closeSearchOverlay() {
        state.globalSearchRows = [];
        state.globalSearchBusy = false;
        if (searchOverlayEl) {
          searchOverlayEl.setAttribute('hidden', 'hidden');
          searchOverlayEl.innerHTML = '';
        }
      }

      function renderSearchOverlay() {
        if (!searchOverlayEl) return;
        const q = String(state.q || '').trim();
        const rows = Array.isArray(state.globalSearchRows) ? state.globalSearchRows : [];
        if (!q || q.length < 2) {
          closeSearchOverlay();
          return;
        }
        searchOverlayEl.removeAttribute('hidden');
        if (state.globalSearchBusy) {
          searchOverlayEl.innerHTML = '<div class="searchEmpty">Searching all folders…</div>';
          return;
        }
        if (!rows.length) {
          searchOverlayEl.innerHTML = '<div class="searchEmpty">No matches across folders.</div>';
          return;
        }
        searchOverlayEl.innerHTML = rows
          .map((row) => {
            const sender = String(row.from_name || row.from_address || 'Unknown');
            const subject = String(row.subject || '(no subject)');
            const folder = String(resolveFilterForSearchRow(row));
            return (
              '<button class="searchResult" type="button" data-search-id="' + String(row.id) + '">' +
                '<div class="searchResultTop">' +
                  '<div class="searchResultTitle">' + escapeHtml(subject) + '</div>' +
                  '<div class="catPill">' + escapeHtml(folder) + '</div>' +
                '</div>' +
                '<div class="searchResultMeta">' +
                  escapeHtml(sender) + ' - ' + escapeHtml(fmtDate(row.date_ms) || '') +
                '</div>' +
              '</button>'
            );
          })
          .join('');
      }

      async function runGlobalSearch(q) {
        const trimmed = String(q || '').trim();
        if (!trimmed || trimmed.length < 2) {
          closeSearchOverlay();
          return;
        }
        state.globalSearchBusy = true;
        renderSearchOverlay();
        try {
          const out = await getJson('/messages/search?q=' + encodeURIComponent(trimmed));
          if (String(state.q || '').trim() !== trimmed) return;
          state.globalSearchRows = Array.isArray(out && out.rows) ? out.rows : [];
        } catch {
          if (String(state.q || '').trim() !== trimmed) return;
          state.globalSearchRows = [];
        } finally {
          if (String(state.q || '').trim() !== trimmed) return;
          state.globalSearchBusy = false;
          renderSearchOverlay();
        }
      }

      async function openSearchResultById(id) {
        const target = Number(id || 0);
        if (!target) return;
        const row = (state.globalSearchRows || []).find((r) => Number(r.id) === target);
        if (!row) return;
        state.q = '';
        if (qEl) qEl.value = '';
        closeSearchOverlay();
        state.filter = resolveFilterForSearchRow(row);
        state.selectMode = false;
        clearSelection();
        setActiveFilterButton(state.filter);
        await load();
        await loadMessage(target);
      }

      async function postJson(url, body) {
        const r = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body || {})
        });
        if (!r.ok) throw new Error(await r.text());
        return await r.json();
      }

      async function postMultipart(url, fields, filesInput) {
        const fd = new FormData();
        for (const [k, v] of Object.entries(fields || {})) {
          fd.append(String(k), String(v ?? ''));
        }
        if (filesInput && filesInput.files) {
          for (const f of filesInput.files) {
            fd.append('attachments', f, f.name || 'attachment');
          }
        }
        const r = await fetch(url, { method: 'POST', body: fd });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data && data.error ? data.error : ('request_failed_' + r.status));
        return data;
      }

      async function getJson(url) {
        const r = await fetch(url, { method: 'GET' });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data && data.error ? data.error : ('request_failed_' + r.status));
        return data;
      }

      async function loadJobTemplates() {
        try {
          const out = await getJson('/jobs/options');
          const rows = Array.isArray(out && out.rows) ? out.rows : [];
          state.jobTemplates = rows
            .map((r) => ({
              id: Number(r && r.id),
              name: String((r && r.name) || '').trim(),
              role_title: String((r && r.role_title) || '').trim(),
              subject_contains: String((r && r.subject_contains) || '').trim(),
            }))
            .filter((r) => Number.isFinite(r.id) && r.id > 0 && r.name);
        } catch {
          state.jobTemplates = [];
        }
      }

      function buildQuery() {
        const p = new URLSearchParams();
        if (state.filter === 'recruiting' || state.filter === 'important') p.set('lane', state.filter);
        else if (state.filter === 'priority') p.set('priority','1');
        else if (state.filter === 'pinned') p.set('pinned','1');
        else if (state.filter === 'all') p.set('all', '1');
        else if (['sent','archived','trash','invitation','notification','newsletter','mail','warmup','automated'].includes(state.filter)) p.set('category', state.filter);
        return p.toString() ? ('?' + p.toString()) : '';
      }

      function closeRulePanel() {
        const panel = document.getElementById('rulePanel');
        if (panel) panel.style.display = 'none';
      }

      function closeRolePicker() {
        const panel = document.getElementById('rolePicker');
        if (panel) panel.style.display = 'none';
      }

      function toggleRolePicker() {
        const panel = document.getElementById('rolePicker');
        if (!panel) return;
        const next = panel.style.display === 'none' || !panel.style.display;
        panel.style.display = next ? 'flex' : 'none';
      }

      async function openRulePanel() {
        const email = (state.selected && state.selected.from_address) ? String(state.selected.from_address) : '';
        if (!email) { alert('Missing sender email for this message.'); return; }
        const panel = document.getElementById('rulePanel');
        const emailEl = document.getElementById('ruleEmail');
        const catEl = document.getElementById('ruleCategory');
        const priEl = document.getElementById('rulePriority');
        if (!panel || !emailEl || !catEl || !priEl) { alert('Sender rule UI failed to load.'); return; }
        emailEl.textContent = email;
        panel.style.display = 'block';
        try {
          const out = await getJson('/sender-rules?email=' + encodeURIComponent(email));
          const row = out && out.row ? out.row : null;
          catEl.value = row && row.category_override ? String(row.category_override) : '';
          priEl.checked = Boolean(row && row.priority_override === 1);
        } catch (e) {
          catEl.value = '';
          priEl.checked = false;
        }
        try { panel.scrollIntoView({ block: 'nearest' }); } catch {}
      }

      function colorFor(s) {
        const str = String(s || '');
        let h = 0;
        for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
        const hue = h % 360;
        return 'hsl(' + hue + ' 70% 45%)';
      }

      function initials(nameOrEmail) {
        const s = String(nameOrEmail || '').trim();
        if (!s) return '?';
        const parts = s.replace(/<.*?>/g,'').trim().split(/\\s+/).filter(Boolean);
        const a = parts[0] || s;
        const b = parts.length > 1 ? parts[parts.length - 1] : '';
        const i1 = (a[0] || '?').toUpperCase();
        const i2 = (b[0] || '').toUpperCase();
        return (i1 + i2).slice(0,2);
      }

      function firstNameFromDisplayName(raw) {
        const text = String(raw || '').trim().replace(/\\s+/g, ' ');
        if (!text) return '';
        const token = String(text.split(' ')[0] || '').replace(/[^a-zA-Z'-]/g, '');
        return token.length >= 2 ? token.slice(0, 40) : '';
      }

      function quickReplyBody(kind) {
        const selected = state.selected || {};
        const firstName = firstNameFromDisplayName(selected.from_name);
        const hello = 'Hi' + (firstName ? (' ' + firstName) : '') + ',\\n\\n';
        if (kind === 'c') return hello + "Can't wait to chat soon.\\n\\nBest,";
        if (kind === 'l') return hello + "Looking forward to it.\\n\\nBest,";
        if (kind === 'k') {
          if (globalCalendarLink) {
            return hello + "Here’s my calendar link: " + globalCalendarLink + "\\n\\nFeel free to pick any time that works.\\n\\nBest,";
          }
          return hello + "Feel free to share a couple of times that work for you and I can confirm one.\\n\\nBest,";
        }
        return hello + "Thanks, sounds good.\\n\\nBest,";
      }

      // Clean up ugly text artifacts from HTML->text conversions (esp. image alt text + tracking links).
      // We keep the app text-only for privacy/simplicity, but we don't want the email to start with "Logo [http...]".
      function cleanEmailTextForUi(text) {
        let s = String(text || '').replace(/\\r\\n/g, '\\n');
        const lines = s.split('\\n');
        const out = [];
        const maxScan = Math.min(lines.length, 12); // only clean the top of the email

        function isImagePlaceholderLine(line) {
          const l = String(line || '').trim();
          if (!l) return false;
          // e.g. "[http://site.com/logo.png]http://tracking..."
          if (/^\\[https?:\\/\\/[^\\]]+\\.(png|jpe?g|gif|webp)(\\?[^\\]]*)?\\]/i.test(l)) return true;
          // e.g. "Logo: http://...png" or standalone image URL
          if (/https?:\\/\\/\\S+\\.(png|jpe?g|gif|webp)(\\?\\S+)?/i.test(l) && l.length < 220) return true;
          return false;
        }

        function isTrackingClickLine(line) {
          const l = String(line || '').trim();
          if (!l) return false;
          if (/https?:\\/\\/\\S+\\/ls\\/click\\?/i.test(l)) return true;
          return false;
        }

        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] ?? '';
          if (i < maxScan) {
            if (isTrackingClickLine(line)) continue;
            // If we see an image placeholder line, also drop a preceding "Alt text" line like "Paraform logo".
            if (isImagePlaceholderLine(line)) {
              const prev = out.length ? out[out.length - 1] : '';
              if (prev && String(prev).trim().length <= 40) {
                // Remove the short previous line if it looks like an image label.
                out.pop();
              }
              continue;
            }
            // Drop standalone short alt-text lines if the next line is an image placeholder.
            if (String(line).trim().length <= 40 && isImagePlaceholderLine(lines[i + 1] || '')) continue;
          }
          out.push(line);
        }

        // Trim leading empty lines after cleanup.
        let j = 0;
        while (j < out.length && !String(out[j]).trim()) j++;
        return out.slice(j).join('\\n').trim();
      }

      function cleanPreviewText(text) {
        const s = String(text || '').replace(/\\s+/g,' ').trim();
        // Remove common "logo [http...]" artifacts from previews.
        return s.replace(/\\blogo\\b\\s*\\[https?:\\/\\/[^\\]]+\\]/ig, '').replace(/\\[https?:\\/\\/[^\\]]+\\]/g, '').trim();
      }

      function linkifyEscapedHtml(escapedText) {
        const urlRe = /((?:https?:\\/\\/|www\\.)[^\\s<]+)/ig;
        return String(escapedText || '').replace(urlRe, (raw) => {
          let display = String(raw || '');
          let href = display;
          let trailing = '';
          while (/[),.!?:;]$/.test(href)) {
            trailing = href.slice(-1) + trailing;
            href = href.slice(0, -1);
            display = display.slice(0, -1);
          }
          if (!/^https?:\\/\\//i.test(href)) href = 'https://' + href;
          const safeHref = String(href).replace(/"/g, '%22');
          return '<a href=\"' + safeHref + '\" target=\"_blank\" rel=\"noopener noreferrer\">' + display + '</a>' + trailing;
        });
      }

      function formatMessageBodyHtml(text) {
        const cleaned = cleanEmailTextForUi(text || '') || '(no text body)';
        const escaped = escapeHtml(cleaned);
        return linkifyEscapedHtml(escaped).replace(/\\n/g, '<br>');
      }

      function parseMessageAttachments(raw) {
        if (!raw) return [];
        try {
          const arr = JSON.parse(String(raw));
          if (!Array.isArray(arr)) return [];
          return arr.map((x, idx) => ({
            idx: Number(idx),
            filename: String(x && x.filename ? x.filename : ('attachment-' + String(Number(idx) + 1))),
            content_type: String(x && x.content_type ? x.content_type : 'application/octet-stream'),
            size: Number(x && Number.isFinite(Number(x.size)) ? Number(x.size) : 0),
            disposition: String(x && x.disposition ? x.disposition : 'attachment'),
            content_id: x && x.content_id ? String(x.content_id) : '',
            cid: x && x.cid ? String(x.cid) : '',
            related: Boolean(x && x.related),
            inline: Boolean(x && x.inline),
          }));
        } catch {
          return [];
        }
      }

      function normalizeCid(value) {
        return String(value || '').trim().replace(/^<+|>+$/g, '').toLowerCase();
      }

      function sanitizeHtmlUrl(raw, kind) {
        const value = String(raw || '').trim();
        if (!value) return '';
        if (kind === 'href') {
          if (/^(https?:|mailto:|tel:)/i.test(value)) return value;
          return '';
        }
        if (/^(https?:|data:image\\/)/i.test(value)) return value;
        return '';
      }

      function sanitizeMessageHtml(rawHtml, messageId, attachments) {
        const html = String(rawHtml || '').trim();
        if (!html) return '';
        if (typeof DOMParser === 'undefined') return '';

        const parser = new DOMParser();
        const doc = parser.parseFromString(html, 'text/html');
        for (const bad of doc.querySelectorAll('script,iframe,object,embed,link,meta,base,form,input,button,textarea,select,svg,math')) {
          bad.remove();
        }

        const attachmentByCid = new Map();
        for (const att of attachments || []) {
          const cidA = normalizeCid(att && att.cid ? att.cid : '');
          const cidB = normalizeCid(att && att.content_id ? att.content_id : '');
          if (cidA) attachmentByCid.set(cidA, att);
          if (cidB) attachmentByCid.set(cidB, att);
        }

        const nodes = doc.body ? doc.body.querySelectorAll('*') : [];
        for (const el of nodes) {
          const tag = String(el.tagName || '').toLowerCase();
          const attrs = Array.from(el.attributes || []);
          for (const attr of attrs) {
            const name = String(attr.name || '').toLowerCase();
            const value = String(attr.value || '');
            if (!name) continue;
            if (name.startsWith('on')) {
              el.removeAttribute(attr.name);
              continue;
            }
            if (name === 'srcset') {
              el.removeAttribute(attr.name);
              continue;
            }
            if (name === 'href') {
              const safeHref = sanitizeHtmlUrl(value, 'href');
              if (!safeHref) {
                el.removeAttribute(attr.name);
              } else {
                el.setAttribute('href', safeHref);
                el.setAttribute('target', '_blank');
                el.setAttribute('rel', 'noopener noreferrer nofollow');
              }
              continue;
            }
            if (name === 'src') {
              const cidMatch = value.match(/^cid:(.+)$/i);
              if (cidMatch) {
                const key = normalizeCid(cidMatch[1]);
                const att = key ? attachmentByCid.get(key) : null;
                if (att && Number.isFinite(Number(att.idx))) {
                  el.setAttribute('src', '/messages/' + String(messageId) + '/attachments/' + String(att.idx));
                  if (tag === 'img') {
                    el.setAttribute('loading', 'lazy');
                    el.setAttribute('referrerpolicy', 'no-referrer');
                  }
                } else {
                  el.removeAttribute(attr.name);
                }
                continue;
              }
              const safeSrc = sanitizeHtmlUrl(value, 'src');
              if (!safeSrc) {
                el.removeAttribute(attr.name);
              } else {
                el.setAttribute('src', safeSrc);
                if (tag === 'img') {
                  el.setAttribute('loading', 'lazy');
                  el.setAttribute('referrerpolicy', 'no-referrer');
                }
              }
              continue;
            }
          }
          if (tag === 'img' && !el.getAttribute('src')) el.remove();
        }
        return doc.body ? String(doc.body.innerHTML || '').trim() : '';
      }

      function formatAttachmentSize(size) {
        const n = Number(size);
        if (!Number.isFinite(n) || n <= 0) return '';
        if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1).replace(/\\.0$/, '') + ' MB';
        if (n >= 1024) return Math.round(n / 1024) + ' KB';
        return String(Math.round(n)) + ' B';
      }

      function renderAttachmentList(messageId, attachments) {
        if (!Number.isFinite(Number(messageId)) || Number(messageId) <= 0) return '';
        const rows = Array.isArray(attachments) ? attachments : [];
        if (!rows.length) return '';
        return (
          '<div class="attachList">' +
          rows
            .map((att, idx) => {
              const index = Number.isFinite(Number(att && att.idx)) ? Number(att.idx) : idx;
              const name = String(att && att.filename ? att.filename : ('attachment-' + String(index + 1)));
              const size = formatAttachmentSize(att && att.size ? att.size : 0);
              const inlineTag = Boolean(att && att.inline) ? ' inline' : '';
              const meta = (size ? (' • ' + size) : '') + inlineTag;
              const href = '/messages/' + String(messageId) + '/attachments/' + String(index) + '?download=1';
              return '<a class="attachItem" target="_blank" rel="noopener noreferrer" href="' + escapeAttr(href) + '">' + escapeHtml(name + meta) + '</a>';
            })
            .join('') +
          '</div>'
        );
      }

      function renderMessageBodyContent(m) {
        const messageId = Number(m && m.id ? m.id : 0);
        const attachments = parseMessageAttachments(m && m.attachments_json ? m.attachments_json : null);
        const htmlBody = String(m && m.html_body ? m.html_body : '').trim();
        const textBody = String(m && m.text_body ? m.text_body : '');
        const cleanedText = cleanEmailTextForUi(textBody).trim();

        let bodyHtml = '';
        let rich = false;
        if (htmlBody) {
          const safeHtml = sanitizeMessageHtml(htmlBody, messageId, attachments);
          if (safeHtml) {
            bodyHtml = safeHtml;
            rich = true;
          }
        }
        if (!bodyHtml && cleanedText) bodyHtml = formatMessageBodyHtml(cleanedText);
        if (!bodyHtml && attachments.length) bodyHtml = '<div class="muted">This email has attachments but no message body.</div>';
        if (!bodyHtml) bodyHtml = '<div class="muted">(no message body)</div>';

        return {
          bodyHtml,
          rich,
          attachmentsHtml: renderAttachmentList(messageId, attachments),
        };
      }

      function fitReaderRichContent() {
        const body = readerEl && readerEl.querySelector ? readerEl.querySelector('.readerBody.rich') : null;
        if (!body) return;
        const available = Math.max(0, Number(body.clientWidth || 0) - 6);
        if (!available) return;

        const nodes = body.querySelectorAll('table, tr, td, th, div, section, article, img');
        for (const el of nodes) {
          const tag = String(el.tagName || '').toLowerCase();
          if (tag === 'img') {
            el.style.maxWidth = '100%';
            el.style.height = 'auto';
            continue;
          }

          const widthAttrRaw = String(el.getAttribute('width') || '').trim();
          const widthAttr = Number.parseFloat(widthAttrRaw);
          const hasWideAttr = Number.isFinite(widthAttr) && widthAttr > available;
          const styleWidth = String(el.style && el.style.width ? el.style.width : '').trim();
          const pxMatch = styleWidth.match(/^([0-9.]+)px$/i);
          const hasWidePxStyle = Boolean(pxMatch) && Number(pxMatch[1]) > available;
          const overflowed = Number(el.scrollWidth || 0) > (available + 2);

          if (!(hasWideAttr || hasWidePxStyle || overflowed)) continue;

          if (tag === 'table') {
            el.style.width = '100%';
            el.style.maxWidth = '100%';
            if (el.style.minWidth) el.style.minWidth = '';
            continue;
          }

          if (tag === 'td' || tag === 'th' || tag === 'tr') {
            if (hasWidePxStyle) el.style.width = 'auto';
            el.style.maxWidth = '100%';
            continue;
          }

          if (hasWidePxStyle || hasWideAttr) el.style.width = '100%';
          el.style.maxWidth = '100%';
          if (el.style.minWidth && /px$/i.test(String(el.style.minWidth))) el.style.minWidth = '';
        }

        body.scrollLeft = 0;
      }

      function selectedJobTemplateId() {
        const messageId = Number(state.selectedId || 0);
        if (!messageId) return null;
        const v = Number(state.jobOverrideByMessageId[String(messageId)] || 0);
        return Number.isFinite(v) && v > 0 ? v : null;
      }

      function renderJobTemplateOptions(selectedId) {
        const current = Number(selectedId || 0);
        const rows = Array.isArray(state.jobTemplates) ? state.jobTemplates : [];
        const base = '<option value=\"\">Auto-detect role</option>';
        const rest = rows
          .map((r) => {
            const id = Number(r.id);
            const sel = id === current ? ' selected' : '';
            const roleTitle = String(r.role_title || '').trim();
            const labelCore = roleTitle ? (r.name + ' - ' + roleTitle) : r.name;
            const label = r.subject_contains ? (labelCore + ' - ' + r.subject_contains) : labelCore;
            return '<option value=\"' + String(id) + '\"' + sel + '>' + escapeHtml(label) + '</option>';
          })
          .join('');
        return base + rest;
      }

      function matchesQuery(m) {
        const q = state.q.trim().toLowerCase();
        if (!q) return true;
        const hay = ((m.from_name||'') + ' ' + (m.from_address||'') + ' ' + (m.subject||'')).toLowerCase();
        return hay.includes(q);
      }

      function normalizeThreadSubject(subject) {
        return String(subject || '')
          .toLowerCase()
          .replace(/^(?:\\s*(?:re|fw|fwd)\\s*[:\\-]\\s*)+/i, '')
          .replace(/\\s+/g, ' ')
          .trim();
      }

      function threadCollapseKey(m) {
        const accountId = String(m && m.account_id ? m.account_id : '').trim().toLowerCase();
        const sender = String(m && m.from_address ? m.from_address : '').trim().toLowerCase();
        const subject = normalizeThreadSubject(m && m.subject ? m.subject : '');
        if (!accountId || !sender || !subject) return '';
        return accountId + '|' + sender + '|' + subject;
      }

      function collapseThreadRows(rows) {
        const out = [];
        const byKey = new Map();
        for (const row of rows || []) {
          const rowId = Number(row && row.id ? row.id : 0);
          const key = threadCollapseKey(row);
          if (!key) {
            out.push({ ...row, thread_count: 1, thread_ids: rowId ? [rowId] : [] });
            continue;
          }
          const existing = byKey.get(key);
          if (existing) {
            existing.thread_count = Number(existing.thread_count || 1) + 1;
            if (!Array.isArray(existing.thread_ids)) existing.thread_ids = [];
            if (rowId) existing.thread_ids.push(rowId);
            continue;
          }
          const next = { ...row, thread_count: 1, thread_ids: rowId ? [rowId] : [] };
          byKey.set(key, next);
          out.push(next);
        }
        return out;
      }

      function prepareRowsForRender(rows) {
        return collapseThreadRows(rows);
      }

      function renderList(rows) {
        let filtered = rows.filter(matchesQuery);

        // Always lift pinned/priority to the top of the list (Spark-style sections).
        const pinned = filtered.filter(r => r.is_pinned === 1);
        const priority = filtered.filter(r => r.is_priority === 1 && r.is_pinned !== 1);
        const rest = filtered.filter(r => r.is_pinned !== 1 && r.is_priority !== 1);

        const blocks = [];
        if (pinned.length) {
          blocks.push('<div class="sectionHdr"><span style="color:var(--accent);font-weight:900;">Follow up - ' + pinned.length + '</span></div>');
          blocks.push(pinned.map(renderRow).join(''));
        }
        if (priority.length) {
          blocks.push('<div class="sectionHdr"><span style="color:var(--warn);font-weight:900;">Priority - ' + priority.length + '</span></div>');
          blocks.push(priority.map(renderRow).join(''));
        }

        // Group remaining by day
        const groups = new Map();
        for (const r of rest) {
          const key = dayLabel(r.date_ms);
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(r);
        }
        for (const [k, arr] of groups.entries()) {
          // The top bar already shows "Today - N" so we don't need a redundant header.
          if (k !== 'Today') blocks.push('<div class="sectionHdr">' + escapeHtml(k) + '</div>');
          blocks.push(arr.map(renderRow).join(''));
        }

        if (!blocks.length) {
          listEl.innerHTML = '<div class="empty">No messages match your filters.</div>';
          state.hoveredId = null;
          return;
        }
        listEl.innerHTML = blocks.join('');
        if (state.hoveredId && !listEl.querySelector('.msgRow[data-id="' + String(state.hoveredId) + '"]')) {
          state.hoveredId = null;
        }
      }

      function renderRow(m) {
        const sender = (m.from_name || m.from_address || 'Unknown');
        const subj = m.subject || '(no subject)';
        const prev = cleanPreviewText(m.text_preview || '');
        const toSummary = summarizeToRecipients(m && m.to_json ? m.to_json : null);
        const bg = colorFor(m.from_address || m.from_name || '');
        const sel = (state.selectedId === m.id) ? 'selected' : '';
        const hot = (state.hoveredId === m.id) ? 'hot' : '';
        const picked = (state.selectedIds && state.selectedIds.has && state.selectedIds.has(m.id)) ? 'picked' : '';
        const checked = picked ? 'checked' : '';
        const isPin = m.is_pinned === 1;
        const isPri = m.is_priority === 1;
        const time = isPin ? fmtDate(m.date_ms) : fmtTimeShort(m.date_ms);
        const threadCount = Math.max(1, Number(m.thread_count || 1));
        return \`
          <div class="msgRow \${sel} \${hot} \${picked}" data-id="\${m.id}">
            <div class="avatarWrap">
              <input class="rowSel" type="checkbox" data-id="\${m.id}" \${checked} />
              <div class="avatar" style="background:\${bg}">\${escapeHtml(initials(sender))}</div>
            </div>
            <div class="rowMain">
              <div class="rowTop">
                <div class="sender">\${escapeHtml(sender)}</div>
              </div>
              <div class="rowMid">
                <div class="subject">\${escapeHtml(subj)}</div>
                <span class="catPill">\${escapeHtml(m.category || 'mail')}</span>
                \${threadCount > 1 ? ('<span class="catPill" title="Messages in thread">x' + String(threadCount) + '</span>') : ''}
              </div>
              <div class="preview">\${escapeHtml(prev || '')}</div>
              \${toSummary ? '<div class="toSummary">' + escapeHtml(toSummary) + '</div>' : ''}
            </div>
            <div class="rowRight">
              <div class="rowRightTop">
                <div class="time">\${escapeHtml(time)}</div>
              </div>
              <div class="badges">
                \${isPri ? '<span class="badge pri" title="Priority"></span>' : '<span class="badge" style="opacity:0.35"></span>'}
                \${isPin ? '<span class="badge pin" title="Follow up"></span>' : '<span class="badge" style="opacity:0.35"></span>'}
              </div>
            </div>
          </div>
        \`;
      }

      function parseAddressJson(raw) {
        return parseAddressObjects(raw).map((x) => x.address);
      }

      function parseAddressObjects(raw) {
        if (!raw) return [];
        try {
          const arr = JSON.parse(String(raw));
          if (!Array.isArray(arr)) return [];
          return arr
            .map((x) => ({
              name: String(x && x.name ? x.name : '').trim(),
              address: String(x && x.address ? x.address : '').trim().toLowerCase(),
            }))
            .filter((x) => Boolean(x.address));
        } catch {
          return [];
        }
      }

      function summarizeToRecipients(raw) {
        const to = parseAddressObjects(raw);
        if (!to.length) return '';
        const shown = to.slice(0, 2).map((x) => x.name || x.address);
        const extra = to.length > shown.length ? (' +' + String(to.length - shown.length)) : '';
        return 'To: ' + shown.join(', ') + extra;
      }

      function fullToRecipients(raw) {
        const to = parseAddressObjects(raw);
        if (!to.length) return '';
        const shown = to.slice(0, 4).map((x) => (x.name ? (x.name + ' <' + x.address + '>') : x.address));
        const extra = to.length > shown.length ? (' +' + String(to.length - shown.length)) : '';
        return shown.join(', ') + extra;
      }

      function parseHeadersJsonSafe(raw) {
        if (!raw) return {};
        try {
          const h = JSON.parse(String(raw));
          return (h && typeof h === 'object' && !Array.isArray(h)) ? h : {};
        } catch {
          return {};
        }
      }

      function headerValue(headers, key) {
        const v = headers[String(key || '').toLowerCase()];
        if (!v) return '';
        return Array.isArray(v) ? v.map((x) => String(x || '')).join(', ') : String(v);
      }

      function extractEmails(text) {
        const out = [];
        const seen = new Set();
        const re = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}/ig;
        const s = String(text || '');
        let m = null;
        while ((m = re.exec(s))) {
          const email = String(m[0] || '').toLowerCase();
          if (!email || seen.has(email)) continue;
          seen.add(email);
          out.push(email);
        }
        return out;
      }

      function classifyRecipientVisibility(m) {
        if (String(m && m.category ? m.category : '').trim().toLowerCase() === 'sent') {
          return { label: 'Sent by you', cls: 'to' };
        }
        const accountEmail = String(m && m.account_email ? m.account_email : '').trim().toLowerCase();
        if (!accountEmail) return { label: 'Recipient unknown', cls: 'unknown' };

        const toAddrs = parseAddressJson(m ? m.to_json : null);
        let ccAddrs = parseAddressJson(m ? m.cc_json : null);
        const headers = parseHeadersJsonSafe(m ? m.headers_json : null);

        if (!ccAddrs.length) {
          const ccHdr = headerValue(headers, 'cc');
          ccAddrs = extractEmails(ccHdr);
        }

        if (toAddrs.includes(accountEmail)) return { label: 'Direct to you', cls: 'to' };
        if (ccAddrs.includes(accountEmail)) return { label: "CC'd you", cls: 'cc' };

        const deliverySignals = [
          headerValue(headers, 'delivered-to'),
          headerValue(headers, 'x-original-to'),
          headerValue(headers, 'envelope-to'),
          headerValue(headers, 'x-envelope-to'),
          headerValue(headers, 'received'),
        ]
          .join('\\n')
          .toLowerCase();

        if (deliverySignals.includes(accountEmail)) return { label: "BCC likely", cls: 'bcc' };
        if (!toAddrs.length && !ccAddrs.length) return { label: 'Recipient hidden', cls: 'unknown' };
        return { label: 'Not addressed to you', cls: 'unknown' };
      }

      function renderReader(m) {
        if (!m) {
          setMsgTopActionsHtml('');
          setAiInlineBusy(false);
          clearAiInlinePollTimer();
          readerEl.innerHTML = '<div class="muted">Select a message on the left.</div>';
          return;
        }
        const senderAddress = m.from_address || 'Unknown';
        const sender = (m.from_name ? (m.from_name + ' <' + senderAddress + '>') : senderAddress);
        const toText = fullToRecipients(m ? m.to_json : null) || 'Recipient hidden';
        const subj = m.subject || '(no subject)';
        const renderedBody = renderMessageBodyContent(m);
        const recipientInfo = classifyRecipientVisibility(m);
        const aiEnabled = ${JSON.stringify(Boolean(getOpenAIKey()))};
        const isSent = String(m.category || '').trim().toLowerCase() === 'sent';
        const isTrashed = Number(m.is_trashed || 0) === 1;
        const pinCls = (m.is_pinned === 1) ? 'onPin' : '';
        const priCls = (m.is_priority === 1) ? 'onPri' : '';
        const archiveCls = (m.is_archived === 1) ? 'onArchive' : '';
        const lane = String(m.recruiting_effective || 'important').toLowerCase() === 'recruiting' ? 'recruiting' : 'important';
        const laneSource = m.recruiting_override ? 'Manual' : 'Auto';
        const laneRootClass = lane === 'recruiting' ? 'laneRecruiting' : 'laneImportant';
        const selectedTemplateId = Number(state.jobOverrideByMessageId[String(m.id)] || 0);
        const jobOptionsHtml = renderJobTemplateOptions(selectedTemplateId);
        const toolbarHtml = isSent ? '' : \`
          <div class="msgToolbar" role="toolbar" aria-label="Message actions">
            <button class="tIcon primary" data-action="ai_inline" title="AI draft" aria-label="AI draft">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 8l1.5 4.5L18 14l-4.5 1.5L12 20l-1.5-4.5L6 14l4.5-1.5L12 8z"></path>
                <path d="M5 3l1 3 3 1-3 1-1 3-1-3-3-1 3-1 1-3z"></path>
                <path d="M19 3l.8 2.4L22 6l-2.2.6L19 9l-.8-2.4L16 6l2.2-.6L19 3z"></path>
              </svg>
            </button>
            <button class="tIcon" data-action="open_compose" title="Open in window" aria-label="Open in window">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M14 3h7v7"></path>
                <path d="M10 14L21 3"></path>
                <path d="M21 14v7H3V3h7"></path>
              </svg>
            </button>
            <button class="tIcon" data-action="sender_rule" title="Tag sender (remember for future)" aria-label="Tag sender">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M20.59 13.41 11 3H4v7l9.59 9.59a2 2 0 0 0 2.82 0l4.18-4.18a2 2 0 0 0 0-2.82z"></path>
                <path d="M7 7h.01"></path>
              </svg>
            </button>
            <button class="tIcon" data-action="role_picker_toggle" title="Choose role context" aria-label="Choose role context">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <rect x="3" y="7" width="18" height="13" rx="2"></rect>
                <path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
              </svg>
            </button>
            <button class="tIcon \${pinCls}" data-action="pin_selected" title="Follow up" aria-label="Follow up">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 17v5"></path>
                <path d="M9 3h6l1 7 3 3H5l3-3 1-7z"></path>
              </svg>
            </button>
            <button class="tIcon \${priCls}" data-action="priority_selected" title="Priority" aria-label="Priority">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 2l3 7h7l-5.5 4 2.5 7-7-4.5L5 20l2.5-7L2 9h7z"></path>
              </svg>
            </button>
            <button class="tIcon \${archiveCls}" data-action="archive_selected" title="\${isTrashed ? 'Restore from Trash' : (archiveCls ? 'Unarchive' : 'Archive')}" aria-label="\${isTrashed ? 'Restore from Trash' : 'Archive'}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <rect x="3" y="4" width="18" height="4" rx="1"></rect>
                <rect x="4" y="8" width="16" height="12" rx="2"></rect>
                <path d="M10 13h4"></path>
              </svg>
            </button>
            <button class="tIcon danger" data-action="delete_selected" title="\${isTrashed ? 'Delete permanently' : 'Move to Trash'}" aria-label="\${isTrashed ? 'Delete permanently' : 'Move to Trash'}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M3 6h18"></path><path d="M8 6V4h8v2"></path><path d="M6 6l1 16h10l1-16"></path>
              </svg>
            </button>
            <button class="tIcon danger" data-action="block_selected" title="Block sender" aria-label="Block sender">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="9"></circle><path d="M7 7l10 10"></path>
              </svg>
            </button>
          </div>
        \`;
        setMsgTopActionsHtml(toolbarHtml);
        readerEl.innerHTML = \`
          <div class="\${laneRootClass}">
          \${isSent ? '' : \`
          <div class="rulePanel" id="rulePanel" style="display:none;">
            <div class="ruleTitle">Tag this sender (applies to future emails)</div>
            <div class="ruleSub" id="ruleEmail">Loading…</div>
            <div class="ruleGrid">
              <div>
                <div class="ruleLabel">Default category</div>
                <select id="ruleCategory">
                  <option value="">No default</option>
                  <option value="mail">Mail</option>
                  <option value="warmup">Warmup emails</option>
                  <option value="automated">Automated emails</option>
                  <option value="newsletter">Newsletter</option>
                  <option value="notification">Notifications</option>
                  <option value="invitation">Invitations</option>
                </select>
              </div>
              <div class="ruleCheck">
                <label style="margin-top:0;">
                  <input type="checkbox" id="rulePriority" style="width:auto;margin-right:8px;" />
                  Always mark as Priority
                </label>
              </div>
            </div>
            <div style="margin-top:10px;">
              <div class="ruleLabel">Lane</div>
              <div class="laneMeta" style="margin-bottom:8px;">
                <span class="lanePill \${lane}">\${lane === 'recruiting' ? 'Recruiting' : 'Important'}</span>
                <span>\${laneSource}</span>
              </div>
              <div class="laneButtons">
                <button class="btn" data-action="lane_to_recruiting" type="button">Move to Recruiting</button>
                <button class="btn" data-action="lane_to_important" type="button">Move to Important</button>
                <button class="btn" data-action="lane_to_auto" type="button">Auto</button>
              </div>
            </div>
            <div class="ruleBtns">
              <button class="btn" data-action="rule_cancel" type="button">Cancel</button>
              <button class="btn" data-action="rule_clear" type="button">Clear rule</button>
              <button class="btn primary" data-action="rule_save" type="button">Save</button>
            </div>
          </div>
          \`}

          <div class="msgHeader">
            <div class="msgHeadRow">
              <div class="msgSubject">\${escapeHtml(subj)}</div>
            </div>
            <div class="msgMetaRow">
              <span class="msgFrom">\${escapeHtml(sender)}</span>
              <span class="recipientBadge \${escapeHtml(recipientInfo.cls)}">\${escapeHtml(recipientInfo.label)}</span>
              <span class="msgDot">•</span>
              <span class="msgDate">\${escapeHtml(fmtDate(m.date_ms))}</span>
            </div>
            <div class="msgToEmail">To: \${escapeHtml(toText)}</div>
            <div class="msgFromEmail">Sender email: \${escapeHtml(senderAddress)}</div>
          </div>
          \${isSent ? '' : \`
          <div class="rolePicker" id="rolePicker" style="display:none;">
            <label for="jobOverrideSelect">Role</label>
            <select id="jobOverrideSelect">
              \${jobOptionsHtml}
            </select>
          </div>
          \`}

          <div class="readerBody \${renderedBody.rich ? 'rich' : ''}">\${renderedBody.bodyHtml}</div>
          \${renderedBody.attachmentsHtml}

          \${isSent ? '' : \`
          <div class="composer" id="composer">
            <div class="composerRow">
              <textarea id="composerText" placeholder="Your draft reply appears here..." rows="\${lane === 'recruiting' ? '10' : '6'}"></textarea>
              <input id="composerFiles" type="file" multiple style="display:none;" />
            </div>
            <div class="quickSnippets" aria-label="Quick replies">
              <button class="quickChip" data-action="quick_reply_c" title="Can't wait to chat soon">C</button>
              <button class="quickChip" data-action="quick_reply_l" title="Looking forward to it">L</button>
              <button class="quickChip" data-action="quick_reply_k" title="Share calendar link">K</button>
              <button class="quickChip" data-action="quick_reply_t" title="Thanks, sounds good">T</button>
            </div>
            <div class="composerFoot">
              <div class="composerActions">
                <button class="btn" data-action="composer_save">Save draft</button>
                <button class="attachBtn" data-action="composer_attach" aria-label="Add attachments" title="Add attachments">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M21.44 11.05l-8.49 8.49a5 5 0 01-7.07-7.07l8.49-8.49a3.5 3.5 0 114.95 4.95l-8.49 8.49a2 2 0 11-2.83-2.83l7.78-7.78"></path>
                  </svg>
                </button>
                <button class="sendCircle" data-action="composer_send" aria-label="Send" title="Send">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M22 2L11 13"></path>
                    <path d="M22 2l-7 20-4-9-9-4 20-7z"></path>
                  </svg>
                </button>
              </div>
              <div class="composerMeta">
                <div class="composerHint" id="filesHint" style="display:none;"></div>
                <div class="composerHint" id="aiHint" style="display:none;"></div>
              </div>
            </div>
            \${!aiEnabled ? '<div class="muted" style="margin-top:10px;">AI draft is not configured yet. Go to <a href=\"/setup\">Setup</a> and add your OpenAI API key.</div>' : ''}
          </div>
          \`}
          </div>
        \`;
        fitReaderRichContent();
        setTimeout(() => fitReaderRichContent(), 120);
        setTimeout(() => fitReaderRichContent(), 650);
      }

      window.addEventListener('resize', () => {
        setTimeout(() => fitReaderRichContent(), 40);
      });

      function setDraftHint(text) {
        const hint = document.getElementById('aiHint');
        if (!hint) return;
        const value = String(text || '').trim();
        if (!value) {
          hint.style.display = 'none';
          hint.textContent = '';
          return;
        }
        hint.style.display = 'block';
        hint.textContent = value;
      }

      async function pollAiDraftJob(opts) {
        const jobId = Number(opts && opts.jobId ? opts.jobId : 0);
        const selectedIdAtStart = Number(opts && opts.selectedId ? opts.selectedId : 0);
        const runSeq = Number(opts && opts.runSeq ? opts.runSeq : 0);
        if (!jobId || !selectedIdAtStart) return;
        let out = null;
        try {
          out = await getJson('/ai/reply-draft-jobs/' + jobId);
        } catch (err) {
          if (runSeq === Number(state.aiInlineRunSeq || 0) && Number(state.selectedId || 0) === selectedIdAtStart) {
            setDraftHint('AI draft failed. Please retry.');
            setAiInlineBusy(false);
          }
          return;
        }
        if (runSeq !== Number(state.aiInlineRunSeq || 0) || Number(state.selectedId || 0) !== selectedIdAtStart) return;
        const status = String(out && out.status ? out.status : '');
        const phase = String(out && out.phase ? out.phase : '');
        const progress = String(out && out.progress_text ? out.progress_text : '');
        if (status === 'pending' || status === 'running') {
          setDraftHint(progress || (phase ? (phase.replace(/_/g, ' ') + '...') : 'Generating draft...'));
          clearAiInlinePollTimer();
          state.aiInlinePollTimer = setTimeout(() => {
            void pollAiDraftJob({ jobId, selectedId: selectedIdAtStart, runSeq });
          }, 850);
          return;
        }
        clearAiInlinePollTimer();
        if (status === 'completed' && out && out.result) {
          const result = out.result;
          const ta = document.getElementById('composerText');
          const nextText = String(result.text || '');
          if (ta) ta.value = nextText;
          updateSendEnabled();
          if (ta) { try { ta.focus(); } catch {} }

          let draftId = Number(state.draftId || 0);
          if (!draftId) {
            const ensured = await postJson('/messages/' + selectedIdAtStart + '/draft-ensure', {});
            if (runSeq !== Number(state.aiInlineRunSeq || 0) || Number(state.selectedId || 0) !== selectedIdAtStart) return;
            draftId = Number(ensured && ensured.id ? ensured.id : 0);
          }
          const usedJobTemplateId = Number(result.used_job_template_id || 0) > 0 ? Number(result.used_job_template_id) : null;
          if (draftId > 0) {
            await postJson('/drafts/' + draftId, { body_text: nextText, job_template_id: usedJobTemplateId });
            if (runSeq !== Number(state.aiInlineRunSeq || 0) || Number(state.selectedId || 0) !== selectedIdAtStart) return;
            state.draftId = draftId;
          }
          if (usedJobTemplateId) {
            state.jobOverrideByMessageId[String(selectedIdAtStart)] = usedJobTemplateId;
            const jobSel = document.getElementById('jobOverrideSelect');
            if (jobSel) jobSel.value = String(usedJobTemplateId);
          }
          if (result.is_fallback) {
            setDraftHint('AI had trouble. This is a safe fallback draft. Click AI draft again to retry.');
          } else {
            setDraftHint('Draft regenerated.');
          }
          setAiInlineBusy(false);
          return;
        }
        if (status === 'cancelled') {
          setDraftHint('Previous run cancelled. Generating latest request...');
          clearAiInlinePollTimer();
          state.aiInlinePollTimer = setTimeout(() => {
            void pollAiDraftJob({ jobId, selectedId: selectedIdAtStart, runSeq });
          }, 500);
          return;
        }
        setDraftHint('AI draft failed. Please retry.');
        setAiInlineBusy(false);
      }

      async function queueAiInlineDraft(opts) {
        const selectedIdAtStart = Number(opts && opts.selectedId ? opts.selectedId : 0);
        if (!selectedIdAtStart) return;
        const runSeq = Number(state.aiInlineRunSeq || 0) + 1;
        state.aiInlineRunSeq = runSeq;
        const jobSel = document.getElementById('jobOverrideSelect');
        const jobTemplateId = jobSel && Number(jobSel.value || '0') > 0 ? Number(jobSel.value) : null;
        clearDraftPollTimer();
        clearAiInlinePollTimer();
        state.aiInlineJobId = null;
        setAiInlineBusy(true);
        setDraftHint('Reading thread...');
        try {
          const out = await postJson('/ai/reply-draft-jobs', {
            message_id: selectedIdAtStart,
            job_template_id: jobTemplateId,
            surface: 'inline',
            regenerate_from_version_id: null,
          });
          if (runSeq !== Number(state.aiInlineRunSeq || 0) || Number(state.selectedId || 0) !== selectedIdAtStart) return;
          const jobId = Number(out && out.job_id ? out.job_id : 0);
          if (!jobId) throw new Error('missing_job_id');
          state.aiInlineJobId = jobId;
          await pollAiDraftJob({ jobId, selectedId: selectedIdAtStart, runSeq });
        } catch (err) {
          if (runSeq === Number(state.aiInlineRunSeq || 0) && Number(state.selectedId || 0) === selectedIdAtStart) {
            setDraftHint('AI draft failed. Please retry.');
            setAiInlineBusy(false);
          }
        }
      }

      async function loadLatestDraftForSelected(opts) {
        const pollCount = opts && Number.isFinite(Number(opts.pollCount)) ? Number(opts.pollCount) : 0;
        if (!state.selectedId) return;
        const selectedId = Number(state.selectedId);

        let out = null;
        try {
          out = await getJson('/messages/' + selectedId + '/draft-latest');
        } catch {
          return;
        }
        if (!state.selectedId || Number(state.selectedId) !== selectedId) return;

        const ta = document.getElementById('composerText');
        const filesEl = document.getElementById('composerFiles');
        const hasFiles = Boolean(filesEl && filesEl.files && filesEl.files.length > 0);
        const hasText = Boolean(ta && String(ta.value || '').trim());
        const draft = out && out.draft ? out.draft : null;
        const queue = out && out.queue ? out.queue : null;

        if (draft) {
          state.draftId = Number(draft.id);
          if (ta && !hasText && !hasFiles) {
            ta.value = String(draft.body_text || '');
          }
          const draftJobTemplateId = Number(draft.job_template_id || 0);
          if (draftJobTemplateId > 0) {
            state.jobOverrideByMessageId[String(selectedId)] = draftJobTemplateId;
            const jobSel = document.getElementById('jobOverrideSelect');
            if (jobSel) jobSel.value = String(draftJobTemplateId);
          }
          updateSendEnabled();
          setDraftHint('');
          return;
        }

        state.draftId = null;
        if (!hasText && ta) ta.value = '';
        updateSendEnabled();

        const queueStatus = queue ? String(queue.status || '') : '';
        const queueAttempts = queue ? Number(queue.attempts || 0) : 0;
        if (queueStatus === 'pending' || queueStatus === 'running') {
          setDraftHint('Generating draft...');
          if (pollCount < 10) {
            clearDraftPollTimer();
            state.draftPollTimer = setTimeout(() => {
              void loadLatestDraftForSelected({ pollCount: pollCount + 1 });
            }, 1500);
          }
          return;
        }
        if (queueStatus === 'failed') {
          setDraftHint('Draft generation is retrying in the background (attempt ' + String(queueAttempts) + ').');
          return;
        }
        setDraftHint('');
      }

      async function loadMessage(id) {
        clearDraftPollTimer();
        clearAiInlinePollTimer();
        closeRowContextMenu();
        state.aiInlineRunSeq += 1;
        setAiInlineBusy(false);
        state.aiInlineJobId = null;
        state.selectedId = id;
        state.draftId = null;
        // Update selection styles without full reload
        for (const el of document.querySelectorAll('.msgRow')) {
          el.classList.toggle('selected', Number(el.dataset.id) === Number(id));
        }
        const r = await fetch('/messages/' + id);
        const data = await r.json();
        const m = data.row;
        if (!m) return;
        state.selected = m;
        renderReader(m);
        updateSendEnabled();
        if (String(m.category || '').trim().toLowerCase() === 'sent') {
          setDraftHint('');
          return;
        }
        await loadLatestDraftForSelected({ pollCount: 0 });
      }

      function listTitleForCount(count) {
        if (state.filter === 'recruiting') return 'Recruiting - ' + String(count);
        if (state.filter === 'important') return 'Important - ' + String(count);
        if (state.filter === 'sent') return 'Sent - ' + String(count);
        if (state.filter === 'archived') return 'Archived - ' + String(count);
        if (state.filter === 'trash') return 'Trash - ' + String(count);
        return 'Today - ' + String(count);
      }

      function setListTitleCount(count) {
        if (!listTitleEl) return;
        const next = listTitleForCount(count);
        if (listTitleEl.textContent !== next) listTitleEl.textContent = next;
      }

      async function load(opts) {
        const silent = Boolean(opts && opts.silent);
        if (!silent) closeRowContextMenu();
        const r = await fetch('/messages' + buildQuery());
        const data = await r.json();
        const rows = prepareRowsForRender(Array.isArray(data.rows) ? data.rows : []);
        state.rows = rows;
        pruneSelection();
        const visible = rows.filter(matchesQuery);
        const count = visible.length;
        setListTitleCount(count);

        if (!rows.length) {
          listEl.innerHTML =
            state.filter === 'sent'
              ? '<div class="empty">No sent emails yet.</div>'
              : state.filter === 'archived'
              ? '<div class="empty">No archived emails yet.</div>'
              : state.filter === 'trash'
              ? '<div class="empty">Trash is empty.</div>'
              : '<div class="empty">No messages yet. If you just connected Gmail, wait a minute and refresh.</div>';
          updateSelectUi();
          return;
        }

        renderList(rows);
        updateSelectUi();

        // If the selected message is no longer visible (filter/search/delete), clear it.
        if (state.selectedId && !visible.some((m) => Number(m.id) === Number(state.selectedId))) {
          state.selectedId = null;
          state.selected = null;
          state.draftId = null;
          renderReader(null);
        }

        // Auto-select first visible message.
        if (!state.selectedId) {
          const first = visible[0];
          if (first) await loadMessage(first.id);
        }
      }

      function escapeHtml(s) {
        return String(s).replace(/[&<>"']/g, (ch) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',\"'\":'&#39;'}[ch]));
      }
      function escapeAttr(s) {
        return String(s).replace(/"/g, '&quot;');
      }

      function rowById(id) {
        const targetId = Number(id || 0);
        if (!targetId) return null;
        return (state.rows || []).find((r) => Number(r.id) === targetId) || null;
      }

      function closeRowContextMenu() {
        if (!rowCtxMenuEl) return;
        rowCtxMenuEl.setAttribute('hidden', 'hidden');
        ctxTargetId = 0;
      }

      function closeTextContextMenu() {
        if (!textCtxMenuEl) return;
        textCtxMenuEl.setAttribute('hidden', 'hidden');
        textCtxValue = '';
      }

      function openTextContextMenu(selectedText, x, y) {
        if (!textCtxMenuEl) return;
        const value = String(selectedText || '').trim();
        if (!value) return;
        textCtxValue = value;
        textCtxMenuEl.removeAttribute('hidden');
        const w = textCtxMenuEl.offsetWidth || 160;
        const h = textCtxMenuEl.offsetHeight || 90;
        const maxX = Math.max(8, window.innerWidth - w - 8);
        const maxY = Math.max(8, window.innerHeight - h - 8);
        textCtxMenuEl.style.left = Math.max(8, Math.min(Number(x || 0), maxX)) + 'px';
        textCtxMenuEl.style.top = Math.max(8, Math.min(Number(y || 0), maxY)) + 'px';
      }

      async function copyToClipboard(value) {
        const text = String(value || '');
        if (!text) return false;
        try {
          if (navigator && navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
          }
        } catch {}
        try {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.setAttribute('readonly', 'readonly');
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          ta.style.pointerEvents = 'none';
          document.body.appendChild(ta);
          ta.select();
          const ok = document.execCommand('copy');
          ta.remove();
          return Boolean(ok);
        } catch {
          return false;
        }
      }

      function openRowContextMenu(id, x, y) {
        if (!rowCtxMenuEl) return;
        const target = Number(id || 0);
        if (!target) return;
        ctxTargetId = target;
        const row = rowById(target);
        const archiveBtn = rowCtxMenuEl.querySelector('[data-ctx-act="archive"]');
        const restoreBtn = rowCtxMenuEl.querySelector('[data-ctx-act="restore"]');
        const deleteBtn = rowCtxMenuEl.querySelector('[data-ctx-act="delete"]');
        if (archiveBtn && row) {
          if (Number(row.is_trashed || 0) === 1) archiveBtn.setAttribute('hidden', 'hidden');
          else {
            archiveBtn.removeAttribute('hidden');
            archiveBtn.textContent = Number(row.is_archived || 0) === 1 ? 'Unarchive' : 'Archive';
          }
        }
        if (restoreBtn) {
          if (row && Number(row.is_trashed || 0) === 1) restoreBtn.removeAttribute('hidden');
          else restoreBtn.setAttribute('hidden', 'hidden');
        }
        if (deleteBtn && row) {
          const targetCount = Math.max(1, Number(row.thread_count || 1));
          const targetLabel = targetCount > 1 ? ('thread (' + String(targetCount) + ' messages)') : 'message';
          deleteBtn.textContent = Number(row.is_trashed || 0) === 1 ? ('Delete ' + targetLabel + ' permanently') : ('Move ' + targetLabel + ' to Trash');
        }
        rowCtxMenuEl.removeAttribute('hidden');
        const w = rowCtxMenuEl.offsetWidth || 220;
        const h = rowCtxMenuEl.offsetHeight || 260;
        const maxX = Math.max(8, window.innerWidth - w - 8);
        const maxY = Math.max(8, window.innerHeight - h - 8);
        rowCtxMenuEl.style.left = Math.max(8, Math.min(Number(x || 0), maxX)) + 'px';
        rowCtxMenuEl.style.top = Math.max(8, Math.min(Number(y || 0), maxY)) + 'px';
      }

      function setHoveredRowId(id) {
        const nextId = Number(id || 0) || null;
        if (Number(state.hoveredId || 0) === Number(nextId || 0)) return;
        const prevEl = state.hoveredId ? listEl.querySelector('.msgRow[data-id="' + String(state.hoveredId) + '"]') : null;
        if (prevEl) prevEl.classList.remove('hot');
        state.hoveredId = nextId;
        const nextEl = nextId ? listEl.querySelector('.msgRow[data-id="' + String(nextId) + '"]') : null;
        if (nextEl) nextEl.classList.add('hot');
      }

      function getShortcutTargetId() {
        const hoveredId = Number(state.hoveredId || 0);
        if (hoveredId > 0) return hoveredId;
        const selectedId = Number(state.selectedId || 0);
        if (selectedId > 0) return selectedId;
        return 0;
      }

      function isTypingTarget(el) {
        if (!el) return false;
        const tag = String(el.tagName || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
        return Boolean(el.isContentEditable);
      }

      async function openComposeWindowForMessage(id) {
        if (!id) return;
        const url = '/compose?message_id=' + encodeURIComponent(String(id));
        const w = window.open(url, '_blank', 'popup=yes,width=980,height=760,resizable=yes,scrollbars=yes');
        if (!w) location.href = url;
      }

      async function moveMessageToCategory(id, category) {
        if (!id) return;
        await postJson('/messages/' + id + '/category', { category });
        const nextCategory = String(category || '').trim().toLowerCase();
        const leavingRecruitingLane = state.filter === 'recruiting' && nextCategory && nextCategory !== 'mail';
        if (leavingRecruitingLane) {
          try {
            await postJson('/messages/' + id + '/recruiting-lane', { lane: 'important' });
          } catch {}
          if (Number(state.selectedId) === Number(id)) {
            state.selectedId = null;
            state.selected = null;
            state.draftId = null;
            renderReader(null);
          }
          await load();
          return;
        }
        await loadMessage(id);
        await load();
      }

      async function moveMessageToRecruitingFolder(id, row) {
        if (!id) return;
        const currentCategory = String(row && row.category ? row.category : '').trim().toLowerCase();
        if (currentCategory && currentCategory !== 'mail') {
          await postJson('/messages/' + id + '/category', { category: 'mail' });
        }
        await postJson('/messages/' + id + '/recruiting-lane', { lane: 'recruiting' });
      }

      async function setMessageArchived(id, archived) {
        if (!id) return;
        await postJson('/messages/' + id + '/archive', { value: Boolean(archived) });
        if (Number(state.selectedId) === Number(id)) {
          state.selectedId = null;
          state.selected = null;
          state.draftId = null;
          renderReader(null);
        }
        await load();
      }

      async function setMessageTrashed(id, trashed) {
        if (!id) return;
        await postJson('/messages/' + id + '/trash', { value: Boolean(trashed) });
        if (Number(state.selectedId) === Number(id)) {
          state.selectedId = null;
          state.selected = null;
          state.draftId = null;
          renderReader(null);
        }
        await load();
      }

      async function runShortcutAction(action) {
        const id = getShortcutTargetId();
        if (!id) return;
        const row = rowById(id);
        if (!row) return;

        if (action === 'pin') {
          await postJson('/messages/' + id + '/pin', {});
          await loadMessage(id);
          await load();
          return;
        }
        if (action === 'priority') {
          await postJson('/messages/' + id + '/priority', {});
          await loadMessage(id);
          await load();
          return;
        }
        if (action === 'reply') {
          await openComposeWindowForMessage(id);
          return;
        }
        if (action === 'open') { await openComposeWindowForMessage(id); return; }
        if (action === 'delete') {
          const targetCount = Math.max(1, Number(row.thread_count || 1));
          const permanently = Number(row.is_trashed || 0) === 1;
          const targetLabel = targetCount > 1 ? ('thread (' + String(targetCount) + ' messages)') : 'message';
          if (!confirm(permanently ? ('Delete this trashed ' + targetLabel + ' permanently?') : ('Move this ' + targetLabel + ' to Trash?'))) return;
          await postJson('/messages/' + id + '/delete', {});
          if (Number(state.selectedId) === Number(id)) {
            state.selectedId = null;
            state.selected = null;
            state.draftId = null;
            renderReader(null);
          }
          await load();
          return;
        }
        if (action === 'block') {
          const email = String(row.from_address || '').trim();
          if (!email) return;
          if (!confirm('Block ' + email + '? You will stop seeing their emails here.')) return;
          await postJson('/blocklist', { email });
          if (Number(state.selectedId) === Number(id)) {
            state.selectedId = null;
            state.selected = null;
            state.draftId = null;
            renderReader(null);
          }
          await load();
          return;
        }
        if (action === 'tag') {
          await loadMessage(id);
          await openRulePanel();
          return;
        }
        if (action === 'move_recruiting') {
          await moveMessageToRecruitingFolder(id, row);
          await load();
          if (state.selectedId && Number(state.selectedId) === Number(id)) await loadMessage(id);
          return;
        }
        if (action === 'archive') {
          if (Number(row.is_trashed || 0) === 1) {
            await setMessageTrashed(id, false);
            return;
          }
          const isArchived = Number(row.is_archived || 0) === 1;
          await setMessageArchived(id, !isArchived);
          return;
        }
        if (action === 'restore') {
          if (Number(row.is_trashed || 0) !== 1) return;
          await setMessageTrashed(id, false);
          return;
        }
        if (action === 'move_invitation') {
          await moveMessageToCategory(id, 'invitation');
          return;
        }
        if (action === 'move_notification') {
          await moveMessageToCategory(id, 'notification');
          return;
        }
        if (action === 'view_newsletter') {
          await moveMessageToCategory(id, 'newsletter');
          return;
        }
      }

      listEl.addEventListener('mousemove', (e) => {
        const row = e.target && e.target.closest ? e.target.closest('.msgRow') : null;
        setHoveredRowId(row ? Number(row.dataset.id || '0') : null);
      });
      listEl.addEventListener('mouseover', (e) => {
        const row = e.target && e.target.closest ? e.target.closest('.msgRow') : null;
        if (row) setHoveredRowId(Number(row.dataset.id || '0'));
      });
      listEl.addEventListener('mouseleave', () => setHoveredRowId(null));
      listEl.addEventListener('contextmenu', (e) => {
        const row = e.target && e.target.closest ? e.target.closest('.msgRow') : null;
        if (!row) return;
        const id = Number(row.dataset.id || '0');
        if (!id || id < 0) return;
        e.preventDefault();
        closeTextContextMenu();
        setHoveredRowId(id);
        openRowContextMenu(id, e.clientX, e.clientY);
      });

      readerEl.addEventListener('contextmenu', (e) => {
        const inReader = Boolean(readerEl && e.target && readerEl.contains(e.target));
        if (!inReader) return;
        const selected = window.getSelection ? String(window.getSelection().toString() || '').trim() : '';
        if (!selected) return;
        e.preventDefault();
        closeRowContextMenu();
        openTextContextMenu(selected, e.clientX, e.clientY);
      });

      if (rowCtxMenuEl) {
        rowCtxMenuEl.addEventListener('click', async (e) => {
          const btn = e.target && e.target.closest ? e.target.closest('[data-ctx-act]') : null;
          if (!btn) return;
          const action = String(btn.dataset.ctxAct || '').trim();
          const id = Number(ctxTargetId || 0);
          closeRowContextMenu();
          if (!id || !action) return;
          try {
            if (action === 'archive') {
              const row = rowById(id);
              if (row && Number(row.is_trashed || 0) === 1) {
                await setMessageTrashed(id, false);
              } else {
                const isArchived = row ? Number(row.is_archived || 0) === 1 : false;
                await setMessageArchived(id, !isArchived);
              }
              return;
            }
            if (action === 'restore') {
              const row = rowById(id);
              if (row && Number(row.is_trashed || 0) === 1) {
                await setMessageTrashed(id, false);
              }
              return;
            }
            if (action === 'lane_recruiting' || action === 'lane_important' || action === 'lane_auto') {
              const row = rowById(id);
              const lane = action === 'lane_recruiting' ? 'recruiting' : action === 'lane_important' ? 'important' : null;
              if (lane === 'recruiting') await moveMessageToRecruitingFolder(id, row);
              else await postJson('/messages/' + id + '/recruiting-lane', { lane });
              await load();
              if (state.selectedId && Number(state.selectedId) === Number(id)) await loadMessage(id);
              return;
            }
            await runShortcutAction(action);
          } catch (err) {
            alert(String(err && err.message ? err.message : err));
          }
        });
      }

      if (textCtxMenuEl) {
        textCtxMenuEl.addEventListener('click', async (e) => {
          const btn = e.target && e.target.closest ? e.target.closest('[data-text-ctx-act]') : null;
          if (!btn) return;
          const action = String(btn.dataset.textCtxAct || '').trim();
          const valueToCopy = textCtxValue;
          closeTextContextMenu();
          if (action !== 'copy') return;
          const ok = await copyToClipboard(valueToCopy);
          if (!ok) alert('Could not copy. Try Cmd/Ctrl+C.');
        });
      }

      if (searchOverlayEl) {
        searchOverlayEl.addEventListener('click', async (e) => {
          const btn = e.target && e.target.closest ? e.target.closest('[data-search-id]') : null;
          if (!btn) return;
          e.preventDefault();
          const id = Number(btn.dataset.searchId || '0');
          if (!id) return;
          try {
            await openSearchResultById(id);
          } catch (err) {
            alert(String(err && err.message ? err.message : err));
          }
        });
      }

      document.addEventListener('click', (e) => {
        const inRowMenu = Boolean(e.target && e.target.closest && e.target.closest('#rowCtxMenu'));
        const inTextMenu = Boolean(e.target && e.target.closest && e.target.closest('#textCtxMenu'));
        const inSearchOverlay = Boolean(e.target && e.target.closest && e.target.closest('#searchOverlay'));
        const inSearchInput = Boolean(e.target && e.target.closest && e.target.closest('#q'));
        if (!inRowMenu) closeRowContextMenu();
        if (!inTextMenu) closeTextContextMenu();
        if (!inSearchOverlay && !inSearchInput) closeSearchOverlay();
      });
      document.addEventListener('scroll', () => {
        closeRowContextMenu();
        closeTextContextMenu();
      }, true);
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          closeRowContextMenu();
          closeTextContextMenu();
          closeSearchOverlay();
        }
      });

      document.addEventListener('keydown', async (e) => {
        if (e.defaultPrevented) return;
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        const key = String(e.key || '').toLowerCase();
        if (!key) return;

        const actionByKey = {};
        for (const [action, mapped] of Object.entries(shortcutKeys || {})) {
          const normalized = String(mapped || '').trim().toLowerCase();
          if (!normalized || actionByKey[normalized]) continue;
          actionByKey[normalized] = action;
        }
        const action = String(actionByKey[key] || '').trim();
        if (!action) return;
        const target = e.target;
        const typingTarget = isTypingTarget(target);
        const isViewShortcut = action === 'view_important';
        if (isViewShortcut) {
          if (typingTarget) return;
          e.preventDefault();
          state.filter = 'important';
          state.selectedId = null;
          state.selected = null;
          state.draftId = null;
          state.selectMode = false;
          clearSelection();
          readerEl.innerHTML = '<div class="muted">Select a message on the left.</div>';
          setActiveFilterButton(state.filter);
          await load();
          return;
        }
        if (typingTarget) return;
        e.preventDefault();
        try {
          await runShortcutAction(action);
        } catch (err) {
          alert(String(err && err.message ? err.message : err));
        }
      });

      document.addEventListener('click', async (e) => {
        const t = e.target && e.target.closest ? e.target.closest('[data-filter],[data-action]') : null;
        if (!t || !t.dataset) return;
        if (t.dataset.filter) {
          state.filter = t.dataset.filter;
          state.selectedId = null;
          state.selected = null;
          state.draftId = null;
          state.selectMode = false;
          clearSelection();
          readerEl.innerHTML = '<div class="muted">Select a message on the left.</div>';
          setActiveFilterButton(state.filter);
          await load();
          return;
        }
        const act = t.dataset.action;
        if (!act) return;
        try {
          if (act === 'compose_new_popup') {
            e.preventDefault();
            const url = '/compose-new';
            const w = window.open(url, '_blank', 'popup=yes,width=980,height=760,resizable=yes,scrollbars=yes');
            if (!w) location.href = url;
            return;
          }

          async function ensureSelected(id) {
            if (!id) return;
            if (Number(state.selectedId) !== Number(id)) await loadMessage(Number(id));
          }

          if (act === 'pin_row') {
            const id = Number(t.dataset.id);
            await ensureSelected(id);
            await postJson('/messages/' + id + '/pin', {});
            await loadMessage(id);
            await load();
            return;
          }
          if (act === 'priority_row') {
            const id = Number(t.dataset.id);
            await ensureSelected(id);
            await postJson('/messages/' + id + '/priority', {});
            await loadMessage(id);
            await load();
            return;
          }
          if (act === 'reply_row') {
            const id = Number(t.dataset.id);
            await ensureSelected(id);
            const url = '/compose?message_id=' + encodeURIComponent(String(id));
            const w = window.open(url, '_blank', 'popup=yes,width=980,height=760,resizable=yes,scrollbars=yes');
            if (!w) location.href = url;
            return;
          }
          if (act === 'delete_row') {
            const id = Number(t.dataset.id);
            await ensureSelected(id);
            const row = rowById(id);
            const targetCount = Math.max(1, Number(row && row.thread_count ? row.thread_count : 1));
            const permanently = row ? Number(row.is_trashed || 0) === 1 : false;
            const targetLabel = targetCount > 1 ? ('thread (' + String(targetCount) + ' messages)') : 'message';
            if (!confirm(permanently ? ('Delete this trashed ' + targetLabel + ' permanently?') : ('Move this ' + targetLabel + ' to Trash?'))) return;
            await postJson('/messages/' + id + '/delete', {});
            state.selectedId = null;
            state.selected = null;
            state.draftId = null;
            renderReader(null);
            await load();
            return;
          }
          if (act === 'block_row') {
            const email = t.dataset.email || '';
            if (!email) return;
            if (!confirm('Block ' + email + '? You will stop seeing their emails here.')) return;
            await postJson('/blocklist', { email });
            state.selectedId = null;
            state.selected = null;
            state.draftId = null;
            renderReader(null);
            await load();
            return;
          }

          if (act === 'pin_selected') {
            if (!state.selectedId) return;
            await postJson('/messages/' + state.selectedId + '/pin', {});
            await loadMessage(state.selectedId);
            await load();
            return;
          }
          if (act === 'priority_selected') {
            if (!state.selectedId) return;
            await postJson('/messages/' + state.selectedId + '/priority', {});
            await loadMessage(state.selectedId);
            await load();
            return;
          }
          if (act === 'archive_selected') {
            if (!state.selectedId) return;
            const selectedRow = rowById(state.selectedId);
            if (selectedRow && Number(selectedRow.is_trashed || 0) === 1) {
              await setMessageTrashed(state.selectedId, false);
              return;
            }
            const isArchived = selectedRow ? Number(selectedRow.is_archived || 0) === 1 : false;
            await setMessageArchived(state.selectedId, !isArchived);
            return;
          }
          if (act === 'block_selected') {
            if (!state.selected || !state.selected.from_address) return;
            const email = state.selected.from_address;
            if (!confirm('Block ' + email + '? You will stop seeing their emails here.')) return;
            await postJson('/blocklist', { email });
            state.selectedId = null;
            state.selected = null;
            renderReader(null);
            await load();
            return;
          }
          if (act === 'delete_selected') {
            if (!state.selectedId) return;
            const selectedRow = rowById(state.selectedId);
            const targetCount = Math.max(1, Number(selectedRow && selectedRow.thread_count ? selectedRow.thread_count : 1));
            const permanently = selectedRow ? Number(selectedRow.is_trashed || 0) === 1 : false;
            const targetLabel = targetCount > 1 ? ('thread (' + String(targetCount) + ' messages)') : 'message';
            if (!confirm(permanently ? ('Delete this trashed ' + targetLabel + ' permanently?') : ('Move this ' + targetLabel + ' to Trash?'))) return;
            await postJson('/messages/' + state.selectedId + '/delete', {});
            state.selectedId = null;
            state.selected = null;
            state.draftId = null;
            renderReader(null);
            await load();
            return;
          }
          if (act === 'open_compose') {
            if (!state.selectedId) return;
            const url = '/compose?message_id=' + encodeURIComponent(String(state.selectedId));
            const w = window.open(url, '_blank', 'popup=yes,width=980,height=760,resizable=yes,scrollbars=yes');
            if (!w) location.href = url;
            return;
          }
          if (act === 'sender_rule') {
            closeRolePicker();
            await openRulePanel();
            return;
          }
          if (act === 'role_picker_toggle') {
            closeRulePanel();
            toggleRolePicker();
            return;
          }
          if (act === 'rule_cancel') {
            closeRulePanel();
            return;
          }
          if (act === 'rule_save') {
            const email = (state.selected && state.selected.from_address) ? String(state.selected.from_address) : '';
            if (!email) return;
            const catEl = document.getElementById('ruleCategory');
            const priEl = document.getElementById('rulePriority');
            const category_override = catEl && String(catEl.value || '').trim() ? String(catEl.value).trim() : null;
            const priority_override = (priEl && priEl.checked) ? true : null;
            await postJson('/sender-rules', { email, category_override, priority_override });
            closeRulePanel();
            await load();
            if (state.selectedId) await loadMessage(state.selectedId);
            return;
          }
          if (act === 'rule_clear') {
            const email = (state.selected && state.selected.from_address) ? String(state.selected.from_address) : '';
            if (!email) return;
            await postJson('/sender-rules/clear', { email });
            closeRulePanel();
            await load();
            if (state.selectedId) await loadMessage(state.selectedId);
            return;
          }
          if (act === 'lane_to_recruiting' || act === 'lane_to_important' || act === 'lane_to_auto') {
            if (!state.selectedId) return;
            const nextLane =
              act === 'lane_to_recruiting' ? 'recruiting' : act === 'lane_to_important' ? 'important' : null;
            const row = rowById(state.selectedId);
            const out =
              nextLane === 'recruiting'
                ? (await moveMessageToRecruitingFolder(state.selectedId, row), await postJson('/messages/' + state.selectedId))
                : await postJson('/messages/' + state.selectedId + '/recruiting-lane', { lane: nextLane });
            if (state.selected) {
              const rowOut = out && out.row ? out.row : null;
              state.selected.recruiting_label = rowOut ? rowOut.recruiting_label : state.selected.recruiting_label;
              state.selected.recruiting_override = rowOut ? rowOut.recruiting_override : state.selected.recruiting_override;
              state.selected.recruiting_effective = rowOut ? rowOut.recruiting_effective : state.selected.recruiting_effective;
            }
            const selectedBefore = Number(state.selectedId);
            await load();
            if (state.selectedId && Number(state.selectedId) === selectedBefore) {
              await loadMessage(state.selectedId);
            }
            return;
          }
          if (act === 'ai_selected') {
            if (!state.selectedId) return;
            const url = '/compose?message_id=' + encodeURIComponent(String(state.selectedId)) + '&ai=1';
            const w = window.open(url, '_blank', 'popup=yes,width=980,height=760,resizable=yes,scrollbars=yes');
            if (!w) location.href = url;
            return;
          }
          if (act === 'ai_inline') {
            if (!state.selectedId) return;
            await queueAiInlineDraft({ selectedId: Number(state.selectedId) });
            return;
          }
          if (act === 'quick_reply_c' || act === 'quick_reply_l' || act === 'quick_reply_k' || act === 'quick_reply_t') {
            const ta = document.getElementById('composerText');
            if (!ta) return;
            const kind = act.endsWith('_c') ? 'c' : act.endsWith('_l') ? 'l' : act.endsWith('_k') ? 'k' : 't';
            ta.value = quickReplyBody(kind);
            updateSendEnabled();
            try { ta.focus(); } catch {}
            return;
          }
          if (act === 'composer_attach') {
            const filesEl = document.getElementById('composerFiles');
            if (filesEl) filesEl.click();
            return;
          }
          if (act === 'composer_save') {
            const ta = document.getElementById('composerText');
            const jobSel = document.getElementById('jobOverrideSelect');
            const jobTemplateId = jobSel && Number(jobSel.value || '0') > 0 ? Number(jobSel.value) : null;
            if (!ta) return;
            if (!state.draftId) {
              if (!state.selectedId) return;
              const out = await postJson('/messages/' + state.selectedId + '/draft-ensure', {});
              state.draftId = out.id;
            }
            await postJson('/drafts/' + state.draftId, { body_text: ta.value, job_template_id: jobTemplateId });
            alert('Saved.');
            return;
          }
          if (act === 'composer_send') {
            const ta = document.getElementById('composerText');
            const filesEl = document.getElementById('composerFiles');
            const jobSel = document.getElementById('jobOverrideSelect');
            const jobTemplateId = jobSel && Number(jobSel.value || '0') > 0 ? Number(jobSel.value) : null;
            const selectedBeforeSend = Number(state.selectedId || 0);
            const visibleBeforeSend = (state.rows || []).filter(matchesQuery).map((row) => Number(row.id));
            const selectedIdx = visibleBeforeSend.indexOf(selectedBeforeSend);
            const preferredNextId =
              selectedIdx >= 0 ? (visibleBeforeSend[selectedIdx + 1] || visibleBeforeSend[selectedIdx - 1] || null) : null;
            const hasFiles = Boolean(filesEl && filesEl.files && filesEl.files.length > 0);
            if (!ta) return;
            if (!String(ta.value || '').trim() && !hasFiles) return;
            if (state.composerSendBusy) return;
            setComposerSendBusy(true);
            try {
              if (!state.draftId) {
                if (!state.selectedId) return;
                const out = await postJson('/messages/' + state.selectedId + '/draft-ensure', {});
                state.draftId = out.id;
              }
              const latestBodyText = String(ta.value || '');
              // Persist editor text first so send always uses exactly what is visible.
              await postJson('/drafts/' + state.draftId, { body_text: latestBodyText, job_template_id: jobTemplateId });
              await postMultipart('/drafts/' + state.draftId + '/send', { body_text: latestBodyText, job_template_id: jobTemplateId }, filesEl);
              if (selectedBeforeSend > 0) {
                try {
                  await postJson('/messages/' + selectedBeforeSend + '/archive', { value: true });
                } catch {}
              }
              ta.value = '';
              if (filesEl) filesEl.value = '';
              updateAttachmentHint();
              updateSendEnabled();
              state.selectedId = null;
              state.selected = null;
              state.draftId = null;
              renderReader(null);
              await load();
              if (preferredNextId && (state.rows || []).some((row) => Number(row.id) === Number(preferredNextId))) {
                await loadMessage(preferredNextId);
              }
            } finally {
              setComposerSendBusy(false);
            }
            return;
          }
        } catch (err) {
          alert(String(err && err.message ? err.message : err));
        }
      });

      // Selecting a row opens it.
      listEl.addEventListener('click', async (e) => {
        // Ignore clicks on small action buttons.
        if (e.target && e.target.closest && (e.target.closest('button') || e.target.closest('input.rowSel'))) return;
        const row = e.target.closest('.msgRow');
        if (!row) return;
        const id = Number(row.dataset.id);
        if (!id) return;
        await loadMessage(id);
      });

      // Checkbox multi-select.
      listEl.addEventListener('change', (e) => {
        const t = e.target;
        if (!t || !t.classList || !t.classList.contains('rowSel')) return;
        const id = Number(t.dataset.id || '0');
        if (!id) return;
        if (t.checked) state.selectedIds.add(id);
        else state.selectedIds.delete(id);
        const row = t.closest && t.closest('.msgRow');
        if (row) row.classList.toggle('picked', Boolean(t.checked));
        updateSelectUi();
      });

      function updateSendEnabled() {
        const ta = document.getElementById('composerText');
        const filesEl = document.getElementById('composerFiles');
        const btn = document.querySelector('[data-action="composer_send"]');
        if (!btn) return;
        if (btn.dataset && (btn.dataset.aiLocked === '1' || btn.dataset.sendingLocked === '1')) {
          btn.disabled = true;
          return;
        }
        const hasText = Boolean(ta && String(ta.value || '').trim());
        const hasFiles = Boolean(filesEl && filesEl.files && filesEl.files.length > 0);
        const ok = hasText || hasFiles;
        btn.disabled = !ok;
      }

      function updateAttachmentHint() {
        const filesEl = document.getElementById('composerFiles');
        const hint = document.getElementById('filesHint');
        if (!hint) return;
        const count = filesEl && filesEl.files ? filesEl.files.length : 0;
        if (!count) {
          hint.style.display = 'none';
          hint.textContent = '';
          return;
        }
        hint.style.display = 'block';
        hint.textContent = count === 1 ? '1 attachment selected' : (String(count) + ' attachments selected');
      }

      document.addEventListener('input', (e) => {
        if (e && e.target && e.target.id === 'composerText') updateSendEnabled();
      });
      document.addEventListener('change', (e) => {
        if (e && e.target && e.target.id === 'composerFiles') {
          updateAttachmentHint();
          updateSendEnabled();
          return;
        }
        if (e && e.target && e.target.id === 'jobOverrideSelect') {
          const messageId = Number(state.selectedId || 0);
          if (!messageId) return;
          const v = Number(e.target.value || '0');
          if (Number.isFinite(v) && v > 0) state.jobOverrideByMessageId[String(messageId)] = v;
          else delete state.jobOverrideByMessageId[String(messageId)];
        }
      });

      // Composer behavior: Enter inserts newline. Cmd/Ctrl+Enter sends.
      document.addEventListener('keydown', (e) => {
        const t = e && e.target;
        if (!t || t.id !== 'composerText') return;
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          const btn = document.querySelector('[data-action="composer_send"]');
          if (btn && !btn.disabled) btn.click();
        }
      });

      let qTimer = null;
      qEl.addEventListener('input', () => {
        clearTimeout(qTimer);
	        qTimer = setTimeout(async () => {
	          state.q = qEl.value || '';
            void runGlobalSearch(state.q);
	          renderList(state.rows || []);
	          updateSelectUi();
	          const visible = (state.rows || []).filter(matchesQuery);
	          setListTitleCount(visible.length);
	          const first = visible[0];
	          if (first) await loadMessage(first.id);
	          else {
	            state.selectedId = null;
	            state.selected = null;
	            state.draftId = null;
            renderReader(null);
            readerEl.innerHTML = '<div class="muted">No matching message selected.</div>';
            setListTitleCount(0);
          }
        }, 120);
      });
      qEl.addEventListener('focus', () => {
        if (String(state.q || '').trim().length >= 2) renderSearchOverlay();
      });

      loadJobTemplates()
        .catch(() => {})
        .finally(() => {
          load().catch((e) => {
            if (listTitleEl) listTitleEl.textContent = 'Error';
            listEl.innerHTML = '<div class=\"empty\">' + escapeHtml(String(e)) + '</div>';
          });
        });
      setInterval(() => load({ silent: true }).catch(()=>{}), ${uiPollIntervalMs});
    </script>`,
        }),
      );
  });

  app.get("/compose", (req, res) => {
    res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.set("Pragma", "no-cache");
    res.set("Expires", "0");
    const messageId = typeof req.query.message_id === "string" ? req.query.message_id : "";
    const ai = typeof req.query.ai === "string" ? req.query.ai : "";

    res.type("html").send(
      renderShell({
        title: "Snail Mail - Compose",
        active: "inbox",
        extraHead: `<style>
          /* Compose should maximize space: hide sidebar just for this page */
          .app { grid-template-columns: 1fr !important; }
          aside.sidebar { display: none !important; }
          .content { padding: 16px 16px 18px; }
          html, body { max-width: 100%; overflow-x: hidden; }
          .content { max-width: 100%; }

          .composeWrap {
            margin-top: 12px;
            border: 1px solid var(--line);
            border-radius: 16px;
            background: rgba(255,255,255,0.03);
            overflow: hidden;
            height: calc(100vh - 155px);
            display: grid;
            grid-template-rows: 1fr 1fr;
            min-height: 0;
            width: 100%;
            max-width: 100%;
            min-width: 0;
          }
          .col {
            display: flex;
            flex-direction: column;
            min-height: 0;
          }
          .col + .col { border-top: 1px solid var(--line); }
          .colHdr {
            padding: 12px 12px;
            border-bottom: 1px solid var(--line);
            background: rgba(255,255,255,0.02);
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
          }
          .colTitle { font-weight: 900; font-size: 13px; }
          .colBody { padding: 12px; overflow: auto; overflow-x: auto; min-height: 0; }
          .msgMeta { color: var(--muted); font-size: 12px; display:flex; gap: 10px; flex-wrap: wrap; margin-top: 8px; }
          .msgText {
            margin-top: 12px;
            padding: 12px;
            border: 1px solid var(--line);
            border-radius: 14px;
            background: rgba(0,0,0,0.18);
            white-space: pre-wrap;
            overflow-wrap: anywhere;
            word-break: break-word;
            line-height: 1.35;
          }
          .msgText.rich {
            white-space: normal;
            overflow-x: auto;
          }
          .msgText.rich img {
            max-width: 100%;
            height: auto;
            border-radius: 10px;
          }
          .msgText.rich table {
            max-width: 100%;
            border-collapse: collapse;
          }
          .msgText.rich td,
          .msgText.rich th {
            vertical-align: top;
          }
          .msgText.rich pre,
          .msgText.rich code {
            white-space: pre-wrap;
            overflow-wrap: anywhere;
          }
          .attachList {
            margin-top: 10px;
            display: flex;
            flex-wrap: wrap;
            gap: 8px;
          }
          .attachItem {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            max-width: 100%;
            padding: 6px 10px;
            border-radius: 999px;
            border: 1px solid rgba(255,255,255,0.16);
            background: rgba(255,255,255,0.06);
            color: var(--text);
            text-decoration: none;
            font-size: 12px;
          }
          .attachItem:hover {
            border-color: rgba(83,208,179,0.45);
            background: rgba(83,208,179,0.12);
          }
          .formRow { display:flex; gap:10px; flex-wrap: wrap; align-items:center; }
          .formRow > div { flex: 1; min-width: 240px; }
          textarea#replyText { min-height: 260px; width: 100%; max-width: 100%; resize: vertical; }
          .err { margin-top: 10px; padding: 10px; border-radius: 12px; border: 1px solid rgba(255,92,122,0.55); background: rgba(255,92,122,0.10); }
          @media (max-width: 1100px) {
            .composeWrap { grid-template-rows: auto auto; height: auto; }
          }
        </style>`,
        body: `
          <div class="topbar">
            <div>
              <div class="title">Compose Reply</div>
              <div class="sub">Reply on top, original email below</div>
            </div>
            <div class="actions">
              <a class="btn" href="/ui">Back to Inbox</a>
              <button class="btn" onclick="(window.opener ? window.close() : (location.href='/ui'))">Close</button>
            </div>
          </div>

          <div class="composeWrap" data-message-id="${escapeHtml(messageId)}" data-ai="${escapeHtml(ai)}">
            <div class="col">
              <div class="colHdr">
                <div class="colTitle">Your reply</div>
                <div class="actions">
                  <button class="btn" id="aiBtn">AI draft</button>
                  <button class="btn" id="saveBtn">Save</button>
                  <button class="btn primary" id="sendBtn">Send</button>
                </div>
              </div>
              <div class="colBody" id="reply">
                <div class="muted">Loading…</div>
              </div>
            </div>
            <div class="col">
              <div class="colHdr">
                <div class="colTitle">Original email</div>
                <span class="pill" id="catPill">Loading…</span>
              </div>
              <div class="colBody" id="orig">
                <div class="muted">Loading…</div>
              </div>
            </div>
          </div>
        `,
        extraScript: `<script>
          const orig = document.getElementById('orig');
          const reply = document.getElementById('reply');

          function esc(s){ return String(s||'').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch])); }
          function fmt(ms){ try { return new Date(ms).toLocaleString(); } catch { return ''; } }

          // Keep this page self-contained: it renders the original email body and should not depend on
          // functions defined on the Inbox page.
          function cleanEmailTextForUi(text) {
            let s = String(text || '').replace(/\\r\\n/g, '\\n');
            const lines = s.split('\\n');
            const out = [];
            const maxScan = Math.min(lines.length, 12); // only clean the top of the email

            function isImagePlaceholderLine(line) {
              const l = String(line || '').trim();
              if (!l) return false;
              if (/^\\[https?:\\/\\/[^\\]]+\\.(png|jpe?g|gif|webp)(\\?[^\\]]*)?\\]/i.test(l)) return true;
              if (/https?:\\/\\/\\S+\\.(png|jpe?g|gif|webp)(\\?\\S+)?/i.test(l) && l.length < 220) return true;
              return false;
            }

            function isTrackingClickLine(line) {
              const l = String(line || '').trim();
              if (!l) return false;
              if (/https?:\\/\\/\\S+\\/ls\\/click\\?/i.test(l)) return true;
              return false;
            }

            for (let i = 0; i < lines.length; i++) {
              const line = lines[i] ?? '';
              if (i < maxScan) {
                if (isTrackingClickLine(line)) continue;
                if (isImagePlaceholderLine(line)) {
                  const prev = out.length ? out[out.length - 1] : '';
                  if (prev && String(prev).trim().length <= 40) out.pop();
                  continue;
                }
                if (String(line).trim().length <= 40 && isImagePlaceholderLine(lines[i + 1] || '')) continue;
              }
              out.push(line);
            }

            let j = 0;
            while (j < out.length && !String(out[j]).trim()) j++;
            return out.slice(j).join('\\n').trim();
          }

          function linkifyEscapedHtml(escapedText) {
            const urlRe = /((?:https?:\\/\\/|www\\.)[^\\s<]+)/ig;
            return String(escapedText || '').replace(urlRe, (raw) => {
              let display = String(raw || '');
              let href = display;
              let trailing = '';
              while (/[),.!?:;]$/.test(href)) {
                trailing = href.slice(-1) + trailing;
                href = href.slice(0, -1);
                display = display.slice(0, -1);
              }
              if (!/^https?:\\/\\//i.test(href)) href = 'https://' + href;
              const safeHref = String(href).replace(/"/g, '%22');
              return '<a href=\"' + safeHref + '\" target=\"_blank\" rel=\"noopener noreferrer\">' + display + '</a>' + trailing;
            });
          }

          function formatMessageBodyHtml(text) {
            const cleaned = cleanEmailTextForUi(text || '') || '(no text body)';
            return linkifyEscapedHtml(esc(cleaned)).replace(/\\n/g, '<br>');
          }

          function parseMessageAttachments(raw) {
            if (!raw) return [];
            try {
              const arr = JSON.parse(String(raw));
              if (!Array.isArray(arr)) return [];
              return arr.map((x, idx) => ({
                idx: Number(idx),
                filename: String(x && x.filename ? x.filename : ('attachment-' + String(Number(idx) + 1))),
                size: Number(x && Number.isFinite(Number(x.size)) ? Number(x.size) : 0),
                content_type: String(x && x.content_type ? x.content_type : 'application/octet-stream'),
                content_id: x && x.content_id ? String(x.content_id) : '',
                cid: x && x.cid ? String(x.cid) : '',
                inline: Boolean(x && x.inline),
              }));
            } catch {
              return [];
            }
          }

          function normalizeCid(value) {
            return String(value || '').trim().replace(/^<+|>+$/g, '').toLowerCase();
          }

          function sanitizeHtmlUrl(raw, kind) {
            const value = String(raw || '').trim();
            if (!value) return '';
            if (kind === 'href') {
              if (/^(https?:|mailto:|tel:)/i.test(value)) return value;
              return '';
            }
            if (/^(https?:|data:image\\/)/i.test(value)) return value;
            return '';
          }

          function sanitizeMessageHtml(rawHtml, messageId, attachments) {
            const html = String(rawHtml || '').trim();
            if (!html) return '';
            if (typeof DOMParser === 'undefined') return '';
            const parser = new DOMParser();
            const doc = parser.parseFromString(html, 'text/html');
            for (const bad of doc.querySelectorAll('script,iframe,object,embed,link,meta,base,form,input,button,textarea,select,svg,math')) {
              bad.remove();
            }

            const attachmentByCid = new Map();
            for (const att of attachments || []) {
              const cidA = normalizeCid(att && att.cid ? att.cid : '');
              const cidB = normalizeCid(att && att.content_id ? att.content_id : '');
              if (cidA) attachmentByCid.set(cidA, att);
              if (cidB) attachmentByCid.set(cidB, att);
            }

            const nodes = doc.body ? doc.body.querySelectorAll('*') : [];
            for (const el of nodes) {
              const tag = String(el.tagName || '').toLowerCase();
              const attrs = Array.from(el.attributes || []);
              for (const attr of attrs) {
                const name = String(attr.name || '').toLowerCase();
                const value = String(attr.value || '');
                if (!name) continue;
                if (name.startsWith('on')) {
                  el.removeAttribute(attr.name);
                  continue;
                }
                if (name === 'srcset') {
                  el.removeAttribute(attr.name);
                  continue;
                }
                if (name === 'href') {
                  const safeHref = sanitizeHtmlUrl(value, 'href');
                  if (!safeHref) {
                    el.removeAttribute(attr.name);
                  } else {
                    el.setAttribute('href', safeHref);
                    el.setAttribute('target', '_blank');
                    el.setAttribute('rel', 'noopener noreferrer nofollow');
                  }
                  continue;
                }
                if (name === 'src') {
                  const cidMatch = value.match(/^cid:(.+)$/i);
                  if (cidMatch) {
                    const key = normalizeCid(cidMatch[1]);
                    const att = key ? attachmentByCid.get(key) : null;
                    if (att && Number.isFinite(Number(att.idx))) {
                      el.setAttribute('src', '/messages/' + String(messageId) + '/attachments/' + String(att.idx));
                      if (tag === 'img') {
                        el.setAttribute('loading', 'lazy');
                        el.setAttribute('referrerpolicy', 'no-referrer');
                      }
                    } else {
                      el.removeAttribute(attr.name);
                    }
                    continue;
                  }
                  const safeSrc = sanitizeHtmlUrl(value, 'src');
                  if (!safeSrc) {
                    el.removeAttribute(attr.name);
                  } else {
                    el.setAttribute('src', safeSrc);
                    if (tag === 'img') {
                      el.setAttribute('loading', 'lazy');
                      el.setAttribute('referrerpolicy', 'no-referrer');
                    }
                  }
                  continue;
                }
              }
              if (tag === 'img' && !el.getAttribute('src')) el.remove();
            }
            return doc.body ? String(doc.body.innerHTML || '').trim() : '';
          }

          function formatAttachmentSize(size) {
            const n = Number(size);
            if (!Number.isFinite(n) || n <= 0) return '';
            if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1).replace(/\\.0$/, '') + ' MB';
            if (n >= 1024) return Math.round(n / 1024) + ' KB';
            return String(Math.round(n)) + ' B';
          }

          function renderAttachmentList(messageId, attachments) {
            if (!Array.isArray(attachments) || !attachments.length) return '';
            return (
              '<div class=\"attachList\">' +
              attachments.map((att, idx) => {
                const index = Number.isFinite(Number(att && att.idx)) ? Number(att.idx) : idx;
                const name = String(att && att.filename ? att.filename : ('attachment-' + String(index + 1)));
                const size = formatAttachmentSize(att && att.size ? att.size : 0);
                const inlineTag = Boolean(att && att.inline) ? ' inline' : '';
                const meta = (size ? (' • ' + size) : '') + inlineTag;
                const href = '/messages/' + String(messageId) + '/attachments/' + String(index) + '?download=1';
                const safeHref = String(href).replace(/"/g, '%22');
                return '<a class=\"attachItem\" target=\"_blank\" rel=\"noopener noreferrer\" href=\"' + safeHref + '\">' + esc(name + meta) + '</a>';
              }).join('') +
              '</div>'
            );
          }

          function renderMessageBodyContent(row, messageId) {
            const attachments = parseMessageAttachments(row && row.attachments_json ? row.attachments_json : null);
            const htmlBody = String(row && row.html_body ? row.html_body : '').trim();
            const textBody = String(row && row.text_body ? row.text_body : '');
            const cleanedText = cleanEmailTextForUi(textBody).trim();
            let bodyHtml = '';
            let rich = false;
            if (htmlBody) {
              const safeHtml = sanitizeMessageHtml(htmlBody, messageId, attachments);
              if (safeHtml) {
                bodyHtml = safeHtml;
                rich = true;
              }
            }
            if (!bodyHtml && cleanedText) bodyHtml = formatMessageBodyHtml(cleanedText);
            if (!bodyHtml && attachments.length) bodyHtml = '<div class=\"muted\">This email has attachments but no message body.</div>';
            if (!bodyHtml) bodyHtml = '<div class=\"muted\">(no text body)</div>';
            return {
              bodyHtml,
              rich,
              attachmentsHtml: renderAttachmentList(messageId, attachments),
            };
          }

          const wrap = document.querySelector('.composeWrap');
          if (!wrap) {
            const msg = 'Compose UI failed to initialize (missing container).';
            if (orig) orig.innerHTML = '<div class="err">' + esc(msg) + '</div>';
            if (reply) reply.innerHTML = '<div class="err">' + esc(msg) + '</div>';
            throw new Error(msg);
          }

          const messageId = Number(wrap.dataset.messageId || '0');
          const wantAi = String(wrap.dataset.ai || '') === '1';
          const catPill = document.getElementById('catPill');
          const aiBtn = document.getElementById('aiBtn');
          const saveBtn = document.getElementById('saveBtn');
          const sendBtn = document.getElementById('sendBtn');
          let draftId = null;
          let aiRunSeq = 0;
          let aiJobId = null;
          let aiPollTimer = null;
          let currentVersionId = null;

          if (!orig || !reply || !catPill || !aiBtn || !saveBtn || !sendBtn) {
            const msg = 'Compose UI failed to initialize (missing UI elements).';
            if (orig) orig.innerHTML = '<div class="err">' + esc(msg) + '</div>';
            if (reply) reply.innerHTML = '<div class="err">' + esc(msg) + '</div>';
            throw new Error(msg);
          }

          async function fetchJson(url, opts, timeoutMs) {
            const controller = new AbortController();
            const t = setTimeout(() => controller.abort(), Number(timeoutMs) || 12000);
            try {
              const r = await fetch(url, Object.assign({}, opts || {}, { signal: controller.signal }));
              const data = await r.json().catch(() => ({}));
              if (!r.ok) throw new Error(data.error || ('request_failed_' + r.status));
              return data;
            } catch (e) {
              const msg = String(e && e.name === 'AbortError' ? 'Timed out talking to the local mail server.' : (e && e.message ? e.message : e));
              throw new Error(msg);
            } finally {
              clearTimeout(t);
            }
          }

          async function postJson(url, body) {
            return await fetchJson(url, { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(body || {}) }, 15000);
          }

          async function postMultipart(url, fields, filesInput) {
            const fd = new FormData();
            for (const [k, v] of Object.entries(fields || {})) {
              fd.append(String(k), String(v ?? ''));
            }
            if (filesInput && filesInput.files) {
              for (const f of filesInput.files) {
                fd.append('attachments', f, f.name || 'attachment');
              }
            }
            const r = await fetch(url, { method: 'POST', body: fd });
            const data = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(data.error || ('request_failed_' + r.status));
            return data;
          }

          async function ensureDraft() {
            const out = await postJson('/messages/' + messageId + '/draft-ensure', {});
            draftId = out.id;
            return out.draft;
          }

          function replyUi(draft) {
            const toText = (draft.to_json ? (()=>{ try{ const a=JSON.parse(draft.to_json); return Array.isArray(a)?a.map(x=>x.address).filter(Boolean).join(', '):'';}catch{return '';} })() : '');
            // Back-compat: older drafts were created with a boilerplate reply. Show an empty box instead.
            // NOTE: This JS is embedded inside a server-side template string; be careful with backslashes.
            const raw = String(draft.body_text || '').replace(/\\r\\n/g, '\\n');
            const looksLikeOldBoilerplate = /^Hi[^\\n]*,\\n\\nThanks for your reply\\.\\n\\nBest,\\s*$/.test(raw);
            const initialBody = looksLikeOldBoilerplate ? '' : raw;
            reply.innerHTML = '' +
              '<div class=\"formRow\">' +
                '<div><label>To</label><input id=\"to\" disabled value=\"' + esc(toText) + '\" /></div>' +
                '<div><label>Subject</label><input id=\"subj\" disabled value=\"' + esc(draft.subject || '') + '\" /></div>' +
              '</div>' +
              '<div id=\"aiErr\" class=\"err\" style=\"display:none;\"></div>' +
              '<div style=\"display:flex; align-items:center; justify-content:space-between; gap:10px; margin-top:10px;\">' +
                '<label style=\"margin:0;\">Reply</label>' +
                '<button class=\"btn\" type=\"button\" id=\"aiBtnInline\">AI draft</button>' +
              '</div>' +
              '<div id=\"aiStatus\" class=\"muted\" style=\"margin-top:8px;display:none;\"></div>' +
              '<textarea id=\"replyText\" placeholder=\"Write your reply...\">' + esc(initialBody) + '</textarea>' +
              '<div style=\"margin-top:10px;\">' +
                '<label>Attachments (optional)</label>' +
                '<input id=\"replyFiles\" type=\"file\" multiple />' +
              '</div>' +
              '<div class=\"muted\" style=\"margin-top:10px;\">Tip: AI draft requires an OpenAI key in Setup.</div>';
          }

          function clearAiPollTimer() {
            if (aiPollTimer) {
              clearTimeout(aiPollTimer);
              aiPollTimer = null;
            }
          }

          function setAiStatus(text) {
            const el = document.getElementById('aiStatus');
            if (!el) return;
            const value = String(text || '').trim();
            if (!value) {
              el.style.display = 'none';
              el.textContent = '';
              return;
            }
            el.style.display = 'block';
            el.textContent = value;
          }

          function setAiBusy(nextBusy) {
            const busy = Boolean(nextBusy);
            if (busy) {
              aiBtn.textContent = 'Generating...';
              saveBtn.disabled = true;
              sendBtn.disabled = true;
            } else {
              aiBtn.textContent = 'AI draft';
              saveBtn.disabled = false;
              sendBtn.disabled = false;
            }
          }

          async function loadAll() {
            if (!messageId) {
              orig.innerHTML = '<div class=\"err\">Missing message_id.</div>';
              reply.innerHTML = '<div class=\"err\">Missing message_id.</div>';
              return;
            }
            const m = await fetchJson('/messages/' + messageId, { method: 'GET' }, 15000);
            const row = m.row;
            if (!row) throw new Error('Message not found (it may have been deleted). Close this window and try again.');
            catPill.textContent = row.category || 'mail';
            const rendered = renderMessageBodyContent(row, messageId);
            orig.innerHTML = '' +
              '<div style=\"font-weight:900;font-size:18px;\">' + esc(row.subject || '(no subject)') + '</div>' +
              '<div class=\"msgMeta\">' +
                '<span>' + esc((row.from_name ? (row.from_name + ' <' + (row.from_address||'') + '>') : (row.from_address||''))) + '</span>' +
                '<span>' + esc(fmt(row.date_ms)) + '</span>' +
              '</div>' +
              '<div class=\"msgText ' + (rendered.rich ? 'rich' : '') + '\">' + rendered.bodyHtml + '</div>' +
              rendered.attachmentsHtml;

            const d = await ensureDraft();
            replyUi(d);
            // Put cursor in the reply box immediately.
            setTimeout(() => {
              const ta = document.getElementById('replyText');
              if (ta) { ta.focus(); try { ta.setSelectionRange(0, 0); } catch {} }
              const inline = document.getElementById('aiBtnInline');
              if (inline) inline.onclick = () => aiBtn.click();
            }, 0);

            if (wantAi) {
              // Auto-run AI draft if requested.
              try {
                await startAiDraft();
              } catch (e) {
                // Keep the original email visible; show error only in the reply area.
                const aiErr = document.getElementById('aiErr');
                if (aiErr) {
                  aiErr.style.display = 'block';
                  aiErr.textContent = String(e && e.message ? e.message : e);
                }
              }
            }
          }

          async function pollAiDraftJob(jobId, runSeq) {
            const out = await fetchJson('/ai/reply-draft-jobs/' + String(jobId), { method: 'GET' }, 15000);
            if (Number(runSeq) !== Number(aiRunSeq)) return;
            const status = String(out && out.status ? out.status : '');
            const progress = String(out && out.progress_text ? out.progress_text : '');
            if (status === 'pending' || status === 'running') {
              setAiStatus(progress || 'Generating draft...');
              clearAiPollTimer();
              aiPollTimer = setTimeout(() => {
                void pollAiDraftJob(jobId, runSeq).catch(() => {});
              }, 850);
              return;
            }
            clearAiPollTimer();
            if (status === 'completed' && out && out.result) {
              const ta = document.getElementById('replyText');
              if (ta) ta.value = String(out.result.text || '');
              currentVersionId = Number(out.result.version_id || 0) || null;
              if (out.result.is_fallback) {
                setAiStatus('AI had trouble. This is a safe fallback draft. Click AI draft to retry.');
              } else {
                setAiStatus('Draft regenerated.');
              }
              setAiBusy(false);
              return;
            }
            if (status === 'cancelled') {
              setAiStatus('Previous run cancelled. Generating latest request...');
              aiPollTimer = setTimeout(() => {
                void pollAiDraftJob(jobId, runSeq).catch(() => {});
              }, 500);
              return;
            }
            setAiStatus('AI draft failed. Please retry.');
            setAiBusy(false);
          }

          async function startAiDraft() {
            aiRunSeq += 1;
            const runSeq = aiRunSeq;
            clearAiPollTimer();
            setAiBusy(true);
            setAiStatus('Reading thread...');
            const out = await postJson('/ai/reply-draft-jobs', {
              message_id: messageId,
              surface: 'popup',
              regenerate_from_version_id: Number(currentVersionId || 0) > 0 ? Number(currentVersionId) : null,
            });
            if (Number(runSeq) !== Number(aiRunSeq)) return;
            const jobId = Number(out && out.job_id ? out.job_id : 0);
            if (!jobId) throw new Error('missing_job_id');
            aiJobId = jobId;
            await pollAiDraftJob(jobId, runSeq);
          }

          aiBtn.addEventListener('click', async () => {
            try {
              await startAiDraft();
            } catch (e) {
              const aiErr = document.getElementById('aiErr');
              if (aiErr) {
                aiErr.style.display = 'block';
                aiErr.textContent = String(e && e.message ? e.message : e);
              } else {
                alert(String(e && e.message ? e.message : e));
              }
              setAiBusy(false);
              setAiStatus('AI draft failed. Please retry.');
            }
          });

          saveBtn.addEventListener('click', async () => {
            try {
              if (!draftId) await ensureDraft();
              const ta = document.getElementById('replyText');
              await postJson('/drafts/' + draftId, { body_text: ta ? ta.value : '' });
              alert('Saved.');
            } catch (e) {
              alert(String(e && e.message ? e.message : e));
            }
          });

          sendBtn.addEventListener('click', async () => {
            try {
              if (!confirm('Send this email now?')) return;
              if (!draftId) await ensureDraft();
              const ta = document.getElementById('replyText');
              const filesEl = document.getElementById('replyFiles');
              await postMultipart('/drafts/' + draftId + '/send', { body_text: ta ? ta.value : '' }, filesEl);
              alert('Sent.');
            } catch (e) {
              alert(String(e && e.message ? e.message : e));
            }
          });

          function showFatal(err) {
            const msg = String(err && err.message ? err.message : err);
            const html = '<div class=\"err\">' + esc(msg) + '<div style=\"margin-top:10px;\"><button class=\"btn\" id=\"retryBtn\" type=\"button\">Retry</button></div></div>';
            if (orig) orig.innerHTML = html;
            if (reply) reply.innerHTML = html;
            const b = document.getElementById('retryBtn');
            if (b) b.onclick = () => {
              if (orig) orig.innerHTML = '<div class=\"muted\">Loading…</div>';
              if (reply) reply.innerHTML = '<div class=\"muted\">Loading…</div>';
              loadAll().catch(showFatal);
            };
          }

          try {
            loadAll().catch(showFatal);
          } catch (e) {
            showFatal(e);
          }
        </script>`,
      }),
    );
  });

  app.get("/compose-new", (_req, res) => {
    const accounts = opts.getAccounts();
    const accountOptions = accounts
      .map(
        (a) =>
          `<option value="${escapeHtml(a.id)}">${escapeHtml(a.email)} (${escapeHtml(String(a.provider).toUpperCase())})</option>`,
      )
      .join("");
    const hasAccounts = accounts.length > 0;

    res.type("html").send(
      renderShell({
        title: "Snail Mail - New Email",
        active: "inbox",
        extraHead: `<style>
          .composeNewCard {
            margin-top: 12px;
            border: 1px solid var(--line);
            border-radius: 16px;
            background: rgba(255,255,255,0.03);
            padding: 16px;
            max-width: 920px;
          }
          .composeGrid { display: grid; grid-template-columns: 1fr; gap: 12px; }
          .row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
          .composeNewCard textarea { min-height: 320px; resize: vertical; }
          .composeNotice {
            margin-top: 10px;
            padding: 10px 12px;
            border-radius: 12px;
            border: 1px solid rgba(255,255,255,0.2);
            background: rgba(255,255,255,0.05);
            color: var(--text);
            display: none;
          }
          .composeNotice.ok {
            display: block;
            border-color: rgba(83,208,179,0.45);
            background: rgba(83,208,179,0.12);
          }
          .composeNotice.err {
            display: block;
            border-color: rgba(255,92,122,0.45);
            background: rgba(255,92,122,0.12);
          }
          .composePrimary {
            border-color: rgba(91,157,255,0.9) !important;
            background: linear-gradient(180deg, rgba(84, 158, 255, 0.98), rgba(53, 118, 232, 0.98)) !important;
            color: #fff !important;
            font-weight: 900;
            box-shadow: 0 10px 22px rgba(37, 96, 208, 0.35), inset 0 1px 0 rgba(255,255,255,0.25);
          }
          .composePrimary:hover {
            background: linear-gradient(180deg, rgba(98, 168, 255, 1), rgba(61, 126, 240, 1)) !important;
          }
          @media (max-width: 900px) { .row2 { grid-template-columns: 1fr; } }
        </style>`,
        body: `
          <div class="topbar">
            <div>
              <div class="title">Compose New Email</div>
              <div class="sub">Write a brand-new email and send it from any connected account.</div>
            </div>
            <div class="actions">
              <a class="btn" href="/ui">Back to Inbox</a>
              <a class="btn" href="/drafts-ui">Open Drafts</a>
            </div>
          </div>
          <div class="composeNewCard">
            ${
              hasAccounts
                ? `
              <div class="composeGrid">
                <div class="row2">
                  <div>
                    <label>From account</label>
                    <select id="newAccount">${accountOptions}</select>
                  </div>
                  <div>
                    <label>To</label>
                    <input id="newTo" list="recipientHints" placeholder="name@company.com, second@company.com" />
                    <datalist id="recipientHints"></datalist>
                  </div>
                </div>
                <div>
                  <label>Subject</label>
                  <input id="newSubject" placeholder="Subject line" />
                </div>
                <div>
                  <label>Message</label>
                  <textarea id="newBody" placeholder="Write your email..."></textarea>
                </div>
                <div>
                  <label>Attachments (optional)</label>
                  <input id="newFiles" type="file" multiple />
                  <div class="muted" style="margin-top:6px;">Attachments are included when sending. Saved drafts currently keep text/subject/recipients only.</div>
                </div>
                <div class="actions">
                  <button class="btn" id="saveDraftBtn" type="button">Save draft</button>
                  <button class="btn composePrimary" id="sendNewBtn" type="button">Send email</button>
                </div>
                <div id="composeNotice" class="composeNotice"></div>
              </div>
            `
                : `
              <div class="muted">No email accounts are configured yet. Go to Setup and add at least one account first.</div>
              <div class="actions" style="margin-top:10px;">
                <a class="btn primary" href="/setup">Open Setup</a>
              </div>
            `
            }
          </div>
        `,
        extraScript: hasAccounts
          ? `<script>
            const noticeEl = document.getElementById('composeNotice');
            const saveBtn = document.getElementById('saveDraftBtn');
            const sendBtn = document.getElementById('sendNewBtn');
            const accountEl = document.getElementById('newAccount');
            const toEl = document.getElementById('newTo');
            const hintsEl = document.getElementById('recipientHints');
            const subjEl = document.getElementById('newSubject');
            const bodyEl = document.getElementById('newBody');
            const filesEl = document.getElementById('newFiles');
            let hintTimer = null;

            function setNotice(kind, msg) {
              if (!noticeEl) return;
              noticeEl.className = 'composeNotice ' + (kind || '');
              noticeEl.textContent = String(msg || '');
            }

            function payload() {
              return {
                account_id: accountEl ? accountEl.value : '',
                to: toEl ? toEl.value : '',
                subject: subjEl ? subjEl.value : '',
                body_text: bodyEl ? bodyEl.value : '',
              };
            }

            async function postJson(url, body) {
              const r = await fetch(url, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body || {}),
              });
              const data = await r.json().catch(() => ({}));
              if (!r.ok) throw new Error(data.error || ('request_failed_' + r.status));
              return data;
            }

            async function postMultipart(url, fields, filesInput) {
              const fd = new FormData();
              for (const [k, v] of Object.entries(fields || {})) {
                fd.append(String(k), String(v ?? ''));
              }
              if (filesInput && filesInput.files) {
                for (const f of filesInput.files) {
                  fd.append('attachments', f, f.name || 'attachment');
                }
              }
              const r = await fetch(url, { method: 'POST', body: fd });
              const data = await r.json().catch(() => ({}));
              if (!r.ok) throw new Error(data.error || ('request_failed_' + r.status));
              return data;
            }

            function setBusy(v) {
              if (saveBtn) saveBtn.disabled = !!v;
              if (sendBtn) sendBtn.disabled = !!v;
            }

            function currentRecipientQuery() {
              if (!toEl) return '';
              const raw = String(toEl.value || '');
              const parts = raw.split(/[,\n;]+/g);
              return String(parts[parts.length - 1] || '').trim().replace(/^"|"$/g, '');
            }

            async function refreshRecipientHints() {
              if (!toEl || !hintsEl) return;
              const q = currentRecipientQuery();
              if (!q || q.length < 1) {
                hintsEl.innerHTML = '';
                return;
              }
              try {
                const r = await fetch('/recipients/suggest?q=' + encodeURIComponent(q), { method: 'GET' });
                const out = await r.json().catch(() => ({ rows: [] }));
                const rows = Array.isArray(out && out.rows) ? out.rows : [];
                hintsEl.innerHTML = rows
                  .slice(0, 12)
                  .map((row) => {
                    const label = row && row.label ? String(row.label) : '';
                    return label ? ('<option value="' + label.replace(/"/g, '&quot;') + '"></option>') : '';
                  })
                  .join('');
              } catch {
                hintsEl.innerHTML = '';
              }
            }

            if (toEl) setTimeout(() => toEl.focus(), 0);
            if (toEl) toEl.addEventListener('input', () => {
              clearTimeout(hintTimer);
              hintTimer = setTimeout(() => {
                void refreshRecipientHints();
              }, 120);
            });

            if (saveBtn) saveBtn.addEventListener('click', async () => {
              try {
                setBusy(true);
                setNotice('', '');
                const out = await postJson('/compose-new/save', payload());
                setNotice('ok', 'Draft saved successfully. Draft #' + String(out.id));
              } catch (e) {
                setNotice('err', String(e && e.message ? e.message : e));
              } finally {
                setBusy(false);
              }
            });

            if (sendBtn) sendBtn.addEventListener('click', async () => {
              try {
                if (!confirm('Send this email now?')) return;
                setBusy(true);
                setNotice('', '');
                const out = await postMultipart('/compose-new/send', payload(), filesEl);
                setNotice('ok', 'Email sent successfully.');
                if (toEl) toEl.value = '';
                if (subjEl) subjEl.value = '';
                if (bodyEl) bodyEl.value = '';
                if (filesEl) filesEl.value = '';
              } catch (e) {
                setNotice('err', String(e && e.message ? e.message : e));
              } finally {
                setBusy(false);
              }
            });
          </script>`
          : "",
      }),
    );
  });

  app.post("/compose-new/save", (req, res) => {
    const accountId = String(req.body?.account_id ?? "").trim();
    const account = opts.getAccounts().find((a) => a.id === accountId);
    if (!account) return res.status(400).json({ error: "unknown_account" });

    const to = parseRecipientInput(req.body?.to);
    if (to.length === 0) return res.status(400).json({ error: "Please enter at least one valid recipient email." });

    const subject = String(req.body?.subject ?? "").trim();
    const bodyText = String(req.body?.body_text ?? "");
    const now = Date.now();
    const info = db
      .prepare(
        `INSERT INTO drafts (account_id, to_json, subject, body_text, created_at, updated_at, source_message_rowid, status)
         VALUES (?, ?, ?, ?, ?, ?, NULL, 'draft')`,
      )
      .run(account.id, JSON.stringify(to), subject, bodyText, now, now);
    res.json({ ok: true, id: Number(info.lastInsertRowid) });
  });

  app.post("/compose-new/send", upload.array("attachments", 8), async (req, res) => {
    const accountId = String(req.body?.account_id ?? "").trim();
    const account = opts.getAccounts().find((a) => a.id === accountId);
    if (!account) return res.status(400).json({ error: "unknown_account" });

    const to = parseRecipientInput(req.body?.to);
    if (to.length === 0) return res.status(400).json({ error: "Please enter at least one valid recipient email." });

    const subject = String(req.body?.subject ?? "").trim();
    const bodyText = sanitizeOutgoingBodyText(String(req.body?.body_text ?? ""));
    const attachments = extractUploadedAttachments(req.files);

    const now = Date.now();
    const info = db
      .prepare(
        `INSERT INTO drafts (account_id, to_json, subject, body_text, created_at, updated_at, source_message_rowid, status)
         VALUES (?, ?, ?, ?, ?, ?, NULL, 'draft')`,
      )
      .run(account.id, JSON.stringify(to), subject, bodyText, now, now);
    const draftId = Number(info.lastInsertRowid);

    try {
      await sendMailFromDraft({
        account,
        to,
        subject,
        body_text: bodyText,
        attachments,
        redirectUri: `${opts.publicBaseUrl}/auth/google/callback`,
      });
      db.prepare(`UPDATE drafts SET status='sent', updated_at=? WHERE id=?`).run(Date.now(), draftId);
      res.json({ ok: true, sent: true, draft_id: draftId });
    } catch (e) {
      res.status(500).json({ error: String((e as Error)?.message ?? e), draft_id: draftId });
    }
  });

  app.get("/jobs-ui", (_req, res) => {
    res.type("html").send(
      renderShell({
        title: "Snail Mail - Jobs",
        active: "jobs",
        body: `
    <div class="card">
      <div class="muted">Direct-to-you Inbox/Mail emails always get an auto-AI draft. These templates improve role accuracy.</div>
      <div class="muted" id="jobMode" style="margin-top:8px;">Creating a new template</div>
      <form id="jobForm" enctype="multipart/form-data">
        <div class="grid2">
          <div>
            <label>Template name (for you)</label>
            <input name="name" placeholder="Founding Ops (Theta)" />
          </div>
          <div>
            <label>Role title (candidate-facing)</label>
            <input name="role_title" placeholder="Founding Operations Manager" />
          </div>
        </div>

        <div class="grid2">
          <div>
            <label>Match text (optional, helps role matching)</label>
            <input name="subject_contains" placeholder="Founding Operations Role @ Startup..." />
          </div>
          <div></div>
        </div>

        <div class="grid2">
          <div>
            <label>Job post URL (paste once, then auto-fill)</label>
            <input name="role_source_url" placeholder="https://company.com/jobs/founding-ops" />
          </div>
          <div style="display:flex;align-items:flex-end;">
            <button class="btn" type="button" id="prefillBtn">Auto-fill from link</button>
          </div>
        </div>
        <div id="prefillStatus" class="muted" style="margin-top:6px;"></div>

        <label>Job description / role info (used for drafting)</label>
        <textarea name="job_description" placeholder="Paste the job description here or use auto-fill…"></textarea>

        <label>Role keywords (optional, comma-separated)</label>
        <div class="muted" style="margin-top:4px;margin-bottom:8px;line-height:1.35;">Used only to improve role matching when subject lines vary. Safe to leave blank.</div>
        <input name="role_keywords" placeholder="founding ops, operations manager, series b, startup" />

        <div class="grid2">
          <div>
            <label>Role location (answer candidates directly)</label>
            <input name="role_location" placeholder="San Francisco, CA" />
          </div>
          <div>
            <label>Salary range</label>
            <input name="role_salary_range" placeholder="$160k-$200k base + equity" />
          </div>
        </div>

        <div class="grid2">
          <div>
            <label>Work policy</label>
            <input name="role_work_policy" placeholder="Hybrid (3 days onsite in SF)" />
          </div>
          <div>
            <label>Job description link</label>
            <input name="role_job_link" placeholder="https://company.com/jobs/founding-ops" />
          </div>
        </div>

        <label>Job description PDF upload (real file to attach on replies)</label>
        <input type="file" name="role_job_pdf" accept="application/pdf,.pdf" />
        <div id="currentPdf" class="muted" style="margin-top:6px;">No PDF uploaded.</div>
        <label style="display:flex;align-items:center;gap:8px;margin-top:6px;">
          <input type="checkbox" name="remove_role_job_pdf" value="1" />
          Remove saved PDF
        </label>

        <label>Interview process summary (optional)</label>
        <input name="role_interview_process" placeholder="Recruiter screen -> Hiring manager -> Panel -> Final" />

        <div class="title" style="font-size:14px;margin-top:12px;">Optional Structured Fields (Paraform)</div>
        <div class="grid2">
          <div>
            <label>Experience</label>
            <input name="role_experience" placeholder="5-15 years of experience in fullstack engineering" />
          </div>
          <div>
            <label>Equity</label>
            <input name="role_equity" placeholder="Offers equity" />
          </div>
        </div>
        <div class="grid2">
          <div>
            <label>Visa policy</label>
            <input name="role_visa_policy" placeholder="Visa sponsorship available / not available" />
          </div>
          <div>
            <label>Employment type</label>
            <input name="role_employment_type" placeholder="Full-time" />
          </div>
        </div>
        <div class="grid2">
          <div>
            <label>Hiring manager</label>
            <input name="role_hiring_manager" placeholder="Rayan Garg" />
          </div>
          <div>
            <label>Report to</label>
            <input name="role_report_to" placeholder="Manager name or LinkedIn URL" />
          </div>
        </div>
        <div class="grid2">
          <div>
            <label>Company name</label>
            <input name="role_company_name" placeholder="Clarion" />
          </div>
          <div>
            <label>Team size</label>
            <input name="role_team_size" placeholder="10 employees" />
          </div>
        </div>
        <div class="grid2">
          <div>
            <label>Founded year</label>
            <input name="role_founded_year" placeholder="2024" />
          </div>
          <div>
            <label>Total funding</label>
            <input name="role_total_funding" placeholder="$5.4M" />
          </div>
        </div>
        <div class="grid2">
          <div>
            <label>Company website</label>
            <input name="role_company_website" placeholder="https://www.clarionhealth.com" />
          </div>
          <div>
            <label>Company LinkedIn</label>
            <input name="role_company_linkedin" placeholder="https://www.linkedin.com/company/..." />
          </div>
        </div>
        <label>Company locations</label>
        <input name="role_company_locations" placeholder="New York City" />
        <label>About company</label>
        <textarea name="role_company_about" placeholder="About company section from the posting"></textarea>
        <label>About team</label>
        <textarea name="role_about_team" placeholder="About the team section"></textarea>
        <label>Role responsibilities</label>
        <textarea name="role_responsibilities" placeholder="Role responsibilities section"></textarea>
        <label>Role qualifications</label>
        <textarea name="role_qualifications" placeholder="Qualifications section"></textarea>
        <label>Tech stack</label>
        <textarea name="role_tech_stack" placeholder="Tech stack section"></textarea>
        <label>Product</label>
        <textarea name="role_product" placeholder="Product section"></textarea>
        <label>Benefits</label>
        <textarea name="role_benefits" placeholder="Benefits section"></textarea>

        <label>Extra context (optional)</label>
        <textarea name="extra_context" placeholder="Hiring manager, location, comp range, process, etc…"></textarea>

        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <button class="btn primary" type="submit" id="jobSaveBtn">Save Job Template</button>
          <button class="btn" type="button" id="jobCancelBtn" style="display:none;">Cancel edit</button>
        </div>
      </form>
    </div>

    <div class="card">
      <div class="title" style="font-size:14px;">Saved Templates</div>
      <div id="jobs" class="muted">Loading…</div>
    </div>
    `,
        extraScript: `<script>
      let editId = null;
      let jobsById = {};
      const formEl = document.getElementById('jobForm');
      const jobsEl = document.getElementById('jobs');
      const modeEl = document.getElementById('jobMode');
      const saveBtn = document.getElementById('jobSaveBtn');
      const cancelBtn = document.getElementById('jobCancelBtn');
      const prefillBtn = document.getElementById('prefillBtn');
      const prefillStatusEl = document.getElementById('prefillStatus');
      const currentPdfEl = document.getElementById('currentPdf');

      function esc(s){ return String(s||'').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',\"'\":'&#39;'}[ch])); }
      function linkCell(url, label) {
        const raw = String(url || '').trim();
        if (!raw) return '-';
        const safeUrl = esc(raw);
        const safeLabel = esc(label || raw);
        return '<a href=\"' + safeUrl + '\" target=\"_blank\" rel=\"noreferrer noopener\">' + safeLabel + '</a>';
      }

      function setField(name, value) {
        if (!formEl) return;
        const el = formEl.querySelector('[name="' + name + '"]');
        if (el) el.value = (value == null ? '' : String(value));
      }

      function getField(name) {
        if (!formEl) return '';
        const el = formEl.querySelector('[name="' + name + '"]');
        return el && 'value' in el ? String(el.value || '') : '';
      }

      function setPrefillStatus(kind, text) {
        if (!prefillStatusEl) return;
        prefillStatusEl.textContent = text || '';
        prefillStatusEl.style.color = kind === 'err' ? '#ff8aa0' : (kind === 'ok' ? '#53d0b3' : 'rgba(255,255,255,0.70)');
      }

      function setCurrentPdf(row) {
        if (!currentPdfEl) return;
        if (row && row.role_job_pdf_name && row.id) {
          currentPdfEl.innerHTML = 'Saved PDF: <a href="/jobs/' + String(row.id) + '/pdf" target="_blank" rel="noreferrer">' + esc(row.role_job_pdf_name) + '</a>';
          return;
        }
        currentPdfEl.textContent = 'No PDF uploaded.';
      }

      function syncModeUi() {
        const editing = Number.isFinite(Number(editId)) && Number(editId) > 0;
        if (modeEl) modeEl.textContent = editing ? ('Editing template #' + String(editId)) : 'Creating a new template';
        if (saveBtn) saveBtn.textContent = editing ? 'Update Template' : 'Save Job Template';
        if (cancelBtn) cancelBtn.style.display = editing ? '' : 'none';
      }

      function beginEdit(id) {
        const row = jobsById[String(id)];
        if (!row || !formEl) return;
        editId = Number(id);
        const namedFields = formEl.querySelectorAll('[name]');
        for (const el of namedFields) {
          const name = el.getAttribute('name');
          if (!name) continue;
          if (!(name in row)) continue;
          setField(name, row[name]);
        }
        const removePdf = formEl.querySelector('[name="remove_role_job_pdf"]');
        if (removePdf) removePdf.checked = false;
        const pdfInput = formEl.querySelector('[name="role_job_pdf"]');
        if (pdfInput) pdfInput.value = '';
        setCurrentPdf(row);
        setPrefillStatus('', '');
        syncModeUi();
        try { formEl.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch {}
      }

      function clearEditMode() {
        editId = null;
        if (formEl) formEl.reset();
        setCurrentPdf(null);
        setPrefillStatus('', '');
        syncModeUi();
      }

      function applyPrefill(prefill) {
        if (!prefill) return;
        const maybeSetHint = (name, value) => {
          if (!String(getField(name)).trim() && value) setField(name, value);
        };
        maybeSetHint('name', prefill.name_hint);

        // Core mappings kept explicit for backward compatibility.
        setField('role_source_url', prefill.source_url || getField('role_source_url'));
        setField('role_job_link', prefill.role_job_link || getField('role_job_link'));

        // Flexible mapping: if a form field exists with the same name as a prefill key, populate it.
        // This supports newly added job fields without hard-coding every input name here.
        const skipKeys = new Set(['source_url', 'name_hint', 'subject_contains_hint', 'confidence', 'notes']);
        for (const [key, value] of Object.entries(prefill)) {
          if (skipKeys.has(key)) continue;
          if (value == null) continue;
          if (key === 'extra_context') {
            const existing = String(getField('extra_context') || '').trim();
            if (!existing) setField('extra_context', value);
            continue;
          }
          setField(key, value);
        }
      }

      async function refreshJobs() {
        const r = await fetch('/jobs');
        const data = await r.json();
        const rows = data.rows || [];
        jobsById = {};
        for (const r of rows) jobsById[String(r.id)] = r;
        if (!rows.length) {
          jobsEl.textContent = 'No templates yet.';
          return;
        }
        jobsEl.innerHTML = rows.map(j =>
          '<div style="padding:10px 0;border-top:1px solid rgba(255,255,255,0.08);display:flex;align-items:center;justify-content:space-between;gap:10px;">' +
          '<div style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' +
          '<strong>' + esc(j.name) + '</strong>' +
          (String(j.role_title || '').trim() ? ('<span class="muted"> · Title: ' + esc(j.role_title) + '</span>') : '') +
          (String(j.subject_contains || '').trim() ? ('<span class="muted"> · Match: ' + esc(j.subject_contains) + '</span>') : '') +
          '</div>' +
          '<div style="display:flex;gap:8px;align-items:center;flex:0 0 auto;">' +
          '<button class="btn" type="button" data-action="edit_job" data-id="' + String(j.id) + '">Edit</button>' +
          '<button class="btn danger" type="button" data-action="delete_job" data-id="' + String(j.id) + '">Delete</button>' +
          '</div>' +
          '</div>'
        ).join('');
      }

      formEl.addEventListener('submit', async (e) => {
        e.preventDefault();
        const wasEditing = Number.isFinite(Number(editId)) && Number(editId) > 0;
        const url = wasEditing ? ('/jobs/' + String(editId)) : '/jobs';
        const fd = new FormData(formEl);
        const r = await fetch(url, { method:'POST', body: fd });
        const out = await r.json().catch(() => ({}));
        if (!r.ok) { alert(out.error || 'Failed to save template'); return; }
        clearEditMode();
        await refreshJobs();
        alert(wasEditing ? 'Template updated.' : 'Template saved.');
      });

      if (prefillBtn) prefillBtn.addEventListener('click', async () => {
        const url = String(getField('role_source_url')).trim();
        if (!url) {
          setPrefillStatus('err', 'Paste a job URL first.');
          return;
        }
        setPrefillStatus('', 'Scanning link and extracting fields...');
        prefillBtn.disabled = true;
        try {
          const r = await fetch('/jobs/prefill-from-link', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url }),
          });
          const out = await r.json().catch(() => ({}));
          if (!r.ok || !out.prefill) {
            throw new Error(out.error || 'Unable to auto-fill from this link');
          }
          applyPrefill(out.prefill);
          setPrefillStatus('ok', 'Auto-fill complete. Review and save.');
        } catch (err) {
          setPrefillStatus('err', String(err && err.message ? err.message : err));
        } finally {
          prefillBtn.disabled = false;
        }
      });

      if (cancelBtn) cancelBtn.addEventListener('click', () => clearEditMode());

      jobsEl.addEventListener('click', async (e) => {
        const t = e.target && e.target.closest ? e.target.closest('[data-action][data-id]') : null;
        if (!t) return;
        const id = Number(t.dataset.id || '0');
        if (!id) return;
        const act = String(t.dataset.action || '');
        if (act === 'edit_job') {
          beginEdit(id);
          return;
        }
        if (act === 'delete_job') {
          const row = jobsById[String(id)];
          const label = row && row.name ? row.name : ('template #' + String(id));
          if (!confirm('Delete ' + label + '?')) return;
          const r = await fetch('/jobs/' + String(id) + '/delete', { method:'POST' });
          if (!r.ok) { alert(await r.text()); return; }
          await r.json();
          if (Number(editId) === id) clearEditMode();
          await refreshJobs();
        }
      });

      syncModeUi();
      setCurrentPdf(null);
      refreshJobs().catch(err => document.getElementById('jobs').textContent = String(err));
    </script>`,
      }),
    );
  });

  app.get("/drafts-ui", (_req, res) => {
    res.type("html").send(
      renderShell({
        title: "Snail Mail - Drafts",
        active: "drafts",
        extraHead: `<style>
          .splitD {
            margin-top: 0;
            display: flex;
            gap: 12px;
            align-items: stretch;
            height: calc(100vh - 56px);
          }
          .splitter {
            width: 14px;
            flex: 0 0 auto;
            cursor: col-resize;
            position: relative;
            border-radius: 10px;
            background: rgba(255,255,255,0.015);
            border: 1px solid rgba(255,255,255,0.07);
            align-self: stretch;
          }
          .splitter:after {
            content: "";
            position: absolute;
            top: 50%;
            left: 50%;
            width: 4px;
            height: 56px;
            transform: translate(-50%, -50%);
            border-radius: 999px;
            background: rgba(255,255,255,0.10);
          }
          .splitter:before {
            content: "";
            position: absolute;
            top: 50%;
            left: 50%;
            width: 8px;
            height: 34px;
            transform: translate(-50%, -50%);
            border-radius: 999px;
            background:
              radial-gradient(circle, rgba(255,255,255,0.28) 0 1.2px, transparent 1.4px) center/8px 10px repeat-y;
            opacity: 0.75;
            pointer-events: none;
          }
          .splitter:hover { background: rgba(255,255,255,0.05); border-color: rgba(255,255,255,0.12); }
          .splitter:hover:after { background: rgba(255,255,255,0.16); }
          .splitter:hover:before { opacity: 1; }
          .splitter.dragging { background: rgba(83,208,179,0.10); border-color: rgba(83,208,179,0.25); }
          .paneLeft { flex: 0 0 auto; width: 520px; min-width: 320px; }
          .paneRight { flex: 1 1 auto; min-width: 0; }
          .pane {
            border: 1px solid var(--line);
            border-radius: 16px;
            background: rgba(255,255,255,0.03);
            overflow: hidden;
            height: 100%;
            display: flex;
            flex-direction: column;
            min-height: 0;
          }
          .paneHeader {
            padding: 12px 12px;
            border-bottom: 1px solid var(--line);
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
            background: rgba(255,255,255,0.02);
          }
          .search {
            width: 100%;
            padding: 9px 10px;
            border-radius: 999px;
            border: 1px solid var(--line);
            background: rgba(0,0,0,0.22);
            color: var(--text);
            outline: none;
          }
          .list { margin: 0; border: none; border-radius: 0; }
          .draftRow {
            padding: 12px 12px;
            border-top: 1px solid var(--line);
            cursor: pointer;
            display: grid;
            grid-template-columns: 1fr auto;
            gap: 10px;
            align-items: start;
          }
          .draftRow:hover { background: rgba(255,255,255,0.045); }
          .draftRow.selected { background: rgba(83,208,179,0.12); border-top-color: rgba(83,208,179,0.35); }
          .dSubj { font-weight: 900; font-size: 13px; overflow:hidden; text-overflow: ellipsis; white-space: nowrap; }
          .dMeta { margin-top: 4px; color: var(--muted); font-size: 12px; overflow:hidden; text-overflow: ellipsis; white-space: nowrap; }
          .dTime { color: var(--muted); font-size: 12px; white-space: nowrap; }
          .editor { padding: 14px; flex: 1; min-height: 0; display:flex; flex-direction: column; }
          .editor textarea { flex: 1; min-height: 0; resize: none; margin-top: 10px; }
          .bar { margin-top: 10px; display:flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
          @media (max-width: 1100px) {
            .splitD { flex-direction: column; height: auto; }
            .splitter { display: none; }
            .paneLeft { width: auto !important; min-width: 0; }
          }
        </style>`,
        body: `
    <div class="splitD">
      <div class="pane paneLeft" id="draftPaneLeft">
        <div class="paneHeader">
          <input id="dq" class="search" placeholder="Search drafts..." />
        </div>
        <div id="dlist" class="list"><div class="empty">Loading…</div></div>
      </div>
      <div class="splitter" id="draftSplitter" title="Drag to resize"></div>
      <div class="pane paneRight">
        <div class="paneHeader">
          <div class="paneTitle">Draft</div>
          <div class="actions">
            <button class="btn primary" id="sendBtn" disabled>Send</button>
          </div>
        </div>
        <div class="editor" id="editor">
          <div class="muted">Select a draft on the left.</div>
        </div>
      </div>
    </div>
    `,
        extraScript: `<script>
          const state = { q:'', rows:[], selectedId:null };
          const qEl = document.getElementById('dq');
          const listEl = document.getElementById('dlist');
          const editorEl = document.getElementById('editor');
          const sendBtn = document.getElementById('sendBtn');
          const draftPaneLeftEl = document.getElementById('draftPaneLeft');
          const draftSplitterEl = document.getElementById('draftSplitter');

          (function initDraftSplitter(){
            if (!draftPaneLeftEl || !draftSplitterEl) return;
            const key = 'rm_split_d_leftw';
            function clamp(n, min, max) { return Math.max(min, Math.min(max, n)); }
            function applyWidth(px) { draftPaneLeftEl.style.width = String(Math.round(px)) + 'px'; }
            const saved = Number(localStorage.getItem(key) || '');
            if (Number.isFinite(saved) && saved > 0) applyWidth(saved);
            draftSplitterEl.addEventListener('dblclick', () => {
              localStorage.removeItem(key);
              draftPaneLeftEl.style.width = '';
            });
            draftSplitterEl.addEventListener('mousedown', (ev) => {
              if (window.matchMedia && window.matchMedia('(max-width: 1100px)').matches) return;
              ev.preventDefault();
              draftSplitterEl.classList.add('dragging');
              document.body.style.userSelect = 'none';
              document.body.style.cursor = 'col-resize';
              const startX = ev.clientX;
              const startW = draftPaneLeftEl.getBoundingClientRect().width;
              const totalW = (draftPaneLeftEl.parentElement ? draftPaneLeftEl.parentElement.getBoundingClientRect().width : (startW + 600));
              function onMove(e) {
                const dx = e.clientX - startX;
                const minW = 320;
                const maxW = Math.max(minW, totalW - 360);
                applyWidth(clamp(startW + dx, minW, maxW));
              }
              function onUp() {
                draftSplitterEl.classList.remove('dragging');
                document.body.style.userSelect = '';
                document.body.style.cursor = '';
                const w = draftPaneLeftEl.getBoundingClientRect().width;
                localStorage.setItem(key, String(Math.round(w)));
                window.removeEventListener('mousemove', onMove);
                window.removeEventListener('mouseup', onUp);
              }
              window.addEventListener('mousemove', onMove);
              window.addEventListener('mouseup', onUp);
            });
          })();

          function esc(s){ return String(s||'').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',\"'\":'&#39;'}[ch])); }
          function fmt(ms){ try { return new Date(ms).toLocaleString(); } catch { return ''; } }

          async function postJson(url, body) {
            const r = await fetch(url, { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(body || {}) });
            const txt = await r.text();
            if (!r.ok) throw new Error(txt);
            return txt ? JSON.parse(txt) : {};
          }

          function matches(d) {
            const q = state.q.trim().toLowerCase();
            if (!q) return true;
            return ((d.subject||'') + ' ' + (d.to_text||'') + ' ' + (d.account_id||'')).toLowerCase().includes(q);
          }

          function renderList() {
            const rows = (state.rows || []).filter(matches);
            if (!rows.length) { listEl.innerHTML = '<div class="empty">No drafts.</div>'; return; }
            listEl.innerHTML = rows.map(d => {
              const sel = (Number(state.selectedId) === Number(d.id)) ? 'selected' : '';
              return '<div class="draftRow ' + sel + '" data-id="' + d.id + '">' +
                '<div>' +
                  '<div class="dSubj">' + esc(d.subject || '(no subject)') + '</div>' +
                  '<div class="dMeta">To: ' + esc(d.to_text || '') + ' | ' + esc(d.account_id) + ' | ' + esc(d.status) + '</div>' +
                '</div>' +
                '<div class="dTime">' + esc(fmt(d.updated_at)) + '</div>' +
              '</div>';
            }).join('');
          }

          function renderEditor(d) {
            if (!d) { editorEl.innerHTML = '<div class="muted">Select a draft on the left.</div>'; sendBtn.disabled = true; return; }
            sendBtn.disabled = false;
            editorEl.innerHTML =
              '<div><div class="title" style="font-size:14px;">' + esc(d.subject || '(no subject)') + '</div>' +
              '<div class="muted" style="margin-top:6px;">To: ' + esc(d.to_text || '') + ' | ' + esc(d.account_id) + ' | ' + esc(d.status) + '</div></div>' +
              '<textarea id="dtext">' + esc(d.body_text || '') + '</textarea>' +
              '<div class="bar">' +
                '<button class="btn" id="saveBtn">Save</button>' +
              '</div>';

            document.getElementById('saveBtn').onclick = async () => {
              const body = document.getElementById('dtext').value;
              await postJson('/drafts/' + d.id, { body_text: body });
              alert('Saved.');
            };
          }

          async function loadDraft(id) {
            state.selectedId = id;
            const r = await fetch('/drafts/' + id);
            const data = await r.json();
            renderList();
            renderEditor(data.row && { ...data.row, to_text: (data.row.to_json ? (()=>{ try{ const a=JSON.parse(data.row.to_json); return Array.isArray(a)?a.map(x=>x.address).filter(Boolean).join(', '):'';}catch{return '';} })() : '') });
          }

          async function loadAll() {
            const r = await fetch('/drafts');
            const data = await r.json();
            state.rows = data.rows || [];
            renderList();
          }

          listEl.addEventListener('click', (e) => {
            const row = e.target.closest('.draftRow');
            if (!row) return;
            loadDraft(Number(row.dataset.id)).catch(err => alert(String(err)));
          });

          sendBtn.addEventListener('click', async () => {
            if (!state.selectedId) return;
            if (!confirm('Send this email now?')) return;
            const body = document.getElementById('dtext') ? document.getElementById('dtext').value : undefined;
            await postJson('/drafts/' + state.selectedId + '/send', { body_text: body });
            alert('Sent.');
            state.selectedId = null;
            await loadAll();
            renderEditor(null);
          });

          let t = null;
          qEl.addEventListener('input', () => {
            clearTimeout(t);
            t = setTimeout(() => { state.q = qEl.value || ''; renderList(); }, 120);
          });

          loadAll().catch(err => listEl.innerHTML = '<div class="empty">' + esc(String(err)) + '</div>');
        </script>`,
      }),
    );
  });

  // Local setup page (so you don't need to edit files manually).
  app.get("/setup", (_req, res) => {
    const aiSaved = typeof _req.query.ai_saved === "string" && _req.query.ai_saved === "1";
    const aiCleared = typeof _req.query.ai_cleared === "string" && _req.query.ai_cleared === "1";
    const aiCredentialsSaved = typeof _req.query.ai_credentials_saved === "string" && _req.query.ai_credentials_saved === "1";
    const aiVoiceSaved = typeof _req.query.ai_voice_saved === "string" && _req.query.ai_voice_saved === "1";
    const aiSettingsError = typeof _req.query.ai_error === "string" ? String(_req.query.ai_error).trim() : "";
    const shortcutsSaved = typeof _req.query.shortcuts_saved === "string" && _req.query.shortcuts_saved === "1";
    const googleConnected = typeof _req.query.google_connected === "string" && _req.query.google_connected === "1";
    const imapSaved = typeof _req.query.imap_saved === "string" && _req.query.imap_saved === "1";
    const accountRemoved = typeof _req.query.account_removed === "string" && _req.query.account_removed === "1";
    const googleError = typeof _req.query.google_error === "string" ? String(_req.query.google_error).trim() : "";
    const imapError = typeof _req.query.imap_error === "string" ? String(_req.query.imap_error).trim() : "";
    const removeError = typeof _req.query.remove_error === "string" ? String(_req.query.remove_error).trim() : "";
    const connectedEmail = typeof _req.query.email === "string" ? String(_req.query.email).trim().toLowerCase() : "";
    const openAdvanced = typeof _req.query.open_advanced === "string" && _req.query.open_advanced === "1";
    const settings = readSettings();
    const aiKey = getOpenAIKey();
    const aiConfigured = Boolean(aiKey);
    const aiKeySuffix = aiConfigured ? aiKey.slice(Math.max(0, aiKey.length - 4)) : "";
    const shortcutKeys = readShortcutKeyMap();
    const globalCalendarLink = /^https?:\/\//i.test(String(settings.global_calendar_link ?? "").trim())
      ? String(settings.global_calendar_link ?? "").trim()
      : "";
    const voiceStyle = String(settings.voice_style ?? "warm_professional").trim() || "warm_professional";
    const voiceNotes = String(settings.voice_notes ?? "").trim();
    const calendarConfigured = Boolean(globalCalendarLink);
    const googleCfg = getGoogleOAuthAppConfig();
    const googleReady = Boolean(googleCfg);

    const imapPrefillEmail =
      typeof _req.query.imap_email === "string" ? String(_req.query.imap_email).trim().toLowerCase() : "";
    const imapPrefillImapHost = typeof _req.query.imap_host === "string" ? String(_req.query.imap_host).trim() : "";
    const imapPrefillImapPort = typeof _req.query.imap_port === "string" ? String(_req.query.imap_port).trim() : "993";
    const imapPrefillImapSecure =
      typeof _req.query.imap_secure === "string" ? String(_req.query.imap_secure).trim() : "true";
    const imapPrefillSmtpHost = typeof _req.query.smtp_host === "string" ? String(_req.query.smtp_host).trim() : "";
    const imapPrefillSmtpPort = typeof _req.query.smtp_port === "string" ? String(_req.query.smtp_port).trim() : "587";
    const imapPrefillSmtpSecure =
      typeof _req.query.smtp_secure === "string" ? String(_req.query.smtp_secure).trim() : "false";
    const imapPrefillId = imapPrefillEmail ? `imap:${imapPrefillEmail}` : "imap-1";

    const accounts = opts.getAccounts().slice().sort((a, b) => a.email.localeCompare(b.email));
    const accountRows = accounts.length
      ? accounts
          .map((a) => {
            const mode = a.auth.type === "password" ? "IMAP password" : "Google sign-in";
            return `<div style="padding:10px 12px;border-top:1px solid var(--line);display:flex;align-items:center;justify-content:space-between;gap:10px;">
              <div>
                <div style="font-weight:700;">${escapeHtml(a.email)}</div>
                <div class="muted" style="font-size:12px;">${escapeHtml(a.provider.toUpperCase())} • ${escapeHtml(mode)}</div>
              </div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end;">
                <span class="pill">${escapeHtml(a.id)}</span>
                <form method="post" action="/setup/account-remove" style="margin:0;" onsubmit="return confirm('Remove account ${escapeHtml(
                  a.email,
                )}? This only disconnects it from Snail Mail.');">
                  <input type="hidden" name="id" value="${escapeHtml(a.id)}" />
                  <button class="btn danger" type="submit">Remove</button>
                </form>
              </div>
            </div>`;
          })
          .join("")
      : `<div class="empty">No accounts connected yet.</div>`;

    const legacyManualGoogle = `
      <div class="card">
        <div class="title" style="font-size:14px;">Legacy Gmail OAuth (manual)</div>
        <div class="muted">Only needed if simple setup is disabled or you want a custom OAuth app per account.</div>
        <form method="post" action="/setup/gmail-oauth">
          <label>Account ID</label>
          <input name="id" value="gmail-1" />

          <label>Your Gmail address</label>
          <input name="email" placeholder="you@yourdomain.com" />

          <label>Google OAuth Client ID</label>
          <input name="client_id" />

          <label>Google OAuth Client secret</label>
          <input name="client_secret" type="password" />

          <div class="muted" style="margin-top:10px;">Redirect URL to add in Google Cloud:</div>
          <div class="pill" style="display:inline-block;margin-top:6px;">${escapeHtml(opts.publicBaseUrl)}/auth/google/callback</div>

          <div style="margin-top:12px;">
            <button class="btn primary" type="submit">Save and Start Google Sign-In</button>
          </div>
        </form>
      </div>`;

    res.type("html").send(
      renderShell({
        title: "Snail Mail - Setup",
        active: "setup",
        body: `
    <div class="note">
      <strong>Security:</strong> do not screenshot or share passwords or tokens.
    </div>
    ${googleConnected ? `<div class="note" style="border-color: rgba(83,208,179,0.45); background: rgba(83,208,179,0.10);"><strong>Success:</strong> Google account connected${connectedEmail ? ` (${escapeHtml(connectedEmail)})` : ""}.</div>` : ""}
    ${imapSaved ? `<div class="note" style="border-color: rgba(83,208,179,0.45); background: rgba(83,208,179,0.10);"><strong>Congrats:</strong> IMAP account added successfully and login was verified${connectedEmail ? ` (${escapeHtml(connectedEmail)})` : ""}.</div>` : ""}
    ${accountRemoved ? `<div class="note" style="border-color: rgba(83,208,179,0.45); background: rgba(83,208,179,0.10);"><strong>Removed:</strong> Account disconnected${connectedEmail ? ` (${escapeHtml(connectedEmail)})` : ""}.</div>` : ""}
    ${googleError ? `<div class="note" style="border-color: rgba(255,92,122,0.50); background: rgba(255,92,122,0.14);"><strong>Google sign-in failed:</strong> ${escapeHtml(googleError)}</div>` : ""}
    ${imapError ? `<div class="note" style="border-color: rgba(255,92,122,0.50); background: rgba(255,92,122,0.14);"><strong>IMAP setup failed:</strong> ${escapeHtml(imapError)}</div>` : ""}
    ${removeError ? `<div class="note" style="border-color: rgba(255,92,122,0.50); background: rgba(255,92,122,0.14);"><strong>Remove failed:</strong> ${escapeHtml(removeError)}</div>` : ""}
    ${aiSettingsError ? `<div class="note" style="border-color: rgba(255,92,122,0.50); background: rgba(255,92,122,0.14);"><strong>AI settings error:</strong> ${escapeHtml(aiSettingsError)}</div>` : ""}
    ${aiSaved ? `<div class="note" style="border-color: rgba(83,208,179,0.45); background: rgba(83,208,179,0.10);"><strong>Saved.</strong> Your AI settings were updated.</div>` : ""}
    ${aiCleared ? `<div class="note" style="border-color: rgba(255,255,255,0.18); background: rgba(255,255,255,0.06);"><strong>Removed.</strong> Your AI key was cleared.</div>` : ""}
    ${aiCredentialsSaved ? `<div class="note" style="border-color: rgba(83,208,179,0.45); background: rgba(83,208,179,0.10);"><strong>Saved.</strong> AI key/calendar settings updated.</div>` : ""}
    ${aiVoiceSaved ? `<div class="note" style="border-color: rgba(83,208,179,0.45); background: rgba(83,208,179,0.10);"><strong>Saved.</strong> AI voice settings updated.</div>` : ""}
    ${shortcutsSaved ? `<div class="note" style="border-color: rgba(83,208,179,0.45); background: rgba(83,208,179,0.10);"><strong>Saved.</strong> Keyboard shortcuts were updated.</div>` : ""}

    <div class="card">
      <div class="title" style="font-size:14px;">Accounts</div>
      <div class="muted">Personal and work inboxes connected locally on this Mac.</div>
      <div class="list">${accountRows}</div>
    </div>

    <div class="card">
      <div class="title" style="font-size:14px;">Add Account</div>
      ${useSimpleSetup ? `
      <div class="muted">No client IDs or secrets needed for users. Choose one option below.</div>

      <div style="margin-top:12px;">
        <div class="title" style="font-size:13px;">Google</div>
        ${
          googleReady
            ? `<form method="post" action="/setup/google/start">
                <button class="btn primary" type="submit" style="margin-top:8px;">Continue with Google</button>
               </form>`
            : `<div class="note" style="margin-top:8px;border-color: rgba(255,204,102,0.35); background: rgba(255,204,102,0.12);">
                Google sign-in is not configured yet by app owner. Add <code>GOOGLE_OAUTH_CLIENT_ID</code> and
                <code>GOOGLE_OAUTH_CLIENT_SECRET</code> to your backend <code>.env</code>.
               </div>`
        }
        <div class="muted" style="margin-top:8px;">Redirect URL: <code>${escapeHtml(opts.publicBaseUrl)}/auth/google/callback</code></div>
      </div>

      <div style="margin-top:14px;">
        <div class="title" style="font-size:13px;">IMAP / Custom Domain</div>
        <form method="post" action="/setup/imap-simple" id="imapSimpleForm">
          <label>Email address</label>
          <input name="email" placeholder="you@yourdomain.com" value="${escapeHtml(imapPrefillEmail)}" />

          <label>Password / app password</label>
          <input name="pass" type="password" />

          <div style="margin-top:12px;">
            <button class="btn primary" type="submit" id="imapSimpleSubmit">Add IMAP Account</button>
          </div>
          <div class="muted" id="imapSimpleStatus" style="display:none;margin-top:8px;">Checking your IMAP login and server settings. This can take up to 20 seconds.</div>
          <div class="muted" style="margin-top:8px;">We auto-detect server settings for common providers first, then domain-based defaults.</div>
        </form>
      </div>`
      : `<div class="muted">Simple setup is disabled (<code>USE_SIMPLE_SETUP=0</code>).</div>`}

      <details style="margin-top:14px;" ${openAdvanced || !useSimpleSetup ? "open" : ""}>
        <summary class="muted" style="cursor:pointer; user-select:none;">Advanced IMAP settings</summary>
        <form method="post" action="/setup/imap-password" id="imapAdvancedForm">
          <div class="grid2">
            <div>
              <label>Provider preset</label>
              <select name="preset" id="imapAdvancedPreset">
                <option value="custom">Custom IMAP</option>
                <option value="zoho">Zoho Mail</option>
              </select>
            </div>
            <div>
              <label>Account ID</label>
              <input name="id" value="${escapeHtml(imapPrefillId)}" />
            </div>
          </div>

          <label>Email address</label>
          <input name="email" placeholder="you@yourdomain.com" value="${escapeHtml(imapPrefillEmail)}" />

          <div class="grid2">
            <div>
              <label>IMAP host</label>
              <input name="imap_host" placeholder="imap.yourdomain.com" value="${escapeHtml(imapPrefillImapHost)}" />
            </div>
            <div>
              <label>IMAP port</label>
              <input name="imap_port" value="${escapeHtml(imapPrefillImapPort)}" />
            </div>
          </div>
          <div class="grid2">
            <div>
              <label>IMAP secure (SSL)</label>
              <select name="imap_secure">
                <option value="true" ${imapPrefillImapSecure === "true" ? "selected" : ""}>true</option>
                <option value="false" ${imapPrefillImapSecure === "false" ? "selected" : ""}>false</option>
              </select>
            </div>
            <div></div>
          </div>

          <div class="grid2">
            <div>
              <label>SMTP host</label>
              <input name="smtp_host" placeholder="smtp.yourdomain.com" value="${escapeHtml(imapPrefillSmtpHost)}" />
            </div>
            <div>
              <label>SMTP port</label>
              <input name="smtp_port" value="${escapeHtml(imapPrefillSmtpPort)}" />
            </div>
          </div>
          <div class="grid2">
            <div>
              <label>SMTP secure (SSL)</label>
              <select name="smtp_secure">
                <option value="false" ${imapPrefillSmtpSecure === "false" ? "selected" : ""}>false</option>
                <option value="true" ${imapPrefillSmtpSecure === "true" ? "selected" : ""}>true</option>
              </select>
            </div>
            <div></div>
          </div>

          <label>Username (usually email)</label>
          <input name="user" placeholder="you@yourdomain.com" value="${escapeHtml(imapPrefillEmail)}" />

          <label>Password / App password</label>
          <input name="pass" type="password" />

          <div style="margin-top:12px;">
            <button class="btn primary" type="submit" id="imapAdvancedSubmit">Save Advanced IMAP Account</button>
          </div>
          <div class="muted" id="imapAdvancedStatus" style="display:none;margin-top:8px;">Testing IMAP login and mailbox access. This can take up to 20 seconds.</div>
        </form>
      </details>
    </div>
    ${!useSimpleSetup ? legacyManualGoogle : ""}

    <div class="card">
      <div class="title" style="font-size:14px;">AI Credentials</div>
      <div class="muted">OpenAI API key and calendar link for scheduling replies.</div>
      <div class="muted" style="margin-top:8px;">
        API key status:
        ${
          aiConfigured
            ? `<strong style="color: var(--text);">Saved</strong> (ends with ...${escapeHtml(aiKeySuffix)})`
            : `<strong style="color: var(--text);">Not set</strong>`
        }
      </div>
      <div class="muted" style="margin-top:4px;">
        Calendar link status:
        ${
          calendarConfigured
            ? `<strong style="color: var(--text);">Saved</strong>`
            : `<strong style="color: var(--text);">Not set</strong>`
        }
      </div>
      <form method="post" action="/setup/ai-credentials">
        <label>OpenAI API key</label>
        <input
          name="openai_api_key"
          type="password"
          placeholder="${aiConfigured ? "Paste a new key to replace (leave blank to keep current)" : "sk-..."}"
          autocomplete="off"
        />
        <label style="margin-top:12px;">Global calendar link (optional)</label>
        <input
          name="global_calendar_link"
          type="url"
          placeholder="https://www.paraform.com/cal/your-link"
          value="${escapeHtml(globalCalendarLink)}"
        />
        <div class="muted" style="margin-top:8px;">Blank fields do not remove existing values unless you click a remove button.</div>
        <div style="margin-top:12px; display:flex; gap: 8px; flex-wrap: wrap;">
          <button class="btn primary" type="submit">Save credentials</button>
          ${aiConfigured ? `<button class="btn" type="submit" name="clear" value="1">Remove key</button>` : ""}
          ${calendarConfigured ? `<button class="btn" type="submit" name="clear_calendar" value="1">Clear calendar link</button>` : ""}
        </div>
      </form>
    </div>

    <div class="card">
      <div class="title" style="font-size:14px;">AI Voice</div>
      <div class="muted">This controls writing style for generated replies.</div>
      <form method="post" action="/setup/ai-voice">
        <label>Default AI voice style</label>
        <select name="voice_style">
          <option value="warm_professional" ${voiceStyle === "warm_professional" ? "selected" : ""}>Warm professional</option>
          <option value="very_casual" ${voiceStyle === "very_casual" ? "selected" : ""}>Very casual</option>
          <option value="short_executive" ${voiceStyle === "short_executive" ? "selected" : ""}>Short executive</option>
        </select>
        <label style="margin-top:12px;">AI voice notes (optional)</label>
        <textarea name="voice_notes" rows="3" placeholder="Example: keep it friendly, a little upbeat, avoid stiff corporate phrasing.">${escapeHtml(
          voiceNotes,
        )}</textarea>
        <div class="muted" style="margin-top:8px;">Used when candidates ask to schedule a call.</div>
        <div style="margin-top:12px; display:flex; gap: 8px; flex-wrap: wrap;">
          <button class="btn primary" type="submit">Save voice</button>
        </div>
      </form>
    </div>

    <div class="card">
      <div class="title" style="font-size:14px;">Keyboard Shortcuts</div>
      <div class="muted">List actions use the hovered message first, otherwise the selected message.</div>
      <form method="post" action="/setup/shortcuts">
        <div class="grid2">
          <div>
            <label>Follow up</label>
            <input name="shortcut_pin" maxlength="1" value="${escapeHtml(shortcutKeys.pin)}" />
          </div>
          <div>
            <label>Priority</label>
            <input name="shortcut_priority" maxlength="1" value="${escapeHtml(shortcutKeys.priority)}" />
          </div>
        </div>
        <div class="grid2">
          <div>
            <label>Open in new window</label>
            <input name="shortcut_reply" maxlength="1" value="${escapeHtml(shortcutKeys.reply)}" />
          </div>
          <div>
            <label>Archive</label>
            <input name="shortcut_archive" maxlength="1" value="${escapeHtml(shortcutKeys.archive)}" />
          </div>
        </div>
        <div class="grid2">
          <div>
            <label>Move to Trash</label>
            <input name="shortcut_delete" maxlength="1" value="${escapeHtml(shortcutKeys.delete)}" />
          </div>
          <div></div>
        </div>
        <div class="grid2">
          <div>
            <label>Block sender</label>
            <input name="shortcut_block" maxlength="1" value="${escapeHtml(shortcutKeys.block)}" />
          </div>
          <div>
            <label>Move to Recruiting</label>
            <input name="shortcut_move_recruiting" maxlength="1" value="${escapeHtml(shortcutKeys.move_recruiting)}" />
          </div>
        </div>
        <div class="grid2">
          <div>
            <label>Tag sender rule</label>
            <input name="shortcut_tag" maxlength="1" value="${escapeHtml(shortcutKeys.tag)}" />
          </div>
          <div>
            <label>Move to Invitations</label>
            <input name="shortcut_move_invitation" maxlength="1" value="${escapeHtml(shortcutKeys.move_invitation)}" />
          </div>
        </div>
        <div class="grid2">
          <div>
            <label>Move to Notifications</label>
            <input
              name="shortcut_move_notification"
              maxlength="1"
              value="${escapeHtml(shortcutKeys.move_notification)}"
            />
          </div>
          <div>
            <label>Go to Important</label>
            <input name="shortcut_view_important" maxlength="1" value="${escapeHtml(shortcutKeys.view_important)}" />
          </div>
        </div>
        <div class="grid2">
          <div>
            <label>Move to Newsletters</label>
            <input name="shortcut_view_newsletter" maxlength="1" value="${escapeHtml(shortcutKeys.view_newsletter)}" />
          </div>
          <div></div>
        </div>
        <div class="muted" style="margin-top:8px;">
          Reserved behavior: while typing in search/reply fields, shortcuts are ignored.
        </div>
        <div style="margin-top:12px; display:flex; gap: 8px; flex-wrap: wrap;">
          <button class="btn primary" type="submit">Save shortcuts</button>
          <button class="btn" type="submit" name="reset" value="1">Reset defaults</button>
        </div>
      </form>
    </div>
    `,
        extraScript: `<script>
      // Presets to make setup easier.
      const preset = document.getElementById('imapAdvancedPreset');
      const form = document.getElementById('imapAdvancedForm');
      function setVal(name, value) {
        if (!form) return;
        const el = form.querySelector('[name=\"' + name + '\"]');
        if (el) el.value = value;
      }
      if (preset) preset.addEventListener('change', () => {
        if (preset.value === 'zoho') {
          setVal('imap_host', 'imap.zoho.com');
          setVal('imap_port', '993');
          setVal('imap_secure', 'true');
          setVal('smtp_host', 'smtp.zoho.com');
          setVal('smtp_port', '587');
          setVal('smtp_secure', 'false');
        }
      });
      function attachLoading(formId, buttonId, statusId, loadingText) {
        const f = document.getElementById(formId);
        if (!f) return;
        f.addEventListener('submit', () => {
          const b = document.getElementById(buttonId);
          if (b) {
            b.disabled = true;
            b.textContent = loadingText;
          }
          const s = document.getElementById(statusId);
          if (s) s.style.display = 'block';
        });
      }
      attachLoading('imapSimpleForm', 'imapSimpleSubmit', 'imapSimpleStatus', 'Adding IMAP...');
      attachLoading('imapAdvancedForm', 'imapAdvancedSubmit', 'imapAdvancedStatus', 'Saving IMAP...');
    </script>`,
      }),
    );
  });

  // Simple form POST parser.
  app.use((req, _res, next) => {
    if (req.method !== "POST") return next();
    const ct = req.headers["content-type"] ?? "";
    if (!String(ct).includes("application/x-www-form-urlencoded")) return next();
    let buf = "";
    req.setEncoding("utf8");
    req.on("data", (d) => (buf += d));
    req.on("end", () => {
      const out: Record<string, string> = {};
      for (const part of buf.split("&")) {
        if (!part) continue;
        const [k, v] = part.split("=");
        out[decodeURIComponent(k ?? "")] = decodeURIComponent((v ?? "").replace(/\+/g, " "));
      }
      (req as unknown as { body: Record<string, string> }).body = out;
      next();
    });
  });

  app.post("/setup/gmail-oauth", (req, res) => {
    const body = (req as unknown as { body?: Record<string, string> }).body ?? {};
    const id = String(body.id ?? "gmail-1").trim() || "gmail-1";
    const email = String(body.email ?? "").trim();
    const client_id = String(body.client_id ?? "").trim();
    const client_secret = String(body.client_secret ?? "").trim();

    if (!email || !email.includes("@") || !client_id || !client_secret) {
      return res.status(400).type("html").send("Missing fields. Go back and fill everything in.");
    }

    const nextAccount: AccountConfig = {
      id,
      provider: "gmail",
      email,
      imap: { host: "imap.gmail.com", port: 993, secure: true },
      smtp: { host: "smtp.gmail.com", port: 587, secure: false },
      auth: { type: "google_oauth", user: email, client_id, client_secret },
    };

    const current = opts.getAccounts();
    const merged = [...current.filter((a) => a.id !== id), nextAccount];
    const writtenPath = saveAccountsConfig(merged);
    opts.setAccounts(merged);

    const startUrl = `${opts.publicBaseUrl}/auth/google/start?account_id=${encodeURIComponent(id)}`;
    return res
      .type("html")
      .send(
        `Saved config to:<br><code>${escapeHtml(writtenPath)}</code><br><br>Now starting Google sign-in...<script>location.href=${JSON.stringify(
          startUrl,
        )}</script><a href="${escapeHtml(startUrl)}">Continue</a>`,
      );
  });

  app.post("/setup/google/start", (_req, res) => {
    const appCfg = getGoogleOAuthAppConfig();
    if (!appCfg) {
      return res.redirect(303, "/setup?google_error=" + encodeURIComponent("Google sign-in is not configured yet."));
    }
    const nonce = newStateNonce();
    pendingStates.set(nonce, { mode: "add_new", createdAt: Date.now() });
    const oauth = makeGoogleOAuthClient({
      client_id: appCfg.client_id,
      client_secret: appCfg.client_secret,
      redirect_uri: `${opts.publicBaseUrl}/auth/google/callback`,
    });
    const url = googleAuthUrl({ oauth, accountId: "__add_google__", stateNonce: nonce });
    return res.redirect(url);
  });

  app.post("/setup/account-remove", (req, res) => {
    const body = (req as unknown as { body?: Record<string, string> }).body ?? {};
    const id = String(body.id ?? "").trim();
    if (!id) {
      return res.redirect(303, "/setup?remove_error=" + encodeURIComponent("Missing account id."));
    }

    const current = opts.getAccounts();
    const account = current.find((a) => a.id === id);
    if (!account) {
      return res.redirect(303, "/setup?remove_error=" + encodeURIComponent("Account not found."));
    }

    const merged = current.filter((a) => a.id !== id);
    saveAccountsConfig(merged);
    opts.setAccounts(merged);

    if (account.auth.type !== "password") {
      deleteGoogleRefreshToken(account.id);
    }

    return res.redirect(303, `/setup?account_removed=1&email=${encodeURIComponent(account.email)}`);
  });

  app.post("/setup/imap-simple", async (req, res) => {
    const body = (req as unknown as { body?: Record<string, string> }).body ?? {};
    const email = String(body.email ?? "").trim().toLowerCase();
    const pass = String(body.pass ?? "").trim();

    if (!email || !email.includes("@")) {
      return res.redirect(303, "/setup?imap_error=" + encodeURIComponent("Please enter a valid email address."));
    }
    if (!pass) {
      return res.redirect(303, "/setup?imap_error=" + encodeURIComponent("Please enter your password or app password."));
    }

    const detected = detectImapSettingsForEmail(email);
    if (!detected) {
      return res.redirect(
        303,
        `/setup?open_advanced=1&imap_error=${encodeURIComponent(
          "Could not auto-detect this domain. Use Advanced IMAP settings below.",
        )}&imap_email=${encodeURIComponent(email)}`,
      );
    }

    const id = `imap:${email}`;
    const nextAccount: AccountConfig = {
      id,
      provider: detected.provider,
      email,
      imap: detected.imap,
      smtp: detected.smtp,
      auth: { type: "password", user: email, pass },
    };

    try {
      await verifyImapAccountLogin(nextAccount);
    } catch (err) {
      const message = friendlyImapSetupError(
        err,
        "Could not connect with those credentials. Check password/app-password and server settings.",
      );
      return res.redirect(
        303,
        `/setup?open_advanced=1&imap_error=${encodeURIComponent(
          message,
        )}&imap_email=${encodeURIComponent(email)}&imap_host=${encodeURIComponent(detected.imap.host)}&imap_port=${encodeURIComponent(
          String(detected.imap.port),
        )}&imap_secure=${encodeURIComponent(
          String(detected.imap.secure),
        )}&smtp_host=${encodeURIComponent(detected.smtp.host)}&smtp_port=${encodeURIComponent(
          String(detected.smtp.port),
        )}&smtp_secure=${encodeURIComponent(String(detected.smtp.secure))}`,
      );
    }

    const current = opts.getAccounts();
    const merged = [...current.filter((a) => a.id !== id), nextAccount];
    saveAccountsConfig(merged);
    opts.setAccounts(merged);

    return res.redirect(303, `/setup?imap_saved=1&email=${encodeURIComponent(email)}`);
  });

  app.post("/setup/imap-password", async (req, res) => {
    const body = (req as unknown as { body?: Record<string, string> }).body ?? {};
    const preset = String(body.preset ?? "custom").trim();
    const email = String(body.email ?? "").trim();
    const id = String(body.id ?? (email ? `imap:${email.toLowerCase()}` : "imap-1")).trim() || "imap-1";
    const imap_host = String(body.imap_host ?? "").trim();
    const imap_port = Number(String(body.imap_port ?? "993").trim());
    const imap_secure = String(body.imap_secure ?? "true").trim() === "true";
    const smtp_host = String(body.smtp_host ?? "").trim();
    const smtp_port = Number(String(body.smtp_port ?? "587").trim());
    const smtp_secure = String(body.smtp_secure ?? "false").trim() === "true";
    const user = String(body.user ?? "").trim();
    const pass = String(body.pass ?? "").trim();

    if (!email || !email.includes("@")) {
      return res.redirect(303, "/setup?open_advanced=1&imap_error=" + encodeURIComponent("Missing/invalid email."));
    }
    if (!imap_host || !smtp_host) {
      return res.redirect(303, "/setup?open_advanced=1&imap_error=" + encodeURIComponent("Missing IMAP/SMTP host."));
    }
    if (!Number.isFinite(imap_port) || !Number.isFinite(smtp_port))
      return res.redirect(303, "/setup?open_advanced=1&imap_error=" + encodeURIComponent("Invalid IMAP/SMTP port."));
    if (!user || !pass) {
      return res.redirect(303, "/setup?open_advanced=1&imap_error=" + encodeURIComponent("Missing username/password."));
    }

    const provider: AccountConfig["provider"] = preset === "zoho" ? "zoho" : "imap";
    const nextAccount: AccountConfig = {
      id,
      provider,
      email,
      imap: { host: imap_host, port: imap_port, secure: imap_secure },
      smtp: { host: smtp_host, port: smtp_port, secure: smtp_secure },
      auth: { type: "password", user, pass },
    };

    try {
      await verifyImapAccountLogin(nextAccount);
    } catch (err) {
      const message = friendlyImapSetupError(
        err,
        "Could not connect with these IMAP credentials/settings. Please verify and try again.",
      );
      return res.redirect(
        303,
        `/setup?open_advanced=1&imap_error=${encodeURIComponent(
          message,
        )}&imap_email=${encodeURIComponent(email.toLowerCase())}&imap_host=${encodeURIComponent(
          imap_host,
        )}&imap_port=${encodeURIComponent(String(imap_port))}&imap_secure=${encodeURIComponent(
          String(imap_secure),
        )}&smtp_host=${encodeURIComponent(smtp_host)}&smtp_port=${encodeURIComponent(
          String(smtp_port),
        )}&smtp_secure=${encodeURIComponent(String(smtp_secure))}`,
      );
    }

    const current = opts.getAccounts();
    const merged = [...current.filter((a) => a.id !== id), nextAccount];
    saveAccountsConfig(merged);
    opts.setAccounts(merged);

    return res.redirect(303, `/setup?imap_saved=1&email=${encodeURIComponent(email.toLowerCase())}`);
  });

  function normalizeVoiceStyle(raw: unknown): "warm_professional" | "very_casual" | "short_executive" {
    const voiceStyleRaw = String(raw ?? "").trim();
    if (voiceStyleRaw === "very_casual" || voiceStyleRaw === "short_executive" || voiceStyleRaw === "warm_professional") {
      return voiceStyleRaw;
    }
    return "warm_professional";
  }

  app.post("/setup/ai-credentials", (req, res) => {
    const body = (req as unknown as { body?: Record<string, string> }).body ?? {};
    const clearKey = String(body.clear ?? "").trim() === "1";
    const clearCalendar = String(body.clear_calendar ?? "").trim() === "1";
    const keyInput = String(body.openai_api_key ?? "").trim();
    const calendarInput = String(body.global_calendar_link ?? "").trim();

    if (calendarInput && !/^https?:\/\//i.test(calendarInput)) {
      return res.redirect(303, "/setup?ai_error=" + encodeURIComponent("Calendar link must start with http:// or https://"));
    }

    const current = readSettings();
    const next = { ...current };

    if (clearKey) next.openai_api_key = undefined;
    else if (keyInput) next.openai_api_key = keyInput;

    if (clearCalendar) next.global_calendar_link = undefined;
    else if (calendarInput) next.global_calendar_link = calendarInput;

    writeSettings(next);
    return res.redirect(303, "/setup?ai_credentials_saved=1");
  });

  app.post("/setup/ai-voice", (req, res) => {
    const body = (req as unknown as { body?: Record<string, string> }).body ?? {};
    const current = readSettings();
    const voiceStyle = normalizeVoiceStyle(body.voice_style ?? current.voice_style);
    const voiceNotes = String(body.voice_notes ?? "").trim().slice(0, 900);

    writeSettings({
      ...current,
      voice_style: voiceStyle || undefined,
      voice_notes: voiceNotes || undefined,
    });
    return res.redirect(303, "/setup?ai_voice_saved=1");
  });

  // Backward-compatible combined AI settings endpoint.
  app.post("/setup/ai", (req, res) => {
    const body = (req as unknown as { body?: Record<string, string> }).body ?? {};
    const clearKey = String(body.clear ?? "").trim() === "1";
    const clearCalendar = String(body.clear_calendar ?? "").trim() === "1";
    const keyInput = String(body.openai_api_key ?? "").trim();
    const calendarInput = String(body.global_calendar_link ?? "").trim();

    if (calendarInput && !/^https?:\/\//i.test(calendarInput)) {
      return res.redirect(303, "/setup?ai_error=" + encodeURIComponent("Calendar link must start with http:// or https://"));
    }

    const current = readSettings();
    const next = { ...current };

    if (clearKey) next.openai_api_key = undefined;
    else if (keyInput) next.openai_api_key = keyInput;

    if (clearCalendar) next.global_calendar_link = undefined;
    else if (calendarInput) next.global_calendar_link = calendarInput;

    if (Object.prototype.hasOwnProperty.call(body, "voice_style") || Object.prototype.hasOwnProperty.call(body, "voice_notes")) {
      const voiceStyle = normalizeVoiceStyle(body.voice_style ?? current.voice_style);
      const voiceNotes = String(body.voice_notes ?? "").trim().slice(0, 900);
      next.voice_style = voiceStyle || undefined;
      next.voice_notes = voiceNotes || undefined;
    }

    writeSettings(next);
    const keyWasCleared = Boolean(current.openai_api_key) && !next.openai_api_key;
    return res.redirect(303, keyWasCleared ? "/setup?ai_cleared=1" : "/setup?ai_saved=1");
  });

  app.post("/setup/shortcuts", (req, res) => {
    const body = (req as unknown as { body?: Record<string, string> }).body ?? {};
    const reset = String(body.reset ?? "").trim() === "1";
    const current = readSettings();
    if (reset) {
      const next = { ...current, shortcut_keys: undefined };
      writeSettings(next);
      return res.redirect(303, "/setup?shortcuts_saved=1");
    }

    const actions = Object.keys(DEFAULT_SHORTCUT_KEYS) as ShortcutAction[];
    const used = new Set<string>();
    const nextKeys: Record<string, string> = {};

    for (const action of actions) {
      const fieldName = `shortcut_${action}`;
      const requested = normalizeShortcutKey(body[fieldName]);
      const preferred = requested || DEFAULT_SHORTCUT_KEYS[action];
      if (!used.has(preferred)) {
        nextKeys[action] = preferred;
        used.add(preferred);
        continue;
      }
      const fallback = DEFAULT_SHORTCUT_KEYS[action];
      if (!used.has(fallback)) {
        nextKeys[action] = fallback;
        used.add(fallback);
        continue;
      }
      const freeKey = nextFreeShortcutKey(used);
      nextKeys[action] = freeKey;
      used.add(freeKey);
    }

    const next = { ...current, shortcut_keys: nextKeys };
    writeSettings(next);
    return res.redirect(303, "/setup?shortcuts_saved=1");
  });

  // Google OAuth (for Gmail IMAP/SMTP).
  // This is local-only and intended for your private use.
  const pendingStates = new Map<
    string,
    { mode: "connect_existing" | "add_new"; accountId?: string; createdAt: number }
  >();

  app.get("/auth/google/status", (req, res) => {
    const accountId = typeof req.query.account_id === "string" ? req.query.account_id : "";
    if (!accountId) return res.status(400).json({ error: "missing_account_id" });
    res.json({ account_id: accountId, connected: hasGoogleRefreshToken(accountId) });
  });

  app.get("/auth/google/start", (req, res) => {
    const accountId = typeof req.query.account_id === "string" ? req.query.account_id : "";
    const redirectUri = `${opts.publicBaseUrl}/auth/google/callback`;

    if (!accountId) {
      const appCfg = getGoogleOAuthAppConfig();
      if (!appCfg) {
        return res.redirect(303, "/setup?google_error=" + encodeURIComponent("Google sign-in is not configured yet."));
      }
      const oauth = makeGoogleOAuthClient({
        client_id: appCfg.client_id,
        client_secret: appCfg.client_secret,
        redirect_uri: redirectUri,
      });
      const nonce = newStateNonce();
      pendingStates.set(nonce, { mode: "add_new", createdAt: Date.now() });
      const url = googleAuthUrl({ oauth, accountId: "__add_google__", stateNonce: nonce });
      return res.redirect(url);
    }

    const account = opts.getAccounts().find((a) => a.id === accountId);
    if (!account) return res.status(404).json({ error: "unknown_account" });
    if (account.provider !== "gmail") return res.status(400).json({ error: "not_gmail_account" });
    if (!(account.auth.type === "google_oauth" || account.auth.type === "google_oauth_managed")) {
      return res.status(400).json({ error: "account_not_oauth" });
    }

    const oauth = makeGoogleOAuthClientForAuth({
      auth: account.auth,
      redirect_uri: redirectUri,
    });
    const nonce = newStateNonce();
    pendingStates.set(nonce, { mode: "connect_existing", accountId, createdAt: Date.now() });
    const url = googleAuthUrl({ oauth, accountId, stateNonce: nonce });
    return res.redirect(url);
  });

  app.get("/auth/google/callback", async (req, res) => {
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const state = typeof req.query.state === "string" ? req.query.state : "";
    if (!code || !state) return res.status(400).send("Missing code/state");

    const parts = state.split(":");
    const accountId = parts[0] ?? "";
    const nonce = parts[1] ?? "";
    if (!accountId || !nonce) return res.status(400).send("Invalid state");

    const pending = pendingStates.get(nonce);
    if (!pending) return res.status(400).send("Unknown/expired state");
    if (pending.mode === "connect_existing" && pending.accountId !== accountId) {
      return res.status(400).send("Account mismatch");
    }
    if (pending.mode === "add_new" && accountId !== "__add_google__") {
      return res.status(400).send("Account mismatch");
    }
    pendingStates.delete(nonce);

    try {
      const redirectUri = `${opts.publicBaseUrl}/auth/google/callback`;
      let oauth = null as ReturnType<typeof makeGoogleOAuthClient> | null;
      let account = null as AccountConfig | null;

      if (pending.mode === "connect_existing") {
        account = opts.getAccounts().find((a) => a.id === accountId) ?? null;
        if (!account || account.provider !== "gmail") return res.status(400).send("Account mismatch");
        if (!(account.auth.type === "google_oauth" || account.auth.type === "google_oauth_managed")) {
          return res.status(400).send("Account mismatch");
        }
        oauth = makeGoogleOAuthClientForAuth({ auth: account.auth, redirect_uri: redirectUri });
      } else {
        const appCfg = getGoogleOAuthAppConfig();
        if (!appCfg) {
          return res.redirect(303, "/setup?google_error=" + encodeURIComponent("Google sign-in is not configured yet."));
        }
        oauth = makeGoogleOAuthClient({
          client_id: appCfg.client_id,
          client_secret: appCfg.client_secret,
          redirect_uri: redirectUri,
        });
      }

      const r = await oauth.getToken(code);
      const refresh = r.tokens.refresh_token;
      if (!refresh) {
        const msg =
          "Google did not return a refresh token. Try again. If it still fails, admin policy may block offline access.";
        return res.redirect(303, "/setup?google_error=" + encodeURIComponent(msg));
      }

      if (pending.mode === "add_new") {
        const email = await fetchGoogleAccountEmail({
          access_token: r.tokens.access_token,
          id_token: r.tokens.id_token,
        });
        const newAccount = buildManagedGmailAccount(email);
        const current = opts.getAccounts();
        const merged = [...current.filter((a) => a.id !== newAccount.id), newAccount];
        saveAccountsConfig(merged);
        opts.setAccounts(merged);
        storeGoogleRefreshToken({ accountId: newAccount.id, refresh_token: refresh });
        return res.redirect(303, `/setup?google_connected=1&email=${encodeURIComponent(newAccount.email)}`);
      }

      if (!account) return res.status(400).send("Account mismatch");
      storeGoogleRefreshToken({ accountId: account.id, refresh_token: refresh });
      return res.redirect(303, `/setup?google_connected=1&email=${encodeURIComponent(account.email)}`);
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      return res.redirect(303, "/setup?google_error=" + encodeURIComponent(msg));
    }
  });

  app.get("/messages", (req, res) => {
    const category = typeof req.query.category === "string" ? req.query.category : undefined;
    const laneRaw = typeof req.query.lane === "string" ? String(req.query.lane).trim().toLowerCase() : "";
    const lane = laneRaw === "recruiting" || laneRaw === "important" ? laneRaw : undefined;
    const all = typeof req.query.all === "string" ? req.query.all : undefined;
    const pinned = typeof req.query.pinned === "string" ? req.query.pinned : undefined;
    const priority = typeof req.query.priority === "string" ? req.query.priority : undefined;
    const viewingWarmupOnly = category === "warmup";
    const viewingAutomatedOnly = category === "automated";
    const viewingArchivedOnly = category === "archived";
    const viewingTrashOnly = category === "trash";
    const viewingAll = all === "1" || category === "all";

    if (category === "sent") {
      const rows = db
        .prepare(
          `SELECT
             (-d.id) AS id,
             d.account_id,
             'SENT' AS mailbox,
             NULL AS uid,
             d.subject,
             a.email AS from_address,
             coalesce(a.email, 'You') AS from_name,
             d.to_json,
             d.updated_at AS date_ms,
             'sent' AS category,
             NULL AS flags_json,
             NULL AS attachments_json,
             NULL AS archived_at,
             0 AS is_archived,
             0 AS is_trashed,
             0 AS is_pinned,
             0 AS is_priority,
             'important' AS recruiting_label,
             NULL AS recruiting_override,
             NULL AS recruiting_confidence,
             NULL AS recruiting_reason_json,
             'important' AS recruiting_effective,
             substr(coalesce(d.body_text, ''), 1, 220) AS text_preview
           FROM drafts d
           LEFT JOIN accounts a ON a.id = d.account_id
           WHERE d.status='sent'
           ORDER BY d.updated_at DESC
           LIMIT 200`,
        )
        .all();
      return res.json({ rows });
    }

    const jobsClassifierVersion = readMetaNumber("jobs_classifier_version");
    if (jobsClassifierVersion > 0) {
      refreshStaleRecruitingLaneLabels(db, jobsClassifierVersion, 35);
    }

    const where: string[] = ["is_blocked=0"];
    const params: unknown[] = [];

    if (viewingTrashOnly) {
      where.push("coalesce(is_trashed,0)=1");
    } else {
      where.push("coalesce(is_trashed,0)=0");
      if (viewingArchivedOnly) where.push("is_archived=1");
      else where.push("is_archived=0");
    }

    if (category && category !== "all" && category !== "archived" && category !== "trash") {
      where.push("category=?");
      params.push(category);
    }
    if (lane === "recruiting") {
      where.push(`coalesce(recruiting_override, recruiting_label, 'important')='recruiting'`);
      where.push(`category='mail'`);
    } else if (lane === "important") {
      where.push(`coalesce(recruiting_override, recruiting_label, 'important')='important'`);
      where.push(`category='mail'`);
    } else if (!viewingAll && !viewingWarmupOnly && !viewingAutomatedOnly && !viewingArchivedOnly && !viewingTrashOnly) {
      // Keep warmup + automated traffic out of regular inbox views.
      where.push("category NOT IN ('warmup', 'automated')");
    }
    if (pinned === "1") where.push("is_pinned=1");
    if (priority === "1") where.push("is_priority=1");
    const orderExpr = viewingArchivedOnly
      ? "coalesce(archived_at, date_ms, created_at, 0)"
      : viewingTrashOnly
      ? "coalesce(trashed_at, date_ms, created_at, 0)"
      : "date_ms";

    const sql = `
      SELECT id, account_id, mailbox, uid, subject, from_address, from_name, to_json, date_ms, category, flags_json, attachments_json,
             archived_at, is_archived, coalesce(is_trashed,0) AS is_trashed, is_pinned, is_priority,
             recruiting_label, recruiting_override, recruiting_confidence, recruiting_reason_json,
             coalesce(recruiting_override, recruiting_label, 'important') AS recruiting_effective,
             substr(coalesce(text_body, ''), 1, 220) AS text_preview
      FROM messages
      WHERE ${where.join(" AND ")}
      ORDER BY ${orderExpr} DESC
      LIMIT 200
    `;
    const rows = db.prepare(sql).all(...params);
    res.json({ rows });
  });

  app.get("/messages/search", (req, res) => {
    const rawQ = typeof req.query.q === "string" ? req.query.q : "";
    const q = String(rawQ || "").trim().toLowerCase();
    if (!q) return res.json({ rows: [] });
    const needle = q.slice(0, 120);
    const rows = db
      .prepare(
        `SELECT
           id, subject, from_name, from_address, date_ms, category, is_archived,
           coalesce(recruiting_override, recruiting_label, 'important') AS recruiting_effective,
           substr(coalesce(text_body, ''), 1, 220) AS text_preview
         FROM messages
         WHERE is_blocked=0
           AND coalesce(is_trashed,0)=0
           AND (
             instr(lower(coalesce(subject,'')), ?) > 0 OR
             instr(lower(coalesce(from_name,'')), ?) > 0 OR
             instr(lower(coalesce(from_address,'')), ?) > 0 OR
             instr(lower(coalesce(text_body,'')), ?) > 0 OR
             instr(lower(coalesce(html_body,'')), ?) > 0
           )
         ORDER BY date_ms DESC
         LIMIT 60`,
      )
      .all(needle, needle, needle, needle, needle);
    res.json({ rows });
  });

  app.get("/recipients/suggest", (req, res) => {
    const rawQ = typeof req.query.q === "string" ? req.query.q : "";
    const q = String(rawQ || "").trim().toLowerCase();
    if (!q) return res.json({ rows: [] });

    type Candidate = { email: string; name: string; count: number; lastMs: number };
    const byEmail = new Map<string, Candidate>();

    function addCandidate(rawEmail: unknown, rawName: unknown, ms: unknown) {
      const email = String(rawEmail ?? "").trim().toLowerCase();
      if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return;
      const name = String(rawName ?? "").trim();
      const t = Number(ms);
      const ts = Number.isFinite(t) && t > 0 ? t : 0;
      const existing = byEmail.get(email);
      if (!existing) {
        byEmail.set(email, { email, name, count: 1, lastMs: ts });
        return;
      }
      existing.count += 1;
      if (name && !existing.name) existing.name = name;
      if (ts > existing.lastMs) existing.lastMs = ts;
    }

    function parseRecipientJson(raw: unknown): Array<{ address: string; name: string }> {
      if (!raw) return [];
      try {
        const arr = JSON.parse(String(raw));
        if (!Array.isArray(arr)) return [];
        return arr
          .map((x) => ({
            address: String(x && x.address ? x.address : "").trim().toLowerCase(),
            name: String(x && x.name ? x.name : "").trim(),
          }))
          .filter((x) => Boolean(x.address));
      } catch {
        return [];
      }
    }

    const messageRows = db
      .prepare(
        `SELECT from_address, from_name, to_json, date_ms
         FROM messages
         WHERE is_blocked=0
         ORDER BY date_ms DESC
         LIMIT 2500`,
      )
      .all() as Array<{ from_address: string | null; from_name: string | null; to_json: string | null; date_ms: number | null }>;

    for (const row of messageRows) {
      addCandidate(row.from_address, row.from_name, row.date_ms);
      const to = parseRecipientJson(row.to_json);
      for (const r of to) addCandidate(r.address, r.name, row.date_ms);
    }

    const draftRows = db
      .prepare(
        `SELECT to_json, updated_at
         FROM drafts
         ORDER BY updated_at DESC
         LIMIT 1500`,
      )
      .all() as Array<{ to_json: string | null; updated_at: number | null }>;

    for (const row of draftRows) {
      const to = parseRecipientJson(row.to_json);
      for (const r of to) addCandidate(r.address, r.name, row.updated_at);
    }

    const now = Date.now();
    const out = Array.from(byEmail.values())
      .filter((c) => c.email.includes(q) || String(c.name || "").toLowerCase().includes(q))
      .map((c) => {
        const days = c.lastMs > 0 ? Math.max(0, (now - c.lastMs) / 86400000) : 9999;
        const recencyBoost = days <= 14 ? 25 : days <= 45 ? 14 : days <= 90 ? 7 : 0;
        const score = c.count * 6 + recencyBoost;
        return {
          email: c.email,
          name: c.name || "",
          count: c.count,
          last_ms: c.lastMs,
          score,
        };
      })
      .sort((a, b) => (b.score - a.score) || (b.last_ms - a.last_ms) || a.email.localeCompare(b.email))
      .slice(0, 12)
      .map((c) => ({
        email: c.email,
        name: c.name || null,
        label: c.name ? `${c.name} <${c.email}>` : c.email,
      }));

    res.json({ rows: out });
  });

  app.get("/messages/:id", (req, res) => {
    const id = Number(req.params.id);
    if (Number.isFinite(id) && id < 0) {
      const sentDraftId = Math.abs(id);
      const row = db
        .prepare(
          `SELECT
             (-d.id) AS id,
             d.account_id,
             a.email AS account_email,
             'SENT' AS mailbox,
             NULL AS uid,
             d.subject,
             a.email AS from_address,
             coalesce(a.email, 'You') AS from_name,
             d.to_json AS to_json,
             '[]' AS cc_json,
             '{}' AS headers_json,
             d.updated_at AS date_ms,
             'sent' AS category,
             NULL AS flags_json,
             NULL AS archived_at,
             0 AS is_archived,
             0 AS is_trashed,
             0 AS is_pinned,
             0 AS is_priority,
             d.body_text AS text_body,
             NULL AS html_body,
             NULL AS attachments_json,
             'important' AS recruiting_label,
             NULL AS recruiting_override,
             NULL AS recruiting_confidence,
             NULL AS recruiting_reason_json,
             NULL AS recruiting_updated_at,
             'important' AS recruiting_effective
           FROM drafts d
           LEFT JOIN accounts a ON a.id = d.account_id
           WHERE d.id=? AND d.status='sent'`,
        )
        .get(sentDraftId);
      if (!row) return res.status(404).json({ error: "not_found" });
      return res.json({ row });
    }
    const fetchMessage = () =>
      db
        .prepare(
          `SELECT
             m.id, m.account_id, a.email AS account_email, m.mailbox, m.uid, m.subject, m.from_address, m.from_name,
              m.to_json, m.cc_json, m.headers_json, m.date_ms, m.category, m.flags_json, m.archived_at, m.is_archived, coalesce(m.is_trashed,0) AS is_trashed, m.is_pinned, m.is_priority, m.text_body, m.html_body, m.attachments_json,
              m.recruiting_label, m.recruiting_override, m.recruiting_confidence, m.recruiting_reason_json, m.recruiting_updated_at,
              coalesce(m.recruiting_override, m.recruiting_label, 'important') AS recruiting_effective
           FROM messages m
           LEFT JOIN accounts a ON a.id = m.account_id
           WHERE m.id=?`,
        )
        .get(id) as
        | {
            id: number;
            account_id: string;
            account_email: string | null;
            recruiting_updated_at: number | null;
          }
        | undefined;

    let row = fetchMessage();
    const jobsClassifierVersion = readMetaNumber("jobs_classifier_version");
    if (row && jobsClassifierVersion > 0) {
      const updatedAt = Number(row.recruiting_updated_at ?? 0);
      if (!updatedAt || updatedAt < jobsClassifierVersion) {
        classifyAndPersistRecruitingLane(db, id, { accountEmail: row.account_email });
        row = fetchMessage();
      }
    }
    if (!row) return res.status(404).json({ error: "not_found" });
    res.json({ row });
  });

  app.get("/messages/:id/attachments/:idx", (req, res) => {
    const id = Number(req.params.id);
    const idx = Number(req.params.idx);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).type("text/plain").send("invalid_id");
    if (!Number.isFinite(idx) || idx < 0) return res.status(400).type("text/plain").send("invalid_idx");

    const row = db.prepare(`SELECT attachments_json FROM messages WHERE id=?`).get(id) as
      | { attachments_json: string | null }
      | undefined;
    if (!row) return res.status(404).type("text/plain").send("not_found");
    const attachments = parseStoredAttachmentsJson(row.attachments_json);
    const att = attachments[idx];
    if (!att) return res.status(404).type("text/plain").send("not_found");

    const resolved = path.resolve(att.path);
    const root = path.resolve(messageAttachmentsDir) + path.sep;
    if (!resolved.startsWith(root) || !fs.existsSync(resolved)) return res.status(404).type("text/plain").send("not_found");

    const contentType = String(att.content_type || "application/octet-stream");
    const filename = sanitizeFilename(att.filename || `attachment-${idx + 1}`, `attachment-${idx + 1}`);
    const download = parseTruthy(req.query?.download);
    res.setHeader("content-type", contentType);
    res.setHeader("cache-control", "private, max-age=3600");
    res.setHeader(
      "content-disposition",
      `${download ? "attachment" : "inline"}; filename="${filename.replace(/"/g, "_")}"`,
    );
    const stream = fs.createReadStream(resolved);
    stream.on("error", () => {
      if (!res.headersSent) res.status(500).type("text/plain").send("read_failed");
      else res.end();
    });
    stream.pipe(res);
  });

  app.post("/messages/:id/recruiting-lane", async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: "invalid_id" });
    const existing = db.prepare(`SELECT id, account_id, category FROM messages WHERE id=?`).get(id) as
      | { id: number; account_id: string; category: string | null }
      | undefined;
    if (!existing) return res.status(404).json({ error: "not_found" });

    const laneRaw = req.body?.lane;
    let override: "recruiting" | "important" | null = null;
    if (laneRaw == null || laneRaw === "") {
      override = null;
    } else {
      const normalized = String(laneRaw).trim().toLowerCase();
      if (normalized !== "recruiting" && normalized !== "important") {
        return res.status(400).json({ error: "invalid_lane" });
      }
      override = normalized;
    }

    if (override === "recruiting" && String(existing.category ?? "").toLowerCase() !== "mail") {
      db.prepare(`UPDATE messages SET category='mail', recruiting_override=? WHERE id=?`).run(override, id);
    } else {
      db.prepare(`UPDATE messages SET recruiting_override=? WHERE id=?`).run(override, id);
    }
    const out = await classifyAndPersistRecruitingLaneWithAi(db, id);
    if (!out) return res.status(404).json({ error: "not_found" });
    const row = db
      .prepare(
        `SELECT
           id, recruiting_label, recruiting_override, recruiting_confidence, recruiting_reason_json,
           coalesce(recruiting_override, recruiting_label, 'important') AS recruiting_effective
         FROM messages
         WHERE id=?`,
      )
      .get(id);
    res.json({ ok: true, row });
  });

  function stripLeadingEmailHeaders(text: string): string {
    // Sometimes the model helpfully includes email headers like "Subject:" at the top.
    // In our UI the subject is already handled separately, so strip these to keep the reply body clean.
    const s = String(text ?? "").replace(/\r\n/g, "\n");
    const lines = s.split("\n");
    const headerRe = /^(subject|to|from|cc|bcc)\s*[:\-]\s*/i;

    let i = 0;
    while (i < lines.length && lines[i].trim() === "") i++;
    if (i >= lines.length) return "";

    // Only strip if the first non-empty line looks like a header.
    if (!headerRe.test(lines[i].trim())) return s.trim();

    while (i < lines.length) {
      const t = lines[i].trim();
      if (t === "" || headerRe.test(t)) i++;
      else break;
    }
    return lines.slice(i).join("\n").trim();
  }

  function hasPlaceholderTokens(text: string): boolean {
    const t = String(text ?? "");
    return /\[\s*insert[^\]]*\]/i.test(t) || /\[\s*global[^\]]*calendar[^\]]*\]/i.test(t) || /\btodo\b/i.test(t);
  }

  function normalizeMarkdownLinks(text: string): string {
    return String(text ?? "").replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gi, (_m, label, url) => {
      const nice = String(label ?? "").trim();
      const link = String(url ?? "").trim();
      if (!nice) return link;
      return `${nice}: ${link}`;
    });
  }

  function sanitizeOutgoingBodyText(text: string): string {
    const normalizedLinks = normalizeMarkdownLinks(String(text ?? ""));
    return stripLeadingEmailHeaders(normalizedLinks).trim();
  }

  app.post("/ai/reply-draft-jobs", (req, res) => {
    const message_id = Number(req.body?.message_id);
    const job_template_id =
      Number.isFinite(Number(req.body?.job_template_id)) && Number(req.body?.job_template_id) > 0
        ? Number(req.body?.job_template_id)
        : null;
    const regenerate_from_version_id =
      Number.isFinite(Number(req.body?.regenerate_from_version_id)) && Number(req.body?.regenerate_from_version_id) > 0
        ? Number(req.body?.regenerate_from_version_id)
        : null;
    const surface = String(req.body?.surface ?? "").trim().toLowerCase() === "popup" ? "popup" : "inline";
    if (!Number.isFinite(message_id) || message_id <= 0) return res.status(400).json({ error: "invalid_message_id" });

    try {
      const out = enqueueAiDraftJob(db, { message_id, job_template_id, surface, regenerate_from_version_id });
      return res.json({ job_id: out.job_id });
    } catch (e) {
      return res.status(400).json({ error: String((e as Error)?.message ?? e) });
    }
  });

  app.get("/ai/reply-draft-jobs/:id", (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: "invalid_job_id" });
    const out = getAiDraftJobStatus(db, id);
    if (!out) return res.status(404).json({ error: "not_found" });
    return res.json(out);
  });

  app.get("/messages/:id/draft-versions", (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: "invalid_id" });
    const msg = db.prepare(`SELECT id FROM messages WHERE id=?`).get(id) as { id: number } | undefined;
    if (!msg) return res.status(404).json({ error: "not_found" });
    return res.json(listDraftVersionsForMessage(db, id));
  });

  app.post("/draft-versions/:id/select", (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: "invalid_id" });
    try {
      const out = selectDraftVersion(db, id);
      return res.json(out);
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      if (msg === "not_found") return res.status(404).json({ error: "not_found" });
      return res.status(500).json({ error: msg });
    }
  });

  app.post("/ai/reply-draft", async (req, res) => {
    if (shouldUseAiDraftV2()) {
      try {
        const out = await runAiDraftV2Once(db, {
          message_id: Number(req.body?.message_id),
          job_template_id: Number(req.body?.job_template_id),
          regenerate_from_version_id: Number(req.body?.regenerate_from_version_id),
        });
        return res.json({
          text: out.text,
          used_ai: out.used_ai,
          reason: out.reason,
          job_template_id: out.job_template_id,
          review_summary: out.review_summary,
          is_fallback: out.is_fallback,
          version_id: out.version_id,
        });
      } catch (e) {
        return res.status(500).json({ error: String((e as Error)?.message ?? e) });
      }
    }

    const message_id = Number(req.body?.message_id);
    const requestedJobTemplateId = Number(req.body?.job_template_id);
    if (!Number.isFinite(message_id) || message_id <= 0) return res.status(400).json({ error: "invalid_message_id" });

    const msg = db
      .prepare(
        `SELECT id, account_id, subject, from_address, from_name, text_body, html_body
         FROM messages
         WHERE id=?`,
      )
      .get(message_id) as
      | {
          id: number;
          account_id: string;
          subject: string | null;
          from_address: string | null;
          from_name: string | null;
          text_body: string | null;
          html_body: string | null;
        }
      | undefined;
    if (!msg) return res.status(404).json({ error: "not_found" });
    const globalCalendarLink = getGlobalCalendarLink();
    const latestMessageText = bestMessageText(msg.text_body, msg.html_body, 3200);

    const templates = getRoleTemplatesForMatching();
    const recentSameSender = msg.from_address
      ? (db
          .prepare(
            `SELECT subject, text_body, html_body
             FROM messages
             WHERE id<>? AND account_id=? AND lower(coalesce(from_address,''))=lower(?)
             ORDER BY date_ms DESC
             LIMIT 5`,
          )
          .all(message_id, msg.account_id, msg.from_address) as Array<{
          subject: string | null;
          text_body: string | null;
          html_body: string | null;
        }>)
      : [];
    const recentSentToSender = msg.from_address
      ? (db
          .prepare(
            `SELECT subject, body_text, updated_at
             FROM drafts
             WHERE account_id=? AND status='sent' AND instr(lower(coalesce(to_json,'')), lower(?)) > 0
             ORDER BY updated_at DESC
             LIMIT 5`,
          )
          .all(msg.account_id, msg.from_address) as Array<{ subject: string | null; body_text: string | null; updated_at: number | null }>)
      : [];

    const threadContext = [
      `Latest candidate message\nSubject: ${String(msg.subject ?? "")}\nBody: ${latestMessageText}`,
      ...recentSameSender.map((m, i) => {
        const priorText = bestMessageText(m.text_body, m.html_body, 1300);
        return `Prior candidate message ${i + 1}\nSubject: ${String(m.subject ?? "")}\nBody: ${priorText}`;
      }),
      ...recentSentToSender.map((d, i) => {
        const sentBody = String(d.body_text ?? "").replace(/\r\n/g, "\n").trim().slice(0, 1300);
        return `Prior recruiter sent message ${i + 1}\nSubject: ${String(d.subject ?? "")}\nBody: ${sentBody}`;
      }),
    ]
      .join("\n\n")
      .slice(0, 10000);

    let matchedTemplate = null as ReturnType<typeof matchBestRoleTemplate>;
    if (Number.isFinite(requestedJobTemplateId) && requestedJobTemplateId > 0) {
      const forced = templates.find((t) => t.id === requestedJobTemplateId);
      if (!forced) return res.status(400).json({ error: "invalid_job_template_id" });
      matchedTemplate = {
        template: forced,
        score: 999,
        reasons: ["manual_override"],
        keyword_hits: [],
      };
    } else {
      const guessed = matchBestRoleTemplate(
        templates,
        {
          subject: msg.subject,
          textBody: threadContext,
          fromAddress: msg.from_address,
        },
        5,
      );
      matchedTemplate = isRoleMatchReliable(guessed) ? guessed : null;
    }

    if (matchedTemplate) {
      const direct = buildDirectRoleAnswerDraft({
        candidateName: msg.from_name,
        roleName: matchedTemplate.template.role_title || matchedTemplate.template.name,
        candidateText: latestMessageText,
        threadText: threadContext,
        facts: {
          role_location: matchedTemplate.template.role_location,
          role_salary_range: matchedTemplate.template.role_salary_range,
          role_work_policy: matchedTemplate.template.role_work_policy,
          role_experience: matchedTemplate.template.role_experience,
          role_equity: matchedTemplate.template.role_equity,
          role_visa_policy: matchedTemplate.template.role_visa_policy,
          role_employment_type: matchedTemplate.template.role_employment_type,
          role_hiring_manager: matchedTemplate.template.role_hiring_manager,
          role_team_size: matchedTemplate.template.role_team_size,
          role_company_locations: matchedTemplate.template.role_company_locations,
          role_benefits: matchedTemplate.template.role_benefits,
          role_job_link: matchedTemplate.template.role_job_link,
          role_job_pdf_link: matchedTemplate.template.role_job_pdf_link,
          role_job_pdf_name: matchedTemplate.template.role_job_pdf_name,
          role_has_pdf_attachment: Boolean(matchedTemplate.template.role_job_pdf_path),
          role_interview_process: matchedTemplate.template.role_interview_process,
          global_calendar_link: globalCalendarLink || null,
          job_description: matchedTemplate.template.job_description,
        },
      });
      if (direct) {
        return res.json({
          text: ensureRecruiterSignature(direct.body_text),
          used_ai: false,
          reason: "faq_direct_answer",
          job_template_id: matchedTemplate.template.id,
          job_template_name: matchedTemplate.template.name,
          manual_override: Number.isFinite(requestedJobTemplateId) && requestedJobTemplateId > 0,
        });
      }
    }

    const directGeneric = buildDirectRoleAnswerDraft({
      candidateName: msg.from_name,
      roleName: null,
      candidateText: latestMessageText,
      threadText: threadContext,
      facts: {
        global_calendar_link: globalCalendarLink || null,
      },
    });
    if (directGeneric) {
      return res.json({
        text: ensureRecruiterSignature(directGeneric.body_text),
        used_ai: false,
        reason: "faq_direct_answer_generic",
        job_template_id: matchedTemplate?.template?.id ?? null,
        job_template_name: matchedTemplate?.template?.name ?? null,
        manual_override: Number.isFinite(requestedJobTemplateId) && requestedJobTemplateId > 0,
      });
    }

    const key = getOpenAIKey();
    if (!key) {
      return res.json({
        text: ensureRecruiterSignature(
          `Hi,\n\nThanks for your message. Please share the exact role title or link, and I’ll send the specific details right away.`,
        ),
        used_ai: false,
        reason: "missing_openai_api_key",
        hint: "Go to Setup and add your OpenAI API key.",
        job_template_id: matchedTemplate?.template?.id ?? null,
        job_template_name: matchedTemplate?.template?.name ?? null,
        manual_override: Number.isFinite(requestedJobTemplateId) && requestedJobTemplateId > 0,
      });
    }

    const sys = [
      "You are an expert recruiting assistant writing email replies.",
      "Write a concise, friendly, natural reply in plain text (no HTML).",
      "Output ONLY the email body. Do not include a subject line or any headers like 'Subject:', 'To:', or 'From:'.",
      "Do not mention AI or policies. Do not invent facts.",
      "Use first name only when greeting the candidate.",
      "Default to answering the candidate's question directly using provided role facts.",
      "Only answer what the candidate actually asked in their latest message.",
      "Do not volunteer extra role/company details unless the candidate explicitly asked for them.",
      "Do not add hiring manager, interview process, team/funding/company background, compensation, location, visa, or benefits unless asked.",
      "If candidate asks to schedule and a calendar link is provided, include the link directly.",
      "If thread context already confirms a booked/scheduled chat, do not include the calendar link again.",
      "Ask a clarifying question only when needed because a requested fact is missing.",
    ].join("\n");

    const user = [
      `Candidate email (from): ${msg.from_name ?? ""} <${msg.from_address ?? ""}>`,
      `Subject: ${msg.subject ?? ""}`,
      `Global calendar link: ${globalCalendarLink || ""}`,
      "",
      matchedTemplate
        ? `Job template:\n- Name: ${matchedTemplate.template.name}\n- Role title: ${matchedTemplate.template.role_title ?? ""}\n- Outgoing subject: ${matchedTemplate.template.outgoing_subject}\n- Source URL: ${matchedTemplate.template.role_source_url ?? ""}\n- Job description: ${matchedTemplate.template.job_description}\n- Location: ${matchedTemplate.template.role_location ?? ""}\n- Salary range: ${matchedTemplate.template.role_salary_range ?? ""}\n- Work policy: ${matchedTemplate.template.role_work_policy ?? ""}\n- Experience: ${matchedTemplate.template.role_experience ?? ""}\n- Equity: ${matchedTemplate.template.role_equity ?? ""}\n- Visa policy: ${matchedTemplate.template.role_visa_policy ?? ""}\n- Employment type: ${matchedTemplate.template.role_employment_type ?? ""}\n- Hiring manager: ${matchedTemplate.template.role_hiring_manager ?? ""}\n- Report to: ${matchedTemplate.template.role_report_to ?? ""}\n- Company: ${matchedTemplate.template.role_company_name ?? ""}\n- About company: ${matchedTemplate.template.role_company_about ?? ""}\n- Team size: ${matchedTemplate.template.role_team_size ?? ""}\n- Founded year: ${matchedTemplate.template.role_founded_year ?? ""}\n- Company website: ${matchedTemplate.template.role_company_website ?? ""}\n- Company LinkedIn: ${matchedTemplate.template.role_company_linkedin ?? ""}\n- Total funding: ${matchedTemplate.template.role_total_funding ?? ""}\n- Company locations: ${matchedTemplate.template.role_company_locations ?? ""}\n- About team: ${matchedTemplate.template.role_about_team ?? ""}\n- Responsibilities: ${matchedTemplate.template.role_responsibilities ?? ""}\n- Qualifications: ${matchedTemplate.template.role_qualifications ?? ""}\n- Tech stack: ${matchedTemplate.template.role_tech_stack ?? ""}\n- Product: ${matchedTemplate.template.role_product ?? ""}\n- Benefits: ${matchedTemplate.template.role_benefits ?? ""}\n- Job link: ${matchedTemplate.template.role_job_link ?? ""}\n- Job PDF link: ${matchedTemplate.template.role_job_pdf_link ?? ""}\n- Has uploaded PDF: ${matchedTemplate.template.role_job_pdf_path ? "yes" : "no"}\n- Interview process: ${matchedTemplate.template.role_interview_process ?? ""}\n- Extra context: ${matchedTemplate.template.extra_context ?? ""}`
        : "Job template: (none matched)",
      "",
      "Candidate message (excerpt):",
      latestMessageText.slice(0, 2500),
      "",
      "Thread context (recent candidate + recruiter messages):",
      threadContext.slice(0, 6000),
      "",
      "Write the reply email body only (no subject line, no headers).",
    ].join("\n");

    try {
      const out = await postOpenAiResponsesWithFallback({
        apiKey: key,
        model: getDraftModel(),
        fallbackModel: getDraftFallbackModel(),
        temperature: 0.3,
        max_output_tokens: 450,
        payloadInput: [
          { role: "system", content: [{ type: "input_text", text: sys }] },
          { role: "user", content: [{ type: "input_text", text: user }] },
        ],
      });
      if (!out.ok) {
        const msg = out.message ?? "openai_error";
        const code = out.code ?? "";
        let hint = "Go to Setup and re-check your OpenAI API key.";
        if (String(msg).toLowerCase().includes("incorrect api key") || String(code).includes("invalid_api_key")) {
          hint = "Your OpenAI API key looks invalid. Go to Setup > AI and paste a valid key.";
        }
        return res.status(500).json({ error: msg, hint });
      }
      const text =
        (typeof out.data?.output_text === "string" && out.data.output_text) ||
        extractOutputText(out.data) ||
        "";
      const cleaned = stripLeadingEmailHeaders(String(text));
      const polished =
        (await polishDraftForRecruiterVoice({
          apiKey: key,
          candidateName: msg.from_name,
          subject: msg.subject,
          candidateText: latestMessageText,
          threadText: threadContext,
          roleName: matchedTemplate?.template?.role_title || matchedTemplate?.template?.name || null,
          calendarLink: globalCalendarLink || null,
          draftBody: cleaned,
        })) || cleaned;
      const replacedForSafety = hasPlaceholderTokens(polished);
      const safeText = replacedForSafety
        ? `Hi,\n\nThanks for your note. Could you share a couple of time windows that work for you? I’ll confirm right away.`
        : polished;
      return res.json({
        text: ensureRecruiterSignature(safeText),
        used_ai: !replacedForSafety,
        reason: replacedForSafety ? "ai_placeholder_fallback" : "ai_ok",
        job_template_id: matchedTemplate?.template?.id ?? null,
        job_template_name: matchedTemplate?.template?.name ?? null,
        manual_override: Number.isFinite(requestedJobTemplateId) && requestedJobTemplateId > 0,
      });
    } catch (e) {
      return res.status(500).json({ error: String((e as Error)?.message ?? e) });
    }
  });

  app.post("/messages/:id/draft", (req, res) => {
    const id = Number(req.params.id);
    const out = ensureDraftForMessage(id);
    if ("error" in out) return res.status(out.status).json({ error: out.error });
    res.json({ ok: true, id: out.id, draft: out.draft });
  });

  app.post("/messages/:id/draft-ensure", (req, res) => {
    const id = Number(req.params.id);
    const out = ensureDraftForMessage(id);
    if ("error" in out) return res.status(out.status).json({ error: out.error });
    res.json({ ok: true, id: out.id, draft: out.draft });
  });

  app.get("/messages/:id/draft-latest", (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: "invalid_id" });
    const msg = db.prepare(`SELECT id FROM messages WHERE id=?`).get(id) as { id: number } | undefined;
    if (!msg) return res.status(404).json({ error: "not_found" });
    res.json(getLatestDraftForMessage(id));
  });

  function normalizeThreadSubjectForGrouping(raw: unknown): string {
    return String(raw ?? "")
      .toLowerCase()
      .replace(/^(?:\s*(?:re|fw|fwd)\s*[:\-]\s*)+/i, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function listThreadMessageIds(seedId: number): number[] {
    const seed = db
      .prepare(`SELECT id, account_id, from_address, subject FROM messages WHERE id=?`)
      .get(seedId) as
      | {
          id: number;
          account_id: string;
          from_address: string | null;
          subject: string | null;
        }
      | undefined;
    if (!seed) return [];

    const from = String(seed.from_address ?? "").trim().toLowerCase();
    const subjectKey = normalizeThreadSubjectForGrouping(seed.subject);
    if (!from || !subjectKey) return [seed.id];

    const rows = db
      .prepare(
        `SELECT id, subject
         FROM messages
         WHERE account_id=?
           AND lower(coalesce(from_address,''))=?`,
      )
      .all(seed.account_id, from) as Array<{ id: number; subject: string | null }>;

    const ids = rows
      .filter((r) => normalizeThreadSubjectForGrouping(r.subject) === subjectKey)
      .map((r) => Number(r.id))
      .filter((n) => Number.isFinite(n) && n > 0);
    const uniq = Array.from(new Set<number>(ids));
    if (!uniq.length) return [seed.id];
    return uniq;
  }

  function placeholdersFor(ids: number[]): string {
    return ids.map(() => "?").join(", ");
  }

  async function mirrorProviderActionForMessageIds(
    ids: number[],
    action: "mark_read" | "mark_unread" | "archive" | "unarchive" | "trash" | "restore" | "delete",
  ) {
    if (!providerParityEnabled) return;
    const uniq = Array.from(new Set(ids.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0)));
    if (!uniq.length) return;
    const ph = placeholdersFor(uniq);
    const refs = db
      .prepare(
        `SELECT account_id, mailbox, uid, message_id
         FROM messages
         WHERE id IN (${ph})`,
      )
      .all(...uniq) as Array<{ account_id: string; mailbox: string | null; uid: number | null; message_id: string | null }>;
    if (!refs.length) return;

    const byAccount = new Map<string, Array<{ account_id: string; mailbox: string; uid: number | null; message_id: string | null }>>();
    for (const ref of refs) {
      const accountId = String(ref.account_id ?? "").trim();
      const mailbox = String(ref.mailbox ?? "").trim();
      if (!accountId || !mailbox) continue;
      if (!byAccount.has(accountId)) byAccount.set(accountId, []);
      byAccount.get(accountId)!.push({
        account_id: accountId,
        mailbox,
        uid: Number.isFinite(Number(ref.uid)) ? Number(ref.uid) : null,
        message_id: ref.message_id ? String(ref.message_id) : null,
      });
    }
    if (!byAccount.size) return;

    const accounts = opts.getAccounts();
    await Promise.all(
      Array.from(byAccount.entries()).map(async ([accountId, accountRefs]) => {
        const account = accounts.find((a) => a.id === accountId);
        if (!account) return;
        try {
          await applyProviderAction({
            account,
            refs: accountRefs,
            action,
            redirectUri: `${opts.publicBaseUrl}/auth/google/callback`,
          });
        } catch {}
      }),
    );
  }

  app.post("/messages/:id/delete", async (req, res) => {
    const id = Number(req.params.id);
    const msg = db.prepare(`SELECT id, coalesce(is_trashed,0) AS is_trashed FROM messages WHERE id=?`).get(id) as
      | { id: number; is_trashed: number }
      | undefined;
    if (!msg) return res.status(404).json({ error: "not_found" });
    const threadIds = listThreadMessageIds(id);
    if (!threadIds.length) return res.status(404).json({ error: "not_found" });
    const ph = placeholdersFor(threadIds);

    // Deleting from Trash permanently removes the whole thread.
    if (Number(msg.is_trashed) === 1) {
      const runDelete = db.transaction((ids: number[]) => {
        const p = placeholdersFor(ids);
        db.prepare(`DELETE FROM draft_versions WHERE source_message_rowid IN (${p})`).run(...ids);
        db.prepare(`DELETE FROM drafts WHERE source_message_rowid IN (${p})`).run(...ids);
        db.prepare(`DELETE FROM auto_draft_queue WHERE message_id IN (${p})`).run(...ids);
        db.prepare(`DELETE FROM messages WHERE id IN (${p})`).run(...ids);
      });
      runDelete(threadIds);
      void mirrorProviderActionForMessageIds(threadIds, "delete");
      return res.json({ ok: true, trashed: false, deleted: true, thread_size: threadIds.length });
    }

    db.prepare(
      `UPDATE messages
       SET is_trashed=1, trashed_at=?, is_archived=0, archived_at=NULL, is_pinned=0, is_priority=0
       WHERE id IN (${ph})`,
    ).run(Date.now(), ...threadIds);
    void mirrorProviderActionForMessageIds(threadIds, "trash");
    res.json({ ok: true, trashed: true, deleted: false, thread_size: threadIds.length });
  });

  app.post("/messages/bulk-archive", async (req, res) => {
    const ids: number[] = Array.isArray(req.body?.ids)
      ? req.body.ids.map((x: any) => Number(x)).filter((n: any) => Number.isFinite(n))
      : [];
    const uniq = Array.from(new Set<number>(ids)).filter((n) => n > 0);
    if (!uniq.length) return res.json({ ok: true, archived: 0, failed: [] });
    if (uniq.length > 500) return res.status(400).json({ error: "too_many_ids" });

    const placeholders = uniq.map(() => "?").join(", ");
    const rows = db
      .prepare(`SELECT id, coalesce(is_trashed,0) AS is_trashed FROM messages WHERE id IN (${placeholders})`)
      .all(...uniq) as { id: number; is_trashed: number }[];

    const failed: { id: number; error: string }[] = [];
    const changedIds: number[] = [];
    let archived = 0;
    const now = Date.now();

    for (const m of rows) {
      try {
        if (Number(m.is_trashed) === 1) {
          failed.push({ id: m.id, error: "cannot_archive_trashed" });
          continue;
        }
        db.prepare(
          `UPDATE messages
           SET is_archived=1, archived_at=?, is_pinned=0, is_priority=0
           WHERE id=?`,
        ).run(now, m.id);
        changedIds.push(m.id);
        archived += 1;
      } catch (e) {
        failed.push({ id: m.id, error: String((e as Error)?.message ?? e) });
      }
    }

    void mirrorProviderActionForMessageIds(changedIds, "archive");
    res.json({ ok: true, archived, failed });
  });

  app.post("/messages/bulk-delete", async (req, res) => {
    const ids: number[] = Array.isArray(req.body?.ids)
      ? req.body.ids.map((x: any) => Number(x)).filter((n: any) => Number.isFinite(n))
      : [];
    const uniq = Array.from(new Set<number>(ids)).filter((n) => n > 0);
    if (!uniq.length) return res.json({ ok: true, trashed: 0, deleted: 0, failed: [] });
    if (uniq.length > 500) return res.status(400).json({ error: "too_many_ids" });

    const placeholders = uniq.map(() => "?").join(", ");
    const rows = db
      .prepare(`SELECT id, coalesce(is_trashed,0) AS is_trashed FROM messages WHERE id IN (${placeholders})`)
      .all(...uniq) as { id: number; is_trashed: number }[];

    const failed: { id: number; error: string }[] = [];
    const trashedIds: number[] = [];
    const deletedIds: number[] = [];
    let trashed = 0;
    let deleted = 0;
    const now = Date.now();

    for (const m of rows) {
      try {
        if (Number(m.is_trashed) === 1) {
          db.prepare(`DELETE FROM draft_versions WHERE source_message_rowid=?`).run(m.id);
          db.prepare(`DELETE FROM drafts WHERE source_message_rowid=?`).run(m.id);
          db.prepare(`DELETE FROM auto_draft_queue WHERE message_id=?`).run(m.id);
          db.prepare(`DELETE FROM messages WHERE id=?`).run(m.id);
          deletedIds.push(m.id);
          deleted += 1;
        } else {
          db.prepare(
            `UPDATE messages
             SET is_trashed=1, trashed_at=?, is_archived=0, archived_at=NULL, is_pinned=0, is_priority=0
             WHERE id=?`,
          ).run(now, m.id);
          trashedIds.push(m.id);
          trashed += 1;
        }
      } catch (e) {
        failed.push({ id: m.id, error: String((e as Error)?.message ?? e) });
      }
    }

    void mirrorProviderActionForMessageIds(trashedIds, "trash");
    void mirrorProviderActionForMessageIds(deletedIds, "delete");
    res.json({ ok: true, trashed, deleted, failed });
  });

  app.post("/messages/:id/trash", async (req, res) => {
    const id = Number(req.params.id);
    const value = req.body?.value;
    const row = db
      .prepare(`SELECT coalesce(is_trashed,0) AS is_trashed FROM messages WHERE id=?`)
      .get(id) as { is_trashed: number } | undefined;
    if (!row) return res.status(404).json({ error: "not_found" });
    const threadIds = listThreadMessageIds(id);
    if (!threadIds.length) return res.status(404).json({ error: "not_found" });
    const ph = placeholdersFor(threadIds);
    const next = typeof value === "boolean" ? (value ? 1 : 0) : row.is_trashed ? 0 : 1;
    if (next === 1) {
      db.prepare(
        `UPDATE messages
         SET is_trashed=1, trashed_at=?, is_archived=0, archived_at=NULL, is_pinned=0, is_priority=0
         WHERE id IN (${ph})`,
      ).run(Date.now(), ...threadIds);
      void mirrorProviderActionForMessageIds(threadIds, "trash");
    } else {
      db.prepare(`UPDATE messages SET is_trashed=0, trashed_at=NULL, is_pinned=0, is_priority=0 WHERE id IN (${ph})`).run(
        ...threadIds,
      );
      void mirrorProviderActionForMessageIds(threadIds, "restore");
    }
    res.json({ ok: true, is_trashed: next, thread_size: threadIds.length });
  });

  app.post("/messages/:id/read", async (req, res) => {
    const id = Number(req.params.id);
    const row = db.prepare(`SELECT id FROM messages WHERE id=?`).get(id) as { id: number } | undefined;
    if (!row) return res.status(404).json({ error: "not_found" });
    res.json({ ok: true, disabled: true });
  });

  app.post("/messages/:id/pin", (req, res) => {
    const id = Number(req.params.id);
    const value = req.body?.value;
    const row = db.prepare(`SELECT is_pinned FROM messages WHERE id=?`).get(id) as { is_pinned: number } | undefined;
    if (!row) return res.status(404).json({ error: "not_found" });
    const next = typeof value === "boolean" ? (value ? 1 : 0) : row.is_pinned ? 0 : 1;
    db.prepare(`UPDATE messages SET is_pinned=? WHERE id=?`).run(next, id);
    res.json({ ok: true, is_pinned: next });
  });

  app.post("/messages/:id/priority", (req, res) => {
    const id = Number(req.params.id);
    const value = req.body?.value;
    const row = db.prepare(`SELECT is_priority FROM messages WHERE id=?`).get(id) as
      | { is_priority: number }
      | undefined;
    if (!row) return res.status(404).json({ error: "not_found" });
    const next = typeof value === "boolean" ? (value ? 1 : 0) : row.is_priority ? 0 : 1;
    db.prepare(`UPDATE messages SET is_priority=? WHERE id=?`).run(next, id);
    res.json({ ok: true, is_priority: next });
  });

  app.post("/messages/:id/archive", async (req, res) => {
    const id = Number(req.params.id);
    const value = req.body?.value;
    const row = db
      .prepare(`SELECT is_archived, coalesce(is_trashed,0) AS is_trashed FROM messages WHERE id=?`)
      .get(id) as { is_archived: number; is_trashed: number } | undefined;
    if (!row) return res.status(404).json({ error: "not_found" });
    if (row.is_trashed) return res.status(409).json({ error: "cannot_archive_trashed" });
    const threadIds = listThreadMessageIds(id);
    if (!threadIds.length) return res.status(404).json({ error: "not_found" });
    const ph = placeholdersFor(threadIds);
    const next = typeof value === "boolean" ? (value ? 1 : 0) : row.is_archived ? 0 : 1;
    const threadRows = db
      .prepare(`SELECT id, coalesce(is_trashed,0) AS is_trashed FROM messages WHERE id IN (${ph})`)
      .all(...threadIds) as Array<{ id: number; is_trashed: number }>;
    const targetIds = threadRows.filter((r) => Number(r.is_trashed) !== 1).map((r) => Number(r.id));
    if (!targetIds.length) return res.status(409).json({ error: "cannot_archive_trashed" });
    const tph = placeholdersFor(targetIds);
    db.prepare(
      `UPDATE messages
       SET is_archived=?, archived_at=?, is_pinned=CASE WHEN ?=1 THEN 0 ELSE is_pinned END, is_priority=CASE WHEN ?=1 THEN 0 ELSE is_priority END
       WHERE id IN (${tph})`,
    ).run(next, next ? Date.now() : null, next, next, ...targetIds);
    void mirrorProviderActionForMessageIds(targetIds, next ? "archive" : "unarchive");
    res.json({
      ok: true,
      is_archived: next,
      thread_size: threadIds.length,
      updated: targetIds.length,
      skipped_trashed: threadIds.length - targetIds.length,
    });
  });

  app.post("/messages/:id/category", (req, res) => {
    const id = Number(req.params.id);
    const category = parseMessageCategory(req.body?.category);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: "invalid_id" });
    if (!category || category === "warmup") return res.status(400).json({ error: "invalid_category" });
    const row = db.prepare(`SELECT id FROM messages WHERE id=?`).get(id) as { id: number } | undefined;
    if (!row) return res.status(404).json({ error: "not_found" });
    db.prepare(
      `UPDATE messages
       SET category=?, is_pinned=0, is_priority=0,
           recruiting_override=CASE WHEN ?='mail' THEN recruiting_override ELSE 'important' END
       WHERE id=? AND category <> 'warmup'`,
    ).run(category, category, id);
    res.json({ ok: true, category });
  });

  app.get("/blocklist", (_req, res) => {
    const rows = db.prepare(`SELECT email, created_at FROM blocked_senders ORDER BY created_at DESC`).all();
    res.json({ rows });
  });

  app.post("/blocklist", (req, res) => {
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    if (!email.includes("@")) return res.status(400).json({ error: "invalid_email" });
    db.prepare(`INSERT OR IGNORE INTO blocked_senders (email, created_at) VALUES (?, ?)`).run(email, Date.now());
    // Hide existing mail from this sender in the UI.
    db.prepare(`UPDATE messages SET is_blocked=1 WHERE lower(from_address)=?`).run(email);
    res.json({ ok: true });
  });

  app.get("/sender-rules", (req, res) => {
    const email = String(req.query.email ?? "").trim().toLowerCase();
    if (!email.includes("@")) return res.status(400).json({ error: "invalid_email" });
    const row = db
      .prepare(`SELECT email, category_override, priority_override, updated_at FROM sender_rules WHERE email=?`)
      .get(email) as
      | { email: string; category_override: string | null; priority_override: number | null; updated_at: number }
      | undefined;
    res.json({ row: row ?? null });
  });

  app.post("/sender-rules", (req, res) => {
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    if (!email.includes("@")) return res.status(400).json({ error: "invalid_email" });

    const allowed = new Set(["mail", "warmup", "automated", "newsletter", "notification", "invitation"]);
    const catRaw = req.body?.category_override;
    const category_override =
      typeof catRaw === "string" && catRaw.trim() ? (allowed.has(catRaw.trim()) ? catRaw.trim() : null) : null;

    const priRaw = req.body?.priority_override;
    // Semantics: only support "always priority" (true) or "no default" (null).
    const priority_override = priRaw === true ? 1 : null;

    const now = Date.now();
    db.prepare(
      `INSERT INTO sender_rules (email, category_override, priority_override, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET
         category_override=excluded.category_override,
         priority_override=excluded.priority_override,
         updated_at=excluded.updated_at`,
    ).run(email, category_override, priority_override, now);

    // Apply to existing messages so the UI updates immediately.
    if (category_override)
      db.prepare(`UPDATE messages SET category=? WHERE lower(from_address)=? AND category <> 'warmup'`).run(
        category_override,
        email,
      );
    if (priority_override === 1) db.prepare(`UPDATE messages SET is_priority=1 WHERE lower(from_address)=?`).run(email);

    res.json({ ok: true, email, category_override, priority_override });
  });

  app.post("/sender-rules/clear", (req, res) => {
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    if (!email.includes("@")) return res.status(400).json({ error: "invalid_email" });
    db.prepare(`DELETE FROM sender_rules WHERE email=?`).run(email);
    res.json({ ok: true });
  });

  app.post("/jobs/prefill-from-link", async (req, res) => {
    const url = String(req.body?.url ?? "").trim();
    if (!url) return res.status(400).json({ error: "missing_url" });
    try {
      const prefill = await prefillRoleFromJobLink({
        sourceUrl: url,
        openAiApiKey: getOpenAIKey(),
      });
      res.json({ ok: true, prefill });
    } catch (e) {
      const error = String((e as Error)?.message ?? e);
      if (error === "invalid_url") return res.status(400).json({ error: "Please paste a valid job URL." });
      if (error === "role_not_found") {
        return res.status(422).json({
          error: "That link returned 'Role not found'. It may be private/expired. Open the public posting link and paste that instead.",
        });
      }
      if (error === "empty_page") return res.status(422).json({ error: "Could not read enough text from that page." });
      if (error.startsWith("fetch_failed_")) return res.status(422).json({ error: "Could not fetch that URL. Try another link." });
      return res.status(500).json({ error: "Auto-fill failed for this link." });
    }
  });

  app.get("/jobs", (_req, res) => {
    const rows = db
      .prepare(
        `SELECT
           id, name, role_title, subject_contains, outgoing_subject, role_source_url, role_keywords,
           role_location, role_salary_range, role_work_policy, role_job_link, role_job_pdf_link,
           role_job_pdf_path, role_job_pdf_name, role_job_pdf_mime, role_interview_process,
           role_experience, role_equity, role_visa_policy, role_employment_type,
           role_hiring_manager, role_report_to, role_company_name, role_company_about,
           role_team_size, role_founded_year, role_company_website, role_company_linkedin,
           role_total_funding, role_company_locations, role_about_team, role_responsibilities,
           role_qualifications, role_tech_stack, role_product, role_benefits,
           job_description, extra_context,
           auto_draft_enabled, created_at
         FROM job_templates
         ORDER BY created_at DESC`,
      )
      .all();
    res.json({ rows });
  });

  app.get("/jobs/options", (_req, res) => {
    const rows = db
      .prepare(
        `SELECT id, name, role_title, subject_contains
         FROM job_templates
         WHERE auto_draft_enabled=1
         ORDER BY created_at DESC`,
      )
      .all() as Array<{ id: number; name: string; role_title: string | null; subject_contains: string }>;
    res.json({ rows });
  });

  app.get("/jobs/:id/pdf", (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).type("text/plain").send("invalid_id");
    const row = db
      .prepare(`SELECT role_job_pdf_path, role_job_pdf_name, role_job_pdf_mime FROM job_templates WHERE id=?`)
      .get(id) as { role_job_pdf_path: string | null; role_job_pdf_name: string | null; role_job_pdf_mime: string | null } | undefined;
    if (!row?.role_job_pdf_path) return res.status(404).type("text/plain").send("not_found");
    const resolved = path.resolve(row.role_job_pdf_path);
    const root = path.resolve(rolePdfDir) + path.sep;
    if (!resolved.startsWith(root) || !fs.existsSync(resolved)) return res.status(404).type("text/plain").send("not_found");

    const filename = sanitizeFilename(row.role_job_pdf_name || "job-description.pdf", "job-description.pdf");
    res.setHeader("content-type", row.role_job_pdf_mime || "application/pdf");
    res.setHeader("content-disposition", `attachment; filename="${filename}"`);
    return res.sendFile(resolved);
  });

  app.post("/jobs", upload.single("role_job_pdf"), (req, res) => {
    const readOptional = (key: string): string | null => {
      const raw = req.body?.[key];
      if (raw == null) return null;
      const value = String(raw).trim();
      return value ? value : null;
    };
    const name = String(req.body?.name ?? "").trim();
    const role_title = readOptional("role_title");
    const subject_contains = String(req.body?.subject_contains ?? "").trim();
    const job_description = String(req.body?.job_description ?? "").trim();
    const role_source_url = readOptional("role_source_url");
    const role_keywords = readOptional("role_keywords");
    const role_location = readOptional("role_location");
    const role_salary_range = readOptional("role_salary_range");
    const role_work_policy = readOptional("role_work_policy");
    const role_job_link = readOptional("role_job_link");
    const role_job_pdf_link = readOptional("role_job_pdf_link");
    const role_interview_process = readOptional("role_interview_process");
    const role_experience = readOptional("role_experience");
    const role_equity = readOptional("role_equity");
    const role_visa_policy = readOptional("role_visa_policy");
    const role_employment_type = readOptional("role_employment_type");
    const role_hiring_manager = readOptional("role_hiring_manager");
    const role_report_to = readOptional("role_report_to");
    const role_company_name = readOptional("role_company_name");
    const role_company_about = readOptional("role_company_about");
    const role_team_size = readOptional("role_team_size");
    const role_founded_year = readOptional("role_founded_year");
    const role_company_website = readOptional("role_company_website");
    const role_company_linkedin = readOptional("role_company_linkedin");
    const role_total_funding = readOptional("role_total_funding");
    const role_company_locations = readOptional("role_company_locations");
    const role_about_team = readOptional("role_about_team");
    const role_responsibilities = readOptional("role_responsibilities");
    const role_qualifications = readOptional("role_qualifications");
    const role_tech_stack = readOptional("role_tech_stack");
    const role_product = readOptional("role_product");
    const role_benefits = readOptional("role_benefits");
    const extra_context = readOptional("extra_context");

    const uploadedPdf = persistRolePdfUpload(req.file as Express.Multer.File | undefined);
    if (!name || !job_description) {
      if (uploadedPdf) removeStoredRolePdf(uploadedPdf.role_job_pdf_path);
      return res.status(400).json({ error: "missing_fields" });
    }
    const normalizedOutgoingSubject = subject_contains || role_title || name;

    const info = db
      .prepare(
        `INSERT INTO job_templates (
           name, role_title, subject_contains, outgoing_subject, role_source_url, job_description, role_keywords,
           role_location, role_salary_range, role_work_policy, role_job_link, role_job_pdf_link,
           role_job_pdf_path, role_job_pdf_name, role_job_pdf_mime, role_interview_process,
           role_experience, role_equity, role_visa_policy, role_employment_type,
           role_hiring_manager, role_report_to, role_company_name, role_company_about,
           role_team_size, role_founded_year, role_company_website, role_company_linkedin,
           role_total_funding, role_company_locations, role_about_team, role_responsibilities,
           role_qualifications, role_tech_stack, role_product, role_benefits,
           extra_context, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        name,
        role_title,
        subject_contains,
        normalizedOutgoingSubject,
        role_source_url,
        job_description,
        role_keywords,
        role_location,
        role_salary_range,
        role_work_policy,
        role_job_link,
        role_job_pdf_link,
        uploadedPdf?.role_job_pdf_path ?? null,
        uploadedPdf?.role_job_pdf_name ?? null,
        uploadedPdf?.role_job_pdf_mime ?? null,
        role_interview_process,
        role_experience,
        role_equity,
        role_visa_policy,
        role_employment_type,
        role_hiring_manager,
        role_report_to,
        role_company_name,
        role_company_about,
        role_team_size,
        role_founded_year,
        role_company_website,
        role_company_linkedin,
        role_total_funding,
        role_company_locations,
        role_about_team,
        role_responsibilities,
        role_qualifications,
        role_tech_stack,
        role_product,
        role_benefits,
        extra_context,
        Date.now(),
      );
    writeMetaValue("jobs_classifier_version", String(Date.now()));
    res.json({ ok: true, id: Number(info.lastInsertRowid), created_drafts: 0 });
  });

  app.post("/jobs/:id", upload.single("role_job_pdf"), (req, res) => {
    const readOptional = (key: string): string | null => {
      const raw = req.body?.[key];
      if (raw == null) return null;
      const value = String(raw).trim();
      return value ? value : null;
    };
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: "invalid_id" });

    const existing = db
      .prepare(`SELECT id, outgoing_subject, role_job_pdf_path FROM job_templates WHERE id=?`)
      .get(id) as { id: number; outgoing_subject: string | null; role_job_pdf_path: string | null } | undefined;
    if (!existing) return res.status(404).json({ error: "not_found" });

    const name = String(req.body?.name ?? "").trim();
    const role_title = readOptional("role_title");
    const subject_contains = String(req.body?.subject_contains ?? "").trim();
    const job_description = String(req.body?.job_description ?? "").trim();
    const role_source_url = readOptional("role_source_url");
    const role_keywords = readOptional("role_keywords");
    const role_location = readOptional("role_location");
    const role_salary_range = readOptional("role_salary_range");
    const role_work_policy = readOptional("role_work_policy");
    const role_job_link = readOptional("role_job_link");
    const role_job_pdf_link = readOptional("role_job_pdf_link");
    const role_interview_process = readOptional("role_interview_process");
    const role_experience = readOptional("role_experience");
    const role_equity = readOptional("role_equity");
    const role_visa_policy = readOptional("role_visa_policy");
    const role_employment_type = readOptional("role_employment_type");
    const role_hiring_manager = readOptional("role_hiring_manager");
    const role_report_to = readOptional("role_report_to");
    const role_company_name = readOptional("role_company_name");
    const role_company_about = readOptional("role_company_about");
    const role_team_size = readOptional("role_team_size");
    const role_founded_year = readOptional("role_founded_year");
    const role_company_website = readOptional("role_company_website");
    const role_company_linkedin = readOptional("role_company_linkedin");
    const role_total_funding = readOptional("role_total_funding");
    const role_company_locations = readOptional("role_company_locations");
    const role_about_team = readOptional("role_about_team");
    const role_responsibilities = readOptional("role_responsibilities");
    const role_qualifications = readOptional("role_qualifications");
    const role_tech_stack = readOptional("role_tech_stack");
    const role_product = readOptional("role_product");
    const role_benefits = readOptional("role_benefits");
    const extra_context = readOptional("extra_context");
    const removePdf = parseTruthy(req.body?.remove_role_job_pdf);

    const uploadedPdf = persistRolePdfUpload(req.file as Express.Multer.File | undefined);
    if (!name || !job_description) {
      if (uploadedPdf) removeStoredRolePdf(uploadedPdf.role_job_pdf_path);
      return res.status(400).json({ error: "missing_fields" });
    }

    let nextPdfPath = existing.role_job_pdf_path;
    let nextPdfName: string | null = null;
    let nextPdfMime: string | null = null;

    if (removePdf || uploadedPdf) {
      removeStoredRolePdf(existing.role_job_pdf_path);
      nextPdfPath = null;
    }

    if (uploadedPdf) {
      nextPdfPath = uploadedPdf.role_job_pdf_path;
      nextPdfName = uploadedPdf.role_job_pdf_name;
      nextPdfMime = uploadedPdf.role_job_pdf_mime;
    } else if (nextPdfPath) {
      const existingPdfMeta = db
        .prepare(`SELECT role_job_pdf_name, role_job_pdf_mime FROM job_templates WHERE id=?`)
        .get(id) as { role_job_pdf_name: string | null; role_job_pdf_mime: string | null } | undefined;
      nextPdfName = existingPdfMeta?.role_job_pdf_name ?? null;
      nextPdfMime = existingPdfMeta?.role_job_pdf_mime ?? null;
    }

    const normalizedOutgoingSubject = String(existing.outgoing_subject ?? "").trim() || subject_contains || role_title || name;

    db.prepare(
      `UPDATE job_templates
       SET
         name=?,
         role_title=?,
         subject_contains=?,
         outgoing_subject=?,
         role_source_url=?,
         job_description=?,
         role_keywords=?,
         role_location=?,
         role_salary_range=?,
         role_work_policy=?,
         role_job_link=?,
         role_job_pdf_link=?,
         role_job_pdf_path=?,
         role_job_pdf_name=?,
         role_job_pdf_mime=?,
         role_interview_process=?,
         role_experience=?,
         role_equity=?,
         role_visa_policy=?,
         role_employment_type=?,
         role_hiring_manager=?,
         role_report_to=?,
         role_company_name=?,
         role_company_about=?,
         role_team_size=?,
         role_founded_year=?,
         role_company_website=?,
         role_company_linkedin=?,
         role_total_funding=?,
         role_company_locations=?,
         role_about_team=?,
         role_responsibilities=?,
         role_qualifications=?,
         role_tech_stack=?,
         role_product=?,
         role_benefits=?,
         extra_context=?
       WHERE id=?`,
    ).run(
      name,
      role_title,
      subject_contains,
      normalizedOutgoingSubject,
      role_source_url,
      job_description,
      role_keywords,
      role_location,
      role_salary_range,
      role_work_policy,
      role_job_link,
      role_job_pdf_link,
      nextPdfPath,
      nextPdfName,
      nextPdfMime,
      role_interview_process,
      role_experience,
      role_equity,
      role_visa_policy,
      role_employment_type,
      role_hiring_manager,
      role_report_to,
      role_company_name,
      role_company_about,
      role_team_size,
      role_founded_year,
      role_company_website,
      role_company_linkedin,
      role_total_funding,
      role_company_locations,
      role_about_team,
      role_responsibilities,
      role_qualifications,
      role_tech_stack,
      role_product,
      role_benefits,
      extra_context,
      id,
    );
    writeMetaValue("jobs_classifier_version", String(Date.now()));

    res.json({ ok: true, id });
  });

  app.post("/jobs/:id/delete", (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: "invalid_id" });
    const existing = db
      .prepare(`SELECT id, role_job_pdf_path FROM job_templates WHERE id=?`)
      .get(id) as { id: number; role_job_pdf_path: string | null } | undefined;
    if (!existing) return res.status(404).json({ error: "not_found" });
    const info = db.prepare(`DELETE FROM job_templates WHERE id=?`).run(id);
    if (Number(info.changes ?? 0) === 0) return res.status(404).json({ error: "not_found" });
    removeStoredRolePdf(existing.role_job_pdf_path);
    writeMetaValue("jobs_classifier_version", String(Date.now()));
    res.json({ ok: true, id });
  });

  app.get("/drafts", (_req, res) => {
    const rows = db
      .prepare(
        `SELECT id, account_id, to_json, subject, body_text, status, created_at, updated_at
         FROM drafts
         ORDER BY updated_at DESC
         LIMIT 200`,
      )
      .all()
      .map((r: any) => {
        let toText = "";
        try {
          const arr = JSON.parse(r.to_json ?? "[]");
          toText = Array.isArray(arr) ? arr.map((t: any) => t.address).filter(Boolean).join(", ") : "";
        } catch {}
        return { ...r, to_text: toText };
      });
    res.json({ rows });
  });

  app.get("/drafts/:id", (req, res) => {
    const id = Number(req.params.id);
    const row = db
      .prepare(
        `SELECT id, account_id, to_json, subject, body_text, status, created_at, updated_at
         FROM drafts
         WHERE id=?`,
      )
      .get(id);
    if (!row) return res.status(404).json({ error: "not_found" });
    res.json({ row });
  });

  app.post("/drafts/:id", (req, res) => {
    const id = Number(req.params.id);
    const body_text = String(req.body?.body_text ?? "");
    const hasJobTemplateField =
      req.body && Object.prototype.hasOwnProperty.call(req.body, "job_template_id");
    const jobTemplateRaw = Number(req.body?.job_template_id);
    const job_template_id =
      Number.isFinite(jobTemplateRaw) && jobTemplateRaw > 0 ? Math.trunc(jobTemplateRaw) : null;
    const row = db.prepare(`SELECT id FROM drafts WHERE id=?`).get(id) as { id: number } | undefined;
    if (!row) return res.status(404).json({ error: "not_found" });
    if (hasJobTemplateField) {
      db.prepare(`UPDATE drafts SET body_text=?, job_template_id=?, updated_at=? WHERE id=?`).run(
        body_text,
        job_template_id,
        Date.now(),
        id,
      );
    } else {
      db.prepare(`UPDATE drafts SET body_text=?, updated_at=? WHERE id=?`).run(body_text, Date.now(), id);
    }
    res.json({ ok: true });
  });

  app.post("/drafts/:id/send", upload.array("attachments", 8), async (req, res) => {
    const id = Number(req.params.id);
    const d = db
      .prepare(
        `SELECT id, account_id, to_json, subject, body_text, status, source_message_rowid, job_template_id
         FROM drafts
         WHERE id=?`,
      )
      .get(id) as
      | {
          id: number;
          account_id: string;
          to_json: string;
          subject: string;
          body_text: string;
          status: string;
          source_message_rowid: number | null;
          job_template_id: number | null;
        }
      | undefined;
    if (!d) return res.status(404).json({ error: "not_found" });
    if (String(d.status || "").toLowerCase() === "sent") {
      return res.status(409).json({ error: "already_sent" });
    }

    const account = opts.getAccounts().find((a) => a.id === d.account_id);
    if (!account) return res.status(400).json({ error: "unknown_account" });

    const requestBodyTextRaw = req.body?.body_text;
    const bodyTextFromRequest = Array.isArray(requestBodyTextRaw)
      ? String(requestBodyTextRaw[requestBodyTextRaw.length - 1] ?? "")
      : typeof requestBodyTextRaw === "string"
      ? requestBodyTextRaw
      : null;
    const body_text = sanitizeOutgoingBodyText(bodyTextFromRequest ?? String(d.body_text ?? ""));
    if (body_text !== String(d.body_text ?? "")) {
      db.prepare(`UPDATE drafts SET body_text=?, updated_at=? WHERE id=?`).run(body_text, Date.now(), id);
    }
    const requestJobTemplateIdRaw = Number(req.body?.job_template_id);
    const requestedJobTemplateId =
      Number.isFinite(requestJobTemplateIdRaw) && requestJobTemplateIdRaw > 0 ? Math.trunc(requestJobTemplateIdRaw) : null;
    let draftJobTemplateId = d.job_template_id;
    if (requestedJobTemplateId && requestedJobTemplateId !== d.job_template_id) {
      draftJobTemplateId = requestedJobTemplateId;
      db.prepare(`UPDATE drafts SET job_template_id=?, updated_at=? WHERE id=?`).run(draftJobTemplateId, Date.now(), id);
    }
    const attachments = extractUploadedAttachments(req.files);

    if (attachments.length === 0 && shouldAttachRolePdf(body_text)) {
      let matchedTemplate: Pick<RoleTemplate, "id" | "role_job_pdf_path" | "role_job_pdf_name" | "role_job_pdf_mime"> | null = null;

      if (draftJobTemplateId) {
        matchedTemplate =
          ((db
            .prepare(
              `SELECT id, role_job_pdf_path, role_job_pdf_name, role_job_pdf_mime
               FROM job_templates
               WHERE id=?`,
            )
            .get(draftJobTemplateId) as
            | Pick<RoleTemplate, "id" | "role_job_pdf_path" | "role_job_pdf_name" | "role_job_pdf_mime">
            | undefined) ?? null);
      }

      if (!matchedTemplate && d.source_message_rowid) {
        const sourceMsg = db
          .prepare(`SELECT subject, text_body, from_address FROM messages WHERE id=?`)
          .get(d.source_message_rowid) as
          | { subject: string | null; text_body: string | null; from_address: string | null }
          | undefined;
        if (sourceMsg) {
          const match = matchBestRoleTemplate(getRoleTemplatesForMatching(), {
            subject: sourceMsg.subject,
            textBody: sourceMsg.text_body,
            fromAddress: sourceMsg.from_address,
          });
          if (match) {
            matchedTemplate = {
              id: match.template.id,
              role_job_pdf_path: match.template.role_job_pdf_path,
              role_job_pdf_name: match.template.role_job_pdf_name,
              role_job_pdf_mime: match.template.role_job_pdf_mime,
            };
          }
        }
      }

      if (matchedTemplate?.role_job_pdf_path) {
        const pdfPath = path.resolve(String(matchedTemplate.role_job_pdf_path));
        const root = path.resolve(rolePdfDir) + path.sep;
        if (pdfPath.startsWith(root) && fs.existsSync(pdfPath)) {
          const content = fs.readFileSync(pdfPath);
          attachments.push({
            filename: sanitizeFilename(matchedTemplate.role_job_pdf_name || "job-description.pdf", "job-description.pdf"),
            content,
            contentType: matchedTemplate.role_job_pdf_mime || "application/pdf",
          });
        }
      }
    }

    let to: { address: string; name?: string }[] = [];
    try {
      const arr = JSON.parse(d.to_json ?? "[]");
      if (Array.isArray(arr)) {
        to = arr.map((t: any) => ({ address: String(t.address ?? ""), name: t.name ? String(t.name) : undefined }));
      }
    } catch {}
    to = to.filter((t) => t.address.includes("@"));
    if (to.length === 0) return res.status(400).json({ error: "missing_to" });

    try {
      await sendMailFromDraft({
        account,
        to,
        subject: d.subject,
        body_text,
        attachments,
        redirectUri: `${opts.publicBaseUrl}/auth/google/callback`,
      });
      const now = Date.now();
      db.prepare(`UPDATE drafts SET status='sent', updated_at=? WHERE id=?`).run(now, id);
      if (d.source_message_rowid && Number.isFinite(d.source_message_rowid) && d.source_message_rowid > 0) {
        db.prepare(
          `UPDATE messages
           SET is_archived=1, archived_at=?, is_trashed=0, trashed_at=NULL, is_pinned=0, is_priority=0
           WHERE id=?`,
        ).run(now, d.source_message_rowid);
      }
      try {
        recordStyleLearningFromDraftSend(db, {
          account_id: d.account_id,
          surface: d.source_message_rowid ? "reply" : "compose",
          draft_id: id,
          source_message_rowid: d.source_message_rowid ?? null,
          sent_body_text: body_text,
        });
      } catch {}
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: String((e as Error)?.message ?? e) });
    }
  });

  return app;
}

async function verifyImapAccountLogin(account: AccountConfig) {
  if (account.auth.type !== "password") return;

  const client = new ImapFlow({
    host: account.imap.host,
    port: account.imap.port,
    secure: account.imap.secure,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 20_000,
    auth: {
      user: account.auth.user,
      pass: account.auth.pass,
    },
    logger: false,
  });

  await client.connect();
  try {
    // Read-only open is enough to verify auth + mailbox access.
    await client.mailboxOpen("INBOX", { readOnly: true });
  } finally {
    await client.logout().catch(() => {});
  }
}

function friendlyImapSetupError(err: unknown, fallback: string) {
  const raw = String((err as Error | undefined)?.message ?? "").trim();
  const msg = raw.toLowerCase();
  if (!msg) return fallback;

  if (msg.includes("timeout") || msg.includes("timed out")) {
    return "Connection timed out while testing your IMAP account. Double-check host/port and try again.";
  }
  if (
    msg.includes("auth") ||
    msg.includes("invalid credentials") ||
    msg.includes("authenticationfailed") ||
    msg.includes("login failed") ||
    msg.includes("invalid login") ||
    msg.includes("not accepted") ||
    msg.includes("username and password")
  ) {
    return "Login failed. Please confirm your email/username and password (or app password).";
  }
  if (msg.includes("enotfound") || msg.includes("getaddrinfo")) {
    return "Could not find that mail server. Please verify the IMAP/SMTP host names.";
  }
  if (msg.includes("certificate") || msg.includes("tls")) {
    return "Secure connection failed (TLS/certificate issue). Try the correct secure setting and ports.";
  }

  const detail = raw.replace(/\s+/g, " ").slice(0, 140);
  return detail ? `${fallback} (${detail})` : fallback;
}

function detectImapSettingsForEmail(email: string):
  | {
      provider: AccountConfig["provider"];
      imap: { host: string; port: number; secure: boolean };
      smtp: { host: string; port: number; secure: boolean };
    }
  | null {
  const normalized = String(email).trim().toLowerCase();
  const at = normalized.lastIndexOf("@");
  if (at <= 0 || at === normalized.length - 1) return null;
  const domain = normalized.slice(at + 1);
  if (!domain.includes(".")) return null;

  const known: Array<{
    domains: string[];
    provider: AccountConfig["provider"];
    imap: { host: string; port: number; secure: boolean };
    smtp: { host: string; port: number; secure: boolean };
  }> = [
    {
      domains: ["gmail.com", "googlemail.com"],
      provider: "gmail",
      imap: { host: "imap.gmail.com", port: 993, secure: true },
      smtp: { host: "smtp.gmail.com", port: 587, secure: false },
    },
    {
      domains: ["zoho.com", "zohomail.com", "zoho.eu", "zoho.in"],
      provider: "zoho",
      imap: { host: "imap.zoho.com", port: 993, secure: true },
      smtp: { host: "smtp.zoho.com", port: 587, secure: false },
    },
    {
      domains: ["outlook.com", "hotmail.com", "live.com", "msn.com"],
      provider: "imap",
      imap: { host: "outlook.office365.com", port: 993, secure: true },
      smtp: { host: "smtp-mail.outlook.com", port: 587, secure: false },
    },
    {
      domains: ["yahoo.com", "ymail.com", "rocketmail.com"],
      provider: "imap",
      imap: { host: "imap.mail.yahoo.com", port: 993, secure: true },
      smtp: { host: "smtp.mail.yahoo.com", port: 465, secure: true },
    },
    {
      domains: ["aol.com"],
      provider: "imap",
      imap: { host: "imap.aol.com", port: 993, secure: true },
      smtp: { host: "smtp.aol.com", port: 465, secure: true },
    },
  ];

  for (const row of known) {
    if (row.domains.includes(domain)) {
      return { provider: row.provider, imap: row.imap, smtp: row.smtp };
    }
  }

  return {
    provider: "imap",
    imap: { host: `imap.${domain}`, port: 993, secure: true },
    smtp: { host: `smtp.${domain}`, port: 587, secure: false },
  };
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case "\"":
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return ch;
    }
  });
}

function extractOutputText(data: any): string | undefined {
  // Best-effort: handle different response shapes.
  try {
    const out = data?.output;
    if (!Array.isArray(out)) return undefined;
    const parts: string[] = [];
    for (const item of out) {
      const content = item?.content;
      if (!Array.isArray(content)) continue;
      for (const c of content) {
        if (c?.type === "output_text" && typeof c?.text === "string") parts.push(c.text);
        if (c?.type === "text" && typeof c?.text === "string") parts.push(c.text);
      }
    }
    const t = parts.join("\n").trim();
    return t || undefined;
  } catch {
    return undefined;
  }
}
