const FETCH_TIMEOUT_MS = 10_000;
const MAX_TEXT_LEN = 24_000;
const TOP_AI_MODEL = String(process.env.TOP_AI_MODEL ?? "gpt-5").trim() || "gpt-5";
const TOP_AI_FALLBACK_MODEL = String(process.env.TOP_AI_FALLBACK_MODEL ?? "gpt-4o-mini").trim() || "gpt-4o-mini";
const JOB_PREFILL_AI_MODEL = String(process.env.JOB_PREFILL_AI_MODEL ?? TOP_AI_MODEL).trim() || TOP_AI_MODEL;
const JOB_PREFILL_AI_FALLBACK_MODEL =
  String(process.env.JOB_PREFILL_AI_FALLBACK_MODEL ?? TOP_AI_FALLBACK_MODEL).trim() || TOP_AI_FALLBACK_MODEL;

type ExtractedFields = {
  role_location: string | null;
  role_salary_range: string | null;
  role_work_policy: string | null;
  role_interview_process: string | null;
  role_experience: string | null;
  role_equity: string | null;
  role_visa_policy: string | null;
  role_employment_type: string | null;
  role_hiring_manager: string | null;
  role_report_to: string | null;
  role_company_name: string | null;
  role_company_about: string | null;
  role_team_size: string | null;
  role_founded_year: string | null;
  role_company_website: string | null;
  role_company_linkedin: string | null;
  role_total_funding: string | null;
  role_company_locations: string | null;
  role_about_team: string | null;
  role_tech_stack: string | null;
  role_product: string | null;
  role_benefits: string | null;
  job_description: string | null;
  role_keywords: string | null;
  extra_context: string | null;
  name_hint: string | null;
  subject_contains_hint: string | null;
  role_about_company: string | null;
  role_responsibilities: string | null;
  role_qualifications: string | null;
};

export type JobPrefillResult = {
  source_url: string;
  role_job_link: string;
  role_location: string | null;
  role_salary_range: string | null;
  role_work_policy: string | null;
  role_interview_process: string | null;
  role_experience: string | null;
  role_equity: string | null;
  role_visa_policy: string | null;
  role_visa_sponsorship: string | null;
  role_employment_type: string | null;
  role_full_time_position: string | null;
  role_hiring_manager: string | null;
  role_report_to: string | null;
  role_company_name: string | null;
  role_company_about: string | null;
  role_team_size: string | null;
  role_founded_year: string | null;
  role_company_website: string | null;
  role_website: string | null;
  role_company_linkedin: string | null;
  role_linkedin: string | null;
  role_total_funding: string | null;
  role_company_locations: string | null;
  role_about_team: string | null;
  role_tech_stack: string | null;
  role_product: string | null;
  role_benefits: string | null;
  role_about_company: string | null;
  role_responsibilities: string | null;
  role_qualifications: string | null;
  job_description: string;
  role_keywords: string | null;
  extra_context: string | null;
  name_hint: string | null;
  subject_contains_hint: string | null;
  confidence: number;
  notes: string[];
};

function normalizeSpace(value: string): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function normalizeRangeDashes(value: string): string {
  return String(value ?? "")
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2212]/g, "-")
    .replace(/\u00A0/g, " ");
}

function sanitizeField(value: string | null | undefined, max = 260): string | null {
  const v = normalizeSpace(String(value ?? ""));
  if (!v) return null;
  return v.slice(0, max);
}

function sanitizeParagraph(value: string | null | undefined, max = 1200): string | null {
  const lines = String(value ?? "")
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => normalizeSpace(line))
    .filter(Boolean);
  if (!lines.length) return null;
  const joined = lines.join("\n");
  return joined.slice(0, max);
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n) || 0))
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCharCode(parseInt(hex, 16) || 0));
}

function htmlToText(html: string): { title: string | null; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const rawTitle = titleMatch ? decodeHtmlEntities(titleMatch[1]) : "";

  const noScripts = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ");

  const spaced = noScripts
    .replace(/<(br|\/p|\/div|\/li|\/h\d|\/section|\/article|\/tr)[^>]*>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ");

  const plain = decodeHtmlEntities(spaced.replace(/<[^>]+>/g, " "));
  const lines = plain
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => normalizeSpace(line))
    .filter((line) => line.length >= 2);

  return {
    title: sanitizeField(rawTitle, 220),
    text: lines.join("\n").slice(0, MAX_TEXT_LEN),
  };
}

function htmlFragmentToText(html: string, max = 2200): string | null {
  const raw = String(html ?? "").trim();
  if (!raw) return null;
  const spaced = raw
    .replace(/<(br|\/p|\/div|\/li|\/h\d|\/section|\/article|\/tr)[^>]*>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ");
  const plain = decodeHtmlEntities(spaced.replace(/<[^>]+>/g, " "));
  const lines = plain
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => normalizeSpace(line))
    .filter((line) => line.length >= 2);
  if (!lines.length) return null;
  return lines.join("\n").slice(0, max);
}

function toNonEmptyLines(text: string | null | undefined): string[] {
  return String(text ?? "")
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => normalizeSpace(line))
    .filter(Boolean);
}

function extractSectionByHeading(
  lines: string[],
  headingPatterns: RegExp[],
  allHeadingPatterns: RegExp[],
  maxLines = 24,
  maxChars = 1800,
): string | null {
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (headingPatterns.some((p) => p.test(lines[i]))) {
      start = i;
      break;
    }
  }
  if (start < 0) return null;

  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    if (allHeadingPatterns.some((p) => p.test(line))) break;
    out.push(line);
    if (out.length >= maxLines) break;
    if (out.join("\n").length >= maxChars) break;
  }
  if (!out.length) return null;
  return sanitizeParagraph(out.join("\n"), maxChars);
}

function formatProcessSteps(sectionText: string | null): string | null {
  const lines = toNonEmptyLines(sectionText)
    .map((line) => line.replace(/^\s*\d+\s*[.)-]?\s*/, "").trim())
    .filter(Boolean);
  if (!lines.length) return null;
  return sanitizeField(lines.slice(0, 6).join(" -> "), 420);
}

