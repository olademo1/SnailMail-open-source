import type { Db } from "../db";
import { readSettings, type Settings } from "../settings";
import { ensureRecruiterSignature } from "./draftSignature";
import { isRoleMatchReliable, matchBestRoleTemplate, type RoleTemplate } from "./roleMatcher";
import { getAdaptiveStylePolicy, scoreDraftStyleFit } from "./styleLearning";

type Surface = "inline" | "popup";
type JobStatus = "pending" | "running" | "completed" | "failed" | "cancelled";
export type AiDraftJobPhase =
  | "reading_thread"
  | "checking_jobs"
  | "writing_draft"
  | "reviewing_tone"
  | "completed"
  | "failed"
  | "cancelled";

export type EnqueueAiDraftJobInput = {
  message_id: number;
  job_template_id?: number | null;
  surface: Surface;
  regenerate_from_version_id?: number | null;
};

type MessageRow = {
  id: number;
  account_id: string;
  subject: string | null;
  from_address: string | null;
  from_name: string | null;
  text_body: string | null;
  html_body: string | null;
  date_ms: number | null;
  created_at: number | null;
};

type ThreadMessage = {
  id: number;
  subject: string | null;
  from_address: string | null;
  from_name: string | null;
  text_body: string | null;
  html_body: string | null;
  date_ms: number | null;
  created_at: number | null;
};

type SentDraft = {
  subject: string | null;
  body_text: string | null;
  updated_at: number | null;
};

type ContextAgentResult = {
  summary: string;
  latest_intent: string;
  selected_job_template_id: number | null;
  confidence: number;
  rationale: string;
  required_facts: string[];
};

type ReviewAgentResult = {
  ok: boolean;
  issues: Array<"tone" | "relevance" | "fact_risk" | "overly_robotic" | "verbosity">;
  summary: string;
  confidence: number;
};

type DraftBuildResult = {
  text: string;
  used_job_template_id: number | null;
  is_fallback: boolean;
  reason: string;
  review_summary: string;
  agent_trace_json: string;
  review_json: string;
};

type DraftIntentHints = {
  latest_candidate_text: string;
  has_explicit_question: boolean;
  asks_role_facts: boolean;
  interest_or_schedule_signal: boolean;
  allows_job_description_here: boolean;
  has_schedule_already_set: boolean;
  should_push_calendar: boolean;
  max_words: number;
};

type JobRow = {
  id: number;
  message_id: number;
  status: JobStatus;
  phase: AiDraftJobPhase;
  error: string | null;
  result_version_id: number | null;
  created_at: number;
  updated_at: number;
};

type RunningToken = { jobId: number; cancelled: boolean };

const runningByMessage = new Map<number, RunningToken>();

const PHASE_PROGRESS: Record<AiDraftJobPhase, string> = {
  reading_thread: "Reading thread...",
  checking_jobs: "Checking jobs...",
  writing_draft: "Writing draft...",
  reviewing_tone: "Reviewing tone...",
  completed: "Draft complete.",
  failed: "AI draft failed.",
  cancelled: "Cancelled.",
};

