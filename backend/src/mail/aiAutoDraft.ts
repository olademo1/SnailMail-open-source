import type { Db } from "../db";
import { readSettings } from "../settings";
import { classifyRecipientVisibility } from "./recipientTargeting";
import { isRoleMatchReliable, matchBestRoleTemplate, type RoleMatchResult, type RoleTemplate } from "./roleMatcher";
import { buildDirectRoleAnswerDraft } from "./roleFacts";
import { ensureRecruiterSignature } from "./draftSignature";
import { classifyAndPersistRecruitingLane, classifyAndPersistRecruitingLaneWithAi, effectiveLane } from "./recruitingLane";
import { runAiDraftV2Once } from "./aiDraftOrchestrator";

const AUTO_BACKFILL_META_KEY = "auto_ai_backfill_v1_done";
const RETRY_DELAYS_MS = [0, 5_000, 15_000];
const MAX_ATTEMPTS = 3;
const MIN_AI_CONFIDENCE = 0.65;
const AI_TIMEOUT_MS = 8_000;
const TOP_AI_MODEL = String(process.env.TOP_AI_MODEL ?? "gpt-5").trim() || "gpt-5";
const TOP_AI_FALLBACK_MODEL = String(process.env.TOP_AI_FALLBACK_MODEL ?? "gpt-4o-mini").trim() || "gpt-4o-mini";
const AI_DRAFT_MODEL = String(process.env.AUTO_DRAFT_AI_MODEL ?? TOP_AI_MODEL).trim() || TOP_AI_MODEL;
const AI_DRAFT_FALLBACK_MODEL =
  String(process.env.AUTO_DRAFT_AI_FALLBACK_MODEL ?? TOP_AI_FALLBACK_MODEL).trim() || TOP_AI_FALLBACK_MODEL;
const AI_DRAFT_CHECK_MODEL = String(process.env.AUTO_DRAFT_CHECK_MODEL ?? AI_DRAFT_MODEL).trim() || AI_DRAFT_MODEL;
const AI_DRAFT_CHECK_FALLBACK_MODEL =
  String(process.env.AUTO_DRAFT_CHECK_FALLBACK_MODEL ?? AI_DRAFT_FALLBACK_MODEL).trim() || AI_DRAFT_FALLBACK_MODEL;
const AI_DRAFT_POLISH_MODEL = String(process.env.AUTO_DRAFT_POLISH_MODEL ?? AI_DRAFT_MODEL).trim() || AI_DRAFT_MODEL;
const AI_DRAFT_POLISH_FALLBACK_MODEL =
  String(process.env.AUTO_DRAFT_POLISH_FALLBACK_MODEL ?? AI_DRAFT_FALLBACK_MODEL).trim() || AI_DRAFT_FALLBACK_MODEL;
const AI_DRAFT_CHECK_MIN_CONFIDENCE = Math.max(
  0.55,
  Math.min(0.99, Number(process.env.AUTO_DRAFT_CHECK_MIN_CONFIDENCE ?? 0.72) || 0.72),
);
const AI_DRAFT_POLISH_MIN_CONFIDENCE = Math.max(
  0.55,
  Math.min(0.99, Number(process.env.AUTO_DRAFT_POLISH_MIN_CONFIDENCE ?? 0.68) || 0.68),
);

class RetryableAiDraftError extends Error {}

type QueueRow = {
  id: number;
  message_id: number;
  account_id: string;
  status: string;
  attempts: number;
  updated_at: number;
};

type MessageRow = {
  id: number;
  account_id: string;
  account_email: string | null;
  subject: string | null;
  from_address: string | null;
  from_name: string | null;
  to_json: string | null;
  cc_json: string | null;
  headers_json: string | null;
  text_body: string | null;
  html_body: string | null;
  category: string;
  is_blocked: number;
  is_trashed: number;
  recruiting_label: string | null;
  recruiting_override: string | null;
  recruiting_updated_at: number | null;
};

type RecentSenderMessage = {
  subject: string | null;
  text_body: string | null;
  html_body: string | null;
  date_ms: number | null;
};

type RecentSentDraft = {
  subject: string | null;
  body_text: string | null;
  updated_at: number | null;
};

type DraftBuildResult = {
  body_text: string;
  ai_confidence: number | null;
  used_ai: boolean;
  low_confidence: boolean;
  role_match: RoleMatchResult | null;
  reason: string;
};

type DraftCheckResult = {
  ok: boolean;
  confidence: number;
  reason: string;
};

type DraftPolishResult = {
  body_text: string;
  confidence: number;
};

function getOpenAIKey() {
  const fromSettings = String(readSettings().openai_api_key ?? "").trim();
  if (fromSettings) return fromSettings;
  return String(process.env.OPENAI_API_KEY ?? "").trim();
}

function getGlobalCalendarLink() {
  const fromSettings = String(readSettings().global_calendar_link ?? "").trim();
  if (/^https?:\/\//i.test(fromSettings)) return fromSettings;
  return null;
}

function parseAddressJson(raw: string | null): Array<{ address?: string; name?: string }> {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((x) => ({
        address: typeof (x as any)?.address === "string" ? String((x as any).address) : undefined,
        name: typeof (x as any)?.name === "string" ? String((x as any).name) : undefined,
      }))
      .filter((x) => x.address);
  } catch {
    return [];
  }
}

function parseHeadersJson(raw: string | null): Record<string, string | string[]> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const key = String(k).toLowerCase();
      if (typeof v === "string") out[key] = v;
      else if (Array.isArray(v)) out[key] = v.map((x) => String(x));
      else out[key] = String(v);
    }
    return out;
  } catch {
    return {};
  }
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

