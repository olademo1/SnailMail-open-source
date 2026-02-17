import { readSettings } from "../settings";

type Headers = Record<string, string | string[] | undefined>;

export type HumanClassifierLabel = "mail" | "automated";

export type HumanClassifierResult = {
  label: HumanClassifierLabel;
  confidence: number;
  reason: string;
  accepted: boolean;
};

type HumanFilterConfig = {
  enabled: boolean;
  model: string;
  fallbackModel: string;
  timeoutMs: number;
  minConfidence: number;
  maxPerSync: number;
  apiKey: string;
};

function parseFlag(v: string | undefined, fallback: boolean) {
  if (typeof v !== "string" || !v.trim()) return fallback;
  const normalized = v.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on") return true;
  if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off") return false;
  return fallback;
}

function parseNum(v: string | undefined, fallback: number, min: number, max: number) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function clamp01(n: number) {
  return Math.max(0, Math.min(1, n));
}

function getOpenAIKey() {
  const fromSettings = String(readSettings().openai_api_key ?? "").trim();
  if (fromSettings) return fromSettings;
  return String(process.env.OPENAI_API_KEY ?? "").trim();
}

function getConfig(): HumanFilterConfig {
  const apiKey = getOpenAIKey();
  const enabled = parseFlag(process.env.HUMAN_FILTER_AI_ENABLED, Boolean(apiKey));
  const topModel = String(process.env.TOP_AI_MODEL ?? "gpt-5").trim() || "gpt-5";
  const topFallback = String(process.env.TOP_AI_FALLBACK_MODEL ?? "gpt-4o-mini").trim() || "gpt-4o-mini";
  const model = String(process.env.HUMAN_FILTER_AI_MODEL ?? topModel).trim() || topModel;
  const fallbackModel = String(process.env.HUMAN_FILTER_AI_FALLBACK_MODEL ?? topFallback).trim() || topFallback;
  const timeoutMs = parseNum(process.env.HUMAN_FILTER_AI_TIMEOUT_MS, 3500, 1000, 15000);
  const minConfidence = clamp01(parseNum(process.env.HUMAN_FILTER_AI_CONFIDENCE_MIN, 0.7, 0, 1));
  const maxPerSync = Math.floor(parseNum(process.env.HUMAN_FILTER_AI_MAX_PER_SYNC, 20, 0, 500));
  return { enabled, model, fallbackModel, timeoutMs, minConfidence, maxPerSync, apiKey };
}

export function getHumanFilterAiMaxPerSync() {
  return getConfig().maxPerSync;
}

function headerGet(headers: Headers, key: string): string {
  const v = headers[key.toLowerCase()];
  if (!v) return "";
  return Array.isArray(v) ? v.join(", ") : String(v);
}

function pickHeaders(headers: Headers | undefined): Record<string, string> {
  const h = headers ?? {};
  return {
    "auto-submitted": headerGet(h, "auto-submitted"),
    precedence: headerGet(h, "precedence"),
    "list-id": headerGet(h, "list-id"),
    "list-unsubscribe": headerGet(h, "list-unsubscribe"),
    "message-id": headerGet(h, "message-id"),
  };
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

function parseClassifierOutput(text: string): { label: HumanClassifierLabel; confidence: number; reason: string } | null {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  try {
    const obj = JSON.parse(raw.slice(start, end + 1)) as any;
    const label: HumanClassifierLabel = String(obj?.label ?? "").trim().toLowerCase() === "mail" ? "mail" : "automated";
    const confidence = clamp01(Number(obj?.confidence ?? 0));
    const reason = String(obj?.reason ?? "").trim().slice(0, 200) || "ai_classification";
    return { label, confidence, reason };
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

export async function classifyHumanVsAutomated(input: {
  fromAddress?: string | null;
  fromName?: string | null;
  subject?: string | null;
  headers?: Headers;
}): Promise<HumanClassifierResult | null> {
  const cfg = getConfig();
  if (!cfg.enabled || !cfg.apiKey) return null;

  const selectedHeaders = pickHeaders(input.headers);

  const sys = [
    "You classify whether an email is human-origin outreach or automated/system-origin.",
    "Use only sender metadata, subject, and selected transport/list headers.",
    "Return strict JSON only: {\"label\":\"mail|automated\",\"confidence\":0..1,\"reason\":\"short\"}.",
    "Choose 'mail' only when confident a human intentionally wrote/reached out.",
  ].join("\n");

  const user = [
    `From address: ${String(input.fromAddress ?? "")}`,
    `From name: ${String(input.fromName ?? "")}`,
    `Subject: ${String(input.subject ?? "")}`,
    `auto-submitted: ${selectedHeaders["auto-submitted"]}`,
    `precedence: ${selectedHeaders.precedence}`,
    `list-id: ${selectedHeaders["list-id"]}`,
    `list-unsubscribe: ${selectedHeaders["list-unsubscribe"]}`,
    `message-id: ${selectedHeaders["message-id"]}`,
  ].join("\n");

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
  try {
    const out = await postOpenAiResponsesWithFallback({
      apiKey: cfg.apiKey,
      model: cfg.model,
      fallbackModel: cfg.fallbackModel,
      temperature: 0,
      max_output_tokens: 120,
      payloadInput: [
        { role: "system", content: [{ type: "input_text", text: sys }] },
        { role: "user", content: [{ type: "input_text", text: user }] },
      ],
      signal: ctrl.signal,
    });
    if (!out.ok) return null;
    const text = extractOutputText(out.data);
    const parsed = parseClassifierOutput(text);
    if (!parsed) return null;
    return {
      label: parsed.label,
      confidence: parsed.confidence,
      reason: parsed.reason,
      accepted: parsed.confidence >= cfg.minConfidence,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
