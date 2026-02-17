export type RecipientVisibility = "direct" | "cc" | "bcc_likely" | "unknown";

type AddressLike = {
  address?: unknown;
  name?: unknown;
  value?: unknown;
};

function normalizeEmail(value: unknown): string | null {
  const raw = String(value ?? "").trim().toLowerCase();
  if (!raw || !raw.includes("@")) return null;
  const cleaned = raw.replace(/^mailto:/i, "");
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cleaned) ? cleaned : null;
}

function dedupe(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

function extractEmailsFromText(input: unknown): string[] {
  const text = String(input ?? "");
  if (!text.trim()) return [];
  const out: string[] = [];
  const re = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
  let match: RegExpExecArray | null = null;
  while ((match = re.exec(text))) {
    const email = normalizeEmail(match[0]);
    if (email) out.push(email);
  }
  return dedupe(out);
}

function extractEmailsFromAddressInput(input: unknown): string[] {
  if (!input) return [];

  if (typeof input === "string") {
    return extractEmailsFromText(input);
  }

  if (Array.isArray(input)) {
    const all: string[] = [];
    for (const item of input) {
      all.push(...extractEmailsFromAddressInput(item));
    }
    return dedupe(all);
  }

  if (typeof input === "object") {
    const obj = input as AddressLike;
    const direct = normalizeEmail(obj.address);
    if (direct) return [direct];

    if (obj.value) return extractEmailsFromAddressInput(obj.value);
    return extractEmailsFromText(obj);
  }

  return [];
}

function headerValue(headers: Record<string, unknown>, key: string): string {
  const v = headers[key.toLowerCase()];
  if (!v) return "";
  return Array.isArray(v) ? v.map((x) => String(x ?? "")).join("\n") : String(v);
}

function parseHeaders(input: unknown): Record<string, unknown> {
  if (!input) return {};
  if (typeof input === "string") {
    try {
      const parsed = JSON.parse(input) as unknown;
      return parseHeaders(parsed);
    } catch {
      return {};
    }
  }
  if (typeof input !== "object" || Array.isArray(input)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    out[String(k).toLowerCase()] = v;
  }
  return out;
}

export function classifyRecipientVisibility(input: {
  accountEmail: string;
  to: unknown;
  cc: unknown;
  headers?: unknown;
}): RecipientVisibility {
  const accountEmail = normalizeEmail(input.accountEmail);
  if (!accountEmail) return "unknown";

  const to = extractEmailsFromAddressInput(input.to);
  if (to.includes(accountEmail)) return "direct";

  const cc = extractEmailsFromAddressInput(input.cc);
  if (cc.includes(accountEmail)) return "cc";

  const headers = parseHeaders(input.headers);
  const deliverySignals = [
    headerValue(headers, "delivered-to"),
    headerValue(headers, "x-original-to"),
    headerValue(headers, "envelope-to"),
    headerValue(headers, "x-envelope-to"),
    headerValue(headers, "received"),
  ]
    .join("\n")
    .toLowerCase();

  if (deliverySignals.includes(accountEmail)) return "bcc_likely";
  return "unknown";
}

