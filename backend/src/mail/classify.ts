type Headers = Record<string, string | string[] | undefined>;

function headerGet(headers: Headers, key: string): string | undefined {
  const v = headers[key.toLowerCase()];
  if (!v) return undefined;
  return Array.isArray(v) ? v.join(", ") : v;
}

export const WARMUP_TOKEN = "63613894";

export type MessageCategory = "invitation" | "notification" | "newsletter" | "mail" | "warmup" | "automated";

export type MessageClassification = {
  category: MessageCategory;
  confidence: number;
  reason: string;
  needsAi: boolean;
};

const ROLE_ALIASES = new Set([
  "team",
  "info",
  "support",
  "help",
  "alerts",
  "security",
  "billing",
  "admin",
  "jobs",
  "careers",
]);

const HARD_LOCAL_PATTERNS = ["mailer-daemon", "postmaster", "no-reply", "noreply", "donotreply", "systemgenerated"];
const HARD_DOMAIN_PATTERNS = ["mailer", "postmaster", "bounce"];
const HARD_SUBJECT_PATTERNS = [
  "undeliverable",
  "delivery status notification",
  "mail delivery subsystem",
  "returned to sender",
  "returned mail",
  "failure notice",
  "delivery failure",
  "bounce",
];

const SOFT_NAME_PATTERNS = ["team", "support", "operations", "notifications", "service desk", "community"];
const SOFT_SUBJECT_PATTERNS = ["notification:", "announcement", "digest", "weekly update", "task ready", "status update"];
const NEWSLETTER_SUBJECT_PATTERNS = [
  "newsletter",
  "weekly digest",
  "daily digest",
  "top stories",
  "roundup",
  "in case you missed it",
  "new this week",
];
const NEWSLETTER_BODY_PATTERNS = [
  "unsubscribe",
  "manage preferences",
  "email preferences",
  "view in browser",
  "you are receiving this email",
  "update your preferences",
];
const NOTIFICATION_SUBJECT_PATTERNS = [
  "security alert",
  "verification code",
  "password reset",
  "login alert",
  "new login",
  "invoice",
  "receipt",
  "payment failed",
  "payment successful",
  "statement",
  "order confirmation",
];
const NOTIFICATION_BODY_PATTERNS = [
  "verification code",
  "password reset",
  "security alert",
  "new sign-in",
  "billing statement",
  "payment failed",
  "invoice",
  "receipt",
];

function containsAny(value: string, parts: string[]) {
  for (const p of parts) {
    if (value.includes(p)) return true;
  }
  return false;
}

function addressLocalPart(from: string): string {
  const at = from.lastIndexOf("@");
  if (at <= 0) return from;
  return from.slice(0, at);
}

function addressDomain(from: string): string {
  const at = from.lastIndexOf("@");
  if (at <= 0 || at === from.length - 1) return "";
  return from.slice(at + 1);
}

function splitTokens(input: string): string[] {
  return input
    .split(/[.+_\-@]/g)
    .map((p) => p.trim())
    .filter(Boolean);
}

function containsWarmupToken(input: {
  subject?: string | null;
  from?: string | null;
  messageId?: string | null;
  textBody?: string | null;
  htmlBody?: string | null;
  headers?: Headers;
}): boolean {
  const parts = [
    input.subject ?? "",
    input.from ?? "",
    input.messageId ?? "",
    input.textBody ?? "",
    input.htmlBody ?? "",
  ];
  if (input.headers) {
    for (const [, value] of Object.entries(input.headers)) {
      if (!value) continue;
      parts.push(Array.isArray(value) ? value.join(" ") : String(value));
    }
  }
  const haystack = parts.join("\n").toLowerCase();
  return haystack.includes(WARMUP_TOKEN);
}

function detectAutomatedHard(input: {
  subject: string;
  from: string;
  headers: Headers;
  hasCalendarAttachment: boolean;
}): string | null {
  const from = input.from;
  const subject = input.subject;
  const local = addressLocalPart(from);
  const domain = addressDomain(from);
  const localTokens = splitTokens(local);
  const domainTokens = splitTokens(domain);

  if (containsAny(local, HARD_LOCAL_PATTERNS)) return "sender_localpart_hard_pattern";
  for (const tok of localTokens) {
    if (ROLE_ALIASES.has(tok)) return "sender_localpart_role_alias";
  }
  for (const tok of domainTokens) {
    if (ROLE_ALIASES.has(tok)) return "sender_domain_role_alias";
  }
  if (containsAny(domain, HARD_DOMAIN_PATTERNS)) return "sender_domain_hard_pattern";

  if (containsAny(subject, HARD_SUBJECT_PATTERNS)) return "subject_delivery_or_bounce_signal";

  const autoSubmitted = (headerGet(input.headers, "auto-submitted") ?? "").toLowerCase();
  if (autoSubmitted.includes("auto-generated") || autoSubmitted.includes("auto-replied")) {
    return "header_auto_submitted";
  }

  const precedence = (headerGet(input.headers, "precedence") ?? "").toLowerCase();
  if (precedence.includes("bulk") || precedence.includes("list") || precedence.includes("junk")) {
    return "header_precedence_non_personal";
  }

  if (headerGet(input.headers, "x-autoreply") || headerGet(input.headers, "x-autorespond")) {
    return "header_auto_reply_marker";
  }

  if (!input.hasCalendarAttachment && from.includes("calendar-notification@google.com")) {
    return "calendar_system_notification";
  }

  return null;
}

