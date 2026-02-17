import type { Db } from "../db";
import { readSettings } from "../settings";
import { detectCandidateIntents } from "./roleFacts";
import { classifyRecipientVisibility } from "./recipientTargeting";
import { matchBestRoleTemplate, type RoleMatchResult, type RoleTemplate } from "./roleMatcher";

const RECRUITING_BACKFILL_META_KEY = "recruiting_lane_backfill_v1_done";
const TOP_AI_MODEL = String(process.env.TOP_AI_MODEL ?? "gpt-5").trim() || "gpt-5";
const TOP_AI_FALLBACK_MODEL = String(process.env.TOP_AI_FALLBACK_MODEL ?? "gpt-4o-mini").trim() || "gpt-4o-mini";
const RECRUITING_AI_MODEL = String(process.env.RECRUITING_LANE_AI_MODEL ?? TOP_AI_MODEL).trim() || TOP_AI_MODEL;
const RECRUITING_AI_FALLBACK_MODEL =
  String(process.env.RECRUITING_LANE_AI_FALLBACK_MODEL ?? TOP_AI_FALLBACK_MODEL).trim() || TOP_AI_FALLBACK_MODEL;
const RECRUITING_AI_TIMEOUT_MS = Math.max(
  1000,
  Math.min(15_000, Number(process.env.RECRUITING_LANE_AI_TIMEOUT_MS ?? 3500) || 3500),
);
const RECRUITING_AI_MIN_CONFIDENCE = Math.max(
  0.5,
  Math.min(0.99, Number(process.env.RECRUITING_LANE_AI_MIN_CONFIDENCE ?? 0.72) || 0.72),
);
const RECRUITING_AI_ENABLED = (() => {
  const raw = String(process.env.RECRUITING_LANE_AI_ENABLED ?? "").trim().toLowerCase();
  if (!raw) return true;
  if (raw === "0" || raw === "false" || raw === "no" || raw === "off") return false;
  return true;
})();

export type RecruitingLane = "recruiting" | "important";

type MessageForLane = {
  id: number;
  account_id: string;
  account_email: string | null;
  subject: string | null;
  from_address: string | null;
  from_name?: string | null;
  to_json: string | null;
  cc_json: string | null;
  headers_json: string | null;
  text_body: string | null;
  category: string;
  is_blocked: number;
  recruiting_label: string | null;
  recruiting_override: string | null;
  recruiting_updated_at: number | null;
};

type RecruitingClassifyInput = {
  message: MessageForLane;
  roleTemplates: RoleTemplate[];
  priorRecruitingFromSender: boolean;
  priorDraftWithJobTemplateFromSender: boolean;
};

export type RecruitingClassifyResult = {
  label: RecruitingLane;
  confidence: number;
  score: number;
  roleScore: number;
  hasRecruitingPhrases: boolean;
  hasSubjectHints: boolean;
  hasSenderHints: boolean;
  hasNegativeSignals: boolean;
  hardGates: string[];
  roleMatch: RoleMatchResult | null;
  intents: string[];
  reasonJson: string;
};

type AiLaneConfirmation = {
  label: RecruitingLane;
  confidence: number;
  reason: string;
};

export type EffectiveLaneInput = {
  recruiting_label?: string | null;
  recruiting_override?: string | null;
};

function parseRecruitingLane(value: unknown): RecruitingLane | null {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (normalized === "recruiting") return "recruiting";
  if (normalized === "important") return "important";
  return null;
}

export function effectiveLane(row: EffectiveLaneInput): RecruitingLane {
  return (
    parseRecruitingLane(row.recruiting_override) ??
    parseRecruitingLane(row.recruiting_label) ??
    "important"
  );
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

function getOpenAIKey(): string {
  const fromSettings = String(readSettings().openai_api_key ?? "").trim();
  if (fromSettings) return fromSettings;
  return String(process.env.OPENAI_API_KEY ?? "").trim();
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

function parseAiLaneConfirmation(text: string): AiLaneConfirmation | null {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  try {
    const obj = JSON.parse(raw.slice(start, end + 1)) as any;
    const label: RecruitingLane = String(obj?.label ?? "").trim().toLowerCase() === "recruiting" ? "recruiting" : "important";
    const confidenceRaw = Number(obj?.confidence ?? NaN);
    const confidence = Number.isFinite(confidenceRaw) ? Math.max(0, Math.min(1, confidenceRaw)) : 0;
    const reason = String(obj?.reason ?? "").trim().slice(0, 220);
    if (confidence <= 0) return null;
    return { label, confidence, reason: reason || "ai_confirmation" };
  } catch {
    return null;
  }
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
        temperature: input.temperature,
        max_output_tokens: input.max_output_tokens,
        input: input.payloadInput,
      }),
      signal: input.signal,
    });
    const data = await r.json().catch(() => null);
    if (r.ok) return { ok: true, data };
    const message = String(data?.error?.message ?? `openai_${r.status}`);
    const code = String(data?.error?.code ?? "");
    const canFallback = i === 0 && shouldRetryWithFallbackModel(r.status, message, code);
    if (!canFallback) return { ok: false, status: r.status, message, code };
  }
  return { ok: false, status: 500, message: "openai_fallback_exhausted", code: "fallback_exhausted" };
}

