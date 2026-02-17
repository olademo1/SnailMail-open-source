import test from "node:test";
import assert from "node:assert/strict";
import { classifyRecruitingLane, effectiveLane } from "./recruitingLane";
import type { RoleTemplate } from "./roleMatcher";

function makeTemplate(): RoleTemplate {
  return {
    id: 1,
    name: "Founding Operations",
    role_title: "Founding Operations Lead",
    subject_contains: "Founding Operations Role @ Startup",
    outgoing_subject: "Re: Founding Operations",
    role_source_url: null,
    job_description: "Founding operations leader to run recruiting and marketplace operations.",
    role_keywords: "founding operations, operations, startup",
    role_location: "San Francisco, CA",
    role_salary_range: "$140K - $180K",
    role_work_policy: "On-site",
    role_job_link: null,
    role_job_pdf_link: null,
    role_job_pdf_path: null,
    role_job_pdf_name: null,
    role_job_pdf_mime: null,
    role_interview_process: null,
    extra_context: null,
    created_at: 1,
  };
}

function makeMessage() {
  return {
    id: 10,
    account_id: "acct_1",
    account_email: "recruiter@example.com",
    subject: "Re: Founding Operations Role @ Startup",
    from_address: "candidate@gmail.com",
    to_json: JSON.stringify([{ address: "recruiter@example.com" }]),
    cc_json: JSON.stringify([]),
    headers_json: JSON.stringify({}),
    text_body: "Hi, I am interested. Can you share the location and salary range?",
    category: "mail",
    is_blocked: 0,
    recruiting_label: "important",
    recruiting_override: null,
    recruiting_updated_at: null,
  };
}

test("classifyRecruitingLane marks strong direct candidate replies as recruiting", () => {
  const out = classifyRecruitingLane({
    message: makeMessage(),
    roleTemplates: [makeTemplate()],
    priorRecruitingFromSender: false,
    priorDraftWithJobTemplateFromSender: false,
  });
  assert.equal(out.label, "recruiting");
  assert.ok(out.score >= 0.75);
});

test("classifyRecruitingLane keeps weak ambiguous messages in important", () => {
  const message = makeMessage();
  message.subject = "Quick hello";
  message.text_body = "Thanks!";
  const out = classifyRecruitingLane({
    message,
    roleTemplates: [makeTemplate()],
    priorRecruitingFromSender: false,
    priorDraftWithJobTemplateFromSender: false,
  });
  assert.equal(out.label, "important");
});

test("classifyRecruitingLane keeps CC-only visibility in important", () => {
  const message = makeMessage();
  message.to_json = JSON.stringify([{ address: "other@example.com" }]);
  message.cc_json = JSON.stringify([{ address: "recruiter@example.com" }]);
  const out = classifyRecruitingLane({
    message,
    roleTemplates: [makeTemplate()],
    priorRecruitingFromSender: false,
    priorDraftWithJobTemplateFromSender: false,
  });
  assert.equal(out.label, "important");
});

test("classifyRecruitingLane keeps non-mail categories in important", () => {
  const message = makeMessage();
  message.category = "invitation";
  const out = classifyRecruitingLane({
    message,
    roleTemplates: [makeTemplate()],
    priorRecruitingFromSender: true,
    priorDraftWithJobTemplateFromSender: true,
  });
  assert.equal(out.label, "important");
});

test("classifyRecruitingLane uses continuity + role context to keep recruiting threads in recruiting", () => {
  const message = makeMessage();
  message.text_body = "I am interested. What are the next steps for this role?";
  const out = classifyRecruitingLane({
    message,
    roleTemplates: [makeTemplate()],
    priorRecruitingFromSender: true,
    priorDraftWithJobTemplateFromSender: false,
  });
  assert.equal(out.label, "recruiting");
});

test("classifyRecruitingLane can use sender + subject + body signals for obvious recruiting replies", () => {
  const message = makeMessage();
  message.subject = "Re: quick question on compensation";
  message.from_address = "jane.talent.partner@gmail.com";
  message.text_body = "I'm interested in the role. Could you share the salary range and location?";
  const out = classifyRecruitingLane({
    message,
    roleTemplates: [],
    priorRecruitingFromSender: false,
    priorDraftWithJobTemplateFromSender: false,
  });
  assert.equal(out.label, "recruiting");
});

test("classifyRecruitingLane still keeps admin-like traffic in important despite recruiting-like subject", () => {
  const message = makeMessage();
  message.subject = "Re: interview process receipt";
  message.text_body = "Billing receipt for your subscription payment.";
  const out = classifyRecruitingLane({
    message,
    roleTemplates: [],
    priorRecruitingFromSender: false,
    priorDraftWithJobTemplateFromSender: false,
  });
  assert.equal(out.label, "important");
});

test("effectiveLane respects manual override", () => {
  assert.equal(effectiveLane({ recruiting_label: "important", recruiting_override: "recruiting" }), "recruiting");
  assert.equal(effectiveLane({ recruiting_label: "recruiting", recruiting_override: "important" }), "important");
  assert.equal(effectiveLane({ recruiting_label: "recruiting", recruiting_override: null }), "recruiting");
});