function extractParaformInterviewFromHtml(pageHtml: string): string | null {
  const html = String(pageHtml ?? "");
  if (!html) return null;
  const headingIdx = html.search(/>\s*Interview process\s*</i);
  if (headingIdx < 0) return null;
  const slice = html.slice(headingIdx, headingIdx + 8000);
  const stopIdx = slice.search(/>\s*(About\s+|Apply|Team size|Website|LinkedIn|Total funding|Company locations)\s*</i);
  const segment = stopIdx > 0 ? slice.slice(0, stopIdx) : slice;
  const text = htmlFragmentToText(segment, 1600);
  if (!text) return null;
  const cleaned = toNonEmptyLines(text)
    .map((line) => line.replace(/^\s*\d+\s*[.)-]?\s*/, "").trim())
    .filter(
      (line) =>
        !/^interview process$/i.test(line) &&
        !/^(team size|founded|website|linkedin|total funding|company locations)$/i.test(line),
    );
  if (!cleaned.length) return null;
  return sanitizeField(cleaned.slice(0, 6).join(" -> "), 420);
}

function pickFirstMatch(text: string, patterns: RegExp[], max = 200): string | null {
  for (const p of patterns) {
    const m = text.match(p);
    const val = m?.[1] ?? m?.[0] ?? "";
    const s = sanitizeField(val, max);
    if (s) return s;
  }
  return null;
}

function cleanTitle(title: string | null): string | null {
  const t = sanitizeField(title, 120);
  if (!t) return null;
  const noComments = t.replace(/<!--[\s\S]*?-->/g, " ").replace(/\s+/g, " ").trim();
  const primary = noComments
    .split(/[|\-•·]/)
    .map((s) => sanitizeField(s, 120))
    .find(Boolean);
  return primary ?? noComments;
}

function inferKeywords(title: string | null, text: string): string | null {
  const bag = `${title ?? ""} ${text}`.toLowerCase();
  const tokens = bag
    .split(/[^a-z0-9+/#.-]+/g)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && t.length <= 28);

  const stop = new Set([
    "the",
    "and",
    "for",
    "are",
    "you",
    "our",
    "your",
    "with",
    "from",
    "that",
    "this",
    "have",
    "will",
    "about",
    "what",
    "when",
    "where",
    "work",
    "team",
    "role",
    "job",
    "jobs",
    "search",
    "careers",
    "career",
    "position",
    "positions",
    "page",
    "more",
    "join",
    "life",
    "etc",
    "with",
    "years",
    "year",
    "experience",
    "description",
    "responsibilities",
    "requirements",
    "company",
    "apply",
    "remote",
  ]);

  const freq = new Map<string, number>();
  for (const token of tokens) {
    if (stop.has(token)) continue;
    freq.set(token, (freq.get(token) ?? 0) + 1);
  }

  const fromFreq = Array.from(freq.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([t]) => t);

  if (!fromFreq.length) return null;
  return fromFreq.join(", ");
}

function collectRoleKeywords(tokens: Array<string | null | undefined>, fallbackText: string): string | null {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const normalized = normalizeSpace(String(token ?? "")).toLowerCase();
    if (!normalized || normalized.length < 2 || normalized.length > 48) continue;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= 10) break;
  }
  if (out.length) return out.join(", ");
  return sanitizeField(inferKeywords(null, fallbackText), 240);
}

function parseExperienceRange(value: string | null | undefined): { min: string; max: string } | null {
  const text = normalizeRangeDashes(String(value ?? ""));
  if (!text) return null;
  const patterns = [
    /\b(\d{1,2})\s*(?:-|to)\s*(\d{1,2})\s*years?(?:\s+of\s+experience)?\b/i,
    /\b(\d{1,2})\s*(?:-|to)\s*(\d{1,2})\s*y(?:rs?|ears?)\b/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (!match) continue;
    const min = sanitizeField(match[1], 12);
    const max = sanitizeField(match[2], 12);
    if (min && max) return { min, max };
  }
  return null;
}

function stripLeadingExperienceRange(value: string | null | undefined): string | null {
  const raw = normalizeRangeDashes(String(value ?? ""));
  if (!raw) return null;
  const stripped = raw
    .replace(
      /^\s*(?:[-*•]+\s*)?(?:\d{1,2}\s*(?:-|to)\s*\d{1,2}\s*years?(?:\s+of\s+experience)?|\d{1,2}\+?\s*years?(?:\s+of\s+experience)?)\s*(?:[-,:])?\s*/i,
      "",
    )
    .trim();
  return sanitizeField(stripped, 260);
}

function cleanExperienceDetail(value: string | null | undefined): string | null {
  const raw = normalizeRangeDashes(String(value ?? ""));
  if (!raw) return null;
  const withoutExtraRanges = raw
    .replace(
      /\b(?:range\s*(?:is|:)?\s*)?\d{1,2}\s*(?:-|to)\s*\d{1,2}\s*years?(?:\s+of\s+experience)?\b[^.;\n]*/gi,
      "",
    )
    .replace(/^\s*[-,:;]+\s*/, "")
    .replace(/\s*[-,:;]+\s*$/, "")
    .replace(/\s+([.,;:])/g, "$1")
    .replace(/[.,;:]+$/g, "")
    .trim();
  return sanitizeField(withoutExtraRanges, 260);
}

function normalizeExperienceSummary(value: string | null | undefined, fallbackText?: string): string | null {
  const normalized = normalizeRangeDashes(String(value ?? ""));
  const range = parseExperienceRange(normalized) ?? parseExperienceRange(String(fallbackText ?? ""));
  const detail = cleanExperienceDetail(stripLeadingExperienceRange(normalized));
  if (range) {
    return sanitizeField(
      [`${range.min}-${range.max} years of experience`, detail].filter(Boolean).join(detail ? " - " : ""),
      320,
    );
  }
  return sanitizeField(normalized, 320);
}

function formatUsdRange(
  lowerRaw: unknown,
  upperRaw: unknown,
  currencyRaw: unknown,
  fallbackRaw: unknown,
): string | null {
  const fallback = sanitizeField(typeof fallbackRaw === "string" ? fallbackRaw : null, 140);
  const lower = Number(lowerRaw);
  const upper = Number(upperRaw);
  const currency = String(currencyRaw ?? "").toUpperCase();

  const asCompact = (n: number): string => {
    if (!Number.isFinite(n) || n <= 0) return "";
    if (n >= 1000 && n % 1000 === 0) return `$${Math.round(n / 1000)}K`;
    return `$${Math.round(n).toLocaleString("en-US")}`;
  };

  if (Number.isFinite(lower) && lower > 0 && Number.isFinite(upper) && upper > 0) {
    const text = `${asCompact(lower)} - ${asCompact(upper)}`;
    if (currency && currency !== "USD") return `${text} ${currency}`;
    return text;
  }
  if (Number.isFinite(lower) && lower > 0) {
    const text = `${asCompact(lower)}+`;
    if (currency && currency !== "USD") return `${text} ${currency}`;
    return text;
  }
  return fallback;
}

