import { test } from "node:test";
import assert from "node:assert/strict";
import { auditA11y, clippedElements, copySlop, diffA11y, insetViolations, overlappingTargets, type A11yNode } from "../src/a11y.ts";

const f = (x: number, y: number, width = 100, height = 44) => ({ x, y, width, height });
const screen = (children: A11yNode[]): A11yNode => ({ role: "other", frame: f(0, 0, 390, 844), children });

test("identical trees have no changes", () => {
  const t = screen([{ role: "button", label: "Save", id: "save", frame: f(10, 10) }]);
  assert.deepEqual(diffA11y(t, t), []);
});

test("id match reports a label change, not add+remove", () => {
  const before = screen([{ role: "button", label: "Save", id: "save", frame: f(10, 10) }]);
  const after = screen([{ role: "button", label: "Submit", id: "save", frame: f(10, 10) }]);
  const [c, ...rest] = diffA11y(before, after);
  assert.equal(rest.length, 0);
  assert.equal(c?.kind, "changed");
  assert.deepEqual(c?.kind === "changed" && c.fields, ["label"]);
});

test("role+label match in document order, then frame move > 2pt is a change", () => {
  const before = screen([
    { role: "text", label: "Hello", frame: f(0, 100) },
    { role: "text", label: "Hello", frame: f(0, 200) },
  ]);
  const after = screen([
    { role: "text", label: "Hello", frame: f(0, 101) }, // 1pt: noise
    { role: "text", label: "Hello", frame: f(0, 244) },
  ]);
  const changes = diffA11y(before, after);
  assert.equal(changes.length, 1);
  const c = changes[0]!;
  assert.ok(c.kind === "changed");
  assert.deepEqual(c.fields, ["frame"]);
  assert.equal(c.before.frame.y, 200);
});

test("role + nearby frame matches an unlabeled-to-labeled element; far ones are add/remove", () => {
  const before = screen([
    { role: "image", label: "Avatar", frame: f(10, 10) },
    { role: "switch", value: "0", frame: f(300, 500) },
  ]);
  const after = screen([
    { role: "image", label: "Profile photo", frame: f(12, 14) },
    { role: "switch", value: "0", frame: f(300, 700) },
  ]);
  const kinds = diffA11y(before, after).map((c) => c.kind).sort();
  assert.deepEqual(kinds, ["added", "changed", "removed"]);
});

test("non-meaningful containers are ignored", () => {
  const before = screen([{ role: "other", frame: f(0, 0), children: [{ role: "text", label: "Hi", frame: f(0, 0) }] }]);
  const after = screen([{ role: "text", label: "Hi", frame: f(0, 0) }]);
  assert.deepEqual(diffA11y(before, after), []);
});

test("audit flags missing label, small target and truncation", () => {
  const t = screen([
    { role: "button", frame: f(0, 0, 44, 44) },
    { role: "button", label: "Tiny", frame: f(0, 0, 30, 30) },
    { role: "text", label: "Read more about…", frame: f(0, 0) },
    { role: "textfield", value: "typed", frame: f(0, 0, 200, 44) },
    { role: "button", label: "OK", frame: f(0, 0, 44, 44) },
  ]);
  assert.deepEqual(
    auditA11y(t).map((x) => `${x.rule}:${x.element.label ?? ""}`),
    ["missing-label:", "small-target:Tiny", "truncated:Read more about…"],
  );
});

test("small-target at an Android screen edge relaxes only the touching axis (ATF TouchTargetSizeCheck)", () => {
  const t: A11yNode = {
    role: "other", platform: "android", insets: { top: 24, bottom: 24 }, frame: f(0, 0, 360, 800),
    children: [
      { role: "button", label: "Left edge", frame: f(0, 100, 40, 28) }, // hugs the left edge: width passes (40 ≥ 32), height fails (28 < 48)
      { role: "button", label: "Bottom edge", frame: f(200, 768, 40, 32) }, // hugs the bottom edge: width fails (40 < 48), height passes (32 ≥ 32)
      { role: "button", label: "Corner", frame: f(328, 768, 32, 32) }, // hugs both edges: both axes relax → passes
      { role: "button", label: "Inner", frame: f(100, 300, 32, 48) }, // inside the screen: width fails (32 < 48)
    ],
  };
  assert.deepEqual(
    auditA11y(t).map((f) => f.element.label),
    ["Left edge", "Bottom edge", "Inner"],
  );
});

test("elements with different ids never pair up, by label or by position", () => {
  const save = { role: "button", label: "Go", id: "save", frame: f(0, 100) };
  const del = { role: "button", label: "Go", id: "delete", frame: f(0, 100) };
  const kinds = diffA11y(screen([save]), screen([del])).map((c) => c.kind).sort();
  assert.deepEqual(kinds, ["added", "removed"]);
  const unlabeled = (id: string) => ({ role: "button", id, frame: f(0, 100) });
  assert.deepEqual(diffA11y(screen([unlabeled("save")]), screen([unlabeled("delete")])).map((c) => c.kind).sort(), ["added", "removed"]);
});

// New rules: insets, clipped, overlap, copy slop. Frames are iOS points on a 390×844 screen.
const el = (role: string, label: string | undefined, x: number, y: number, width: number, height: number, children?: A11yNode[]): A11yNode => ({
  role, ...(label !== undefined && { label }), frame: { x, y, width, height }, ...(children && { children }),
});

