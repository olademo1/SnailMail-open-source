export type RoleAnswerFacts = {
  role_location?: string | null;
  role_salary_range?: string | null;
  role_work_policy?: string | null;
  role_experience?: string | null;
  role_equity?: string | null;
  role_visa_policy?: string | null;
  role_employment_type?: string | null;
  role_hiring_manager?: string | null;
  role_team_size?: string | null;
  role_company_locations?: string | null;
  role_benefits?: string | null;
  role_job_link?: string | null;
  role_job_pdf_link?: string | null;
  role_job_pdf_name?: string | null;
  role_has_pdf_attachment?: boolean;
  role_interview_process?: string | null;
  global_calendar_link?: string | null;
  job_description?: string | null;
};

export type CandidateIntent =
  | "location"
  | "salary"
  | "work_policy"
  | "experience"
  | "equity"
  | "visa_policy"
  | "employment_type"
  | "team_size"
  | "company_location"
  | "benefits"
  | "job_description"
  | "job_pdf"
  | "interview_process"
  | "scheduled_confirmed"
  | "schedule_link"
  | "interest_followup";

const INTENT_ORDER: CandidateIntent[] = [
  "location",
  "salary",
  "work_policy",
  "experience",
  "equity",
  "visa_policy",
  "employment_type",
  "team_size",
  "company_location",
  "benefits",
  "job_description",
  "job_pdf",
  "interview_process",
  "scheduled_confirmed",
  "schedule_link",
  "interest_followup",
];

const INTENT_PATTERNS: Record<CandidateIntent, RegExp[]> = {
  location: [
    /\bwhere\b.{0,30}\b(located|based)\b/i,
    /\blocation\b/i,
    /\bwhere is (the )?(job|role)\b/i,
    /\bwhich city\b/i,
  ],
  salary: [/\bsalary\b/i, /\bcomp(ensation)?\b/i, /\bpay range\b/i, /\btotal comp\b/i, /\bote\b/i],
  work_policy: [/\bhybrid\b/i, /\bremote\b/i, /\bonsite\b/i, /\bwork policy\b/i, /\bin[- ]office\b/i],
  experience: [/\b(years? of experience|experience required|required experience|what experience)\b/i],
  equity: [/\bequity\b/i, /\bstock\b/i, /\boptions?\b/i],
  visa_policy: [/\bvisa\b/i, /\bwork authorization\b/i, /\bsponsorship\b/i],
  employment_type: [/\bfull[- ]time\b/i, /\bpart[- ]time\b/i, /\bemployment type\b/i],
  team_size: [/\bteam size\b/i, /\bhow big is the team\b/i],
  company_location: [/\bcompany locations?\b/i, /\bwhere is (the )?company\b/i],
  benefits: [/\bbenefits?\b/i, /\bhealthcare\b/i, /\bmedical\b/i, /\bpto\b/i],
  job_description: [/\bjob description\b/i, /\bjd\b/i, /\brole description\b/i, /\bjob link\b/i],
  job_pdf: [/\bpdf\b/i, /\battachment\b/i, /\bsend (me )?(the )?jd\b/i],
  interview_process: [/\binterview process\b/i, /\bprocess\b/i, /\binterview steps\b/i, /\btimeline\b/i],
  scheduled_confirmed: [
    /\b(booked|scheduled|confirmed)\b.{0,40}\b(call|chat|meeting|screen|interview|time)\b/i,
    /\b(looking forward|excited)\b.{0,40}\b(chat|talk|speaking|call|meeting)\b.{0,25}\b(tomorrow|soon)\b/i,
    /\bsee you\b.{0,20}\b(tomorrow|soon)\b/i,
  ],
  schedule_link: [
    /\bschedul(e|ing)\b/i,
    /\bcalendar\b/i,
    /\bbook (a )?(time|call|chat)\b/i,
    /\bavailability\b/i,
    /\bshare (your )?(link|calendar)\b/i,
    /\bchat (further|more)\b/i,
    /\bspeak (further|more)\b/i,
  ],
  interest_followup: [
    /\b(interested|sounds interesting|learn more|would love to learn more)\b/i,
    /\b(open to|happy to)\s+(chat|talk|speak)\b/i,
  ],
};

function normalizeText(value: string | null | undefined, max = 400): string | null {
  const v = String(value ?? "").trim().replace(/\s+/g, " ");
  if (!v) return null;
  return v.slice(0, max);
}

