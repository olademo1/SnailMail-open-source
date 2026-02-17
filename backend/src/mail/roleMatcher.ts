export type RoleTemplate = {
  id: number;
  name: string;
  role_title: string | null;
  subject_contains: string;
  outgoing_subject: string;
  role_source_url: string | null;
  job_description: string;
  role_keywords: string | null;
  role_location: string | null;
  role_salary_range: string | null;
  role_work_policy: string | null;
  role_job_link: string | null;
  role_job_pdf_link: string | null;
  role_job_pdf_path: string | null;
  role_job_pdf_name: string | null;
  role_job_pdf_mime: string | null;
  role_interview_process: string | null;
  role_experience?: string | null;
  role_equity?: string | null;
  role_visa_policy?: string | null;
  role_employment_type?: string | null;
  role_hiring_manager?: string | null;
  role_report_to?: string | null;
  role_company_name?: string | null;
  role_company_about?: string | null;
  role_team_size?: string | null;
  role_founded_year?: string | null;
  role_company_website?: string | null;
  role_company_linkedin?: string | null;
  role_total_funding?: string | null;
  role_company_locations?: string | null;
  role_about_team?: string | null;
  role_responsibilities?: string | null;
  role_qualifications?: string | null;
  role_tech_stack?: string | null;
  role_product?: string | null;
  role_benefits?: string | null;
  extra_context: string | null;
  created_at?: number;
};

export type RoleMatchResult = {
  template: RoleTemplate;
  score: number;
  reasons: string[];
  keyword_hits: string[];
};

const TOKEN_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "this",
  "that",
  "role",
  "job",
  "position",
  "team",
  "company",
  "work",
  "you",
  "your",
  "our",
  "about",
  "into",
  "than",
  "less",
  "more",
  "re",
  "fwd",
]);

function includesInsensitive(haystack: string, needle: string): boolean {
  const h = String(haystack ?? "").toLowerCase();
  const n = String(needle ?? "").toLowerCase().trim();
  return !!n && h.includes(n);
}

function parseRoleKeywords(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const values = String(raw)
    .split(/[,\n;]+/g)
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
  return Array.from(new Set(values));
}