function htmlToTextSnippet(html: string | null | undefined, maxChars = 3200): string {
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

function bestMessageText(textBody: string | null | undefined, htmlBody: string | null | undefined, maxChars = 3200): string {
  const text = String(textBody ?? "").trim();
  if (text) return text.slice(0, maxChars);
  return htmlToTextSnippet(htmlBody, maxChars);
}

function readMetaNumber(db: Db, key: string): number {
  const row = db.prepare(`SELECT value FROM meta WHERE key=?`).get(key) as { value: string } | undefined;
  const parsed = Number(row?.value ?? NaN);
  return Number.isFinite(parsed) ? parsed : 0;
}

function firstName(name: string | null | undefined): string {
  const raw = String(name ?? "").trim().replace(/\s+/g, " ");
  if (!raw) return "";
  const token = raw.split(" ")[0]?.replace(/[^a-zA-Z'-]/g, "") ?? "";
  if (token.length < 2) return "";
  return token.slice(0, 40);
}

function extractRoleHintFromSubject(subject: string | null | undefined): string | null {
  const raw = String(subject ?? "").replace(/\r?\n/g, " ").trim();
  if (!raw) return null;
  const cleaned = raw.replace(/^\s*(re|fwd?)\s*:\s*/i, "").trim();
  if (!cleaned) return null;
  // Ignore generic subjects where role inference would be noisy.
  if (/^(hello|hi|quick question|checking in|follow up)$/i.test(cleaned)) return null;
  return cleaned.slice(0, 120);
}

function buildReplySubject(subject: string | null): string {
  const trimmed = String(subject ?? "").trim();
  if (!trimmed) return "Re:";
  return /^re:/i.test(trimmed) ? trimmed : `Re: ${trimmed}`;
}

function stripLeadingEmailHeaders(text: string): string {
  const s = String(text ?? "").replace(/\r\n/g, "\n");
  const lines = s.split("\n");
  const headerRe = /^(subject|to|from|cc|bcc)\s*[:\-]\s*/i;

  let i = 0;
  while (i < lines.length && lines[i].trim() === "") i++;
  if (i >= lines.length) return "";
  if (!headerRe.test(lines[i].trim())) return s.trim();

  while (i < lines.length) {
    const t = lines[i].trim();
    if (t === "" || headerRe.test(t)) i++;
    else break;
  }
  return lines.slice(i).join("\n").trim();
}

function extractOutputText(data: any): string {
  if (typeof data?.output_text === "string" && data.output_text) return data.output_text;
  const out = data?.output;
  if (!Array.isArray(out)) return "";
  const parts: string[] = [];
  for (const item of out) {
    const content = item?.content;
    if (!Array.isArray(content)) continue;
    for (const c of content) {
      const txt = c?.text;
      if (typeof txt === "string" && txt) parts.push(txt);
    }
  }
  return parts.join("\n");
}

function parseAiJson(text: string): { body_text: string; confidence: number } | null {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  try {
    const obj = JSON.parse(raw.slice(start, end + 1)) as any;
    const body = stripLeadingEmailHeaders(String(obj?.body_text ?? "").trim());
    const conf = Number(obj?.confidence ?? NaN);
    const confidence = Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : 0;
    if (!body) return null;
    return { body_text: body, confidence };
  } catch {
    return null;
  }
}

function hasPlaceholderTokens(text: string): boolean {
  const t = String(text ?? "");
  return /\[\s*insert[^\]]*\]/i.test(t) || /\[\s*global[^\]]*calendar[^\]]*\]/i.test(t) || /\btodo\b/i.test(t);
}

function parseDraftCheckJson(text: string): DraftCheckResult | null {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  try {
    const obj = JSON.parse(raw.slice(start, end + 1)) as any;
    const ok = Boolean(obj?.ok);
    const confidenceRaw = Number(obj?.confidence ?? NaN);
    const confidence = Number.isFinite(confidenceRaw) ? Math.max(0, Math.min(1, confidenceRaw)) : 0;
    const reason = String(obj?.reason ?? "").trim().slice(0, 220) || "draft_check";
    return { ok, confidence, reason };
  } catch {
    return null;
  }
}

function parseDraftPolishJson(text: string): DraftPolishResult | null {
  const parsed = parseAiJson(text);
  if (!parsed || !parsed.body_text.trim()) return null;
  return { body_text: parsed.body_text, confidence: parsed.confidence };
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
  signal: AbortSignal;
}): Promise<{ ok: true; data: any; usedModel: string } | { ok: false; status: number; message: string; code: string }> {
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
        temperature: input.temperature,
        max_output_tokens: input.max_output_tokens,
        input: input.payloadInput,
      }),
      signal: input.signal,
    });

    const data = await r.json().catch(() => null);
    if (r.ok) return { ok: true, data, usedModel };

    const message = String(data?.error?.message ?? `openai_${r.status}`);
    const code = String(data?.error?.code ?? "");
    const canFallback = i === 0 && shouldRetryWithFallbackModel(r.status, message, code);
    if (!canFallback) return { ok: false, status: r.status, message, code };
  }

  return { ok: false, status: 500, message: "openai_fallback_exhausted", code: "fallback_exhausted" };
}

