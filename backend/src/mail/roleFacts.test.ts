import test from "node:test";
import assert from "node:assert/strict";
import { buildDirectRoleAnswerDraft, detectCandidateIntents } from "./roleFacts";

test("detectCandidateIntents finds recurring recruiting question intents", () => {
  const intents = detectCandidateIntents(
    "Where is this role located, what is the salary range, and is it hybrid? Can you send the JD link?",
  );
  assert.deepEqual(intents, ["location", "salary", "work_policy", "job_description", "job_pdf"]);
});

test("buildDirectRoleAnswerDraft returns direct factual reply when role facts exist", () => {
  const out = buildDirectRoleAnswerDraft({
    candidateName: "Alex",
    roleName: "Founding Ops",
    candidateText: "Can you share location and salary? Also send JD PDF please.",
    facts: {
      role_location: "San Francisco, CA",
      role_salary_range: "$170k-$210k base + equity",
      role_work_policy: "Hybrid, 3 days onsite",
      role_job_link: "https://company.com/jobs/founding-ops",
      role_job_pdf_link: "https://company.com/jobs/founding-ops.pdf",
      role_interview_process: "Recruiter screen -> HM -> Panel -> Final",
      job_description: "Founding operations role supporting hiring scale.",
    },
  });

  assert.ok(out);
  assert.match(String(out?.body_text ?? ""), /The role is based in San Francisco, CA/);
  assert.match(String(out?.body_text ?? ""), /The salary range is \$170k-\$210k base \+ equity/);
  assert.match(String(out?.body_text ?? ""), /Job description PDF link: https:\/\/company\.com\/jobs\/founding-ops\.pdf/);
  assert.equal(out?.missing.length, 0);
});

test("buildDirectRoleAnswerDraft returns null when no recurring intent is present", () => {
  const out = buildDirectRoleAnswerDraft({
    candidateName: "Alex",
    roleName: "Founding Ops",
    candidateText: "Thanks for reaching out.",
    facts: {
      role_location: "San Francisco, CA",
    },
  });
  assert.equal(out, null);
});

test("buildDirectRoleAnswerDraft handles scheduling link naturally with first name", () => {
  const out = buildDirectRoleAnswerDraft({
    candidateName: "Sree Vital Chalamalasetty",
    roleName: "Founding Engineer",
    candidateText: "Thanks, this sounds aligned. Please share the scheduling link.",
    facts: {
      global_calendar_link: "https://example.com/calendar/recruiter",
    },
  });
  assert.ok(out);
  assert.match(String(out?.body_text ?? ""), /^Hi Sree,/m);
  assert.match(String(out?.body_text ?? ""), /Here’s my calendar link: https:\/\/example\.com\/calendar\/recruiter/);
  assert.deepEqual(out?.answered, ["schedule_link"]);
});

test("buildDirectRoleAnswerDraft avoids placeholders when scheduling link is missing", () => {
  const out = buildDirectRoleAnswerDraft({
    candidateName: "Sree Vital Chalamalasetty",
    roleName: null,
    candidateText: "Please share your scheduling link.",
    facts: {},
  });
  assert.ok(out);
  assert.match(String(out?.body_text ?? ""), /I don’t have a calendar link saved yet/i);
  assert.doesNotMatch(String(out?.body_text ?? ""), /\[.*calendar.*\]/i);
});

test("buildDirectRoleAnswerDraft ignores quoted thread text for intent detection", () => {
  const out = buildDirectRoleAnswerDraft({
    candidateName: "Marie Smith",
    roleName: "Strategic Projects Lead",
    candidateText: [
      "Interested to learn more!",
      "",
      "On Tue, Feb 10, 2026 at 7:53 AM Recruiter <recruiter@example.com> wrote:",
      "> Hey Marie,",
      "> - $150k-$300k plus equity",
      "> - In-person in SF",
      "> If this sounds interesting, just reply and I'll send a scheduling link.",
    ].join("\n"),
    facts: {
      global_calendar_link: "https://example.com/calendar/recruiter",
    },
  });
  assert.ok(out);
  const text = String(out?.body_text ?? "");
  assert.match(text, /Great to hear you're interested\./);
  assert.match(text, /Here’s my calendar link: https:\/\/example\.com\/calendar\/recruiter/);
  assert.doesNotMatch(text, /remaining details shortly/i);
  assert.doesNotMatch(text, /salary range/i);
});

test("buildDirectRoleAnswerDraft avoids re-sending calendar when thread already has scheduled confirmation", () => {
  const out = buildDirectRoleAnswerDraft({
    candidateName: "Marie Smith",
    roleName: "Strategic Projects Lead",
    candidateText: "Amazing, I booked time and I’m excited to chat tomorrow!",
    threadText: [
      "Recruiter: Here’s my calendar link: https://example.com/calendar/recruiter",
      "Candidate: Great, booked for tomorrow at 11am.",
    ].join("\n"),
    facts: {
      global_calendar_link: "https://example.com/calendar/recruiter",
    },
  });
  assert.ok(out);
  const text = String(out?.body_text ?? "");
  assert.match(text, /all set for our scheduled chat/i);
  assert.doesNotMatch(text, /Here’s my calendar link:/i);
});