function tokenize(value: string | null | undefined): string[] {
  const raw = String(value ?? "")
    .toLowerCase()
    .split(/[^a-z0-9+/#.-]+/g)
    .map((v) => v.trim())
    .filter(Boolean);
  return Array.from(
    new Set(raw.filter((t) => t.length >= 3 && !TOKEN_STOPWORDS.has(t))),
  );
}

function deriveTemplateKeywords(template: RoleTemplate): string[] {
  const chunks = [template.name, template.role_title, template.subject_contains, template.role_keywords]
    .map((v) => String(v ?? "").trim().toLowerCase())
    .filter(Boolean);

  const phraseHints: string[] = [];
  for (const v of chunks.slice(0, 2)) {
    if (v && v.length >= 4 && v.length <= 80) phraseHints.push(v);
    const byDelim = v
      .split(/[|,@()\-–—/:]+/g)
      .map((x) => x.trim())
      .filter((x) => x.length >= 4 && x.length <= 40 && !TOKEN_STOPWORDS.has(x));
    phraseHints.push(...byDelim);
  }
  phraseHints.push(...tokenize(chunks.join(" ")));
  return Array.from(new Set(phraseHints)).slice(0, 40);
}

function senderDomain(fromAddress: string | null | undefined): string {
  const email = String(fromAddress ?? "").trim().toLowerCase();
  const at = email.lastIndexOf("@");
  if (at < 0 || at >= email.length - 1) return "";
  return email.slice(at + 1);
}

function keywordHits(text: string, keywords: string[]): string[] {
  const normalized = String(text ?? "").toLowerCase();
  const hits: string[] = [];
  for (const kw of keywords) {
    if (kw && normalized.includes(kw)) hits.push(kw);
  }
  return Array.from(new Set(hits));
}

function scoreTemplate(
  template: RoleTemplate,
  input: { subject: string | null; textBody: string | null; fromAddress: string | null },
): RoleMatchResult | null {
  const subject = String(input.subject ?? "");
  const body = String(input.textBody ?? "");
  const fromDomain = senderDomain(input.fromAddress);
  const reasons: string[] = [];
  const keywordHitsAll: string[] = [];
  let score = 0;

  const subjectContains = String(template.subject_contains ?? "").trim();
  if (subjectContains && includesInsensitive(subject, subjectContains)) {
    score += 6;
    reasons.push("subject_contains_subject");
  } else if (subjectContains && includesInsensitive(body, subjectContains)) {
    score += 2;
    reasons.push("subject_contains_body");
  }

  const roleName = String(template.name ?? "").trim();
  if (roleName && includesInsensitive(subject, roleName)) {
    score += 5;
    reasons.push("role_name_subject");
  } else if (roleName && includesInsensitive(body, roleName)) {
    score += 3;
    reasons.push("role_name_body");
  }

  const roleTitle = String(template.role_title ?? "").trim();
  if (roleTitle && includesInsensitive(subject, roleTitle)) {
    score += 5;
    reasons.push("role_title_subject");
  } else if (roleTitle && includesInsensitive(body, roleTitle)) {
    score += 3;
    reasons.push("role_title_body");
  }

  const explicitKeywords = parseRoleKeywords(template.role_keywords);
  const derivedKeywords = deriveTemplateKeywords(template).filter((kw) => !explicitKeywords.includes(kw));
  const keywords = Array.from(new Set([...explicitKeywords, ...derivedKeywords]));
  if (keywords.length) {
    const subjectHits = keywordHits(subject, keywords);
    const bodyHits = keywordHits(body, keywords);
    for (const h of subjectHits) keywordHitsAll.push(h);
    for (const h of bodyHits) keywordHitsAll.push(h);

    const explicitSubjectHits = subjectHits.filter((kw) => explicitKeywords.includes(kw));
    const explicitBodyHits = bodyHits.filter((kw) => explicitKeywords.includes(kw));
    const derivedSubjectHits = subjectHits.filter((kw) => !explicitKeywords.includes(kw));
    const derivedBodyHits = bodyHits.filter((kw) => !explicitKeywords.includes(kw));

    const subjectBoost =
      Math.min(6, explicitSubjectHits.length * 2) + Math.min(3, derivedSubjectHits.length * 1.1);
    const bodyBoost =
      Math.min(4, explicitBodyHits.length * 1) + Math.min(3, derivedBodyHits.length * 0.75);

    if (subjectBoost > 0) reasons.push("role_keyword_subject");
    if (bodyBoost > 0) reasons.push("role_keyword_body");
    score += subjectBoost + bodyBoost;

    // Light token-overlap signal for thread replies with changed subject lines.
    const bodyTokens = new Set(tokenize(body));
    const signatureTokens = tokenize(
      `${template.name} ${template.role_title ?? ""} ${template.subject_contains} ${template.role_keywords ?? ""}`,
    );
    if (signatureTokens.length) {
      let overlap = 0;
      for (const t of signatureTokens) {
        if (bodyTokens.has(t)) overlap += 1;
      }
      if (overlap > 0) {
        score += Math.min(2.5, overlap * 0.5);
        reasons.push("thread_token_overlap");
      }
    }

    if (fromDomain) {
      const domainHits = keywords.filter((kw) => kw.length >= 3 && fromDomain.includes(kw));
      if (domainHits.length) {
        score += Math.min(2, domainHits.length * 0.75);
        reasons.push("sender_domain_keyword_overlap");
      }
    }
  }

  if (score <= 0) return null;
  return {
    template,
    score,
    reasons: Array.from(new Set(reasons)),
    keyword_hits: Array.from(new Set(keywordHitsAll)),
  };
}

export function matchBestRoleTemplate(
  templates: RoleTemplate[],
  input: { subject: string | null; textBody: string | null; fromAddress: string | null },
  minScore = 3,
): RoleMatchResult | null {
  let best: RoleMatchResult | null = null;
  for (const t of templates) {
    const scored = scoreTemplate(t, input);
    if (!scored) continue;
    if (!best || scored.score > best.score) {
      best = scored;
    }
  }
  if (!best || best.score < minScore) return null;
  return best;
}

export function isRoleMatchReliable(match: RoleMatchResult | null): boolean {
  if (!match) return false;
  const reasons = new Set(match.reasons);
  if (
    reasons.has("subject_contains_subject") ||
    reasons.has("role_name_subject") ||
    reasons.has("role_title_subject") ||
    reasons.has("subject_contains_body") ||
    reasons.has("role_name_body") ||
    reasons.has("role_title_body")
  ) {
    return true;
  }
  // Allow strong keyword-only matches only when evidence is high.
  if (match.score >= 8 && reasons.has("role_keyword_subject") && match.keyword_hits.length >= 2) {
    return true;
  }
  return false;
}