async function checkDraftQualityWithAi(input: {
  message: MessageRow;
  threadContext?: string;
  draftBody: string;
  roleName?: string | null;
  apiKey: string;
}): Promise<DraftCheckResult | null> {
  const sys = [
    "You verify whether a recruiter draft reply fits the candidate email.",
    "Mark ok=true only if the draft directly addresses the candidate message, stays relevant, and does not assume the wrong role.",
    "Mark ok=false if the draft ignores the candidate ask, asks unrelated questions, or references an incorrect role/context.",
    "Mark ok=false if the draft re-sends a calendar link even though thread context indicates time is already booked/scheduled.",
    "Return strict JSON only: {\"ok\":true|false,\"confidence\":0..1,\"reason\":\"short\"}.",
  ].join("\n");

  const user = [
    `Candidate from: ${input.message.from_name ?? ""} <${input.message.from_address ?? ""}>`,
    `Candidate subject: ${input.message.subject ?? ""}`,
    `Matched role (if any): ${input.roleName ?? "none"}`,
    "",
    "Candidate message:",
    bestMessageText(input.message.text_body, input.message.html_body, 2200),
    "",
    "Thread context:",
    String(input.threadContext ?? "").slice(0, 2600),
    "",
    "Draft reply to check:",
    String(input.draftBody ?? "").slice(0, 2200),
  ].join("\n");

  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), Math.min(7_000, AI_TIMEOUT_MS));
  try {
    const out = await postOpenAiResponsesWithFallback({
      apiKey: input.apiKey,
      model: AI_DRAFT_CHECK_MODEL,
      fallbackModel: AI_DRAFT_CHECK_FALLBACK_MODEL,
      temperature: 0,
      max_output_tokens: 120,
      payloadInput: [
        { role: "system", content: [{ type: "input_text", text: sys }] },
        { role: "user", content: [{ type: "input_text", text: user }] },
      ],
      signal: ctrl.signal,
    });
    if (!out.ok) return null;
    return parseDraftCheckJson(extractOutputText(out.data));
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function polishDraftForRecruiterVoiceWithAi(input: {
  message: MessageRow;
  threadContext?: string;
  draftBody: string;
  roleName?: string | null;
  calendarLink?: string | null;
  apiKey: string;
}): Promise<DraftPolishResult | null> {
  const sys = [
    "You rewrite recruiter draft emails to sound natural and human.",
    "Keep all factual content and links intact. Do not invent details.",
    "Use a concise, friendly recruiter tone.",
    "Use first name only in greeting when available; avoid full legal names.",
    "Only answer what the candidate asked in their latest message.",
    "Do not volunteer unrelated role/company details unless explicitly requested.",
    "If thread context already confirms a booked/scheduled chat, do not include the calendar link again.",
    "Do not include subject lines or email headers.",
    "Return strict JSON only: {\"body_text\":\"...\",\"confidence\":0..1}.",
  ].join("\n");

  const user = [
    `Candidate name: ${input.message.from_name ?? ""}`,
    `Candidate subject: ${input.message.subject ?? ""}`,
    `Latest candidate message: ${bestMessageText(input.message.text_body, input.message.html_body, 1400)}`,
    `Thread context: ${String(input.threadContext ?? "").slice(0, 2000)}`,
    `Matched role (if any): ${input.roleName ?? "none"}`,
    `Global calendar link (if any): ${input.calendarLink ?? ""}`,
    "",
    "Original draft:",
    String(input.draftBody ?? "").slice(0, 2600),
  ].join("\n");

  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), Math.min(7_000, AI_TIMEOUT_MS));
  try {
    const out = await postOpenAiResponsesWithFallback({
      apiKey: input.apiKey,
      model: AI_DRAFT_POLISH_MODEL,
      fallbackModel: AI_DRAFT_POLISH_FALLBACK_MODEL,
      temperature: 0.1,
      max_output_tokens: 360,
      payloadInput: [
        { role: "system", content: [{ type: "input_text", text: sys }] },
        { role: "user", content: [{ type: "input_text", text: user }] },
      ],
      signal: ctrl.signal,
    });
    if (!out.ok) return null;
    return parseDraftPolishJson(extractOutputText(out.data));
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function buildGenericRecruiterDraft(input: {
  candidateName?: string | null;
  subject?: string | null;
  candidateText?: string | null;
  globalCalendarLink?: string | null;
}) {
  const name = firstName(input.candidateName);
  const candidateText = String(input.candidateText ?? "");
  const asksSchedule = /\bschedul(e|ing)\b|\bcalendar\b|\bshare .*link\b|\bavailability\b/i.test(candidateText);
  const alreadyScheduled =
    /\b(booked|scheduled|confirmed)\b.{0,40}\b(call|chat|meeting|screen|interview|time)\b/i.test(candidateText) ||
    /\b(looking forward|excited)\b.{0,40}\b(chat|talk|speaking|call|meeting)\b.{0,25}\b(tomorrow|soon)\b/i.test(candidateText);
  if (alreadyScheduled) {
    return [
      `Hi${name ? ` ${name}` : ""},`,
      "",
      "Great, we are all set. Looking forward to our chat.",
      "",
      "Best,",
    ].join("\n");
  }
  if (asksSchedule && input.globalCalendarLink) {
    return [
      `Hi${name ? ` ${name}` : ""},`,
      "",
      "Good to hear from you. Glad this feels aligned.",
      "",
      `Here’s my calendar link: ${input.globalCalendarLink}`,
      "",
      "Looking forward to connecting soon.",
      "",
      "Best,",
    ].join("\n");
  }
  const roleHint = extractRoleHintFromSubject(input.subject);
  const followUp = roleHint
    ? "If you share your specific question, I’ll respond directly with the details."
    : "Please share the role title or specific question, and I’ll send the details right away.";
  return [
    `Hi${name ? ` ${name}` : ""},`,
    "",
    "Thanks for your note. Happy to share details quickly.",
    "",
    followUp,
    "",
    "Best,",
  ].join("\n");
}

function buildLowConfidenceRoleDraft(input: { candidateName?: string | null; roleName: string }) {
  const name = firstName(input.candidateName);
  return [
    `Hi${name ? ` ${name}` : ""},`,
    "",
    `Thanks for reaching out about the ${input.roleName} role.`,
    "",
    "I want to make sure I give you the exact details for your question. I’ll send a precise update shortly.",
    "",
    "Best,",
  ].join("\n");
}

async function callOpenAiForDraft(input: {
  message: MessageRow;
  roleMatch: RoleMatchResult;
  recentSameSender: RecentSenderMessage[];
  threadContext?: string;
  globalCalendarLink?: string | null;
  apiKey: string;
}): Promise<{ body_text: string; confidence: number } | null> {
  const role = input.roleMatch.template;
  const recentContext = input.recentSameSender
    .map((m, idx) => {
      const subj = String(m.subject ?? "(no subject)");
      const body = bestMessageText(m.text_body, m.html_body, 260).replace(/\s+/g, " ").trim();
      return `${idx + 1}. Subject: ${subj}\n   Excerpt: ${body}`;
    })
    .join("\n");

  const sys = [
    "You write recruiter email replies.",
    "Be concise, friendly, natural, and accurate.",
    "Never invent role details.",
    "Never use placeholders such as [Insert Link] or TODO text.",
    "Default to direct answers using the provided role facts.",
    "Use first name only when greeting the candidate.",
    "Only ask a clarifying question if an answer cannot be provided from the given facts.",
    "If candidate asks to schedule and a calendar link is provided, include it directly.",
    "If the latest message or recent context already confirms a booked/scheduled chat, do not include the calendar link again.",
    "Only answer what the candidate asked in the latest message.",
    "Do not volunteer unrelated role/company details unless explicitly asked.",
    "Return strict JSON only: {\"body_text\":\"...\",\"confidence\":0..1}.",
    "Output email body text only inside body_text (no subject line, no headers).",
  ].join("\n");

  const user = [
    `Candidate from: ${input.message.from_name ?? ""} <${input.message.from_address ?? ""}>`,
    `Candidate subject: ${input.message.subject ?? ""}`,
    `Global calendar link: ${input.globalCalendarLink ?? ""}`,
    "",
    "Matched role context:",
    `- Role name: ${role.name}`,
    `- Subject matcher: ${role.subject_contains}`,
    `- Outgoing subject hint: ${role.outgoing_subject}`,
    `- Source URL: ${role.role_source_url ?? ""}`,
    `- Job description: ${role.job_description}`,
    `- Role keywords: ${role.role_keywords ?? ""}`,
    `- Location: ${role.role_location ?? ""}`,
    `- Salary range: ${role.role_salary_range ?? ""}`,
    `- Work policy: ${role.role_work_policy ?? ""}`,
    `- Job link: ${role.role_job_link ?? ""}`,
    `- Job PDF link: ${role.role_job_pdf_link ?? ""}`,
    `- Has uploaded PDF: ${role.role_job_pdf_path ? "yes" : "no"}`,
    `- Interview process: ${role.role_interview_process ?? ""}`,
    `- Experience: ${role.role_experience ?? ""}`,
    `- Equity: ${role.role_equity ?? ""}`,
    `- Visa policy: ${role.role_visa_policy ?? ""}`,
    `- Employment type: ${role.role_employment_type ?? ""}`,
    `- Hiring manager: ${role.role_hiring_manager ?? ""}`,
    `- Report to: ${role.role_report_to ?? ""}`,
    `- Company name: ${role.role_company_name ?? ""}`,
    `- Company about: ${role.role_company_about ?? ""}`,
    `- Team size: ${role.role_team_size ?? ""}`,
    `- Founded year: ${role.role_founded_year ?? ""}`,
    `- Company website: ${role.role_company_website ?? ""}`,
    `- Company LinkedIn: ${role.role_company_linkedin ?? ""}`,
    `- Total funding: ${role.role_total_funding ?? ""}`,
    `- Company locations: ${role.role_company_locations ?? ""}`,
    `- About team: ${role.role_about_team ?? ""}`,
    `- Responsibilities: ${role.role_responsibilities ?? ""}`,
    `- Qualifications: ${role.role_qualifications ?? ""}`,
    `- Tech stack: ${role.role_tech_stack ?? ""}`,
    `- Product: ${role.role_product ?? ""}`,
    `- Benefits: ${role.role_benefits ?? ""}`,
    `- Extra context: ${role.extra_context ?? ""}`,
    `- Match reasons: ${input.roleMatch.reasons.join(", ")}`,
    "",
    "Candidate latest message:",
    bestMessageText(input.message.text_body, input.message.html_body, 2800),
    "",
    recentContext ? `Recent same-sender context:\n${recentContext}` : "Recent same-sender context: none",
    "",
    `Thread context:\n${String(input.threadContext ?? "").slice(0, 5000)}`,
  ].join("\n");

  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), AI_TIMEOUT_MS);
  try {
    const out = await postOpenAiResponsesWithFallback({
      apiKey: input.apiKey,
      model: AI_DRAFT_MODEL,
      fallbackModel: AI_DRAFT_FALLBACK_MODEL,
      temperature: 0.2,
      max_output_tokens: 500,
      payloadInput: [
        { role: "system", content: [{ type: "input_text", text: sys }] },
        { role: "user", content: [{ type: "input_text", text: user }] },
      ],
      signal: ctrl.signal,
    });
    if (!out.ok) {
      const msg = out.message;
      if (out.status >= 500 || out.status === 429 || msg.toLowerCase().includes("timeout")) {
        throw new RetryableAiDraftError(msg);
      }
      throw new Error(msg);
    }
    return parseAiJson(extractOutputText(out.data));
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    const lower = msg.toLowerCase();
    if (
      lower.includes("abort") ||
      lower.includes("timeout") ||
      lower.includes("fetch failed") ||
      lower.includes("network") ||
      lower.includes("econn")
    ) {
      throw new RetryableAiDraftError(msg);
    }
    throw e;
  } finally {
    clearTimeout(timeout);
  }
}