function toFiniteTime(value: number | null | undefined): number {
  return Number.isFinite(Number(value)) ? Number(value) : Date.now();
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

function normalizeThreadSubject(subject: string | null | undefined): string {
  return String(subject ?? "")
    .toLowerCase()
    .replace(/^(?:\s*(?:re|fw|fwd)\s*[:\-]\s*)+/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function firstName(name: string | null | undefined): string {
  const cleaned = String(name ?? "").trim().replace(/\s+/g, " ");
  if (!cleaned) return "";
  const token = cleaned.split(" ")[0].replace(/[^A-Za-z'-]/g, "");
  return token.slice(0, 40);
}

function sanitizeDraftBody(input: string): string {
  const raw = String(input ?? "").replace(/\r\n/g, "\n");
  const lines = raw.split("\n");
  const headerRe = /^(subject|to|from|cc|bcc)\s*[:\-]\s*/i;

  let i = 0;
  while (i < lines.length && lines[i].trim() === "") i += 1;
  if (i < lines.length && headerRe.test(lines[i].trim())) {
    while (i < lines.length) {
      const t = lines[i].trim();
      if (!t || headerRe.test(t)) i += 1;
      else break;
    }
  } else {
    i = 0;
  }

  const filtered = lines
    .slice(i)
    .filter((line) => !/\bas an ai\b/i.test(line) && !/\blanguage model\b/i.test(line))
    .join("\n")
    // Normalize markdown links to plain URLs for natural plain-text email output.
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gi, "$2")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return filtered;
}

function hasPlaceholderTokens(text: string): boolean {
  const t = String(text ?? "");
  return /\[\s*insert[^\]]*\]/i.test(t) || /\btodo\b/i.test(t);
}

function extractLatestReplyText(candidateText: string | null | undefined): string {
  const text = String(candidateText ?? "").replace(/\r\n/g, "\n").trim();
  if (!text) return "";
  const lines = text.split("\n");
  const out: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t && out.length === 0) continue;
    if (/^>/.test(t)) break;
    if (/^on .+wrote:\s*$/i.test(t)) break;
    if (/^from:\s*/i.test(t) && out.length > 0) break;
    if (/^subject:\s*/i.test(t) && out.length > 0) break;
    if (/^-----\s*original message\s*-----$/i.test(t)) break;
    if (/^_{5,}$/.test(t) || /^-{5,}$/.test(t)) {
      if (out.length > 0) break;
      continue;
    }
    out.push(line);
  }
  return out.join("\n").trim();
}

function hasScheduleConfirmationSignal(text: string | null | undefined): boolean {
  const t = String(text ?? "");
  if (!t.trim()) return false;
  return (
    /\b(booked|scheduled|confirmed)\b.{0,40}\b(call|chat|meeting|screen|interview|time)\b/i.test(t) ||
    /\b(looking forward|excited)\b.{0,40}\b(chat|talk|speaking|call|meeting)\b.{0,25}\b(tomorrow|soon)\b/i.test(t) ||
    /\bsee you\b.{0,20}\b(tomorrow|soon)\b/i.test(t)
  );
}

function inferDraftIntentHints(message: MessageRow, threadText: string): DraftIntentHints {
  const latestBody = bestMessageText(message.text_body, message.html_body, 2600);
  const latestCandidateText = extractLatestReplyText(latestBody) || latestBody;
  const hasExplicitQuestion = /\?/.test(latestCandidateText);
  const asksRoleFacts =
    /\b(job description|jd|salary|comp(ensation)?|location|remote|hybrid|onsite|visa|sponsorship|benefits|interview process|timeline|tech stack|equity)\b/i.test(
      latestCandidateText,
    ) || /\b(can you|could you|would you|what|which|where|when|how)\b/i.test(latestCandidateText);
  const allowsJobDescriptionHere =
    /\b(send|share)\b.{0,35}\b(job description|jd)\b.{0,20}\b(here|this email)\b/i.test(latestCandidateText) ||
    /\byou can send\b.{0,35}\b(job description|jd)\b/i.test(latestCandidateText);
  const interestOrScheduleSignal =
    /\b(interested|sounds good|open to chat|happy to chat|would love to chat|let'?s chat|connect|speak|talk)\b/i.test(
      latestCandidateText,
    ) || /\b(calendar|schedule|availability|book|time)\b/i.test(latestCandidateText);
  const hasScheduleAlreadySet = hasScheduleConfirmationSignal(latestCandidateText) || hasScheduleConfirmationSignal(threadText);
  const shouldPushCalendar = interestOrScheduleSignal && !hasScheduleAlreadySet && !allowsJobDescriptionHere;

  const maxWords = shouldPushCalendar || allowsJobDescriptionHere ? 70 : hasExplicitQuestion ? 130 : 95;

  return {
    latest_candidate_text: latestCandidateText.slice(0, 1800),
    has_explicit_question: hasExplicitQuestion,
    asks_role_facts: asksRoleFacts,
    interest_or_schedule_signal: interestOrScheduleSignal,
    allows_job_description_here: allowsJobDescriptionHere,
    has_schedule_already_set: hasScheduleAlreadySet,
    should_push_calendar: shouldPushCalendar,
    max_words: maxWords,
  };
}

function countWords(text: string): number {
  return String(text ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

function containsUnaskedRoleDetail(text: string): boolean {
  return /\b(salary|compensation|work policy|remote|hybrid|on[- ]?site|onsite|visa|sponsorship|benefits|team size|company location|interview process|responsibilities|qualifications|tech stack)\b/i.test(
    text,
  );
}

function applyDeterministicConciseGuard(input: {
  text: string;
  hints: DraftIntentHints;
  globalCalendarLink: string | null;
}): string[] {
  const issues: string[] = [];
  const text = String(input.text ?? "").trim();
  if (!text) return ["empty_reply"];

  const words = countWords(text);
  if (words > input.hints.max_words) {
    issues.push(`too_long_${words}_words_limit_${input.hints.max_words}`);
  }
  if ((input.hints.should_push_calendar || input.hints.interest_or_schedule_signal) && !input.hints.asks_role_facts) {
    if (containsUnaskedRoleDetail(text)) issues.push("includes_unasked_role_details");
  }
  if (!input.hints.asks_role_facts && input.hints.interest_or_schedule_signal && /\?/.test(text)) {
    issues.push("includes_unasked_follow_up_question");
  }
  if (input.hints.should_push_calendar && input.globalCalendarLink) {
    const hasLink = text.includes(input.globalCalendarLink) || /\bcalendar link\b/i.test(text);
    if (!hasLink) issues.push("missing_calendar_link_for_interest_reply");
  }
  if (/\[[^\]]+\]\(https?:\/\/[^\s)]+\)/i.test(text)) {
    issues.push("uses_markdown_link_format");
  }
  if (input.hints.allows_job_description_here && /\b(salary|location|benefits|visa|compensation|team)\b/i.test(text)) {
    issues.push("job_description_ack_should_not_dump_role_details");
  }
  return issues;
}

function buildConciseDeterministicReply(input: {
  message: MessageRow;
  hints: DraftIntentHints;
  globalCalendarLink: string | null;
}): string {
  const name = firstName(input.message.from_name);
  const lines: string[] = [];
  lines.push(`Hi${name ? ` ${name}` : ""},`);
  lines.push("");

  if (input.hints.allows_job_description_here) {
    lines.push("Perfect, thanks for confirming.");
    lines.push("I’ll send the job description here shortly.");
  } else if (input.hints.has_schedule_already_set) {
    lines.push("Great, thanks for the update.");
    lines.push("We’re all set for our scheduled chat.");
    lines.push("Looking forward to speaking soon.");
  } else if (input.hints.should_push_calendar && input.globalCalendarLink) {
    lines.push("Great to hear from you.");
    lines.push(`Here’s my calendar link: ${input.globalCalendarLink}`);
    lines.push("Looking forward to chatting soon.");
  } else {
    lines.push("Thanks for getting back to me.");
    lines.push("Happy to connect and keep this moving.");
  }

  return lines.join("\n");
}

function normalizeForSimilarity(text: string): string[] {
  const cleaned = String(text ?? "")
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return [];
  return cleaned
    .split(" ")
    .map((t) => t.trim())
    .filter((t) => t.length > 1)
    .slice(0, 450);
}

function isTooSimilarToPrior(priorText: string, nextText: string): boolean {
  const priorTokens = normalizeForSimilarity(priorText);
  const nextTokens = normalizeForSimilarity(nextText);
  if (!priorTokens.length || !nextTokens.length) return false;

  const priorNorm = priorTokens.join(" ");
  const nextNorm = nextTokens.join(" ");
  if (priorNorm === nextNorm) return true;

  const priorOpen = priorTokens.slice(0, 14).join(" ");
  const nextOpen = nextTokens.slice(0, 14).join(" ");

  const a = new Set(priorTokens);
  const b = new Set(nextTokens);
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  const jaccard = union > 0 ? intersection / union : 0;

  if (priorOpen && nextOpen && priorOpen === nextOpen && jaccard >= 0.72) return true;
  if (Math.min(priorTokens.length, nextTokens.length) >= 20 && jaccard >= 0.82) return true;
  return false;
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
  signal?: AbortSignal;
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
        input: input.payloadInput,
        temperature: input.temperature,
        max_output_tokens: input.max_output_tokens,
      }),
      signal: input.signal,
    });
    const data = await r.json().catch(() => null);
    if (r.ok) return { ok: true, data, usedModel };
    const message = String(data?.error?.message ?? `openai_error_${r.status}`);
    const code = String(data?.error?.code ?? "");
    const canFallback = i === 0 && shouldRetryWithFallbackModel(r.status, message, code);
    if (!canFallback) return { ok: false, status: r.status, message, code };
  }

  return { ok: false, status: 500, message: "openai_fallback_exhausted", code: "fallback_exhausted" };
}

function parseJsonObject<T extends object>(text: string): T | null {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}