function hasRecruitingSubjectHints(subject: string): boolean {
  return [
    /^\s*re:/i,
    /\b(role|position|opportunity|opening)\b/i,
    /\b(interested|not interested)\b/i,
    /\bnext steps?\b/i,
    /\bavailability\b/i,
    /\b(job description|jd)\b/i,
    /\b(salary|comp(ensation)?|pay range)\b/i,
    /\b(chat|call|screen|interview)\b/i,
  ].some((re) => re.test(subject));
}

function hasRecruitingSenderHints(fromAddress: string | null, fromName: string | null | undefined): boolean {
  const source = `${String(fromAddress ?? "")} ${String(fromName ?? "")}`.toLowerCase();
  if (!source.trim()) return false;
  return [
    /talent/,
    /recruit/,
    /staffing/,
    /headhunt/,
    /sourc/,
    /hiring/,
    /candidate/,
  ].some((re) => re.test(source));
}

function parseReasonJson(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {}
  return { raw_reason: raw };
}

function loadRoleTemplates(db: Db): RoleTemplate[] {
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

function readMetaValue(db: Db, key: string): string | null {
  const row = db.prepare(`SELECT value FROM meta WHERE key=?`).get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

function writeMetaValue(db: Db, key: string, value: string) {
  db.prepare(
    `INSERT INTO meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
  ).run(key, value);
}

function loadMessageForLane(db: Db, messageId: number, accountEmailHint?: string | null): MessageForLane | null {
  const row = db
    .prepare(
      `SELECT
         m.id, m.account_id, a.email AS account_email, m.subject, m.from_address, m.from_name, m.to_json, m.cc_json,
         m.headers_json, m.text_body, m.category, m.is_blocked,
         m.recruiting_label, m.recruiting_override, m.recruiting_updated_at
       FROM messages m
       LEFT JOIN accounts a ON a.id = m.account_id
       WHERE m.id=?`,
    )
    .get(messageId) as MessageForLane | undefined;
  if (!row) return null;
  if (!row.account_email && accountEmailHint) row.account_email = String(accountEmailHint);
  return row;
}

function hasRecruitingPhrases(text: string): boolean {
  return [
    /\binterested\b/i,
    /\bnot interested\b/i,
    /\bnext steps?\b/i,
    /\bavailability\b/i,
    /\bavailable\b/i,
    /\bchat\b/i,
    /\bcall\b/i,
    /\bphone screen\b/i,
    /\bscreen\b/i,
    /\binterview\b/i,
    /\bcan we (talk|connect)\b/i,
  ].some((re) => re.test(text));
}

function hasNegativeNonRecruitingSignals(text: string): boolean {
  return [
    /\bbilling\b/i,
    /\binvoice\b/i,
    /\breceipt\b/i,
    /\border\b/i,
    /\bpassword reset\b/i,
    /\bsecurity alert\b/i,
    /\bverification code\b/i,
    /\badmin alert\b/i,
    /\bsubscription\b/i,
    /\bpayment\b/i,
    /\bstatement\b/i,
    /\bnewsletter\b/i,
    /\bpromotional\b/i,
    /\bunsubscribe\b/i,
    /\bmanage preferences\b/i,
    /\bview in browser\b/i,
    /\bprivacy policy\b/i,
    /\bterms of service\b/i,
  ].some((re) => re.test(text));
}

function continuitySignals(db: Db, message: MessageForLane): {
  priorRecruitingFromSender: boolean;
  priorDraftWithJobTemplateFromSender: boolean;
} {
  const sender = String(message.from_address ?? "").trim();
  if (!sender) {
    return { priorRecruitingFromSender: false, priorDraftWithJobTemplateFromSender: false };
  }

  const priorRecruiting = db
    .prepare(
      `SELECT 1
       FROM messages
       WHERE id <> ?
         AND account_id=?
         AND lower(coalesce(from_address, ''))=lower(?)
         AND coalesce(recruiting_override, recruiting_label, 'important')='recruiting'
       LIMIT 1`,
    )
    .get(message.id, message.account_id, sender) as { 1: 1 } | undefined;

  const priorDraftTemplate = db
    .prepare(
      `SELECT 1
       FROM drafts d
       JOIN messages m ON m.id = d.source_message_rowid
       WHERE m.id <> ?
         AND m.account_id=?
         AND lower(coalesce(m.from_address, ''))=lower(?)
         AND d.job_template_id IS NOT NULL
       LIMIT 1`,
    )
    .get(message.id, message.account_id, sender) as { 1: 1 } | undefined;

  return {
    priorRecruitingFromSender: Boolean(priorRecruiting),
    priorDraftWithJobTemplateFromSender: Boolean(priorDraftTemplate),
  };
}

export function classifyRecruitingLane(input: RecruitingClassifyInput): RecruitingClassifyResult {
  const message = input.message;
  const accountEmail = String(message.account_email ?? "").trim().toLowerCase();
  const subject = String(message.subject ?? "");
  const body = String(message.text_body ?? "");
  const text = `${subject}\n${body}`;
  const visibility = classifyRecipientVisibility({
    accountEmail,
    to: parseAddressJson(message.to_json),
    cc: parseAddressJson(message.cc_json),
    headers: parseHeadersJson(message.headers_json),
  });

  const hardGates: string[] = [];
  if (message.category !== "mail") hardGates.push("category_not_mail");
  if (visibility !== "direct") hardGates.push(`recipient_${visibility}`);
  if (Number(message.is_blocked) === 1) hardGates.push("sender_blocked");
  if (!accountEmail) hardGates.push("missing_account_email");

  const roleMatch = matchBestRoleTemplate(input.roleTemplates, {
    subject: message.subject,
    textBody: message.text_body,
    fromAddress: message.from_address,
  });
  const intents = detectCandidateIntents(body).map((x) => String(x));
  const hasSubjectHints = hasRecruitingSubjectHints(subject);
  const hasSenderHints = hasRecruitingSenderHints(message.from_address, message.from_name);
  const hasPhraseSignals = hasRecruitingPhrases(text);
  const hasNegativeSignals = hasNegativeNonRecruitingSignals(text);

  let score = 0;
  const scoreSignals: Array<{ key: string; delta: number }> = [];
  const roleScore = Number(roleMatch?.score ?? 0);
  if (roleScore >= 7) {
    score += 0.55;
    scoreSignals.push({ key: "role_match_ge_7", delta: 0.55 });
  } else if (roleScore >= 5) {
    score += 0.4;
    scoreSignals.push({ key: "role_match_ge_5", delta: 0.4 });
  } else if (roleScore >= 3) {
    score += 0.2;
    scoreSignals.push({ key: "role_match_ge_3", delta: 0.2 });
  }

  if (intents.length > 0) {
    score += 0.25;
    scoreSignals.push({ key: "candidate_intents", delta: 0.25 });
    if (intents.length >= 2) {
      score += 0.35;
      scoreSignals.push({ key: "candidate_intents_multi", delta: 0.35 });
    }
  }
  if (hasPhraseSignals) {
    score += 0.2;
    scoreSignals.push({ key: "recruiting_phrases", delta: 0.2 });
  }
  if (hasSubjectHints) {
    score += 0.2;
    scoreSignals.push({ key: "subject_recruiting_hints", delta: 0.2 });
  }
  if (hasSenderHints) {
    score += 0.15;
    scoreSignals.push({ key: "sender_recruiting_hints", delta: 0.15 });
  }
  if (input.priorRecruitingFromSender || input.priorDraftWithJobTemplateFromSender) {
    score += 0.2;
    scoreSignals.push({ key: "sender_continuity", delta: 0.2 });
  }
  if (hasNegativeSignals) {
    score -= 0.55;
    scoreSignals.push({ key: "negative_non_recruiting", delta: -0.55 });
  }

  let label: RecruitingLane = "important";
  let confidence = 0.85;
  if (hardGates.length) {
    label = "important";
    confidence = 0.99;
  } else {
    const hasContinuity = input.priorRecruitingFromSender || input.priorDraftWithJobTemplateFromSender;
    const hasRequiredSignal = roleScore >= 5 || intents.length > 0 || hasPhraseSignals || hasContinuity;
    const hasVeryStrongRecruitingSignal = roleScore >= 7 || intents.length >= 2 || (hasPhraseSignals && hasSubjectHints);
    if (hasNegativeSignals && !hasVeryStrongRecruitingSignal) {
      label = "important";
      confidence = 0.97;
    } else if (score >= 0.75 && hasRequiredSignal) {
      label = "recruiting";
      confidence = Math.max(0.75, Math.min(0.98, 0.65 + score * 0.2));
    } else {
      label = "important";
      confidence = Math.max(0.62, Math.min(0.97, 0.78 + Math.max(0, 0.75 - score) * 0.15));
    }
  }

  const reasonPayload = {
    label,
    confidence,
    score,
    roleScore,
    hasRecruitingPhrases: hasPhraseSignals,
    hasSubjectHints,
    hasSenderHints,
    hasNegativeSignals,
    hardGates,
    hard_gates: hardGates,
    visibility,
    role_match: roleMatch
      ? {
          id: roleMatch.template.id,
          name: roleMatch.template.name,
          score: roleMatch.score,
          reasons: roleMatch.reasons,
          keyword_hits: roleMatch.keyword_hits,
        }
      : null,
    candidate_intents: intents,
    continuity: {
      prior_recruiting_from_sender: input.priorRecruitingFromSender,
      prior_draft_with_job_template_from_sender: input.priorDraftWithJobTemplateFromSender,
    },
    score_signals: scoreSignals,
  };

  return {
    label,
    confidence,
    score,
    roleScore,
    hasRecruitingPhrases: hasPhraseSignals,
    hasSubjectHints,
    hasSenderHints,
    hasNegativeSignals,
    hardGates,
    roleMatch,
    intents,
    reasonJson: JSON.stringify(reasonPayload),
  };
}

function shouldRunAiLaneConfirmation(classified: RecruitingClassifyResult, continuity: {
  priorRecruitingFromSender: boolean;
  priorDraftWithJobTemplateFromSender: boolean;
}): boolean {
  if (!RECRUITING_AI_ENABLED) return false;
  if (classified.hardGates.length > 0) return false;
  const hasContinuity = continuity.priorRecruitingFromSender || continuity.priorDraftWithJobTemplateFromSender;
  const likelyRecruitingSignals =
    classified.roleScore >= 3 ||
    classified.intents.length > 0 ||
    classified.hasRecruitingPhrases ||
    classified.hasSubjectHints ||
    classified.hasSenderHints ||
    hasContinuity;
  if (!likelyRecruitingSignals) return false;
  if (classified.label === "important") return classified.score >= 0.3;
  return classified.confidence < 0.85;
}

async function callOpenAiLaneConfirmation(input: {
  message: MessageForLane;
  classified: RecruitingClassifyResult;
  continuity: { priorRecruitingFromSender: boolean; priorDraftWithJobTemplateFromSender: boolean };
}): Promise<AiLaneConfirmation | null> {
  const apiKey = getOpenAIKey();
  if (!apiKey) return null;

  const roleMatch = input.classified.roleMatch;
  const sys = [
    "You classify whether an email belongs in a recruiting workflow lane.",
    "First evaluate sender + subject for recruiting context.",
    "If likely recruiting, read body to confirm candidate intent.",
    "Classify as recruiting only for direct candidate/recruiter role conversations.",
    "Classify billing/admin/security/newsletter/system traffic as important.",
    "Return strict JSON only: {\"label\":\"recruiting|important\",\"confidence\":0..1,\"reason\":\"short\"}.",
  ].join("\n");

  const user = [
    `Account recipient: ${String(input.message.account_email ?? "")}`,
    `From: ${String(input.message.from_name ?? "")} <${String(input.message.from_address ?? "")}>`,
    `Subject: ${String(input.message.subject ?? "")}`,
    `Body excerpt: ${String(input.message.text_body ?? "").replace(/\s+/g, " ").slice(0, 2200)}`,
    `Heuristic label: ${input.classified.label}`,
    `Heuristic score: ${input.classified.score.toFixed(3)}`,
    `Heuristic confidence: ${input.classified.confidence.toFixed(3)}`,
    `Heuristic intents: ${input.classified.intents.join(", ") || "none"}`,
    `Heuristic role match: ${roleMatch ? `${roleMatch.template.name} (score ${roleMatch.score.toFixed(2)})` : "none"}`,
    `Heuristic hard gates: ${input.classified.hardGates.join(", ") || "none"}`,
    `Prior recruiting thread from sender: ${input.continuity.priorRecruitingFromSender ? "yes" : "no"}`,
    `Prior draft with matched job for sender: ${input.continuity.priorDraftWithJobTemplateFromSender ? "yes" : "no"}`,
  ].join("\n");

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), RECRUITING_AI_TIMEOUT_MS);
  try {
    const out = await postOpenAiResponsesWithFallback({
      apiKey,
      model: RECRUITING_AI_MODEL,
      fallbackModel: RECRUITING_AI_FALLBACK_MODEL,
      temperature: 0,
      max_output_tokens: 120,
      payloadInput: [
        { role: "system", content: [{ type: "input_text", text: sys }] },
        { role: "user", content: [{ type: "input_text", text: user }] },
      ],
      signal: ctrl.signal,
    });
    if (!out.ok) return null;
    return parseAiLaneConfirmation(extractOutputText(out.data));
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function classifyAndPersistRecruitingLaneWithAi(
  db: Db,
  messageId: number,
  context?: { accountEmail?: string | null; roleTemplates?: RoleTemplate[] },
): Promise<{
  message_id: number;
  label: RecruitingLane;
  effective: RecruitingLane;
  override: RecruitingLane | null;
  confidence: number;
  reason_json: string;
  updated_at: number;
} | null> {
  if (!Number.isFinite(messageId) || messageId <= 0) return null;
  const message = loadMessageForLane(db, messageId, context?.accountEmail ?? null);
  if (!message) return null;

  const roleTemplates = context?.roleTemplates ?? loadRoleTemplates(db);
  const continuity = continuitySignals(db, message);
  const classified = classifyRecruitingLane({
    message,
    roleTemplates,
    priorRecruitingFromSender: continuity.priorRecruitingFromSender,
    priorDraftWithJobTemplateFromSender: continuity.priorDraftWithJobTemplateFromSender,
  });

  let finalLabel = classified.label;
  let finalConfidence = classified.confidence;
  let finalReasonJson = classified.reasonJson;
  let aiUsed = false;
  let aiDecision: AiLaneConfirmation | null = null;

  if (shouldRunAiLaneConfirmation(classified, continuity)) {
    aiDecision = await callOpenAiLaneConfirmation({ message, classified, continuity });
    if (aiDecision && aiDecision.confidence >= RECRUITING_AI_MIN_CONFIDENCE) {
      aiUsed = true;
      const shouldPromoteToRecruiting =
        classified.label === "important" &&
        aiDecision.label === "recruiting" &&
        (classified.score >= 0.3 ||
          classified.roleScore >= 3 ||
          classified.intents.length > 0 ||
          classified.hasRecruitingPhrases ||
          continuity.priorRecruitingFromSender ||
          continuity.priorDraftWithJobTemplateFromSender);
      const shouldDemoteToImportant =
        classified.label === "recruiting" &&
        aiDecision.label === "important" &&
        aiDecision.confidence >= 0.9 &&
        classified.roleScore < 5 &&
        classified.intents.length === 0 &&
        !continuity.priorRecruitingFromSender;

      if (shouldPromoteToRecruiting) {
        finalLabel = "recruiting";
        finalConfidence = Math.max(classified.confidence, Math.min(0.98, (classified.confidence + aiDecision.confidence) / 2));
      } else if (shouldDemoteToImportant) {
        finalLabel = "important";
        finalConfidence = Math.max(classified.confidence, Math.min(0.99, aiDecision.confidence));
      }
    }
  }

  const reasonPayload = parseReasonJson(classified.reasonJson);
  reasonPayload.label = finalLabel;
  reasonPayload.confidence = finalConfidence;
  reasonPayload.ai_confirmation = aiDecision
    ? {
        used: aiUsed,
        label: aiDecision.label,
        confidence: aiDecision.confidence,
        reason: aiDecision.reason,
        min_confidence: RECRUITING_AI_MIN_CONFIDENCE,
      }
    : { used: false, reason: "not_run_or_no_result" };
  reasonPayload.final_source = aiUsed ? "heuristic_plus_ai" : "heuristic_only";
  finalReasonJson = JSON.stringify(reasonPayload);

  const now = Date.now();
  db.prepare(
    `UPDATE messages
     SET recruiting_label=?, recruiting_confidence=?, recruiting_reason_json=?, recruiting_updated_at=?
     WHERE id=?`,
  ).run(finalLabel, finalConfidence, finalReasonJson, now, message.id);

  return {
    message_id: message.id,
    label: finalLabel,
    effective: effectiveLane({
      recruiting_label: finalLabel,
      recruiting_override: message.recruiting_override,
    }),
    override: parseRecruitingLane(message.recruiting_override),
    confidence: finalConfidence,
    reason_json: finalReasonJson,
    updated_at: now,
  };
}

export function classifyAndPersistRecruitingLane(
  db: Db,
  messageId: number,
  context?: { accountEmail?: string | null; roleTemplates?: RoleTemplate[] },
): {
  message_id: number;
  label: RecruitingLane;
  effective: RecruitingLane;
  override: RecruitingLane | null;
  confidence: number;
  reason_json: string;
  updated_at: number;
} | null {
  if (!Number.isFinite(messageId) || messageId <= 0) return null;
  const message = loadMessageForLane(db, messageId, context?.accountEmail ?? null);
  if (!message) return null;

  const roleTemplates = context?.roleTemplates ?? loadRoleTemplates(db);
  const continuity = continuitySignals(db, message);
  const classified = classifyRecruitingLane({
    message,
    roleTemplates,
    priorRecruitingFromSender: continuity.priorRecruitingFromSender,
    priorDraftWithJobTemplateFromSender: continuity.priorDraftWithJobTemplateFromSender,
  });
  const now = Date.now();

  db.prepare(
    `UPDATE messages
     SET recruiting_label=?, recruiting_confidence=?, recruiting_reason_json=?, recruiting_updated_at=?
     WHERE id=?`,
  ).run(classified.label, classified.confidence, classified.reasonJson, now, message.id);

  return {
    message_id: message.id,
    label: classified.label,
    effective: effectiveLane({
      recruiting_label: classified.label,
      recruiting_override: message.recruiting_override,
    }),
    override: parseRecruitingLane(message.recruiting_override),
    confidence: classified.confidence,
    reason_json: classified.reasonJson,
    updated_at: now,
  };
}

export function refreshStaleRecruitingLaneLabels(db: Db, jobsClassifierVersion: number, limit = 25): number {
  const version = Number(jobsClassifierVersion);
  if (!Number.isFinite(version) || version <= 0) return 0;
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 25));
  const ids = db
    .prepare(
      `SELECT id
       FROM messages
       WHERE is_blocked=0
         AND coalesce(is_trashed,0)=0
         AND (recruiting_updated_at IS NULL OR recruiting_updated_at < ?)
       ORDER BY date_ms DESC
       LIMIT ?`,
    )
    .all(version, safeLimit) as Array<{ id: number }>;
  if (!ids.length) return 0;

  const roleTemplates = loadRoleTemplates(db);
  let updated = 0;
  for (const row of ids) {
    const out = classifyAndPersistRecruitingLane(db, row.id, { roleTemplates });
    if (out) updated += 1;
  }
  return updated;
}

export function backfillRecruitingLaneOnce(db: Db, limit = 2000): number {
  const existing = readMetaValue(db, RECRUITING_BACKFILL_META_KEY);
  if (existing) return 0;

  const safeLimit = Math.max(1, Math.min(20_000, Number(limit) || 2000));
  const rows = db
    .prepare(
      `SELECT id
       FROM messages
       WHERE is_blocked=0
         AND coalesce(is_trashed,0)=0
       ORDER BY date_ms DESC
       LIMIT ?`,
    )
    .all(safeLimit) as Array<{ id: number }>;

  const roleTemplates = loadRoleTemplates(db);
  let updated = 0;
  for (const row of rows) {
    const out = classifyAndPersistRecruitingLane(db, row.id, { roleTemplates });
    if (out) updated += 1;
  }

  writeMetaValue(
    db,
    RECRUITING_BACKFILL_META_KEY,
    JSON.stringify({
      updated,
      limit: safeLimit,
      done_at: Date.now(),
    }),
  );
  return updated;
}
