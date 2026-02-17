import type { Db } from "../db";

function containsInsensitive(haystack: string, needle: string) {
  return haystack.toLowerCase().includes(needle.toLowerCase());
}

export type JobTemplate = {
  id: number;
  name: string;
  subject_contains: string;
  outgoing_subject: string;
  job_description: string;
  extra_context: string | null;
};

export function createDraftFromTemplate(
  db: Db,
  template: JobTemplate,
  input: {
    message_id: number;
    account_id: string;
    subject: string | null;
    from_address: string | null;
    from_name: string | null;
    text_body: string | null;
  },
) {
  if (!input.from_address) return false;

  const existing = db
    .prepare(`SELECT 1 FROM drafts WHERE source_message_rowid=? AND job_template_id=? LIMIT 1`)
    .get(input.message_id, template.id) as any;
  if (existing) return false;

  const to = [{ address: input.from_address, name: input.from_name ?? undefined }];
  const subj = template.outgoing_subject?.trim()
    ? template.outgoing_subject.trim()
    : `Re: ${input.subject ?? ""}`.trim() || "Re:";

  const snippet = (input.text_body ?? "").trim().slice(0, 1200);
  const jd = template.job_description.trim().slice(0, 1600);
  const extra = (template.extra_context ?? "").trim().slice(0, 800);

  const body = [
    `Hi${input.from_name ? " " + input.from_name : ""},`,
    ``,
    `Thanks for your reply about "${template.name}".`,
    ``,
    jd ? `Role context (from my notes):\n${jd}` : "",
    extra ? `\nExtra context:\n${extra}` : "",
    snippet ? `\nWhat I saw in your email:\n${snippet}` : "",
    ``,
    `If you're interested, can you share:`,
    `1. Your updated resume (if you have one)`,
    `2. Your location + work authorization`,
    `3. Your earliest start date and compensation expectations`,
    ``,
    `Best,`,
    ``,
  ]
    .filter(Boolean)
    .join("\n");

  const now = Date.now();
  db.prepare(
    `INSERT INTO drafts (
       account_id, to_json, subject, body_text, created_at, updated_at, source_message_rowid, job_template_id, status, origin
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft', 'auto_template')`,
  ).run(input.account_id, JSON.stringify(to), subj, body, now, now, input.message_id, template.id);

  return true;
}

export function maybeCreateAutoDraft(db: Db, input: {
  message_id: number;
  account_id: string;
  subject: string | null;
  from_address: string | null;
  from_name: string | null;
  text_body: string | null;
}) {
  if (!input.subject || !input.from_address) return;

  const templates = db
    .prepare(
      `SELECT id, name, subject_contains, outgoing_subject, job_description, extra_context, auto_draft_enabled
       FROM job_templates
       WHERE auto_draft_enabled=1
       ORDER BY created_at DESC`,
    )
    .all() as Array<JobTemplate & { auto_draft_enabled: number }>;

  const match = templates.find((t) => t.subject_contains && containsInsensitive(input.subject ?? "", t.subject_contains));
  if (!match) return;

  void createDraftFromTemplate(db, match, input);
}