async function callOpenAiForGenericDraft(input: {
  message: MessageRow;
  recentSameSender: RecentSenderMessage[];
  threadContext?: string;
  globalCalendarLink?: string | null;
  apiKey: string;
}): Promise<{ body_text: string; confidence: number } | null> {
  const recentContext = input.recentSameSender
    .map((m, idx) => {
      const subj = String(m.subject ?? "(no subject)");
      const body = bestMessageText(m.text_body, m.html_body, 260).replace(/\s+/g, " ").trim();
      return `${idx + 1}. Subject: ${subj}\n   Excerpt: ${body}`;
    })
    .join("\n");

  const sys = [
    "You write recruiter email replies.",
    "Be concise, direct, natural, and helpful.",
    "Answer the candidate's question from the message context when possible.",
    "If role details are missing, do not invent facts; ask at most one short clarification.",
    "Use first name only when greeting the candidate.",
    "If candidate asks to schedule and a calendar link is provided, include it directly.",
    "If the latest message or recent context already confirms a booked/scheduled chat, do not include the calendar link again.",
    "Only answer what the candidate asked in the latest message.",
    "Do not volunteer unrelated role/company details unless explicitly asked.",
    "Never use placeholders such as [Insert Link] or TODO text.",
    "Avoid asking multiple questions by default.",
    "Return strict JSON only: {\"body_text\":\"...\",\"confidence\":0..1}.",
    "Output email body text only inside body_text (no subject line, no headers).",
  ].join("\n");

  const user = [
    `Candidate from: ${input.message.from_name ?? ""} <${input.message.from_address ?? ""}>`,
    `Candidate subject: ${input.message.subject ?? ""}`,
    `Global calendar link: ${input.globalCalendarLink ?? ""}`,
    "",
    "Candidate latest message:",
    bestMessageText(input.message.text_body, input.message.html_body, 2800),
    "",
    recentContext ? `Recent same-sender context:\n${recentContext}` : "Recent same-sender context: none",
    "",
    `Thread context:\n${String(input.threadContext ?? "").slice(0, 5000)}`,
  ].join("\n");

  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), AI_TIMEOUT_MS);
  try {
    const out = await postOpenAiResponsesWithFallback({
      apiKey: input.apiKey,
      model: AI_DRAFT_MODEL,
      fallbackModel: AI_DRAFT_FALLBACK_MODEL,
      temperature: 0.2,
      max_output_tokens: 420,
      payloadInput: [
        { role: "system", content: [{ type: "input_text", text: sys }] },
        { role: "user", content: [{ type: "input_text", text: user }] },
      ],
      signal: ctrl.signal,
    });
    if (!out.ok) {
      const msg = out.message;
      if (out.status >= 500 || out.status === 429 || msg.toLowerCase().includes("timeout")) {
        throw new RetryableAiDraftError(msg);
      }
      throw new Error(msg);
    }
    return parseAiJson(extractOutputText(out.data));
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    const lower = msg.toLowerCase();
    if (
      lower.includes("abort") ||
      lower.includes("timeout") ||
      lower.includes("fetch failed") ||
      lower.includes("network") ||
      lower.includes("econn")
    ) {
      throw new RetryableAiDraftError(msg);
    }
    throw e;
  } finally {
    clearTimeout(timeout);
  }
}