function extractSectionLines(
  lines: string[],
  startPatterns: RegExp[],
  stopPatterns: RegExp[],
  maxLines = 16,
  maxChars = 1500,
): string | null {
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (startPatterns.some((p) => p.test(line))) {
      start = i;
      break;
    }
  }
  if (start < 0) return null;

  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    if (stopPatterns.some((p) => p.test(line))) break;

    // Skip repeated title/meta noise directly after the heading.
    if (
      out.length === 0 &&
      /\b(full-time|part-time|contract|on-site|onsite|hybrid|remote|salary|equity|location|team size|founded)\b/i.test(line)
    ) {
      continue;
    }

    out.push(line);
    if (out.length >= maxLines) break;
    if (out.join("\n").length >= maxChars) break;
  }

  if (!out.length) return null;
  return out.join("\n");
}

function trimBulletPrefix(line: string): string {
  return String(line ?? "").replace(/^\s*(?:[-*•]+|\d+[.)])\s*/, "").trim();
}

function normalizeSectionBody(value: string | null | undefined, maxLines = 8, maxChars = 520): string | null {
  const lines = String(value ?? "")
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => trimBulletPrefix(line))
    .filter(Boolean)
    .filter((line) => line.length >= 2);
  if (!lines.length) return null;
  const kept = lines.slice(0, maxLines);
  const compact = kept.join("\n");
  return compact.slice(0, maxChars);
}

function buildStructuredRoleDescription(input: {
  overview?: string | null;
  responsibilities?: string | null;
  qualifications?: string | null;
  aboutCompany?: string | null;
  interviewProcess?: string | null;
}): string | null {
  const overview = normalizeSectionBody(input.overview, 7, 550);
  const responsibilities = normalizeSectionBody(input.responsibilities, 8, 520);
  const qualifications = normalizeSectionBody(input.qualifications, 8, 520);
  const aboutCompany = normalizeSectionBody(input.aboutCompany, 6, 420);
  const interviewProcess = normalizeSectionBody(input.interviewProcess, 6, 360);

  const sections: string[] = [];
  if (overview) sections.push(`Role overview:\n${overview}`);
  if (responsibilities) sections.push(`What you'll own:\n${responsibilities}`);
  if (qualifications) sections.push(`Qualifications:\n${qualifications}`);
  if (aboutCompany) sections.push(`About company:\n${aboutCompany}`);
  if (interviewProcess) sections.push(`Interview process:\n${interviewProcess}`);

  if (!sections.length) return null;
  return sanitizeParagraph(sections.join("\n\n"), 1400);
}

function extractParaformInitialRoleData(pageHtml: string): Record<string, unknown> | null {
  const html = String(pageHtml ?? "");
  if (!html) return null;
  const nextDataMatch = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/i);
  if (!nextDataMatch) return null;
  try {
    const parsed = JSON.parse(nextDataMatch[1]) as unknown;
    const root = asRecord(parsed);
    const props = asRecord(root?.props);
    const pageProps = asRecord(props?.pageProps);
    const role = asRecord(pageProps?.initialRoleData);
    if (!role) return null;
    return role;
  } catch {
    return null;
  }
}