function parseContextAgentResult(text: string): ContextAgentResult | null {
  const obj = parseJsonObject<any>(text);
  if (!obj || typeof obj !== "object") return null;
  const summary = String(obj.summary ?? "").trim().slice(0, 700);
  const latestIntent = String(obj.latest_intent ?? "").trim().slice(0, 280);
  const selectedRaw = obj.selected_job_template_id;
  const selected = Number.isFinite(Number(selectedRaw)) && Number(selectedRaw) > 0 ? Number(selectedRaw) : null;
  const confidenceRaw = Number(obj.confidence ?? NaN);
  const confidence = Number.isFinite(confidenceRaw) ? Math.max(0, Math.min(1, confidenceRaw)) : 0;
  const rationale = String(obj.rationale ?? "").trim().slice(0, 300);
  const requiredFacts = Array.isArray(obj.required_facts)
    ? obj.required_facts.map((v: unknown) => String(v ?? "").trim()).filter(Boolean).slice(0, 12)
    : [];

  if (!summary) return null;
  return {
    summary,
    latest_intent: latestIntent || "Reply to the latest candidate ask clearly and warmly.",
    selected_job_template_id: selected,
    confidence,
    rationale,
    required_facts: requiredFacts,
  };
}

function parseReviewAgentResult(text: string): ReviewAgentResult | null {
  const obj = parseJsonObject<any>(text);
  if (!obj || typeof obj !== "object") return null;
  const issuesRaw = Array.isArray(obj.issues) ? obj.issues : [];
  const allowed = new Set(["tone", "relevance", "fact_risk", "overly_robotic", "verbosity"]);
  const issues = issuesRaw
    .map((v: unknown) => String(v ?? "").trim())
    .filter(
      (v: string): v is "tone" | "relevance" | "fact_risk" | "overly_robotic" | "verbosity" => allowed.has(v),
    )
    .slice(0, 5);
  const confidenceRaw = Number(obj.confidence ?? NaN);
  const confidence = Number.isFinite(confidenceRaw) ? Math.max(0, Math.min(1, confidenceRaw)) : 0;
  const summary = String(obj.summary ?? "").trim().slice(0, 260);
  return {
    ok: Boolean(obj.ok),
    issues,
    summary: summary || "Review completed.",
    confidence,
  };
}

function getPrimaryModel(): string {
  const topModel = String(process.env.TOP_AI_MODEL ?? "gpt-5").trim() || "gpt-5";
  const manual = String(process.env.MANUAL_DRAFT_AI_MODEL ?? "").trim();
  return manual || topModel;
}

function getPrimaryFallbackModel(): string {
  const top = String(process.env.TOP_AI_FALLBACK_MODEL ?? "gpt-4o-mini").trim() || "gpt-4o-mini";
  const manual = String(process.env.MANUAL_DRAFT_AI_FALLBACK_MODEL ?? "").trim();
  return manual || top;
}

function getReviewModel(): string {
  const fromEnv = String(process.env.MANUAL_DRAFT_REVIEW_MODEL ?? "").trim();
  return fromEnv || getPrimaryModel();
}

function getReviewFallbackModel(): string {
  const fromEnv = String(process.env.MANUAL_DRAFT_REVIEW_FALLBACK_MODEL ?? "").trim();
  return fromEnv || getPrimaryFallbackModel();
}

function isFeatureEnabled(): boolean {
  return String(process.env.AI_DRAFT_V2_ENABLED ?? "0").trim() === "1";
}

export function isAiDraftV2Enabled(): boolean {
  return isFeatureEnabled();
}

function loadMessage(db: Db, messageId: number): MessageRow | null {
  const row = db
    .prepare(
      `SELECT id, account_id, subject, from_address, from_name, text_body, html_body, date_ms, created_at
       FROM messages
       WHERE id=?`,
    )
    .get(messageId) as MessageRow | undefined;
  return row ?? null;
}

