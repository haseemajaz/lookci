import { test } from "node:test";
import assert from "node:assert/strict";
import { auditA11y, type A11yNode } from "../src/a11y.ts";
import { formatAudit, formatDiff, type ScreenResult } from "../src/report.ts";

const f = (x: number, y: number) => ({ x, y, width: 100, height: 44 });
const text = (label: string, y: number) => ({ role: "text", label, frame: f(0, y) });

test("diff text matches the spec example (docs/05-spec.md §3.3)", () => {
  const results: ScreenResult[] = [
    {
      screen: "settings", status: "changed", pixelRatio: 0.032, stable: true,
      changes: [
        { kind: "changed", before: { role: "button", label: "Save", id: "save", frame: f(0, 0) }, after: { role: "button", label: "Submit", id: "save", frame: f(0, 0) }, fields: ["label"] },
        { kind: "removed", before: text("Last synced 2m ago", 50) },
        ...[1, 2, 3, 4, 5, 6].map((i) => ({ kind: "changed" as const, before: text(`row ${i}`, i * 50), after: text(`row ${i}`, i * 50 + 44), fields: ["frame" as const] })),
      ],
    },
    { screen: "profile", status: "unchanged", pixelRatio: 0, stable: true, changes: [] },
    { screen: "onboarding-2", status: "new", stable: true, changes: [] },
  ];
  assert.equal(
    formatDiff(results),
    [
      'settings      CHANGED  pixels 3.20%  (2 semantic)',
      '  ~ button "Save" → "Submit"  [id save]',
      '  - text "Last synced 2m ago"',
      '  ↕ 6 elements shifted (0, +44)',
      'profile       unchanged',
      'onboarding-2  NEW (no baseline)',
      '',
      '3 screens: 1 changed, 1 new, 1 unchanged',
    ].join("\n"),
  );
});

test("few moves are listed one by one; value, add, missing and unstable render", () => {
  const out = formatDiff([
    {
      screen: "home", status: "changed", pixelRatio: 0.5, stable: false,
      changes: [
        { kind: "changed", before: text("A", 0), after: text("A", 10), fields: ["frame"] },
        { kind: "changed", before: { role: "switch", label: "Wifi", value: "0", frame: f(0, 0) }, after: { role: "switch", label: "Wifi", value: "1", frame: f(0, 0) }, fields: ["value"] },
        { kind: "added", after: { role: "button", label: "Retry", id: "retry", frame: f(0, 0) } },
      ],
    },
    { screen: "old", status: "missing", stable: true, changes: [] },
  ]);
  assert.equal(
    out,
    [
      'home  CHANGED  pixels 50.00%  (2 semantic)  ⚠ unstable: never settled',
      '  ~ switch "Wifi" value "0" → "1"',
      '  + button "Retry"  [id retry]',
      '  ↕ text "A" shifted (0, +10)',
      'old   MISSING (in baseline, not captured)',
      '',
      '2 screens: 1 changed, 1 missing',
    ].join("\n"),
  );
});

test("no baseline for this fingerprint says re-baseline, not failure", () => {
  const out = formatDiff([{ screen: "a", status: "new", stable: true, changes: [] }], { noBaselineFor: "abc123def456" });
  assert.match(out.split("\n")[0]!, /^No baselines for fingerprint abc123def456/);
});

test("audit text groups findings by screen", () => {
  const out = formatAudit([
    { screen: "home", findings: [{ rule: "small-target", element: { role: "button", label: "x", frame: { x: 0, y: 0, width: 20, height: 20 } } }] },
    { screen: "profile", findings: [] },
  ]);
  assert.equal(out, 'home\n  small-target  button "x"  20×20 pt\nprofile  ok');
});

const syntheticButton = (platform?: "android"): A11yNode => ({
  role: "other",
  ...(platform ? { platform } : {}),
  frame: { x: 0, y: 0, width: 400, height: 800 },
  children: [
    { role: "button", label: "x", frame: { x: 80, y: 120, width: 20, height: 20 } },
  ],
});

test("audit text uses dp for a 20×20 Android button and pt for iOS", () => {
  const android = formatAudit([{ screen: "home", findings: auditA11y(syntheticButton("android")) }], "android");
  const ios = formatAudit([{ screen: "home", findings: auditA11y(syntheticButton()) }], "ios");
  assert.equal(android, 'home\n  small-target  button "x"  20×20 dp');
  assert.equal(ios, 'home\n  small-target  button "x"  20×20 pt');
});
