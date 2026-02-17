import test from "node:test";
import assert from "node:assert/strict";
import { classifyRecipientVisibility } from "./recipientTargeting";

test("classifyRecipientVisibility returns direct when account is in To", () => {
  const result = classifyRecipientVisibility({
    accountEmail: "recruiter@example.com",
    to: [{ address: "recruiter@example.com" }],
    cc: [],
    headers: {},
  });
  assert.equal(result, "direct");
});

test("classifyRecipientVisibility returns cc when account is only in CC", () => {
  const result = classifyRecipientVisibility({
    accountEmail: "recruiter@example.com",
    to: [{ address: "other@example.com" }],
    cc: [{ address: "recruiter@example.com" }],
    headers: {},
  });
  assert.equal(result, "cc");
});

test("classifyRecipientVisibility returns bcc_likely when delivery headers include account", () => {
  const result = classifyRecipientVisibility({
    accountEmail: "recruiter@example.com",
    to: [{ address: "other@example.com" }],
    cc: [],
    headers: { "delivered-to": "recruiter@example.com" },
  });
  assert.equal(result, "bcc_likely");
});

test("classifyRecipientVisibility returns unknown when no direct evidence", () => {
  const result = classifyRecipientVisibility({
    accountEmail: "recruiter@example.com",
    to: [{ address: "other@example.com" }],
    cc: [],
    headers: {},
  });
  assert.equal(result, "unknown");
});