function loadJobTemplates(db: Db): RoleTemplate[] {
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

function buildRoleFactsText(template: RoleTemplate | null): string {
  if (!template) return "Job template: none";
  return [
    `- Template name: ${template.name}`,
    `- Role title: ${template.role_title ?? ""}`,
    `- Match text: ${template.subject_contains}`,
    `- Job description: ${template.job_description}`,
    `- Location: ${template.role_location ?? ""}`,
    `- Salary range: ${template.role_salary_range ?? ""}`,
    `- Work policy: ${template.role_work_policy ?? ""}`,
    `- Experience: ${template.role_experience ?? ""}`,
    `- Equity: ${template.role_equity ?? ""}`,
    `- Visa policy: ${template.role_visa_policy ?? ""}`,
    `- Employment type: ${template.role_employment_type ?? ""}`,
    `- Team size: ${template.role_team_size ?? ""}`,
    `- Company location(s): ${template.role_company_locations ?? ""}`,
    `- Benefits: ${template.role_benefits ?? ""}`,
    `- Job link: ${template.role_job_link ?? ""}`,
    `- Job PDF link: ${template.role_job_pdf_link ?? ""}`,
    `- Interview process: ${template.role_interview_process ?? ""}`,
    `- Extra context: ${template.extra_context ?? ""}`,
  ].join("\n");
}

function loadThreadMessages(db: Db, message: MessageRow): ThreadMessage[] {
  const all = db
    .prepare(
      `SELECT id, subject, from_address, from_name, text_body, html_body, date_ms, created_at
       FROM messages
       WHERE account_id=?
       ORDER BY coalesce(date_ms, created_at, 0) DESC
       LIMIT 180`,
    )
    .all(message.account_id) as ThreadMessage[];

  const baseSubject = normalizeThreadSubject(message.subject);
  const fromAddress = String(message.from_address ?? "").trim().toLowerCase();

  const filtered = all.filter((row) => {
    if (row.id === message.id) return true;
    const rowFrom = String(row.from_address ?? "").trim().toLowerCase();
    if (fromAddress && rowFrom && rowFrom === fromAddress) return true;
    const rowSubj = normalizeThreadSubject(row.subject);
    return Boolean(baseSubject && rowSubj && rowSubj === baseSubject);
  });

  filtered.sort((a, b) => toFiniteTime(a.date_ms ?? a.created_at) - toFiniteTime(b.date_ms ?? b.created_at));
  return filtered.slice(-40);
}

function loadRecentSentDrafts(db: Db, message: MessageRow): SentDraft[] {
  if (!message.from_address) return [];
  return db
    .prepare(
      `SELECT subject, body_text, updated_at
       FROM drafts
       WHERE account_id=? AND status='sent' AND instr(lower(coalesce(to_json,'')), lower(?)) > 0
       ORDER BY updated_at DESC
       LIMIT 8`,
    )
    .all(message.account_id, message.from_address) as SentDraft[];
}

function renderThreadContextText(message: MessageRow, thread: ThreadMessage[], sent: SentDraft[]): string {
  const threadParts = thread.map((m, idx) => {
    const body = bestMessageText(m.text_body, m.html_body, 1800);
    const actor = String(m.from_address ?? "").toLowerCase() === String(message.from_address ?? "").toLowerCase() ? "Candidate" : "Thread";
    return `${actor} message ${idx + 1}\nSubject: ${String(m.subject ?? "")}\nBody: ${body}`;
  });

  const sentParts = sent.map((d, idx) => {
    const body = String(d.body_text ?? "").replace(/\r\n/g, "\n").trim().slice(0, 1300);
    return `Prior recruiter sent ${idx + 1}\nSubject: ${String(d.subject ?? "")}\nBody: ${body}`;
  });

  return [
    `Latest message\nSubject: ${String(message.subject ?? "")}\nBody: ${bestMessageText(message.text_body, message.html_body, 2600)}`,
    ...threadParts,
    ...sentParts,
  ]
    .join("\n\n")
    .slice(0, 14000);
}

function buildSafeFallbackDraft(message: MessageRow): string {
  const f = firstName(message.from_name);
  return ensureRecruiterSignature(
    [
      `Hi${f ? ` ${f}` : ""},`,
      "",
      "Thanks so much for your message. I’m reviewing your note now and will send the most relevant details shortly.",
      "",
      "If it helps, feel free to share any specific questions you want prioritized.",
    ].join("\n"),
  );
}

function updateJobStatus(db: Db, jobId: number, status: JobStatus, phase: AiDraftJobPhase, error: string | null = null) {
  db.prepare(`UPDATE ai_draft_jobs SET status=?, phase=?, error=?, updated_at=? WHERE id=?`).run(status, phase, error, Date.now(), jobId);
}

function ensureDraftForMessage(db: Db, message: MessageRow): { draft_id: number } {
  const existing = db
    .prepare(
      `SELECT id
       FROM drafts
       WHERE source_message_rowid=? AND status='draft'
       ORDER BY updated_at DESC
       LIMIT 1`,
    )
    .get(message.id) as { id: number } | undefined;
  if (existing?.id) return { draft_id: existing.id };

  const to = [{ address: message.from_address, name: message.from_name ?? undefined }];
  const subject = message.subject ? `Re: ${String(message.subject).replace(/^re:\s*/i, "")}` : "Re:";
  const now = Date.now();
  const info = db
    .prepare(
      `INSERT INTO drafts (account_id, to_json, subject, body_text, created_at, updated_at, source_message_rowid, status)
       VALUES (?, ?, ?, '', ?, ?, ?, 'draft')`,
    )
    .run(message.account_id, JSON.stringify(to), subject, now, now, message.id);

  return { draft_id: Number(info.lastInsertRowid) };
}

function persistVersionAndDraft(db: Db, message: MessageRow, built: DraftBuildResult): { version_id: number; draft_id: number } {
  const ensured = ensureDraftForMessage(db, message);
  const draftId = ensured.draft_id;
  const now = Date.now();

  db.prepare(`UPDATE drafts SET body_text=?, job_template_id=?, updated_at=?, origin='manual' WHERE id=?`).run(
    built.text,
    built.used_job_template_id,
    now,
    draftId,
  );

  const row = db
    .prepare(`SELECT max(version_index) AS max_idx FROM draft_versions WHERE source_message_rowid=?`)
    .get(message.id) as { max_idx: number | null } | undefined;
  const nextIdx = Number(row?.max_idx ?? 0) + 1;

  const info = db
    .prepare(
      `INSERT INTO draft_versions (
         source_message_rowid, draft_id, version_index, body_text, created_at,
         job_template_id, is_fallback, agent_trace_json, review_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      message.id,
      draftId,
      nextIdx,
      built.text,
      now,
      built.used_job_template_id,
      built.is_fallback ? 1 : 0,
      built.agent_trace_json,
      built.review_json,
    );

  // Keep only the latest AI version per message to avoid version-list clutter.
  db.prepare(`DELETE FROM draft_versions WHERE source_message_rowid=? AND id<>?`).run(message.id, Number(info.lastInsertRowid));

  return { version_id: Number(info.lastInsertRowid), draft_id: draftId };
}

function getVoiceProfile(settings: Settings): { style: string; notes: string } {
  const rawStyle = String(settings.voice_style ?? "").trim();
  const style = rawStyle || "warm_professional";
  const notes = String(settings.voice_notes ?? "").trim().slice(0, 900);
  return { style, notes };
}

async function runContextAgent(input: {
  apiKey: string;
  message: MessageRow;
  threadText: string;
  jobs: RoleTemplate[];
  manualJobTemplateId: number | null;
}): Promise<ContextAgentResult | null> {
  const jobList = input.jobs
    .slice(0, 30)
    .map((j) => `- id=${j.id} | name=${j.name} | role_title=${j.role_title ?? ""} | match=${j.subject_contains}`)
    .join("\n");

  const sys = [
    "You are the Context Agent for recruiter email drafting.",
    "Return STRICT JSON only.",
    "You must decide if a saved job template is relevant or if none should be used.",
    "If unsure, choose null for selected_job_template_id.",
    "JSON schema: {\"summary\":string,\"latest_intent\":string,\"selected_job_template_id\":number|null,\"confidence\":0..1,\"rationale\":string,\"required_facts\":string[]}",
  ].join("\n");

  const user = [
    `Latest sender: ${input.message.from_name ?? ""} <${input.message.from_address ?? ""}>`,
    `Latest subject: ${input.message.subject ?? ""}`,
    `Manual job override id: ${input.manualJobTemplateId ?? "none"}`,
    "",
    "Available job templates:",
    jobList || "(none)",
    "",
    "Thread context:",
    input.threadText.slice(0, 12000),
  ].join("\n");

  const out = await postOpenAiResponsesWithFallback({
    apiKey: input.apiKey,
    model: getPrimaryModel(),
    fallbackModel: getPrimaryFallbackModel(),
    temperature: 0,
    max_output_tokens: 450,
    payloadInput: [
      { role: "system", content: [{ type: "input_text", text: sys }] },
      { role: "user", content: [{ type: "input_text", text: user }] },
    ],
  });
  if (!out.ok) return null;
  return parseContextAgentResult(extractOutputText(out.data));
}

async function runDraftAgent(input: {
  apiKey: string;
  message: MessageRow;
  threadText: string;
  context: ContextAgentResult;
  template: RoleTemplate | null;
  globalCalendarLink: string | null;
  hints: DraftIntentHints;
  voice: { style: string; notes: string };
  repairNotes?: string;
  regenerateHint?: string;
}): Promise<string | null> {
  const styleLine =
    input.voice.style === "very_casual"
      ? "Use a very casual but still professional tone."
      : input.voice.style === "short_executive"
      ? "Use concise executive tone with minimal words."
      : "Use warm professional tone that sounds genuinely human and friendly.";

  const sys = [
    "You are the Draft Agent for recruiter email replies.",
    "Write plain text email body only. No subject line, no headers.",
    styleLine,
    "Default shape: concise human reply (usually 3-5 short lines).",
    "Only answer what the candidate actually asked in the latest message.",
    "Do not volunteer extra role details unless the candidate asked for them.",
    "If the candidate is simply interested/open to chat, acknowledge and move to scheduling.",
    "If they say where to send job description, just acknowledge and confirm you will send it there.",
    `Hard word limit: ${input.hints.max_words} words.`,
    "When regenerating, produce a materially different variant from the previous draft while keeping facts consistent.",
    "Always answer the latest ask first.",
    "Do not invent facts.",
    "Do not include policy/meta language.",
    "Do not mention AI.",
    "If role details are missing, acknowledge and ask one concise clarifying question.",
  ].join("\n");

  const user = [
    `Candidate: ${input.message.from_name ?? ""} <${input.message.from_address ?? ""}>`,
    `Latest subject: ${input.message.subject ?? ""}`,
    "",
    "Latest candidate message (priority source of truth):",
    input.hints.latest_candidate_text || "(empty)",
    "",
    `Reply constraints: asks_role_facts=${input.hints.asks_role_facts ? "yes" : "no"}, simple_interest_or_schedule=${
      input.hints.interest_or_schedule_signal ? "yes" : "no"
    }, allows_job_description_here=${input.hints.allows_job_description_here ? "yes" : "no"}, schedule_already_set=${
      input.hints.has_schedule_already_set ? "yes" : "no"
    }, should_push_calendar=${input.hints.should_push_calendar ? "yes" : "no"}, max_words=${input.hints.max_words}`,
    input.globalCalendarLink
      ? `Calendar link to use when should_push_calendar=yes: ${input.globalCalendarLink}`
      : "Calendar link to use when should_push_calendar=yes: none",
    "",
    `Context summary: ${input.context.summary}`,
    `Latest intent: ${input.context.latest_intent}`,
    `Required facts to answer (if available): ${input.context.required_facts.join(", ") || "none"}`,
    "",
    "Selected job template facts:",
    buildRoleFactsText(input.template),
    "",
    input.voice.notes ? `Voice notes from user: ${input.voice.notes}` : "Voice notes from user: none",
    input.regenerateHint ? `Regeneration note: ${input.regenerateHint}` : "",
    input.repairNotes ? `Repair notes from review: ${input.repairNotes}` : "",
    "",
    "Thread context:",
    input.threadText.slice(0, 12000),
  ]
    .filter(Boolean)
    .join("\n");

  const out = await postOpenAiResponsesWithFallback({
    apiKey: input.apiKey,
    model: getPrimaryModel(),
    fallbackModel: getPrimaryFallbackModel(),
    temperature: 0.7,
    max_output_tokens: 520,
    payloadInput: [
      { role: "system", content: [{ type: "input_text", text: sys }] },
      { role: "user", content: [{ type: "input_text", text: user }] },
    ],
  });
  if (!out.ok) return null;
  const text = sanitizeDraftBody(extractOutputText(out.data));
  if (!text || hasPlaceholderTokens(text)) return null;
  return text;
}

async function runReviewAgent(input: {
  apiKey: string;
  message: MessageRow;
  threadText: string;
  template: RoleTemplate | null;
  globalCalendarLink: string | null;
  hints: DraftIntentHints;
  draftText: string;
}): Promise<ReviewAgentResult | null> {
  const sys = [
    "You are the Review Gate Agent for recruiter drafts.",
    "Return STRICT JSON only.",
    "Review for: relevance to latest ask, factual safety, natural human tone, and concise style.",
    "Mark ok=false if robotic, harsh, irrelevant, too long, or likely to hallucinate specifics.",
    "Mark ok=false if the draft includes role/company details the candidate did not ask for.",
    "Mark ok=false if the draft uses markdown link formatting like [text](url); output should read like plain email text.",
    "Mark ok=false if candidate only expressed interest but draft asks additional screening/qualification questions.",
    "If candidate is simply interested/open to chat, expect a short scheduling-oriented reply.",
    "If candidate says where to send the job description, expect a short acknowledgement only.",
    "JSON schema: {\"ok\":boolean,\"issues\":[\"tone\"|\"relevance\"|\"fact_risk\"|\"overly_robotic\"|\"verbosity\"],\"summary\":string,\"confidence\":0..1}",
  ].join("\n");

  const user = [
    `Latest subject: ${input.message.subject ?? ""}`,
    `Candidate: ${input.message.from_name ?? ""} <${input.message.from_address ?? ""}>`,
    "",
    "Selected job context:",
    buildRoleFactsText(input.template),
    "",
    "Latest candidate message (must be answered first):",
    input.hints.latest_candidate_text || "(empty)",
    `Review constraints: asks_role_facts=${input.hints.asks_role_facts ? "yes" : "no"}, simple_interest_or_schedule=${
      input.hints.interest_or_schedule_signal ? "yes" : "no"
    }, allows_job_description_here=${input.hints.allows_job_description_here ? "yes" : "no"}, should_push_calendar=${
      input.hints.should_push_calendar ? "yes" : "no"
    }, max_words=${input.hints.max_words}`,
    input.globalCalendarLink ? `Calendar link configured: ${input.globalCalendarLink}` : "Calendar link configured: none",
    "",
    "Draft to review:",
    input.draftText,
    "",
    "Thread context:",
    input.threadText.slice(0, 9000),
  ].join("\n");

  const out = await postOpenAiResponsesWithFallback({
    apiKey: input.apiKey,
    model: getReviewModel(),
    fallbackModel: getReviewFallbackModel(),
    temperature: 0,
    max_output_tokens: 260,
    payloadInput: [
      { role: "system", content: [{ type: "input_text", text: sys }] },
      { role: "user", content: [{ type: "input_text", text: user }] },
    ],
  });
  if (!out.ok) return null;
  return parseReviewAgentResult(extractOutputText(out.data));
}

function phaseText(phase: AiDraftJobPhase): string {
  return PHASE_PROGRESS[phase] ?? "Working...";
}

function mustMessage(db: Db, messageId: number): MessageRow {
  const msg = loadMessage(db, messageId);
  if (!msg) throw new Error("not_found");
  if (!msg.from_address) throw new Error("missing_from");
  return msg;
}

function resolveTemplate(input: {
  requestedJobTemplateId: number | null;
  contextChoice: number | null;
  templates: RoleTemplate[];
  message: MessageRow;
  threadText: string;
}): RoleTemplate | null {
  if (input.requestedJobTemplateId) {
    return input.templates.find((t) => t.id === input.requestedJobTemplateId) ?? null;
  }

  if (input.contextChoice) {
    const picked = input.templates.find((t) => t.id === input.contextChoice) ?? null;
    if (picked) return picked;
  }

  const guessed = matchBestRoleTemplate(
    input.templates,
    {
      subject: input.message.subject,
      textBody: input.threadText,
      fromAddress: input.message.from_address,
    },
    5,
  );
  if (!isRoleMatchReliable(guessed)) return null;
  return guessed?.template ?? null;
}

async function buildDraft(input: {
  db: Db;
  message: MessageRow;
  requestedJobTemplateId: number | null;
  regenerateFromVersionId: number | null;
}): Promise<DraftBuildResult> {
  const settings = readSettings();
  const apiKey = String(settings.openai_api_key ?? "").trim();
  const globalCalendarLink = /^https?:\/\//i.test(String(settings.global_calendar_link ?? "").trim())
    ? String(settings.global_calendar_link ?? "").trim()
    : null;
  const voice = getVoiceProfile(settings);
  const templates = loadJobTemplates(input.db);
  const threadMessages = loadThreadMessages(input.db, input.message);
  const recentSent = loadRecentSentDrafts(input.db, input.message);
  const threadText = renderThreadContextText(input.message, threadMessages, recentSent);
  const hints = inferDraftIntentHints(input.message, threadText);
  const adaptivePolicy = getAdaptiveStylePolicy(input.db, {
    account_id: input.message.account_id,
    surface: "reply",
  });

  const priorVersion = input.regenerateFromVersionId
    ? ((input.db
        .prepare(`SELECT body_text FROM draft_versions WHERE id=? AND source_message_rowid=?`)
        .get(input.regenerateFromVersionId, input.message.id) as { body_text: string } | undefined) ?? null)
    : ((input.db
        .prepare(
          `SELECT body_text
           FROM draft_versions
           WHERE source_message_rowid=?
           ORDER BY version_index DESC
           LIMIT 1`,
        )
        .get(input.message.id) as { body_text: string } | undefined) ?? null);
  const priorVersionText = String(priorVersion?.body_text ?? "").trim();
  const regenerateHint = priorVersionText
    ? `Write a fresh variant that keeps facts consistent but is clearly different in opening line, sentence structure, and wording than this prior draft:\n${priorVersionText
        .replace(/\r\n/g, "\n")
        .slice(0, 1200)}`
    : "";

  const trace: Record<string, unknown> = {
    models: {
      primary: getPrimaryModel(),
      primary_fallback: getPrimaryFallbackModel(),
      review: getReviewModel(),
      review_fallback: getReviewFallbackModel(),
    },
    requested_job_template_id: input.requestedJobTemplateId,
    intent_hints: {
      has_explicit_question: hints.has_explicit_question,
      asks_role_facts: hints.asks_role_facts,
      interest_or_schedule_signal: hints.interest_or_schedule_signal,
      allows_job_description_here: hints.allows_job_description_here,
      has_schedule_already_set: hints.has_schedule_already_set,
      should_push_calendar: hints.should_push_calendar,
      max_words: hints.max_words,
    },
    adaptive_policy: {
      enabled: adaptivePolicy.enabled,
      reason: adaptivePolicy.reason,
      confidence: adaptivePolicy.confidence,
      events_total: adaptivePolicy.events_total,
      min_score_delta: adaptivePolicy.min_score_delta,
    },
  };

  if (!apiKey) {
    const fallback = buildSafeFallbackDraft(input.message);
    return {
      text: fallback,
      used_job_template_id: input.requestedJobTemplateId,
      is_fallback: true,
      reason: "missing_openai_api_key",
      review_summary: "AI key missing. Safe fallback inserted.",
      agent_trace_json: JSON.stringify({ ...trace, reason: "missing_openai_api_key" }),
      review_json: JSON.stringify({ ok: false, issues: ["fact_risk"], summary: "No API key.", confidence: 1 }),
    };
  }

  const context =
    (await runContextAgent({
      apiKey,
      message: input.message,
      threadText,
      jobs: templates,
      manualJobTemplateId: input.requestedJobTemplateId,
    })) || {
      summary: "Reply to the latest candidate message with warm, concise, factual tone.",
      latest_intent: "Answer latest candidate question.",
      selected_job_template_id: null,
      confidence: 0,
      rationale: "context_agent_fallback",
      required_facts: [],
    };

  const selectedTemplate = resolveTemplate({
    requestedJobTemplateId: input.requestedJobTemplateId,
    contextChoice: context.selected_job_template_id,
    templates,
    message: input.message,
    threadText,
  });

  trace.context = {
    summary: context.summary,
    latest_intent: context.latest_intent,
    selected_job_template_id: context.selected_job_template_id,
    confidence: context.confidence,
    rationale: context.rationale,
    resolved_job_template_id: selectedTemplate?.id ?? null,
  };

  let draftText = await runDraftAgent({
    apiKey,
    message: input.message,
    threadText,
    context,
    template: selectedTemplate,
    globalCalendarLink,
    hints,
    voice,
    regenerateHint,
  });

  if (!draftText) {
    const fallback = buildSafeFallbackDraft(input.message);
    return {
      text: fallback,
      used_job_template_id: selectedTemplate?.id ?? null,
      is_fallback: true,
      reason: "draft_agent_failed",
      review_summary: "Draft agent failed. Safe fallback inserted.",
      agent_trace_json: JSON.stringify({ ...trace, reason: "draft_agent_failed" }),
      review_json: JSON.stringify({ ok: false, issues: ["relevance"], summary: "Draft generation failed.", confidence: 0.9 }),
    };
  }

  if (priorVersionText && isTooSimilarToPrior(priorVersionText, draftText)) {
    const forcedVariation = await runDraftAgent({
      apiKey,
      message: input.message,
      threadText,
      context,
      template: selectedTemplate,
      globalCalendarLink,
      hints,
      voice,
      regenerateHint:
        `${regenerateHint}\n\n` +
        "This is still too similar to the prior draft. Rewrite with a new opener and noticeably different phrasing while preserving facts and tone.",
    });
    if (forcedVariation?.trim()) {
      draftText = forcedVariation.trim();
    }
  }

  let review =
    (await runReviewAgent({
      apiKey,
      message: input.message,
      threadText,
      template: selectedTemplate,
      globalCalendarLink,
      hints,
      draftText,
    })) || {
      ok: true,
      issues: [],
      summary: "Review unavailable; accepted.",
      confidence: 0,
    };

  let deterministicIssues = applyDeterministicConciseGuard({
    text: draftText,
    hints,
    globalCalendarLink,
  });

  if (!review.ok) {
    const repairNotes = `Issues: ${review.issues.join(", ") || "unknown"}. Summary: ${review.summary}. Fix all issues and keep it natural.`;
    const repaired = await runDraftAgent({
      apiKey,
      message: input.message,
      threadText,
      context,
      template: selectedTemplate,
      globalCalendarLink,
      hints,
      voice,
      repairNotes,
      regenerateHint,
    });
    if (repaired) {
      draftText = repaired;
      review =
        (await runReviewAgent({
          apiKey,
          message: input.message,
          threadText,
          template: selectedTemplate,
          globalCalendarLink,
          hints,
          draftText,
        })) || review;
    }
  }

  if (deterministicIssues.length > 0) {
    const repairNotes = `Deterministic guard issues: ${deterministicIssues.join(", ")}. Keep only what the candidate asked, stay concise, and use the calendar link when needed.`;
    const repaired = await runDraftAgent({
      apiKey,
      message: input.message,
      threadText,
      context,
      template: selectedTemplate,
      globalCalendarLink,
      hints,
      voice,
      repairNotes,
      regenerateHint,
    });
    if (repaired) {
      draftText = repaired;
      review =
        (await runReviewAgent({
          apiKey,
          message: input.message,
          threadText,
          template: selectedTemplate,
          globalCalendarLink,
          hints,
          draftText,
        })) || review;
      deterministicIssues = applyDeterministicConciseGuard({
        text: draftText,
        hints,
        globalCalendarLink,
      });
    }
  }

  let finalText = sanitizeDraftBody(draftText);
  if (!finalText || hasPlaceholderTokens(finalText)) {
    finalText = buildSafeFallbackDraft(input.message);
    return {
      text: finalText,
      used_job_template_id: selectedTemplate?.id ?? null,
      is_fallback: true,
      reason: "postcheck_fallback",
      review_summary: "Post-check replaced unsafe/empty output with fallback.",
      agent_trace_json: JSON.stringify({ ...trace, reason: "postcheck_fallback" }),
      review_json: JSON.stringify(review),
    };
  }

  const finalGuardIssues = applyDeterministicConciseGuard({
    text: finalText,
    hints,
    globalCalendarLink,
  });
  if (finalGuardIssues.length > 0) {
    trace.concise_guard = { applied: true, issues: finalGuardIssues };
    finalText = buildConciseDeterministicReply({
      message: input.message,
      hints,
      globalCalendarLink,
    });
    review = {
      ok: true,
      issues: [],
      summary: "Concise guard applied to keep response focused on the latest ask.",
      confidence: 1,
    };
  }

  finalText = ensureRecruiterSignature(finalText);
  let finalReason = review.ok ? "ai_ok" : "ai_repaired";
  let finalReview = review;

  if (adaptivePolicy.enabled) {
    const adaptiveVoice = {
      style: voice.style,
      notes: [voice.notes, adaptivePolicy.notes].filter(Boolean).join("\n"),
    };
    const adaptiveCandidate = await runDraftAgent({
      apiKey,
      message: input.message,
      threadText,
      context,
      template: selectedTemplate,
      globalCalendarLink,
      hints,
      voice: adaptiveVoice,
      regenerateHint:
        "Generate a variant tuned to this sender style profile while keeping facts identical to baseline.\n\n" +
        finalText.slice(0, 1200),
    });
    if (adaptiveCandidate?.trim()) {
      const adaptiveSanitized = sanitizeDraftBody(adaptiveCandidate);
      const adaptiveIssues = applyDeterministicConciseGuard({
        text: adaptiveSanitized,
        hints,
        globalCalendarLink,
      });
      if (adaptiveSanitized && adaptiveIssues.length === 0 && !hasPlaceholderTokens(adaptiveSanitized)) {
        const adaptiveReviewed =
          (await runReviewAgent({
            apiKey,
            message: input.message,
            threadText,
            template: selectedTemplate,
            globalCalendarLink,
            hints,
            draftText: adaptiveSanitized,
          })) || {
            ok: false,
            issues: ["relevance"],
            summary: "Adaptive variant review unavailable.",
            confidence: 0,
          };
        if (adaptiveReviewed.ok) {
          const adaptiveFinal = ensureRecruiterSignature(adaptiveSanitized);
          const baselineScore = scoreDraftStyleFit(finalText, adaptivePolicy);
          const adaptiveScore = scoreDraftStyleFit(adaptiveFinal, adaptivePolicy);
          trace.adaptive_variant = {
            attempted: true,
            baseline_score: baselineScore,
            adaptive_score: adaptiveScore,
            min_required_delta: adaptivePolicy.min_score_delta,
          };
          if (adaptiveScore >= baselineScore + adaptivePolicy.min_score_delta) {
            finalText = adaptiveFinal;
            finalReview = adaptiveReviewed;
            finalReason = `${finalReason}_adaptive`;
            trace.adaptive_variant = { ...(trace.adaptive_variant as Record<string, unknown>), selected: true };
          } else {
            trace.adaptive_variant = { ...(trace.adaptive_variant as Record<string, unknown>), selected: false };
          }
        } else {
          trace.adaptive_variant = {
            attempted: true,
            selected: false,
            rejected: "review_failed",
            issues: adaptiveReviewed.issues,
          };
        }
      } else {
        trace.adaptive_variant = {
          attempted: true,
          selected: false,
          rejected: "deterministic_guard",
          issues: adaptiveIssues,
        };
      }
    } else {
      trace.adaptive_variant = { attempted: true, selected: false, rejected: "empty_candidate" };
    }
  }

  return {
    text: finalText,
    used_job_template_id: selectedTemplate?.id ?? null,
    is_fallback: false,
    reason: finalReason,
    review_summary: finalReview.summary,
    agent_trace_json: JSON.stringify(trace),
    review_json: JSON.stringify(finalReview),
  };
}

class CancelledError extends Error {
  constructor() {
    super("cancelled");
  }
}

function throwIfCancelled(token: RunningToken) {
  if (token.cancelled) throw new CancelledError();
}

async function processJob(db: Db, token: RunningToken, input: Required<EnqueueAiDraftJobInput>) {
  const jobId = token.jobId;
  updateJobStatus(db, jobId, "running", "reading_thread");
  try {
    throwIfCancelled(token);
    const message = mustMessage(db, input.message_id);

    updateJobStatus(db, jobId, "running", "checking_jobs");
    throwIfCancelled(token);

    updateJobStatus(db, jobId, "running", "writing_draft");
    const built = await buildDraft({
      db,
      message,
      requestedJobTemplateId: input.job_template_id,
      regenerateFromVersionId: input.regenerate_from_version_id,
    });
    throwIfCancelled(token);

    updateJobStatus(db, jobId, "running", "reviewing_tone");
    throwIfCancelled(token);

    const persisted = persistVersionAndDraft(db, message, built);
    db.prepare(`UPDATE ai_draft_jobs SET status='completed', phase='completed', result_version_id=?, updated_at=? WHERE id=?`).run(
      persisted.version_id,
      Date.now(),
      jobId,
    );
  } catch (err) {
    if (err instanceof CancelledError) {
      updateJobStatus(db, jobId, "cancelled", "cancelled");
      return;
    }
    const text = String((err as Error)?.message ?? err);
    updateJobStatus(db, jobId, "failed", "failed", text.slice(0, 900));
  } finally {
    const active = runningByMessage.get(input.message_id);
    if (active && active.jobId === jobId) runningByMessage.delete(input.message_id);
  }
}

export function enqueueAiDraftJob(db: Db, rawInput: EnqueueAiDraftJobInput): { job_id: number } {
  const input: Required<EnqueueAiDraftJobInput> = {
    message_id: Number(rawInput.message_id),
    job_template_id:
      Number.isFinite(Number(rawInput.job_template_id)) && Number(rawInput.job_template_id) > 0
        ? Number(rawInput.job_template_id)
        : null,
    surface: rawInput.surface === "popup" ? "popup" : "inline",
    regenerate_from_version_id:
      Number.isFinite(Number(rawInput.regenerate_from_version_id)) && Number(rawInput.regenerate_from_version_id) > 0
        ? Number(rawInput.regenerate_from_version_id)
        : null,
  };

  if (!Number.isFinite(input.message_id) || input.message_id <= 0) throw new Error("invalid_message_id");

  const existing = runningByMessage.get(input.message_id);
  if (existing) {
    existing.cancelled = true;
    updateJobStatus(db, existing.jobId, "cancelled", "cancelled");
  }

  const now = Date.now();
  const info = db
    .prepare(
      `INSERT INTO ai_draft_jobs (message_id, status, phase, error, result_version_id, created_at, updated_at)
       VALUES (?, 'pending', 'reading_thread', NULL, NULL, ?, ?)`,
    )
    .run(input.message_id, now, now);

  const jobId = Number(info.lastInsertRowid);
  const token: RunningToken = { jobId, cancelled: false };
  runningByMessage.set(input.message_id, token);
  setTimeout(() => {
    void processJob(db, token, input);
  }, 0);

  return { job_id: jobId };
}

export function getAiDraftJobStatus(db: Db, jobId: number): {
  status: JobStatus;
  phase: AiDraftJobPhase;
  progress_text: string;
  error?: string;
  result?: {
    version_id: number;
    text: string;
    used_job_template_id: number | null;
    is_fallback: boolean;
    review_summary: string;
  };
} | null {
  const row = db
    .prepare(
      `SELECT id, message_id, status, phase, error, result_version_id, created_at, updated_at
       FROM ai_draft_jobs
       WHERE id=?`,
    )
    .get(jobId) as JobRow | undefined;
  if (!row) return null;

  if (!row.result_version_id) {
    return {
      status: row.status,
      phase: row.phase,
      progress_text: phaseText(row.phase),
      ...(row.error ? { error: row.error } : {}),
    };
  }

  const ver = db
    .prepare(`SELECT id, body_text, job_template_id, is_fallback, review_json FROM draft_versions WHERE id=?`)
    .get(row.result_version_id) as
    | { id: number; body_text: string; job_template_id: number | null; is_fallback: number; review_json: string | null }
    | undefined;

  if (!ver) {
    return {
      status: row.status,
      phase: row.phase,
      progress_text: phaseText(row.phase),
      ...(row.error ? { error: row.error } : {}),
    };
  }

  const review = parseJsonObject<{ summary?: string }>(String(ver.review_json ?? ""));
  return {
    status: row.status,
    phase: row.phase,
    progress_text: phaseText(row.phase),
    ...(row.error ? { error: row.error } : {}),
    result: {
      version_id: ver.id,
      text: ver.body_text,
      used_job_template_id: ver.job_template_id,
      is_fallback: Number(ver.is_fallback || 0) === 1,
      review_summary: String(review?.summary ?? "Draft review completed.").slice(0, 280),
    },
  };
}

export function listDraftVersionsForMessage(db: Db, messageId: number): {
  current_version_id: number | null;
  versions: Array<{
    id: number;
    version_index: number;
    body_text: string;
    created_at: number;
    job_template_id: number | null;
    is_fallback: boolean;
  }>;
} {
  const versions = db
    .prepare(
      `SELECT id, version_index, body_text, created_at, job_template_id, is_fallback
       FROM draft_versions
       WHERE source_message_rowid=?
       ORDER BY version_index DESC`,
    )
    .all(messageId) as Array<{
    id: number;
    version_index: number;
    body_text: string;
    created_at: number;
    job_template_id: number | null;
    is_fallback: number;
  }>;

  const current = versions.length ? versions[0].id : null;
  return {
    current_version_id: current,
    versions: versions.map((v) => ({
      id: v.id,
      version_index: v.version_index,
      body_text: String(v.body_text ?? ""),
      created_at: Number(v.created_at ?? 0),
      job_template_id: v.job_template_id ?? null,
      is_fallback: Number(v.is_fallback || 0) === 1,
    })),
  };
}

export function selectDraftVersion(db: Db, versionId: number): {
  ok: true;
  message_id: number;
  draft_id: number;
  version_id: number;
  text: string;
  job_template_id: number | null;
} {
  const row = db
    .prepare(
      `SELECT id, source_message_rowid, draft_id, body_text, job_template_id
       FROM draft_versions
       WHERE id=?`,
    )
    .get(versionId) as
    | { id: number; source_message_rowid: number; draft_id: number; body_text: string; job_template_id: number | null }
    | undefined;
  if (!row) throw new Error("not_found");

  db.prepare(`UPDATE drafts SET body_text=?, job_template_id=?, updated_at=? WHERE id=?`).run(
    row.body_text,
    row.job_template_id,
    Date.now(),
    row.draft_id,
  );

  return {
    ok: true,
    message_id: row.source_message_rowid,
    draft_id: row.draft_id,
    version_id: row.id,
    text: row.body_text,
    job_template_id: row.job_template_id,
  };
}

export async function runAiDraftV2Once(
  db: Db,
  input: { message_id: number; job_template_id?: number | null; regenerate_from_version_id?: number | null },
): Promise<{
  text: string;
  used_ai: boolean;
  reason: string;
  job_template_id: number | null;
  review_summary: string;
  is_fallback: boolean;
  version_id: number;
}> {
  const message = mustMessage(db, Number(input.message_id));
  const built = await buildDraft({
    db,
    message,
    requestedJobTemplateId:
      Number.isFinite(Number(input.job_template_id)) && Number(input.job_template_id) > 0
        ? Number(input.job_template_id)
        : null,
    regenerateFromVersionId:
      Number.isFinite(Number(input.regenerate_from_version_id)) && Number(input.regenerate_from_version_id) > 0
        ? Number(input.regenerate_from_version_id)
        : null,
  });
  const persisted = persistVersionAndDraft(db, message, built);
  return {
    text: built.text,
    used_ai: !built.is_fallback,
    reason: built.reason,
    job_template_id: built.used_job_template_id,
    review_summary: built.review_summary,
    is_fallback: built.is_fallback,
    version_id: persisted.version_id,
  };
}

export function shouldUseAiDraftV2(): boolean {
  return isFeatureEnabled();
}
