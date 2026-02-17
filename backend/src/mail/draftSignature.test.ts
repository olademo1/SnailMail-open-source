import test from "node:test";
import assert from "node:assert/strict";
import { ensureRecruiterSignature } from "./draftSignature";

test("ensureRecruiterSignature appends Best, Recruiter when missing", () => {
  const out = ensureRecruiterSignature("Hi Alex,\n\nThanks for your note.");
  assert.match(out, /Best,\nRecruiter$/);
});

test("ensureRecruiterSignature replaces trailing signoff name", () => {
  const out = ensureRecruiterSignature("Hi Alex,\n\nHere is the info.\n\nThanks,\nRecruiting Team");
  assert.match(out, /Best,\nRecruiter$/);
  assert.doesNotMatch(out, /Recruiting Team$/);
});

test("ensureRecruiterSignature keeps a single canonical signoff", () => {
  const out = ensureRecruiterSignature("Hi Alex,\n\nSounds good.\n\nBest,\nRecruiter");
  const matches = out.match(/Best,\nRecruiter/g) ?? [];
  assert.equal(matches.length, 1);
});