function detectAutomatedSoft(input: { subject: string; from: string; fromName: string; headers: Headers }): string | null {
  const local = addressLocalPart(input.from);
  const subject = input.subject;
  const fromName = input.fromName;

  if (containsAny(fromName, SOFT_NAME_PATTERNS)) return "sender_name_soft_pattern";
  if (containsAny(subject, SOFT_SUBJECT_PATTERNS)) return "subject_soft_pattern";

  const messageId = (headerGet(input.headers, "message-id") ?? "").toLowerCase();
  if (messageId.includes("mailer") || messageId.includes("bounce")) return "message_id_soft_pattern";

  if (local.length > 24 && /\d/.test(local) && fromName.length === 0) return "sender_localpart_machineish";

  return null;
}

function htmlToSignalText(html: string): string {
  return String(html ?? "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function classifyMessage(input: {
  subject?: string | null;
  from?: string | null;
  fromName?: string | null;
  messageId?: string | null;
  textBody?: string | null;
  htmlBody?: string | null;
  headers: Headers;
  hasCalendarAttachment: boolean;
}): MessageClassification {
  if (
    containsWarmupToken({
      subject: input.subject,
      from: input.from,
      messageId: input.messageId,
      textBody: input.textBody,
      htmlBody: input.htmlBody,
      headers: input.headers,
    })
  ) {
    return { category: "warmup", confidence: 1, reason: "warmup_token", needsAi: false };
  }

  const subject = (input.subject ?? "").toLowerCase();
  const from = (input.from ?? "").toLowerCase();
  const fromName = (input.fromName ?? "").toLowerCase();
  const textBody = String(input.textBody ?? "").toLowerCase();
  const htmlSignalText = htmlToSignalText(String(input.htmlBody ?? ""));
  const content = `${subject}\n${textBody}\n${htmlSignalText}`.slice(0, 14000);

  // Invitations: calendar MIME parts or obvious subject patterns.
  if (
    input.hasCalendarAttachment ||
    subject.includes("invitation") ||
    subject.includes("invite") ||
    subject.includes("interview") ||
    subject.includes("calendar")
  ) {
    return { category: "invitation", confidence: 0.95, reason: "invitation_signal", needsAi: false };
  }

  // Content/type-first newsletter detection.
  const listId = headerGet(input.headers, "list-id");
  const listUnsub = headerGet(input.headers, "list-unsubscribe");
  const hasNewsletterBodySignal = containsAny(content, NEWSLETTER_BODY_PATTERNS);
  const hasNewsletterSubjectSignal = containsAny(subject, NEWSLETTER_SUBJECT_PATTERNS);
  if (listId || listUnsub || (hasNewsletterSubjectSignal && hasNewsletterBodySignal)) {
    return { category: "newsletter", confidence: 0.97, reason: "newsletter_content_signal", needsAi: false };
  }

  // Content/type-first notification detection.
  const hasNotificationSubject = containsAny(subject, NOTIFICATION_SUBJECT_PATTERNS);
  const hasNotificationBody = containsAny(content, NOTIFICATION_BODY_PATTERNS);
  if (hasNotificationSubject || hasNotificationBody) {
    return { category: "notification", confidence: 0.94, reason: "notification_content_signal", needsAi: false };
  }

  // Sender-based fallback only when content is weak.
  if (from.includes("newsletter") || from.includes("marketing")) {
    return {
      category: hasNewsletterBodySignal ? "newsletter" : "notification",
      confidence: hasNewsletterBodySignal ? 0.9 : 0.72,
      reason: hasNewsletterBodySignal ? "sender_marketing_plus_content" : "sender_marketing_weak_content",
      needsAi: !hasNewsletterBodySignal,
    };
  }
  if (from.includes("no-reply") || from.includes("noreply") || from.includes("donotreply") || from.includes("notifications")) {
    return { category: "notification", confidence: 0.78, reason: "sender_notification_fallback", needsAi: true };
  }

  const hard = detectAutomatedHard({
    subject,
    from,
    headers: input.headers,
    hasCalendarAttachment: input.hasCalendarAttachment,
  });
  if (hard) {
    return { category: "automated", confidence: 0.98, reason: hard, needsAi: false };
  }

  // Ambiguous metadata: ask AI only for mail vs automated decision.
  const soft = detectAutomatedSoft({ subject, from, fromName, headers: input.headers });
  if (soft) {
    // Strict default remains automated; AI can promote to "mail" if high confidence.
    return { category: "automated", confidence: 0.55, reason: soft, needsAi: true };
  }

  return { category: "mail", confidence: 0.9, reason: "default_mail", needsAi: false };
}