function extractParaformFields(input: {
  sourceUrl: string;
  pageHtml: string;
  pageText: string;
}): Partial<ExtractedFields> | null {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(input.sourceUrl);
  } catch {
    return null;
  }
  if (!/paraform\.com$/i.test(parsedUrl.hostname)) return null;
  if (!/^\/share\//i.test(parsedUrl.pathname)) return null;

  const role = extractParaformInitialRoleData(input.pageHtml);
  if (!role) return null;

  const company = asRecord(role.company);
  const hiringManager = asRecord(asRecord(role.hiring_manager)?.user);

  const name = sanitizeField(typeof role.name === "string" ? role.name : null, 120);
  const roleDescriptionHtml = typeof role.description === "string" ? role.description : "";
  const roleDescriptionText = htmlFragmentToText(roleDescriptionHtml, 7200);
  const roleDescriptionLines = toNonEmptyLines(roleDescriptionText);
  const pageLines = toNonEmptyLines(input.pageText);
  const sectionHeadings = [
    /^about this role$/i,
    /^projects to tackle$/i,
    /^about the team$/i,
    /^role responsibilities$/i,
    /^tech stack$/i,
    /^the product$/i,
    /^interview process$/i,
    /^about\s+(?!this role$|the team$).+/i,
    /^(?:\d+\s*-\s*\d+\s*years of experience|years of experience)$/i,
    /^salary$/i,
    /^equity$/i,
    /^visa sponsorship/i,
    /^(on-site|onsite|remote|hybrid)\s+work policy$/i,
    /^full-time position$/i,
    /^location$/i,
    /^report to$/i,
    /^team size$/i,
    /^founded$/i,
    /^website$/i,
    /^linkedin$/i,
    /^total funding$/i,
    /^company locations$/i,
  ];
  const descBullets = roleDescriptionLines
    .filter((line) => /^\s*[-*•]/.test(line))
    .map((line) => trimBulletPrefix(line))
    .filter(Boolean);
  const responsibilitiesFromStructured = Array.isArray(role.responsibilities)
    ? role.responsibilities.map((v) => sanitizeField(String(v ?? ""), 280)).filter(Boolean).join("\n")
    : null;
  const responsibilitiesFromSections =
    extractSectionByHeading(
      roleDescriptionLines,
      [/^role responsibilities$/i, /^projects to tackle$/i, /^what will you be doing\??$/i],
      sectionHeadings,
      24,
      2400,
    ) ?? null;
  const aboutTeam =
    extractSectionByHeading(roleDescriptionLines, [/^about the team$/i], sectionHeadings, 24, 2200) ?? null;
  const techStack =
    extractSectionByHeading(roleDescriptionLines, [/^tech stack$/i], sectionHeadings, 20, 2000) ?? null;
  const product =
    extractSectionByHeading(roleDescriptionLines, [/^the product$/i], sectionHeadings, 24, 2600) ?? null;
  const benefits =
    extractSectionByHeading(roleDescriptionLines, [/^employee benefits$/i, /^benefits$/i], sectionHeadings, 20, 2200) ?? null;

  const roleLocations = Array.isArray(role.locations)
    ? role.locations.map((v) => sanitizeField(String(v ?? ""), 80)).filter(Boolean)
    : [];
  const companyLocations = Array.isArray(company?.locations)
    ? company.locations.map((v) => sanitizeField(String(v ?? ""), 80)).filter(Boolean)
    : [];
  const location = sanitizeField(
    (roleLocations[0] as string | undefined) ??
      (companyLocations[0] as string | undefined) ??
      (typeof role.workPlaceText === "string" ? role.workPlaceText : null),
    140,
  );

  const workPolicyLabel = sanitizeField(typeof role.workplaceType === "string" ? role.workplaceType : null, 80);
  const workPolicyDetails = sanitizeField(typeof role.workPlaceText === "string" ? role.workPlaceText : null, 200);
  const workPolicy = sanitizeField(
    [workPolicyLabel, workPolicyDetails].filter(Boolean).join(workPolicyLabel && workPolicyDetails ? " - " : ""),
    220,
  );

  const yearsFromPageText = parseExperienceRange(input.pageText);
  const yearsFromDescription = parseExperienceRange(roleDescriptionText);
  const yearsFromExperienceInfo = parseExperienceRange(typeof role.experience_info === "string" ? role.experience_info : null);
  const fallbackYears = yearsFromPageText ?? yearsFromDescription ?? yearsFromExperienceInfo;
  const experienceMinRaw =
    typeof role.years_experience_min === "string" || typeof role.years_experience_min === "number"
      ? String(role.years_experience_min)
      : fallbackYears?.min ?? null;
  const experienceMaxRaw =
    typeof role.years_experience_max === "string" || typeof role.years_experience_max === "number"
      ? String(role.years_experience_max)
      : fallbackYears?.max ?? null;
  const experienceMin = sanitizeField(experienceMinRaw, 12);
  const experienceMax = sanitizeField(experienceMaxRaw, 12);
  const experienceInfo = sanitizeField(
    normalizeRangeDashes(String(typeof role.experience_info === "string" ? role.experience_info : "")),
    260,
  );
  const experienceRangeText =
    experienceMin && experienceMax ? sanitizeField(`${experienceMin}-${experienceMax} years of experience`, 120) : null;
  const experienceInfoDetail =
    experienceRangeText && experienceInfo ? stripLeadingExperienceRange(experienceInfo) : experienceInfo;
  const experienceSummary =
    sanitizeField(
      [experienceRangeText, experienceInfoDetail]
        .filter(Boolean)
        .join(" - "),
      320,
    ) ??
    experienceInfo;

  const equity = sanitizeField(typeof role.equity === "string" ? role.equity : null, 160);
  const visa = sanitizeField(
    [role.visa_text, role.visa_text_more].map((v) => sanitizeField(typeof v === "string" ? v : null, 220)).filter(Boolean).join(" - "),
    320,
  );
  const employmentType = sanitizeField(typeof role.employmentType === "string" ? role.employmentType : null, 80);
  const companyName = sanitizeField(typeof company?.name === "string" ? company.name : null, 120);
  const hiringManagerName = sanitizeField(typeof hiringManager?.name === "string" ? hiringManager.name : null, 120);
  const teamSize =
    typeof company?.size === "number" && Number.isFinite(company.size)
      ? sanitizeField(`${company.size} employees`, 48)
      : null;
  const reportToUrl = sanitizeField(typeof role.direct_manager_linkedin_url === "string" ? role.direct_manager_linkedin_url : null, 260);
  const reportTo = sanitizeField([hiringManagerName, reportToUrl].filter(Boolean).join(" - "), 320) ?? reportToUrl ?? hiringManagerName;
  const foundedYear =
    typeof company?.foundingYear === "number" && Number.isFinite(company.foundingYear)
      ? sanitizeField(String(company.foundingYear), 16)
      : null;
  const companyWebsite = sanitizeField(typeof company?.websiteUrl === "string" ? company.websiteUrl : null, 260);
  const companyLinkedin = sanitizeField(typeof company?.linkedinUrl === "string" ? company.linkedinUrl : null, 260);
  const totalFunding = sanitizeField(typeof company?.fundingAmount === "string" ? company.fundingAmount : null, 80);
  const companyLocationsText = sanitizeField(
    companyLocations.length ? companyLocations.join(", ") : null,
    260,
  );

  const companyDescription = htmlFragmentToText(typeof company?.description === "string" ? company.description : "", 900);
  const aboutCompanySectionFromPage =
    extractSectionByHeading(pageLines, [/^about\s+(?!this role$|the team$).+/i], sectionHeadings, 20, 2400) ?? null;
  const aboutCompany = sanitizeParagraph(
    Array.from(
      new Set(
        [companyDescription, aboutCompanySectionFromPage]
          .filter(Boolean)
          .map((part) => normalizeSpace(String(part ?? ""))),
      ),
    ).join("\n"),
    2600,
  );

  const interviewCandidates = [
    role.interview_process,
    role.interviewProcess,
    role.hiring_process,
    role.hiringProcess,
  ];
  const interviewFromKnownFields = sanitizeField(
    interviewCandidates.map((v) => sanitizeField(typeof v === "string" ? v : null, 220)).filter(Boolean).join(" - "),
    320,
  );
  let interviewFromQuestions: string | null = null;
  if (!interviewFromKnownFields && Array.isArray(role.role_question)) {
    for (const entry of role.role_question) {
      const row = asRecord(entry);
      if (!row) continue;
      const questionText = sanitizeField(
        [
          typeof row.question === "string" ? row.question : null,
          typeof row.title === "string" ? row.title : null,
          typeof row.label === "string" ? row.label : null,
          typeof row.prompt === "string" ? row.prompt : null,
          typeof row.name === "string" ? row.name : null,
        ]
          .filter(Boolean)
          .join(" "),
        260,
      );
      const answerText = sanitizeField(
        [
          typeof row.answer === "string" ? row.answer : null,
          typeof row.value === "string" ? row.value : null,
          typeof row.text === "string" ? row.text : null,
          typeof row.description === "string" ? row.description : null,
          typeof row.body === "string" ? row.body : null,
        ]
          .filter(Boolean)
          .join(" "),
        320,
      );
      if (questionText && /\b(interview|hiring)\b/i.test(questionText) && answerText) {
        interviewFromQuestions = answerText;
        break;
      }
    }
    if (!interviewFromQuestions) {
      const joined = role.role_question
        .map((entry) => sanitizeField(JSON.stringify(entry), 600))
        .filter(Boolean)
        .join("\n");
      const match = joined.match(/\b(interview process|hiring process|interview steps|what to expect)\b[^\n]{0,280}/i);
      interviewFromQuestions = sanitizeField(match?.[0] ?? null, 320);
    }
  }
  const interviewFromPageSection =
    extractSectionByHeading(pageLines, [/^interview process$/i], sectionHeadings, 18, 1800) ?? null;
  const interviewFromRawHtml = extractParaformInterviewFromHtml(input.pageHtml);
  const interviewProcess =
    interviewFromKnownFields ?? interviewFromQuestions ?? formatProcessSteps(interviewFromPageSection) ?? interviewFromRawHtml;

  const rawDescription = sanitizeParagraph(roleDescriptionText, 7200);
  const normalizedDescription = rawDescription ?? sanitizeParagraph(input.pageText.split("\n").slice(0, 40).join("\n"), 3600);

  const extraLines: string[] = [];
  if (experienceSummary) extraLines.push(`Experience: ${experienceSummary}`);
  if (employmentType) extraLines.push(`Employment type: ${employmentType}`);
  if (location) extraLines.push(`Location: ${location}`);
  if (workPolicy) extraLines.push(`Work policy: ${workPolicy}`);
  if (equity) extraLines.push(`Equity: ${equity}`);
  if (visa) extraLines.push(`Visa sponsorship: ${visa}`);
  if (hiringManagerName) extraLines.push(`Hiring manager: ${hiringManagerName}`);
  if (reportTo) extraLines.push(`Report to: ${reportTo}`);
  if (companyName) extraLines.push(`Company: ${companyName}`);
  if (aboutCompany) extraLines.push(`About company: ${aboutCompany}`);
  if (teamSize) extraLines.push(`Team size: ${teamSize}`);
  if (foundedYear) extraLines.push(`Founded: ${foundedYear}`);
  if (companyWebsite) extraLines.push(`Website: ${companyWebsite}`);
  if (companyLinkedin) extraLines.push(`LinkedIn: ${companyLinkedin}`);
  if (totalFunding) extraLines.push(`Total funding: ${totalFunding}`);
  if (companyLocationsText) extraLines.push(`Company locations: ${companyLocationsText}`);
  if (interviewProcess) extraLines.push(`Interview process: ${interviewProcess}`);
  if (aboutTeam) extraLines.push(`About team: ${aboutTeam}`);
  if (techStack) extraLines.push(`Tech stack: ${techStack}`);
  if (product) extraLines.push(`Product: ${product}`);
  if (benefits) extraLines.push(`Benefits: ${benefits}`);
  const extraContext = sanitizeParagraph(extraLines.join("\n"), 3600);

  const combinedKeywordText = [
    name,
    companyName,
    roleDescriptionText,
    location,
    workPolicyLabel,
    employmentType,
    equity,
  ]
    .filter(Boolean)
    .join(" ");

  return {
    name_hint: name,
    subject_contains_hint: null,
    role_location: location,
    role_salary_range: formatUsdRange(
      role.salaryLowerBound,
      role.salaryUpperBound,
      role.currencyType,
      role.candidate_salary_info,
    ),
    role_work_policy: workPolicy,
    role_interview_process: interviewProcess,
    role_experience: experienceSummary,
    role_equity: equity,
    role_visa_policy: visa,
    role_employment_type: employmentType,
    role_hiring_manager: hiringManagerName,
    role_report_to: reportTo,
    role_company_name: companyName,
    role_company_about: aboutCompany,
    role_team_size: teamSize,
    role_founded_year: foundedYear,
    role_company_website: companyWebsite,
    role_company_linkedin: companyLinkedin,
    role_total_funding: totalFunding,
    role_company_locations: companyLocationsText,
    role_about_team: aboutTeam,
    role_tech_stack: techStack,
    role_product: product,
    role_benefits: benefits,
    job_description: normalizedDescription,
    role_keywords: collectRoleKeywords(
      [name, companyName, workPolicyLabel, location, employmentType],
      combinedKeywordText,
    ),
    extra_context: extraContext,
    role_about_company: normalizeSectionBody(aboutCompany, 10, 1000),
    role_responsibilities: normalizeSectionBody(responsibilitiesFromStructured || responsibilitiesFromSections || descBullets.join("\n"), 20, 2200),
    role_qualifications: normalizeSectionBody(experienceSummary, 6, 420),
  };
}