function getRoleTemplates(db: Db): RoleTemplate[] {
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

function getRecentSameSenderMessages(db: Db, message: MessageRow): RecentSenderMessage[] {
  if (!message.from_address) return [];
  return db
    .prepare(
      `SELECT subject, text_body, html_body, date_ms
       FROM messages
       WHERE id <> ? AND account_id=? AND lower(coalesce(from_address, ''))=lower(?) AND category='mail'
       ORDER BY date_ms DESC
       LIMIT 5`,
    )
    .all(message.id, message.account_id, message.from_address) as RecentSenderMessage[];
}

function getRecentSentDraftsToSender(db: Db, message: MessageRow): RecentSentDraft[] {
  if (!message.from_address) return [];
  return db
    .prepare(
      `SELECT subject, body_text, updated_at
       FROM drafts
       WHERE account_id=? AND status='sent' AND instr(lower(coalesce(to_json,'')), lower(?)) > 0
       ORDER BY updated_at DESC
       LIMIT 5`,
    )
    .all(message.account_id, message.from_address) as RecentSentDraft[];
}

function buildRetryExhaustedFallback(message: MessageRow): DraftBuildResult {
  const globalCalendarLink = getGlobalCalendarLink();
  const latestMessageText = bestMessageText(message.text_body, message.html_body, 3200);
  return {
    body_text: buildGenericRecruiterDraft({
      candidateName: message.from_name,
      subject: message.subject,
      candidateText: latestMessageText,
      globalCalendarLink,
    }),
    ai_confidence: null,
    used_ai: false,
    low_confidence: true,
    role_match: null,
    reason: "ai_retry_exhausted_generic",
  };
}

function isRetryableAiError(err: unknown): boolean {
  return err instanceof RetryableAiDraftError;
}

export async function buildAutoDraft(input: {
  message: MessageRow;
  roleTemplates: RoleTemplate[];
  recentSameSender: RecentSenderMessage[];
  recentSentToSender: RecentSentDraft[];
}): Promise<DraftBuildResult> {
  const apiKey = getOpenAIKey();
  const globalCalendarLink = getGlobalCalendarLink();
  const latestMessageText = bestMessageText(input.message.text_body, input.message.html_body, 3200);
  const threadContext = [
    `Latest candidate message\nSubject: ${String(input.message.subject ?? "")}\nBody: ${latestMessageText}`,
    ...input.recentSameSender.map(
      (m, i) =>
        `Prior candidate message ${i + 1}\nSubject: ${String(m.subject ?? "")}\nBody: ${bestMessageText(
          m.text_body,
          m.html_body,
          1300,
        )}`,
    ),
    ...input.recentSentToSender.map((d, i) => {
      const sentBody = String(d.body_text ?? "").replace(/\r\n/g, "\n").trim().slice(0, 1300);
      return `Prior recruiter sent message ${i + 1}\nSubject: ${String(d.subject ?? "")}\nBody: ${sentBody}`;
    }),
  ]
    .join("\n\n")
    .slice(0, 10000);
  const rawRoleMatch = matchBestRoleTemplate(
    input.roleTemplates,
    {
      subject: input.message.subject,
      textBody: threadContext,
      fromAddress: input.message.from_address,
    },
    5,
  );
  const roleMatch = isRoleMatchReliable(rawRoleMatch) ? rawRoleMatch : null;
  const roleLabel = roleMatch ? roleMatch.template.role_title || roleMatch.template.name : "";

  if (!roleMatch) {
    const directGenericReply = buildDirectRoleAnswerDraft({
      candidateName: input.message.from_name,
      roleName: null,
      candidateText: latestMessageText,
      threadText: threadContext,
      facts: {
        global_calendar_link: globalCalendarLink,
      },
    });
    if (directGenericReply) {
      return {
        body_text: directGenericReply.body_text,
        ai_confidence: null,
        used_ai: false,
        low_confidence: false,
        role_match: null,
        reason: "faq_direct_answer_generic",
      };
    }
    if (apiKey) {
      try {
        const genericAi = await callOpenAiForGenericDraft({
          message: input.message,
          recentSameSender: input.recentSameSender,
          threadContext,
          globalCalendarLink,
          apiKey,
        });
        if (
          genericAi &&
          genericAi.body_text.trim() &&
          genericAi.confidence >= MIN_AI_CONFIDENCE &&
          !hasPlaceholderTokens(genericAi.body_text)
        ) {
          const checked = await checkDraftQualityWithAi({
            message: input.message,
            threadContext,
            draftBody: genericAi.body_text,
            roleName: null,
            apiKey,
          });
          if (checked && !checked.ok && checked.confidence >= AI_DRAFT_CHECK_MIN_CONFIDENCE) {
            // Fall through to deterministic generic fallback if checker rejects the draft.
          } else {
            const polished = await polishDraftForRecruiterVoiceWithAi({
              message: input.message,
              threadContext,
              draftBody: genericAi.body_text,
              roleName: null,
              calendarLink: globalCalendarLink,
              apiKey,
            });
            const bodyText =
              polished && polished.confidence >= AI_DRAFT_POLISH_MIN_CONFIDENCE && polished.body_text.trim()
                ? polished.body_text
                : genericAi.body_text;
            return {
              body_text: bodyText,
              ai_confidence: genericAi.confidence,
              used_ai: true,
              low_confidence: false,
              role_match: null,
              reason: "ai_generic_no_role_match",
            };
          }
        }
      } catch (e) {
        if (isRetryableAiError(e)) throw e;
      }
    }
    return {
      body_text: buildGenericRecruiterDraft({
        candidateName: input.message.from_name,
        subject: input.message.subject,
        candidateText: latestMessageText,
        globalCalendarLink,
      }),
      ai_confidence: null,
      used_ai: false,
      low_confidence: true,
      role_match: null,
      reason: "no_role_match_generic",
    };
  }

  const directFactsReply = buildDirectRoleAnswerDraft({
    candidateName: input.message.from_name,
    roleName: roleLabel,
    candidateText: latestMessageText,
    threadText: threadContext,
    facts: {
      role_location: roleMatch.template.role_location,
      role_salary_range: roleMatch.template.role_salary_range,
      role_work_policy: roleMatch.template.role_work_policy,
      role_job_link: roleMatch.template.role_job_link,
      role_job_pdf_link: roleMatch.template.role_job_pdf_link,
      role_job_pdf_name: roleMatch.template.role_job_pdf_name,
      role_has_pdf_attachment: Boolean(roleMatch.template.role_job_pdf_path),
      role_interview_process: roleMatch.template.role_interview_process,
      role_experience: roleMatch.template.role_experience,
      role_equity: roleMatch.template.role_equity,
      role_visa_policy: roleMatch.template.role_visa_policy,
      role_employment_type: roleMatch.template.role_employment_type,
      role_hiring_manager: roleMatch.template.role_hiring_manager,
      role_team_size: roleMatch.template.role_team_size,
      role_company_locations: roleMatch.template.role_company_locations,
      role_benefits: roleMatch.template.role_benefits,
      global_calendar_link: globalCalendarLink,
      job_description: roleMatch.template.job_description,
    },
  });
  if (directFactsReply) {
    return {
      body_text: directFactsReply.body_text,
      ai_confidence: null,
      used_ai: false,
      low_confidence: false,
      role_match: roleMatch,
      reason: "faq_direct_answer",
    };
  }

  if (!apiKey) {
    return {
      body_text: buildLowConfidenceRoleDraft({
        candidateName: input.message.from_name,
        roleName: roleLabel,
      }),
      ai_confidence: null,
      used_ai: false,
      low_confidence: true,
      role_match: roleMatch,
      reason: "missing_openai_key",
    };
  }

  try {
    const ai = await callOpenAiForDraft({
      message: input.message,
      roleMatch,
      recentSameSender: input.recentSameSender,
      threadContext,
      globalCalendarLink,
      apiKey,
    });
    if (!ai || !ai.body_text.trim() || hasPlaceholderTokens(ai.body_text)) {
      return {
        body_text: buildLowConfidenceRoleDraft({
          candidateName: input.message.from_name,
          roleName: roleLabel,
        }),
        ai_confidence: null,
        used_ai: false,
        low_confidence: true,
        role_match: roleMatch,
        reason: "ai_output_invalid",
      };
    }
    if (ai.confidence < MIN_AI_CONFIDENCE) {
      return {
        body_text: buildLowConfidenceRoleDraft({
          candidateName: input.message.from_name,
          roleName: roleLabel,
        }),
        ai_confidence: ai.confidence,
        used_ai: true,
        low_confidence: true,
        role_match: roleMatch,
        reason: "ai_low_confidence",
      };
    }
    const checked = await checkDraftQualityWithAi({
      message: input.message,
      threadContext,
      draftBody: ai.body_text,
      roleName: roleLabel,
      apiKey,
    });
    if (checked && !checked.ok && checked.confidence >= AI_DRAFT_CHECK_MIN_CONFIDENCE) {
      const repaired = await callOpenAiForGenericDraft({
        message: input.message,
        recentSameSender: input.recentSameSender,
        threadContext,
        globalCalendarLink,
        apiKey,
      });
      if (repaired && repaired.body_text.trim()) {
        const polishedRepaired = await polishDraftForRecruiterVoiceWithAi({
          message: input.message,
          threadContext,
          draftBody: repaired.body_text,
          roleName: null,
          calendarLink: globalCalendarLink,
          apiKey,
        });
        return {
          body_text:
            polishedRepaired &&
            polishedRepaired.confidence >= AI_DRAFT_POLISH_MIN_CONFIDENCE &&
            polishedRepaired.body_text.trim()
              ? polishedRepaired.body_text
              : repaired.body_text,
          ai_confidence: repaired.confidence,
          used_ai: true,
          low_confidence: repaired.confidence < MIN_AI_CONFIDENCE,
          role_match: null,
          reason: "draft_checker_repaired_generic",
        };
      }
      return {
        body_text: buildGenericRecruiterDraft({
          candidateName: input.message.from_name,
          subject: input.message.subject,
          candidateText: latestMessageText,
          globalCalendarLink,
        }),
        ai_confidence: checked.confidence,
        used_ai: true,
        low_confidence: true,
        role_match: null,
        reason: "draft_checker_rejected_role_draft",
      };
    }
    const polished = await polishDraftForRecruiterVoiceWithAi({
      message: input.message,
      threadContext,
      draftBody: ai.body_text,
      roleName: roleLabel,
      calendarLink: globalCalendarLink,
      apiKey,
    });
    return {
      body_text:
        polished && polished.confidence >= AI_DRAFT_POLISH_MIN_CONFIDENCE && polished.body_text.trim()
          ? polished.body_text
          : ai.body_text,
      ai_confidence: ai.confidence,
      used_ai: true,
      low_confidence: false,
      role_match: roleMatch,
      reason: "ai_ok",
    };
  } catch (e) {
    if (isRetryableAiError(e)) throw e;
    return {
      body_text: buildLowConfidenceRoleDraft({
        candidateName: input.message.from_name,
        roleName: roleLabel,
      }),
      ai_confidence: null,
      used_ai: false,
      low_confidence: true,
      role_match: roleMatch,
      reason: "ai_non_retryable_fallback",
    };
  }
}

function nextRetryDelayMs(attempts: number): number {
  if (attempts <= 0) return RETRY_DELAYS_MS[0];
  if (attempts >= RETRY_DELAYS_MS.length) return RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1];
  return RETRY_DELAYS_MS[attempts];
}

