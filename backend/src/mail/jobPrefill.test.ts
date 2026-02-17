import test from "node:test";
import assert from "node:assert/strict";
import { prefillRoleFromJobLink } from "./jobPrefill";

test("prefillRoleFromJobLink parses Paraform structured role fields", async () => {
  const originalFetch = globalThis.fetch;

  const nextData = {
    props: {
      pageProps: {
        initialRoleData: {
          name: "Founding Operations",
          description:
            "<p><strong>We are looking for a Founding Operations leader.</strong></p><ul><li><p>Own marketplace operations.</p></li><li><p>Work with engineering.</p></li></ul>",
          salaryLowerBound: 140000,
          salaryUpperBound: 180000,
          currencyType: "USD",
          employmentType: "Full-time",
          workplaceType: "On-site",
          workPlaceText: "5 days in-office in San Francisco, CA",
          locations: ["San Francisco"],
          years_experience_min: "1",
          years_experience_max: "4",
          experience_info: "startup or consulting background preferred",
          equity: "Competitive equity",
          visa_text: "Visa sponsorship not available",
          visa_text_more: "H1B transfer okay",
          hiring_manager: { user: { name: "Rayan Garg" } },
          company: {
            name: "Theta",
            description: "<p>Theta builds simulation environments for expert agents.</p>",
            size: 6,
            locations: ["San Francisco"],
            websiteUrl: "https://thetasoftware.com/",
            linkedinUrl: "https://www.linkedin.com/company/try-theta-software/",
            foundingYear: 2025,
            fundingAmount: "$4.2M",
          },
          role_question: [
            { question: "Interview process", answer: "Recruiter screen -> HM -> Panel -> Final" },
          ],
          direct_manager_linkedin_url: "https://www.linkedin.com/in/rayan-garg/",
        },
      },
    },
  };
  const html = `<!doctype html><html><head><title>Founding Operations at Theta</title></head><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></body></html>`;

  globalThis.fetch = (async () =>
    new Response(html, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    })) as typeof globalThis.fetch;

  try {
    const out = await prefillRoleFromJobLink({
      sourceUrl: "https://www.paraform.com/share/theta/abc123",
      openAiApiKey: "",
    });

    assert.equal(out.name_hint, "Founding Operations");
    assert.equal(out.subject_contains_hint, null);
    assert.equal(out.role_location, "San Francisco");
    assert.equal(out.role_salary_range, "$140K - $180K");
    assert.equal(out.role_work_policy, "On-site - 5 days in-office in San Francisco, CA");
    assert.equal(out.role_interview_process, "Recruiter screen -> HM -> Panel -> Final");
    assert.match(out.job_description, /We are looking for a Founding Operations leader/);
    assert.match(out.job_description, /Own marketplace operations/);
    assert.equal(out.role_experience, "1-4 years of experience - startup or consulting background preferred");
    assert.equal(out.role_equity, "Competitive equity");
    assert.equal(out.role_visa_policy, "Visa sponsorship not available - H1B transfer okay");
    assert.equal(out.role_employment_type, "Full-time");
    assert.match(out.role_report_to ?? "", /rayan-garg/);
    assert.equal(out.role_company_name, "Theta");
    assert.equal(out.role_team_size, "6 employees");
    assert.equal(out.role_company_locations, "San Francisco");
    assert.equal(out.role_founded_year, "2025");
    assert.equal(out.role_total_funding, "$4.2M");
    assert.equal(out.role_company_website, "https://thetasoftware.com/");
    assert.equal(out.role_company_linkedin, "https://www.linkedin.com/company/try-theta-software/");
    assert.match(out.extra_context ?? "", /Equity:/);
    assert.match(out.extra_context ?? "", /Visa sponsorship:/);
    assert.match(out.extra_context ?? "", /Hiring manager:/);
    assert.match(out.extra_context ?? "", /Team size:/);
    assert.ok(out.notes.includes("paraform_structured_parse"));
    assert.equal(out.confidence, 0.91);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("prefillRoleFromJobLink preserves Paraform description sections as-is", async () => {
  const originalFetch = globalThis.fetch;
  const nextData = {
    props: {
      pageProps: {
        initialRoleData: {
          name: "Senior Full-Stack Engineer",
          description:
            "<h3>About this role</h3><p>Build voice AI systems.</p><h3>About the team</h3><p>Small founding team.</p><h3>Role responsibilities</h3><ul><li><p>Ship product fast.</p></li></ul><h3>Tech stack</h3><p>Node.js, React, Postgres.</p><h3>The product</h3><p>Automation for healthcare workflows.</p>",
          salaryLowerBound: 170000,
          salaryUpperBound: 250000,
          currencyType: "USD",
          employmentType: "Full-time",
          workplaceType: "On-site",
          workPlaceText: "NYC or Remote (US)",
          locations: ["New York, NY"],
          years_experience_min: "5",
          years_experience_max: "15",
          experience_info: "in fullstack engineering",
          company: { name: "Clarion", size: 12, locations: ["New York, NY"] },
        },
      },
    },
  };
  const html = `<!doctype html><html><head><title>Senior Full-Stack Engineer at Clarion</title></head><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></body></html>`;

  globalThis.fetch = (async () =>
    new Response(html, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    })) as typeof globalThis.fetch;

  try {
    const out = await prefillRoleFromJobLink({
      sourceUrl: "https://www.paraform.com/share/clarion/xyz123",
      openAiApiKey: "",
    });

    assert.match(out.job_description, /About this role/);
    assert.match(out.job_description, /About the team/);
    assert.match(out.job_description, /Role responsibilities/);
    assert.match(out.job_description, /Tech stack/);
    assert.match(out.job_description, /The product/);
    assert.equal(out.role_about_team, "Small founding team.");
    assert.equal(out.role_tech_stack, "Node.js, React, Postgres.");
    assert.equal(out.role_product, "Automation for healthcare workflows.");
    assert.equal(out.role_experience, "5-15 years of experience - in fullstack engineering");
    assert.equal(out.role_qualifications, "5-15 years of experience - in fullstack engineering");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("prefillRoleFromJobLink normalizes malformed Paraform experience ranges", async () => {
  const originalFetch = globalThis.fetch;
  const nextData = {
    props: {
      pageProps: {
        initialRoleData: {
          name: "Senior Full-Stack Engineer",
          description:
            "<h3>About this role</h3><p>Build voice AI systems.</p><h3>Qualifications</h3><ul><li><p>5–15 years of experience in fullstack engineering</p></li></ul>",
          years_experience_max: "15",
          experience_info: "- 15 years of experience in fullstack engineering",
        },
      },
    },
  };
  const html = `<!doctype html><html><head><title>Senior Full-Stack Engineer at Clarion</title></head><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></body></html>`;

  globalThis.fetch = (async () =>
    new Response(html, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    })) as typeof globalThis.fetch;

  try {
    const out = await prefillRoleFromJobLink({
      sourceUrl: "https://www.paraform.com/share/clarion/xyz123",
      openAiApiKey: "",
    });

    assert.equal(out.role_experience, "5-15 years of experience - in fullstack engineering");
    assert.equal(out.role_qualifications, "5-15 years of experience - in fullstack engineering");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("prefillRoleFromJobLink normalizes heuristic qualifications to include full range", async () => {
  const originalFetch = globalThis.fetch;
  const html = `<!doctype html><html><head><title>Senior Full-Stack Engineer</title></head><body>
    <h2>About this role</h2>
    <p>Build products in healthcare AI.</p>
    <h2>Qualifications</h2>
    <p>- 15 years of experience in fullstack engineering</p>
    <p>Range is 5 - 15 years of experience for this role.</p>
  </body></html>`;

  globalThis.fetch = (async () =>
    new Response(html, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    })) as typeof globalThis.fetch;

  try {
    const out = await prefillRoleFromJobLink({
      sourceUrl: "https://example.com/jobs/senior-full-stack-engineer",
      openAiApiKey: "",
    });

    assert.equal(out.role_experience, "5-15 years of experience - in fullstack engineering");
    assert.equal(out.role_qualifications, "5-15 years of experience - in fullstack engineering");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