test("insets: a leaf entirely inside the top 47 pt or bottom 34 pt is flagged; partly inside, a header bar with children and small screens are not", () => {
  const tree = screen([
    el("text", "Clock", 150, 10, 90, 20), // inside the status bar
    el("button", "Home", 20, 820, 100, 20), // inside the home-indicator band
    el("text", "Title", 20, 60, 200, 30), // below the status bar
    el("button", "Back", 8, 44, 44, 44), // 3 of 44 pt inside: a list scrolled under the bar looks the same
    el("text", "Row", 20, 800, 100, 30), // 20 of 30 pt inside the bottom band
    el("other", "Header", 0, 0, 390, 90, [el("text", "Inbox", 20, 55, 100, 24)]), // the bar's background runs under the status bar
    el("text", "Scrolled out", 20, -80, 100, 20),
  ]);
  assert.deepEqual(insetViolations(tree).map((v) => [v.element.label, v.band]), [["Clock", "top"], ["Home", "bottom"]]);
  assert.deepEqual(insetViolations({ ...tree, frame: f(0, 0, 375, 667) }), [], "no notch or home indicator below 800 pt tall: bands unknown");
  assert.deepEqual(insetViolations({ ...tree, frame: f(0, 0, 0, 0) }), [], "unknown screen size");
});

test("clipped: a leaf past its labelled parent or the screen's side edge by more than 2 pt is flagged; offscreen, vertical and unlabelled-parent cases are not", () => {
  const tree = screen([
    el("button", "Subscribe now", 20, 100, 120, 44, [el("text", "Subscribe now", 24, 110, 140, 20)]), // 24 pt past the button's right edge
    el("text", "Cut off", 380, 200, 60, 20), // 50 pt past the screen
    el("button", "Fits", 20, 300, 120, 44, [el("text", "Fits", 24, 310, 100, 20)]),
    el("text", "Off right", 400, 400, 60, 20), // fully offscreen: scrolled content
    el("text", "Under fold", 20, 830, 100, 40), // vertical overhang at the screen edge is scrolling
    el("other", undefined, 0, 500, 100, 40, [el("text", "Anonymous parent", 90, 500, 100, 20)]), // unlabelled container: may scroll
    el("text", "Edge", 291, 600, 100, 20), // 1 pt over: rounding
  ]);
  assert.deepEqual(clippedElements(tree).map((c) => [c.element.label, c.edge, c.by, c.of]), [
    ["Subscribe now", "right", 24, "parent"],
    ["Cut off", "right", 50, "screen"],
  ]);
});

test("overlap: sibling controls intersecting by more than 2 pt on both axes and 16 pt² are flagged; touching, nested and non-interactive ones are not", () => {
  const tree = screen([
    el("button", "Save", 20, 100, 100, 44),
    el("button", "Cancel", 100, 110, 100, 44), // 20×34 overlap
    el("button", "Next", 200, 110, 100, 44), // touches Cancel at x=200
    el("button", "Edge", 299, 110, 100, 44), // 1 pt over Next: rounding
    el("button", "Row", 20, 300, 350, 60, [el("button", "Inner", 30, 310, 40, 40)]), // nested, not siblings
    el("text", "Label", 20, 100, 100, 44), // not interactive
  ]);
  assert.deepEqual(overlappingTargets(tree).map((o) => [o.a.label, o.b.label, o.rect]), [["Save", "Cancel", { x: 100, y: 110, width: 20, height: 34 }]]);
});

test("copy slop: emoji-only labels, placeholder data and vague errors are found; real copy is clean", () => {
  const tree = screen([
    el("button", "🔥", 0, 0, 44, 44),
    el("button", "👍🏽 ", 0, 50, 44, 44),
    el("text", "Lorem ipsum dolor sit amet", 0, 100, 300, 20),
    el("text", "Welcome back, John Doe", 0, 130, 300, 20),
    el("text", "TODO: write copy", 0, 160, 300, 20),
    el("text", "example@email.com", 0, 190, 300, 20),
    el("text", "Untitled", 0, 220, 300, 20),
    el("text", "Something went wrong", 0, 250, 300, 20),
    el("text", "An error occurred while saving", 0, 280, 300, 20),
    el("text", "Error", 0, 310, 300, 20),
    el("text", "$0.00", 0, 340, 100, 20),
    el("text", "$0.00", 0, 370, 100, 20),
    el("text", "$0.00", 0, 400, 100, 20),
  ]);
  assert.deepEqual(copySlop(tree).map((s) => [s.rule, s.element.label]), [
    ["emoji-icon", "🔥"], ["emoji-icon", "👍🏽 "],
    ["placeholder-copy", "Lorem ipsum dolor sit amet"], ["placeholder-copy", "Welcome back, John Doe"],
    ["placeholder-copy", "TODO: write copy"], ["placeholder-copy", "example@email.com"], ["placeholder-copy", "Untitled"],
    ["vague-error", "Something went wrong"], ["vague-error", "An error occurred while saving"], ["vague-error", "Error"],
    ["placeholder-copy", "$0.00"], ["placeholder-copy", "$0.00"], ["placeholder-copy", "$0.00"],
  ]);
  const clean = screen([
    el("button", "Save 🔥 streak", 0, 0, 100, 44), // emoji with words
    el("text", "42", 0, 50, 30, 20), // digits are not emoji
    el("text", "©", 0, 80, 30, 20), // text-style symbol
    el("text", "$0.00", 0, 100, 60, 20), // two zero balances are real
    el("text", "$0.00", 0, 130, 60, 20),
    el("text", "Errors", 0, 160, 100, 20),
    el("text", "Todo list", 0, 190, 100, 20),
    el("other", "Card", 0, 300, 300, 100, [el("text", "Plan", 0, 300, 60, 20)]),
  ]);
  assert.deepEqual(copySlop(clean), []);
});