function selectQueueCandidate(db: Db, now: number): QueueRow | null {
  const pending = db
    .prepare(
      `SELECT id, message_id, account_id, status, attempts, updated_at
       FROM auto_draft_queue
       WHERE status='pending'
       ORDER BY created_at ASC
       LIMIT 1`,
    )
    .get() as QueueRow | undefined;
  if (pending) return pending;

  const failed = db
    .prepare(
      `SELECT id, message_id, account_id, status, attempts, updated_at
       FROM auto_draft_queue
       WHERE status='failed' AND attempts < ?
       ORDER BY updated_at ASC
       LIMIT 1`,
    )
    .get(MAX_ATTEMPTS) as QueueRow | undefined;
  if (!failed) return null;

  const elapsed = Math.max(0, now - Number(failed.updated_at || 0));
  const delay = nextRetryDelayMs(failed.attempts);
  return elapsed >= delay ? failed : null;
}

function loadMessageForQueue(db: Db, messageId: number): MessageRow | null {
  const row = db
    .prepare(
      `SELECT
         m.id, m.account_id, a.email AS account_email, m.subject, m.from_address, m.from_name,
         m.to_json, m.cc_json, m.headers_json, m.text_body, m.html_body, m.category, m.is_blocked, coalesce(m.is_trashed,0) AS is_trashed,
         m.recruiting_label, m.recruiting_override, m.recruiting_updated_at
       FROM messages m
       LEFT JOIN accounts a ON a.id = m.account_id
       WHERE m.id=?`,
    )
    .get(messageId) as MessageRow | undefined;
  return row ?? null;
}