function normalizeUrl(value: string | null | undefined): string | null {
  const v = String(value ?? "").trim();
  if (!v) return null;
  if (/^https?:\/\//i.test(v)) return v;
  return null;
}

function ensureSentence(text: string): string {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return "";
  if (/[.!?]$/.test(trimmed)) return trimmed;
  return `${trimmed}.`;
}

function firstNameFromDisplayName(value: string | null | undefined): string | null {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const normalized = raw.replace(/\s+/g, " ");
  const parts = normalized.split(" ").filter(Boolean);
  if (!parts.length) return null;
  const token = parts[0].replace(/[^a-zA-Z'-]/g, "");
  if (!token || token.length < 2) return null;
  return token.slice(0, 40);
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

function hasScheduledConfirmationSignal(text: string | null | undefined): boolean {
  const t = String(text ?? "");
  if (!t.trim()) return false;
  return (
    /\b(booked|scheduled|confirmed)\b.{0,40}\b(call|chat|meeting|screen|interview|time)\b/i.test(t) ||
    /\b(looking forward|excited)\b.{0,40}\b(chat|talk|speaking|call|meeting)\b.{0,25}\b(tomorrow|soon)\b/i.test(t) ||
    /\bsee you\b.{0,20}\b(tomorrow|soon)\b/i.test(t)
  );
}

export function detectCandidateIntents(candidateText: string | null | undefined): CandidateIntent[] {
  const text = String(candidateText ?? "");
  if (!text.trim()) return [];

  const intents: CandidateIntent[] = [];
  for (const intent of INTENT_ORDER) {
    const patterns = INTENT_PATTERNS[intent];
    if (patterns.some((re) => re.test(text))) intents.push(intent);
  }
  return intents;
}

export function buildDirectRoleAnswerDraft(input: {
  candidateName?: string | null;
  roleName?: string | null;
  candidateText: string | null | undefined;
  threadText?: string | null;
  facts: RoleAnswerFacts;
}): { body_text: string; answered: CandidateIntent[]; missing: CandidateIntent[] } | null {
  const latestReplyText = extractLatestReplyText(input.candidateText);
  const intents = detectCandidateIntents(latestReplyText || input.candidateText);
  if (intents.length === 0) return null;
  const scheduleAlreadySet =
    intents.includes("scheduled_confirmed") ||
    hasScheduledConfirmationSignal(latestReplyText) ||
    hasScheduledConfirmationSignal(input.threadText);

  const location = normalizeText(input.facts.role_location, 140);
  const salary = normalizeText(input.facts.role_salary_range, 160);
  const workPolicy = normalizeText(input.facts.role_work_policy, 220);
  const experience = normalizeText(input.facts.role_experience, 220);
  const equity = normalizeText(input.facts.role_equity, 180);
  const visaPolicy = normalizeText(input.facts.role_visa_policy, 260);
  const employmentType = normalizeText(input.facts.role_employment_type, 120);
  const teamSize = normalizeText(input.facts.role_team_size, 120);
  const companyLocations = normalizeText(input.facts.role_company_locations, 220);
  const benefits = normalizeText(input.facts.role_benefits, 260);
  const jobLink = normalizeUrl(input.facts.role_job_link);
  const jobPdf = normalizeUrl(input.facts.role_job_pdf_link);
  const jobPdfName = normalizeText(input.facts.role_job_pdf_name, 120);
  const hasPdfAttachment = Boolean(input.facts.role_has_pdf_attachment);
  const interviewProcess = normalizeText(input.facts.role_interview_process, 260);
  const calendarLink = normalizeUrl(input.facts.global_calendar_link);
  const jobDescription = normalizeText(input.facts.job_description, 320);

  const answered: CandidateIntent[] = [];
  const missing: CandidateIntent[] = [];
  const lines: string[] = [];
  let addedScheduleConfirmedLine = false;

  for (const intent of intents) {
    if (intent === "location") {
      if (location) {
        answered.push(intent);
        lines.push(ensureSentence(`The role is based in ${location}`));
      } else missing.push(intent);
      continue;
    }
    if (intent === "salary") {
      if (salary) {
        answered.push(intent);
        lines.push(ensureSentence(`The salary range is ${salary}`));
      } else missing.push(intent);
      continue;
    }
    if (intent === "work_policy") {
      if (workPolicy) {
        answered.push(intent);
        lines.push(ensureSentence(`The work policy is ${workPolicy}`));
      } else missing.push(intent);
      continue;
    }
    if (intent === "experience") {
      if (experience) {
        answered.push(intent);
        lines.push(ensureSentence(`Expected experience is ${experience}`));
      } else missing.push(intent);
      continue;
    }
    if (intent === "equity") {
      if (equity) {
        answered.push(intent);
        lines.push(ensureSentence(`Equity details: ${equity}`));
      } else missing.push(intent);
      continue;
    }
    if (intent === "visa_policy") {
      if (visaPolicy) {
        answered.push(intent);
        lines.push(ensureSentence(`Visa policy: ${visaPolicy}`));
      } else missing.push(intent);
      continue;
    }
    if (intent === "employment_type") {
      if (employmentType) {
        answered.push(intent);
        lines.push(ensureSentence(`Employment type: ${employmentType}`));
      } else missing.push(intent);
      continue;
    }
    if (intent === "team_size") {
      if (teamSize) {
        answered.push(intent);
        lines.push(ensureSentence(`Team size: ${teamSize}`));
      } else missing.push(intent);
      continue;
    }
    if (intent === "company_location") {
      if (companyLocations) {
        answered.push(intent);
        lines.push(ensureSentence(`Company location(s): ${companyLocations}`));
      } else if (location) {
        answered.push(intent);
        lines.push(ensureSentence(`Company location(s): ${location}`));
      } else missing.push(intent);
      continue;
    }
    if (intent === "benefits") {
      if (benefits) {
        answered.push(intent);
        lines.push(ensureSentence(`Benefits: ${benefits}`));
      } else missing.push(intent);
      continue;
    }
    if (intent === "job_description") {
      if (jobLink || jobPdf || jobDescription || hasPdfAttachment) {
        answered.push(intent);
        if (jobLink) lines.push(`Here is the job description link: ${jobLink}`);
        if (jobPdf) lines.push(`Here is the job description PDF link: ${jobPdf}`);
        if (hasPdfAttachment) {
          lines.push(jobPdfName ? `I can also send the PDF (${jobPdfName}).` : "I can also send the PDF as an attachment.");
        }
        if (!jobLink && !jobPdf && jobDescription) lines.push(ensureSentence(`Role overview: ${jobDescription}`));
      } else {
        missing.push(intent);
      }
      continue;
    }
    if (intent === "job_pdf") {
      if (hasPdfAttachment || jobPdf) {
        answered.push(intent);
        if (hasPdfAttachment) {
          lines.push(jobPdfName ? `I can include the PDF (${jobPdfName}) in my reply.` : "I can include the PDF attachment in my reply.");
        }
        if (jobPdf) lines.push(`Job description PDF link: ${jobPdf}`);
      } else if (jobLink) {
        answered.push(intent);
        lines.push(`Job description link: ${jobLink}`);
      } else {
        missing.push(intent);
      }
      continue;
    }
    if (intent === "interview_process") {
      if (interviewProcess) {
        answered.push(intent);
        lines.push(ensureSentence(`Interview process: ${interviewProcess}`));
      } else missing.push(intent);
      continue;
    }
    if (intent === "schedule_link") {
      if (scheduleAlreadySet) {
        answered.push(intent);
        if (!addedScheduleConfirmedLine) {
          lines.push("Great, we are all set for our scheduled chat.");
          addedScheduleConfirmedLine = true;
        }
      } else if (calendarLink) {
        answered.push(intent);
        lines.push(`Here’s my calendar link: ${calendarLink}`);
      } else {
        missing.push(intent);
      }
      continue;
    }
    if (intent === "interest_followup") {
      if (scheduleAlreadySet) {
        answered.push(intent);
        if (!addedScheduleConfirmedLine) {
          lines.push("Great, we are all set for our scheduled chat.");
          addedScheduleConfirmedLine = true;
        }
      } else if (calendarLink) {
        answered.push(intent);
        if (!lines.some((line) => line.includes(calendarLink))) {
          lines.push(`Here’s my calendar link: ${calendarLink}`);
        }
      } else {
        missing.push("schedule_link");
      }
      continue;
    }
    if (intent === "scheduled_confirmed") {
      answered.push(intent);
      if (!addedScheduleConfirmedLine) {
        lines.push("Great, we are all set for our scheduled chat.");
        addedScheduleConfirmedLine = true;
      }
      continue;
    }
  }

  const firstName = firstNameFromDisplayName(input.candidateName);
  const roleName = normalizeText(input.roleName, 120);
  const hasSchedule = answered.includes("schedule_link") || answered.includes("scheduled_confirmed");
  const hasInterest = answered.includes("interest_followup");

  if (answered.length === 0) {
    const scheduleOnly = intents.every((intent) => intent === "schedule_link" || intent === "interest_followup");
    if (scheduleOnly) {
      const noCalendarBody = [
        `Hi${firstName ? ` ${firstName}` : ""},`,
        "",
        "Great to hear from you. I’d be happy to chat.",
        "",
        "I don’t have a calendar link saved yet, but I can share a couple of times directly if that works.",
        "",
        "Best,",
      ].join("\n");
      return { body_text: noCalendarBody, answered, missing: ["schedule_link"] };
    }
    return null;
  }

  const body: string[] = [];
  body.push(`Hi${firstName ? ` ${firstName}` : ""},`);
  body.push("");

  if (hasInterest) {
    body.push("Great to hear you're interested.");
  } else if (hasSchedule) {
    body.push("Great to hear from you.");
  } else if (roleName) {
    body.push(`Thanks for your note about the ${roleName} role.`);
  } else {
    body.push("Thanks for your note.");
  }

  body.push("");
  for (const line of lines) body.push(line);

  if (missing.length && !hasSchedule && !hasInterest) {
    body.push("");
    body.push("Happy to answer any specific questions.");
  }

  if (hasSchedule) {
    body.push("");
    body.push("Looking forward to connecting soon.");
  }

  body.push("");
  body.push("Best,");

  return { body_text: body.join("\n"), answered, missing };
}
