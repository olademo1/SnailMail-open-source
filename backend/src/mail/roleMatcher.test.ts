import test from "node:test";
import assert from "node:assert/strict";
import { isRoleMatchReliable, matchBestRoleTemplate, type RoleTemplate } from "./roleMatcher";

const templates: RoleTemplate[] = [
  {
    id: 1,
    name: "Founding Ops",
    role_title: "Founding Operations Manager",
    subject_contains: "Founding Operations Role",
    outgoing_subject: "Founding Ops @ Series B",
    role_source_url: null,
    job_description: "Own hiring ops and cross-functional recruiting process.",
    role_keywords: "founding ops, operations manager, series b",
    role_location: null,
    role_salary_range: null,
    role_work_policy: null,
    role_job_link: null,
    role_job_pdf_link: null,
    role_job_pdf_path: null,
    role_job_pdf_name: null,
    role_job_pdf_mime: null,
    role_interview_process: null,
    extra_context: null,
    created_at: 1,
  },
  {
    id: 2,
    name: "Backend Engineer",
    role_title: "Principal Backend Engineer",
    subject_contains: "Principal Backend Engineer",
    outgoing_subject: "Principal Backend Engineer",
    role_source_url: null,
    job_description: "Backend distributed systems role.",
    role_keywords: "backend, distributed systems, principal",
    role_location: null,
    role_salary_range: null,
    role_work_policy: null,
    role_job_link: null,
    role_job_pdf_link: null,
    role_job_pdf_path: null,
    role_job_pdf_name: null,
    role_job_pdf_mime: null,
    role_interview_process: null,
    extra_context: null,
    created_at: 2,
  },
];

test("matchBestRoleTemplate picks the strongest subject + keyword match", () => {
  const match = matchBestRoleTemplate(templates, {
    subject: "Re: Founding Operations Role @ Startup",
    textBody: "I am interested in the founding ops role and series b scope.",
    fromAddress: "candidate@gmail.com",
  });
  assert.ok(match);
  assert.equal(match.template.id, 1);
  assert.ok(match.score >= 6);
});

test("matchBestRoleTemplate returns null when confidence score is too low", () => {
  const match = matchBestRoleTemplate(templates, {
    subject: "Quick hello",
    textBody: "Wanted to connect.",
    fromAddress: "candidate@gmail.com",
  });
  assert.equal(match, null);
});

test("matchBestRoleTemplate can use keyword/domain overlap as a light signal", () => {
  const match = matchBestRoleTemplate(
    [
      {
        id: 3,
        name: "Paraform Recruiter",
        role_title: "Recruiter",
        subject_contains: "Recruiting",
        outgoing_subject: "Recruiting Role",
        role_source_url: null,
        job_description: "Recruiting role.",
        role_keywords: "paraform, recruiting",
        role_location: null,
        role_salary_range: null,
        role_work_policy: null,
        role_job_link: null,
        role_job_pdf_link: null,
        role_job_pdf_path: null,
        role_job_pdf_name: null,
        role_job_pdf_mime: null,
        role_interview_process: null,
        extra_context: null,
        created_at: 3,
      },
    ],
    {
      subject: "Recruiting conversation",
      textBody: "Interested in the role.",
      fromAddress: "eve@example.com",
    },
  );
  assert.ok(match);
  assert.equal(match.template.id, 3);
});

test("matchBestRoleTemplate can infer role from thread body even when subject line changes", () => {
  const match = matchBestRoleTemplate(
    [
      {
        id: 4,
        name: "Founding Operations",
        role_title: "Founding Operations Lead",
        subject_contains: "Founding Operations Role @ Startup",
        outgoing_subject: "Re: Founding Operations",
        role_source_url: null,
        job_description: "Founding operations leader to run recruiting and marketplace operations.",
        role_keywords: null,
        role_location: null,
        role_salary_range: null,
        role_work_policy: null,
        role_job_link: null,
        role_job_pdf_link: null,
        role_job_pdf_path: null,
        role_job_pdf_name: null,
        role_job_pdf_mime: null,
        role_interview_process: null,
        extra_context: null,
        created_at: 4,
      },
    ],
    {
      subject: "Re: quick question",
      textBody:
        "Thanks. About the Founding Operations opportunity, can you share the location and comp? Also curious about the marketplace operations scope.",
      fromAddress: "candidate@gmail.com",
    },
  );
  assert.ok(match);
  assert.equal(match.template.id, 4);
});

test("isRoleMatchReliable rejects weak keyword-only matches", () => {
  const match = matchBestRoleTemplate(
    [
      {
        id: 5,
        name: "Founding Operations",
        role_title: "Founding Operations Lead",
        subject_contains: "Founding Operations Role @ Startup",
        outgoing_subject: "Re: Founding Operations",
        role_source_url: null,
        job_description: "Founding operations role.",
        role_keywords: "operations, startup, role",
        role_location: null,
        role_salary_range: null,
        role_work_policy: null,
        role_job_link: null,
        role_job_pdf_link: null,
        role_job_pdf_path: null,
        role_job_pdf_name: null,
        role_job_pdf_mime: null,
        role_interview_process: null,
        extra_context: null,
        created_at: 5,
      },
    ],
    {
      subject: "Quick intro",
      textBody: "Curious about startup operations in general.",
      fromAddress: "candidate@gmail.com",
    },
    3,
  );
  if (!match) assert.fail("expected a weak match for this test");
  assert.equal(isRoleMatchReliable(match), false);
});