function hasBlockingDraft(db: Db, messageId: number): boolean {
  const row = db
    .prepare(
      `SELECT id, status, origin, body_text
       FROM drafts
       WHERE source_message_rowid=?
       ORDER BY updated_at DESC
       LIMIT 1`,
    )
    .get(messageId) as { id: number; status: string; origin: string | null; body_text: string | null } | undefined;
  if (!row) return false;
  if (String(row.status ?? "").toLowerCase() !== "draft") return true;
  const body = String(row.body_text ?? "").trim();
  if (body) return true;
  const origin = String(row.origin ?? "").toLowerCase();
  // Empty manual placeholder drafts should not block AI auto-drafts.
  if (origin === "manual") return false;
  return true;
}

function createAutoDraft(db: Db, message: MessageRow, built: DraftBuildResult) {
  const to = [{ address: message.from_address, name: message.from_name ?? undefined }];
  const now = Date.now();
  const signedBodyText = ensureRecruiterSignature(built.body_text);
  const context = {
    reason: built.reason,
    used_ai: built.used_ai,
    low_confidence: built.low_confidence,
        role_match: built.role_match
          ? {
              id: built.role_match.template.id,
              name: built.role_match.template.role_title || built.role_match.template.name,
              score: built.role_match.score,
          reasons: built.role_match.reasons,
          keyword_hits: built.role_match.keyword_hits,
        }
      : null,
  };

  const placeholder = db
    .prepare(
      `SELECT id, status, origin, body_text
       FROM drafts
       WHERE source_message_rowid=?
       ORDER BY updated_at DESC
       LIMIT 1`,
    )
    .get(message.id) as { id: number; status: string; origin: string | null; body_text: string | null } | undefined;

  const canReusePlaceholder =
    placeholder &&
    String(placeholder.status ?? "").toLowerCase() === "draft" &&
    String(placeholder.origin ?? "").toLowerCase() === "manual" &&
    !String(placeholder.body_text ?? "").trim();

  if (canReusePlaceholder) {
    db.prepare(
      `UPDATE drafts
       SET to_json=?, subject=?, body_text=?, updated_at=?, job_template_id=?, origin='auto_ai', ai_confidence=?, ai_context_json=?
       WHERE id=?`,
    ).run(
      JSON.stringify(to),
      buildReplySubject(message.subject),
      signedBodyText,
      now,
      built.role_match?.template.id ?? null,
      built.ai_confidence,
      JSON.stringify(context),
      placeholder.id,
    );
    return;
  }

  db.prepare(
    `INSERT INTO drafts (
       account_id, to_json, subject, body_text, created_at, updated_at, source_message_rowid,
       job_template_id, status, origin, ai_confidence, ai_context_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft', 'auto_ai', ?, ?)`,
  ).run(
    message.account_id,
    JSON.stringify(to),
    buildReplySubject(message.subject),
    signedBodyText,
    now,
    now,
    message.id,
    built.role_match?.template.id ?? null,
    built.ai_confidence,
    JSON.stringify(context),
  );
}

function markQueueDone(db: Db, queueId: number) {
  db.prepare(`UPDATE auto_draft_queue SET status='done', updated_at=?, last_error=NULL WHERE id=?`).run(Date.now(), queueId);
}