function extractHeuristicFields(input: { title: string | null; text: string }): ExtractedFields {
  const text = input.text;
  const lines = text
    .split("\n")
    .map((line) => normalizeSpace(line))
    .filter(Boolean);

  const location =
    pickFirstMatch(text, [
      /\b(?:location|based in|office location)\s*[:\-]\s*([^\n.]{2,120})/i,
      /\b(?:location|office)\b[^\n]{0,30}\b(?:in|:|at)\s*([^\n.]{2,120})/i,
      /\b(?:san francisco|new york|austin|seattle|los angeles|boston|chicago|denver|miami)(?:,\s*[A-Z]{2})?/i,
    ]) ??
    lines.find((line) => /\blocation\b|\bbased in\b|\boffice\b/i.test(line)) ??
    null;

  const salary =
    pickFirstMatch(text, [
      /\b((?:\$|usd\s*)\s?\d{2,3}(?:,\d{3})?(?:\s?(?:-|to|–)\s?(?:\$|usd\s*)?\s?\d{2,3}(?:,\d{3})?)(?:\s*(?:base|total|ote|per year|\/yr|annually))?)/i,
      /\b(\d{2,3}k\s*(?:-|to|–)\s*\d{2,3}k(?:\s*(?:base|total|ote))?)/i,
      /\b(compensation|salary)\s*[:\-]\s*([^\n.]{2,120})/i,
    ]) ?? null;

  const workPolicy =
    pickFirstMatch(text, [
      /\b(work policy|working model)\s*[:\-]\s*([^\n.]{2,160})/i,
      /\b(remote|hybrid|onsite|on-site|in-office)(?:[^\n.]{0,120})/i,
    ], 200) ??
    lines.find((line) => /\bremote\b|\bhybrid\b|\bonsite\b|\bon-site\b|\bin-office\b/i.test(line)) ??
    null;

  const interview =
    extractSectionLines(
      lines,
      [
        /\b(interview process|hiring process|interview steps|what to expect|process timeline)\b/i,
        /\b(next steps)\b/i,
      ],
      [
        /^\s*(about|what|who|responsibilities|qualifications|requirements|salary|equity|location|benefits)\b/i,
        /^\s*(apply|how to apply)\b/i,
      ],
      8,
      500,
    ) ??
    pickFirstMatch(text, [
      /\b(interview process|hiring process|interview steps|what to expect)\s*[:\-]\s*([^\n]{4,280})/i,
      /\b(recruiter screen[^\n]{0,220})/i,
      /\b(phone screen[^\n]{0,220})/i,
      /\b(panel interview[^\n]{0,220})/i,
      /\bonsite interview[^\n]{0,220}/i,
    ], 360) ??
    null;

  const responsibilities = extractSectionLines(
    lines,
    [
      /\b(what will you be doing|what you'll do|what you will do|what you'll own|what you will own)\b/i,
      /\b(responsibilities|you will|you'll|in this role)\b/i,
      /\b(technical challenges|interesting technical challenges)\b/i,
    ],
    [
      /^\s*(what we'?re looking for|qualifications|requirements|you have|who you are)\b/i,
      /^\s*(about (the )?company|about us|about theta|company)\b/i,
      /^\s*(interview process|hiring process|what to expect|salary|equity|location|benefits)\b/i,
      /^\s*(apply|how to apply)\b/i,
    ],
    14,
    1200,
  );

  const qualifications = extractSectionLines(
    lines,
    [
      /\b(what we'?re looking for|what we are looking for|qualifications|requirements|you have|who you are)\b/i,
      /\b(experience required|minimum qualifications|preferred qualifications)\b/i,
    ],
    [
      /^\s*(about (the )?company|about us|company|what you'll do|what you will do|responsibilities)\b/i,
      /^\s*(interview process|hiring process|salary|equity|location|benefits)\b/i,
      /^\s*(apply|how to apply)\b/i,
    ],
    14,
    1200,
  );
  const normalizedQualifications = normalizeExperienceSummary(qualifications, text) ?? qualifications;
  const normalizedExperience = normalizeExperienceSummary(normalizedQualifications, text);

  const aboutCompany = extractSectionLines(
    lines,
    [
      /^\s*(about (the )?company|about us|about theta|who we are)\b/i,
      /^\s*company\b/i,
    ],
    [
      /^\s*(what we'?re looking for|qualifications|requirements|what you'll do|responsibilities)\b/i,
      /^\s*(interview process|hiring process|salary|equity|location|benefits)\b/i,
      /^\s*(apply|how to apply)\b/i,
    ],
    8,
    700,
  );

  const sectionStops = [
    /^\s*(?:\d+\s*-\s*\d+\s*years of experience)\b/i,
    /^\s*(salary|equity|benefits|location|on-site work policy|remote policy|work policy|team size|founded|website|linkedin|report to)\b/i,
    /^\s*(about\s+\w+)\b/i,
    /^\s*(apply|how to apply)\b/i,
  ];
  let overview = extractSectionLines(
    lines,
    [/\babout\s+(this|the)\s+role\b/i, /\brole overview\b/i, /\bresponsibilities\b/i],
    sectionStops,
    18,
    1700,
  );

  if (!overview) {
    overview =
      pickFirstMatch(text, [/\b(about\s+(?:this|the)\s+role[^\n]{20,700})/i, /\b(role overview[^\n]{20,700})/i], 900) ??
      null;
  }
  if (!overview) {
    const keep = lines
      .filter(
        (line) =>
          !/^\s*(apply|salary|compensation|benefits|equal opportunity|privacy|location|team size|founded|website|linkedin)\b/i.test(
            line,
          ),
      )
      .slice(0, 10);
    overview = sanitizeParagraph(keep.join("\n"), 1200);
  }

  const structuredDescription =
    buildStructuredRoleDescription({
      overview,
      responsibilities,
      qualifications: normalizedQualifications,
      aboutCompany,
      interviewProcess: interview,
    }) ?? sanitizeParagraph(overview, 1200);

  const title = cleanTitle(input.title);
  return {
    name_hint: title,
    subject_contains_hint: title,
    role_location: sanitizeField(location, 140),
    role_salary_range: sanitizeField(salary, 140),
    role_work_policy: sanitizeField(workPolicy, 220),
    role_interview_process: normalizeSectionBody(interview, 5, 320),
    role_experience: sanitizeField(normalizedExperience, 320),
    role_equity: null,
    role_visa_policy: null,
    role_employment_type: null,
    role_hiring_manager: null,
    role_report_to: null,
    role_company_name: null,
    role_company_about: null,
    role_team_size: null,
    role_founded_year: null,
    role_company_website: null,
    role_company_linkedin: null,
    role_total_funding: null,
    role_company_locations: null,
    role_about_team: null,
    role_tech_stack: null,
    role_product: null,
    role_benefits: null,
    job_description: structuredDescription,
    role_keywords: sanitizeField(inferKeywords(title, text), 240),
    extra_context: null,
    role_about_company: normalizeSectionBody(aboutCompany, 6, 420),
    role_responsibilities: normalizeSectionBody(responsibilities, 8, 520),
    role_qualifications: normalizeSectionBody(normalizedQualifications, 8, 520),
  };
}

function mergeFields(base: ExtractedFields, ai: Partial<ExtractedFields>): ExtractedFields {
  const mergedInterview = sanitizeField(ai.role_interview_process, 320) ?? base.role_interview_process;
  const mergedOverview = sanitizeParagraph(ai.job_description, 1200) ?? base.job_description;
  const mergedResponsibilities = sanitizeParagraph(ai.role_responsibilities, 700) ?? base.role_responsibilities;
  const mergedQualifications = sanitizeParagraph(ai.role_qualifications, 700) ?? base.role_qualifications;
  const mergedAboutCompany = sanitizeParagraph(ai.role_about_company, 560) ?? base.role_about_company;
  const mergedExtraContext = sanitizeParagraph(ai.extra_context, 1200) ?? base.extra_context;

  return {
    name_hint: sanitizeField(ai.name_hint, 120) ?? base.name_hint,
    subject_contains_hint: sanitizeField(ai.subject_contains_hint, 120) ?? base.subject_contains_hint,
    role_location: sanitizeField(ai.role_location, 140) ?? base.role_location,
    role_salary_range: sanitizeField(ai.role_salary_range, 140) ?? base.role_salary_range,
    role_work_policy: sanitizeField(ai.role_work_policy, 220) ?? base.role_work_policy,
    role_interview_process: mergedInterview,
    role_experience: sanitizeField(ai.role_experience, 320) ?? base.role_experience,
    role_equity: sanitizeField(ai.role_equity, 220) ?? base.role_equity,
    role_visa_policy: sanitizeField(ai.role_visa_policy, 320) ?? base.role_visa_policy,
    role_employment_type: sanitizeField(ai.role_employment_type, 100) ?? base.role_employment_type,
    role_hiring_manager: sanitizeField(ai.role_hiring_manager, 160) ?? base.role_hiring_manager,
    role_report_to: sanitizeField(ai.role_report_to, 320) ?? base.role_report_to,
    role_company_name: sanitizeField(ai.role_company_name, 160) ?? base.role_company_name,
    role_company_about: sanitizeParagraph(ai.role_company_about, 2600) ?? base.role_company_about,
    role_team_size: sanitizeField(ai.role_team_size, 100) ?? base.role_team_size,
    role_founded_year: sanitizeField(ai.role_founded_year, 40) ?? base.role_founded_year,
    role_company_website: sanitizeField(ai.role_company_website, 320) ?? base.role_company_website,
    role_company_linkedin: sanitizeField(ai.role_company_linkedin, 320) ?? base.role_company_linkedin,
    role_total_funding: sanitizeField(ai.role_total_funding, 120) ?? base.role_total_funding,
    role_company_locations: sanitizeField(ai.role_company_locations, 260) ?? base.role_company_locations,
    role_about_team: sanitizeParagraph(ai.role_about_team, 2200) ?? base.role_about_team,
    role_tech_stack: sanitizeParagraph(ai.role_tech_stack, 2200) ?? base.role_tech_stack,
    role_product: sanitizeParagraph(ai.role_product, 2600) ?? base.role_product,
    role_benefits: sanitizeParagraph(ai.role_benefits, 2200) ?? base.role_benefits,
    job_description:
      buildStructuredRoleDescription({
        overview: mergedOverview,
        responsibilities: mergedResponsibilities,
        qualifications: mergedQualifications,
        aboutCompany: mergedAboutCompany,
        interviewProcess: mergedInterview,
      }) ?? mergedOverview,
    role_keywords: sanitizeField(ai.role_keywords, 240) ?? base.role_keywords,
    extra_context: mergedExtraContext,
    role_about_company: mergedAboutCompany,
    role_responsibilities: mergedResponsibilities,
    role_qualifications: mergedQualifications,
  };
}

function mergeFieldOverrides(base: ExtractedFields, override: Partial<ExtractedFields>): ExtractedFields {
  return {
    name_hint: sanitizeField(override.name_hint, 120) ?? base.name_hint,
    subject_contains_hint: sanitizeField(override.subject_contains_hint, 120) ?? base.subject_contains_hint,
    role_location: sanitizeField(override.role_location, 140) ?? base.role_location,
    role_salary_range: sanitizeField(override.role_salary_range, 140) ?? base.role_salary_range,
    role_work_policy: sanitizeField(override.role_work_policy, 220) ?? base.role_work_policy,
    role_interview_process: sanitizeField(override.role_interview_process, 320) ?? base.role_interview_process,
    role_experience: sanitizeField(override.role_experience, 320) ?? base.role_experience,
    role_equity: sanitizeField(override.role_equity, 220) ?? base.role_equity,
    role_visa_policy: sanitizeField(override.role_visa_policy, 320) ?? base.role_visa_policy,
    role_employment_type: sanitizeField(override.role_employment_type, 100) ?? base.role_employment_type,
    role_hiring_manager: sanitizeField(override.role_hiring_manager, 160) ?? base.role_hiring_manager,
    role_report_to: sanitizeField(override.role_report_to, 320) ?? base.role_report_to,
    role_company_name: sanitizeField(override.role_company_name, 160) ?? base.role_company_name,
    role_company_about: sanitizeParagraph(override.role_company_about, 2600) ?? base.role_company_about,
    role_team_size: sanitizeField(override.role_team_size, 100) ?? base.role_team_size,
    role_founded_year: sanitizeField(override.role_founded_year, 40) ?? base.role_founded_year,
    role_company_website: sanitizeField(override.role_company_website, 320) ?? base.role_company_website,
    role_company_linkedin: sanitizeField(override.role_company_linkedin, 320) ?? base.role_company_linkedin,
    role_total_funding: sanitizeField(override.role_total_funding, 120) ?? base.role_total_funding,
    role_company_locations: sanitizeField(override.role_company_locations, 260) ?? base.role_company_locations,
    role_about_team: sanitizeParagraph(override.role_about_team, 2200) ?? base.role_about_team,
    role_tech_stack: sanitizeParagraph(override.role_tech_stack, 2200) ?? base.role_tech_stack,
    role_product: sanitizeParagraph(override.role_product, 2600) ?? base.role_product,
    role_benefits: sanitizeParagraph(override.role_benefits, 2200) ?? base.role_benefits,
    job_description: sanitizeParagraph(override.job_description, 7200) ?? base.job_description,
    role_keywords: sanitizeField(override.role_keywords, 240) ?? base.role_keywords,
    extra_context: sanitizeParagraph(override.extra_context, 3600) ?? base.extra_context,
    role_about_company: sanitizeParagraph(override.role_about_company, 560) ?? base.role_about_company,
    role_responsibilities: sanitizeParagraph(override.role_responsibilities, 700) ?? base.role_responsibilities,
    role_qualifications: sanitizeParagraph(override.role_qualifications, 700) ?? base.role_qualifications,
  };
}

function extractAiText(data: any): string {
  if (typeof data?.output_text === "string" && data.output_text.trim()) return data.output_text;
  const parts: string[] = [];
  const out = Array.isArray(data?.output) ? data.output : [];
  for (const item of out) {
    const content = Array.isArray(item?.content) ? item.content : [];
    for (const c of content) {
      if (typeof c?.text === "string" && c.text.trim()) parts.push(c.text);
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

async function extractWithAi(input: {
  apiKey: string;
  sourceUrl: string;
  title: string | null;
  text: string;
  heuristic: ExtractedFields;
}): Promise<Partial<ExtractedFields> | null> {
  const sys = [
    "Extract structured recruiting facts from a job description page.",
    "Return strict JSON only.",
    "If a field is unknown, return null.",
    "Do not invent values.",
    "job_description must summarize real role content and include sections when available: role overview, responsibilities, qualifications/requirements, about company, and interview process.",
  ].join("\n");

  const user = [
    `Source URL: ${input.sourceUrl}`,
    `Page title: ${input.title ?? ""}`,
    "",
    "Heuristic extraction (may be incomplete):",
    JSON.stringify(input.heuristic),
    "",
    "Return JSON exactly with keys:",
    '{"name_hint":string|null,"subject_contains_hint":string|null,"role_location":string|null,"role_salary_range":string|null,"role_work_policy":string|null,"role_interview_process":string|null,"role_about_company":string|null,"role_responsibilities":string|null,"role_qualifications":string|null,"job_description":string|null,"role_keywords":string|null,"extra_context":string|null}',
    "",
    "Page text excerpt:",
    input.text.slice(0, 14_000),
  ].join("\n");

  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const out = await postOpenAiResponsesWithFallback({
      apiKey: input.apiKey,
      model: JOB_PREFILL_AI_MODEL,
      fallbackModel: JOB_PREFILL_AI_FALLBACK_MODEL,
      temperature: 0.1,
      max_output_tokens: 700,
      payloadInput: [
        { role: "system", content: [{ type: "input_text", text: sys }] },
        { role: "user", content: [{ type: "input_text", text: user }] },
      ],
      signal: ctrl.signal,
    });
    if (!out.ok) return null;
    const parsed = parseJsonObject(extractAiText(out.data));
    if (!parsed) return null;
    return {
      name_hint: typeof parsed.name_hint === "string" ? parsed.name_hint : null,
      subject_contains_hint:
        typeof parsed.subject_contains_hint === "string" ? parsed.subject_contains_hint : null,
      role_location: typeof parsed.role_location === "string" ? parsed.role_location : null,
      role_salary_range: typeof parsed.role_salary_range === "string" ? parsed.role_salary_range : null,
      role_work_policy: typeof parsed.role_work_policy === "string" ? parsed.role_work_policy : null,
      role_interview_process:
        typeof parsed.role_interview_process === "string" ? parsed.role_interview_process : null,
      role_about_company: typeof parsed.role_about_company === "string" ? parsed.role_about_company : null,
      role_responsibilities:
        typeof parsed.role_responsibilities === "string" ? parsed.role_responsibilities : null,
      role_qualifications: typeof parsed.role_qualifications === "string" ? parsed.role_qualifications : null,
      job_description: typeof parsed.job_description === "string" ? parsed.job_description : null,
      role_keywords: typeof parsed.role_keywords === "string" ? parsed.role_keywords : null,
      extra_context: typeof parsed.extra_context === "string" ? parsed.extra_context : null,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchJobPage(sourceUrl: string): Promise<{ finalUrl: string; title: string | null; text: string; html: string | null }> {
  let url: URL;
  try {
    url = new URL(sourceUrl);
  } catch {
    throw new Error("invalid_url");
  }
  if (!/^https?:$/i.test(url.protocol)) throw new Error("invalid_url");

  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(url.toString(), {
      method: "GET",
      redirect: "follow",
      headers: {
        "user-agent": "SnailMail Job Scanner/1.0",
        accept: "text/html, text/plain;q=0.9, */*;q=0.2",
      },
      signal: ctrl.signal,
    });
    if (!r.ok) {
      throw new Error(`fetch_failed_${r.status}`);
    }
    const contentType = String(r.headers.get("content-type") ?? "").toLowerCase();
    const body = await r.text();
    if (!body.trim()) throw new Error("empty_page");

    const loweredBody = body.toLowerCase();
    if (
      loweredBody.includes("<title>role not found</title>") ||
      loweredBody.includes(">role not found<") ||
      loweredBody.includes(">job not found<")
    ) {
      throw new Error("role_not_found");
    }

    if (contentType.includes("text/plain")) {
      return {
        finalUrl: r.url || url.toString(),
        title: null,
        text: body.slice(0, MAX_TEXT_LEN),
        html: null,
      };
    }

    const parsed = htmlToText(body);
    if (!parsed.text.trim()) throw new Error("empty_page");
    return {
      finalUrl: r.url || url.toString(),
      title: parsed.title,
      text: parsed.text,
      html: body,
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function prefillRoleFromJobLink(input: {
  sourceUrl: string;
  openAiApiKey?: string | null;
}): Promise<JobPrefillResult> {
  const page = await fetchJobPage(input.sourceUrl);
  const heuristicBase = extractHeuristicFields({ title: page.title, text: page.text });
  const paraformFields = page.html
    ? extractParaformFields({
        sourceUrl: page.finalUrl,
        pageHtml: page.html,
        pageText: page.text,
      })
    : null;
  const heuristic = paraformFields ? mergeFieldOverrides(heuristicBase, paraformFields) : heuristicBase;
  const notes: string[] = ["heuristic_parse"];
  if (paraformFields) notes.push("paraform_structured_parse");

  let merged = heuristic;
  const key = String(input.openAiApiKey ?? "").trim();
  if (key && !paraformFields) {
    const ai = await extractWithAi({
      apiKey: key,
      sourceUrl: page.finalUrl,
      title: page.title,
      text: page.text,
      heuristic,
    });
    if (ai) {
      merged = mergeFields(heuristic, ai);
      notes.push("ai_refine");
    }
  }

  const fallbackDescription = sanitizeParagraph(page.text.split("\n").slice(0, 12).join("\n"), 1200) ?? "";
  const description = merged.job_description ?? fallbackDescription;
  const confidence = notes.includes("ai_refine")
    ? 0.84
    : notes.includes("paraform_structured_parse")
      ? 0.91
      : 0.62;

  return {
    source_url: page.finalUrl,
    role_job_link: page.finalUrl,
    role_location: merged.role_location,
    role_salary_range: merged.role_salary_range,
    role_work_policy: merged.role_work_policy,
    role_interview_process: merged.role_interview_process,
    role_experience: merged.role_experience,
    role_equity: merged.role_equity,
    role_visa_policy: merged.role_visa_policy,
    role_visa_sponsorship: merged.role_visa_policy,
    role_employment_type: merged.role_employment_type,
    role_full_time_position: merged.role_employment_type,
    role_hiring_manager: merged.role_hiring_manager,
    role_report_to: merged.role_report_to,
    role_company_name: merged.role_company_name,
    role_company_about: merged.role_company_about,
    role_team_size: merged.role_team_size,
    role_founded_year: merged.role_founded_year,
    role_company_website: merged.role_company_website,
    role_website: merged.role_company_website,
    role_company_linkedin: merged.role_company_linkedin,
    role_linkedin: merged.role_company_linkedin,
    role_total_funding: merged.role_total_funding,
    role_company_locations: merged.role_company_locations,
    role_about_team: merged.role_about_team,
    role_tech_stack: merged.role_tech_stack,
    role_product: merged.role_product,
    role_benefits: merged.role_benefits,
    role_about_company: merged.role_about_company,
    role_responsibilities: merged.role_responsibilities,
    role_qualifications: merged.role_qualifications,
    job_description: description,
    role_keywords: merged.role_keywords,
    extra_context: merged.extra_context,
    name_hint: merged.name_hint,
    subject_contains_hint: paraformFields ? null : merged.subject_contains_hint,
    confidence,
    notes,
  };
}