function markQueueFailure(db: Db, queue: QueueRow, error: string) {
  const nextAttempts = Number(queue.attempts ?? 0) + 1;
  db.prepare(
    `UPDATE auto_draft_queue
     SET status='failed', attempts=?, last_error=?, updated_at=?
     WHERE id=?`,
  ).run(nextAttempts, String(error).slice(0, 900), Date.now(), queue.id);
}

export function enqueueAutoDraftForMessage(db: Db, messageId: number, accountId: string): boolean {
  if (!Number.isFinite(messageId) || messageId <= 0) return false;
  const now = Date.now();
  const info = db
    .prepare(
      `INSERT OR IGNORE INTO auto_draft_queue (message_id, account_id, status, attempts, created_at, updated_at)
       VALUES (?, ?, 'pending', 0, ?, ?)`,
    )
    .run(messageId, accountId, now, now);
  return Number(info.changes ?? 0) > 0;
}

export async function processAutoDraftQueue(db: Db): Promise<boolean> {
  const now = Date.now();
  const candidate = selectQueueCandidate(db, now);
  if (!candidate) return false;

  const claim = db
    .prepare(`UPDATE auto_draft_queue SET status='running', updated_at=? WHERE id=? AND status IN ('pending', 'failed')`)
    .run(now, candidate.id);
  if (Number(claim.changes ?? 0) === 0) return false;

  let message: MessageRow | null = null;
  try {
    message = loadMessageForQueue(db, candidate.message_id);
    if (!message) {
      markQueueDone(db, candidate.id);
      return true;
    }
    if (
      message.category !== "mail" ||
      Number(message.is_blocked) === 1 ||
      Number(message.is_trashed) === 1 ||
      !message.from_address ||
      !message.account_email
    ) {
      markQueueDone(db, candidate.id);
      return true;
    }
    if (hasBlockingDraft(db, message.id)) {
      markQueueDone(db, candidate.id);
      return true;
    }
    const jobsClassifierVersion = readMetaNumber(db, "jobs_classifier_version");
    const needsRecruitingRefresh =
      !message.recruiting_updated_at ||
      (jobsClassifierVersion > 0 && Number(message.recruiting_updated_at) < jobsClassifierVersion);
    if (needsRecruitingRefresh) {
      await classifyAndPersistRecruitingLaneWithAi(db, message.id, { accountEmail: message.account_email });
      message = loadMessageForQueue(db, candidate.message_id);
      if (!message) {
        markQueueDone(db, candidate.id);
        return true;
      }
    }
    if (effectiveLane(message) !== "recruiting") {
      markQueueDone(db, candidate.id);
      return true;
    }
    const accountEmail = String(message.account_email ?? "").trim();
    if (!accountEmail) {
      markQueueDone(db, candidate.id);
      return true;
    }

    const recipientVisibility = classifyRecipientVisibility({
      accountEmail,
      to: parseAddressJson(message.to_json),
      cc: parseAddressJson(message.cc_json),
      headers: parseHeadersJson(message.headers_json),
    });
    if (recipientVisibility !== "direct") {
      markQueueDone(db, candidate.id);
      return true;
    }

    await runAiDraftV2Once(db, { message_id: message.id });
    markQueueDone(db, candidate.id);
    return true;
  } catch (e) {
    const errorText = String((e as Error)?.message ?? e);
    const nextAttempts = Number(candidate.attempts ?? 0) + 1;
    if (isRetryableAiError(e) && nextAttempts < MAX_ATTEMPTS) {
      markQueueFailure(db, candidate, errorText);
      return true;
    }
    markQueueFailure(db, candidate, errorText);
    return true;
  }
}

export function enqueueAutoDraftBackfillOnce(db: Db, limit = 50): number {
  const existing = db.prepare(`SELECT value FROM meta WHERE key=?`).get(AUTO_BACKFILL_META_KEY) as { value: string } | undefined;
  if (existing) return 0;

  const rows = db
    .prepare(
      `SELECT
         m.id, m.account_id, m.to_json, m.cc_json, m.headers_json, a.email AS account_email,
         m.recruiting_label, m.recruiting_override, m.recruiting_updated_at
       FROM messages m
       LEFT JOIN accounts a ON a.id = m.account_id
       LEFT JOIN drafts d ON d.source_message_rowid = m.id
       WHERE m.category='mail'
         AND m.is_blocked=0
         AND coalesce(m.is_trashed,0)=0
         AND d.id IS NULL
       ORDER BY m.date_ms DESC
       LIMIT 500`,
    )
    .all() as Array<{
    id: number;
    account_id: string;
    to_json: string | null;
    cc_json: string | null;
    headers_json: string | null;
    account_email: string | null;
    recruiting_label: string | null;
    recruiting_override: string | null;
    recruiting_updated_at: number | null;
  }>;

  let enqueued = 0;
  const jobsClassifierVersion = readMetaNumber(db, "jobs_classifier_version");
  for (const row of rows) {
    if (enqueued >= limit) break;
    if (!row.account_email) continue;
    const visibility = classifyRecipientVisibility({
      accountEmail: row.account_email,
      to: parseAddressJson(row.to_json),
      cc: parseAddressJson(row.cc_json),
      headers: parseHeadersJson(row.headers_json),
    });
    if (visibility !== "direct") continue;
    const needsRecruitingRefresh =
      !row.recruiting_updated_at ||
      (jobsClassifierVersion > 0 && Number(row.recruiting_updated_at) < jobsClassifierVersion);
    if (needsRecruitingRefresh) {
      classifyAndPersistRecruitingLane(db, row.id, { accountEmail: row.account_email });
    }
    const laneRow = db
      .prepare(`SELECT recruiting_label, recruiting_override FROM messages WHERE id=?`)
      .get(row.id) as { recruiting_label: string | null; recruiting_override: string | null } | undefined;
    if (!laneRow || effectiveLane(laneRow) !== "recruiting") continue;
    if (enqueueAutoDraftForMessage(db, row.id, row.account_id)) {
      enqueued += 1;
    }
  }

  db.prepare(
    `INSERT INTO meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
  ).run(AUTO_BACKFILL_META_KEY, JSON.stringify({ created_at: Date.now(), enqueued }));

  return enqueued;
}
