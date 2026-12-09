import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { A11yNode } from "../src/a11y.ts";
import { fingerprintId } from "../src/fingerprint.ts";
import { PNG } from "pngjs";
import { compareGap } from "../src/annotate.ts";
import { captureText, createServer } from "../src/mcp.ts";
import { openStore } from "../src/store.ts";
import { png } from "./helpers.ts";

const fp = { platform: "ios" as const, device: "iPhone 16", runtime: "iOS 18.2", xcode: "16.2", macos: "15.2", arch: "arm64" };
const tree: A11yNode = { role: "other", frame: { x: 0, y: 0, width: 10, height: 10 }, children: [{ role: "button", frame: { x: 0, y: 0, width: 10, height: 10 } }] };

async function connect(getConfig: Parameters<typeof createServer>[0]["getConfig"] = async () => undefined) {
  const store = openStore(join(await mkdtemp(join(tmpdir(), "lookci-mcp-")), ".lookci"));
  const runId = await store.createRun({ fingerprint: fp, partial: false });
  await store.writeScreen(runId, "home", { png: png(10, 10, [255, 255, 255]), tree, stable: true });
  await store.finishRun(runId);
  const captured: unknown[] = [];
  const server = createServer({
    store,
    getConfig,
    capture: async (opts) => {
      captured.push(opts);
      return { runId, screens: [{ key: "home", stable: true }] };
    },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
  const textOf = (r: Awaited<ReturnType<typeof call>>) => (r.content as { type: string; text?: string }[])[0]?.text ?? "";
  return { client, store, runId, captured, call, textOf };
}

test("exposes exactly the six tools and never an approve/accept tool", async () => {
  const { client } = await connect();
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["audit", "capture", "diff", "explain_intent", "review", "screen"]);
});

test("review runs every check over the stored run and says when pixel had no baseline", async () => {
  const { call, textOf } = await connect();
  assert.equal(
    textOf(await call("review")),
    [
      "11 checks, 2 findings",
      "home  error  a11y   0,0 10×10 pt  button has no label",
      "home  warn   a11y   0,0 10×10 pt  button target 10×10 pt, under 44×44",
      "pixel skipped, no baseline: home",
    ].join("\n"),
  );
});

test("review keeps readable screen findings when trees and images are damaged, and says which checks it skipped", async () => {
  const root = join(await mkdtemp(join(tmpdir(), "lookci-mcp-")), ".lookci");
  const store = openStore(root);
  const keys = ["about", "home", "profile", "layout", "broken", "settings"];
  const shot = { png: png(10, 10, [255, 255, 255]), tree, stable: true };
  const first = await store.createRun({ fingerprint: fp, partial: false });
  for (const k of keys.slice(0, -1)) await store.writeScreen(first, k, shot);
  await store.finishRun(first);
  await store.accept(first);
  const runId = await store.createRun({ fingerprint: fp, partial: false });
  for (const k of keys) await store.writeScreen(runId, k, shot);
  await store.finishRun(runId);
  await writeFile(join(root, "runs", runId, "about.a11y.json"), "{ truncated");
  await writeFile(join(root, "runs", runId, "broken.a11y.json"), "null");
  await writeFile(join(root, "runs", runId, "layout.png"), "broken image");
  await writeFile(join(root, "baselines", fingerprintId(fp), "profile.a11y.json"), "{ truncated");
  await rm(join(root, "runs", runId, "settings.png"));
  const server = createServer({ store, getConfig: async () => undefined, capture: async () => ({ runId, screens: [] }) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const r = await client.callTool({ name: "review", arguments: {} });
  assert.notEqual(r.isError, true);
  const audit = (s: string) => [
    `${s.padEnd(8)}  error  a11y   0,0 10×10 pt  button has no label`,
    `${s.padEnd(8)}  warn   a11y   0,0 10×10 pt  button target 10×10 pt, under 44×44`,
  ];
  assert.equal(
    (r.content as { text: string }[])[0]!.text,
    [
      "11 checks, 8 findings",
      ...audit("home"),
      ...audit("layout"),
      ...audit("profile"),
      ...audit("settings"),
      "all checks skipped, unreadable a11y tree: about, broken",
      "contrast skipped, unreadable current PNG: layout, settings",
      "pixel skipped, unreadable current PNG: layout",
      "pixel skipped, unreadable baseline: profile",
      "pixel skipped, no baseline: settings",
    ].join("\n"),
  );
});

test("review makes an unreadable run visibly different from a clean run", async () => {
  const { store, runId, call, textOf } = await connect();
  await writeFile(join(store.root, "runs", runId, "home.a11y.json"), "null");
  assert.equal(textOf(await call("review")), [
    "Review incomplete, 0 findings",
    "all checks skipped, unreadable a11y tree: home",
  ].join("\n"));
});

test("capture passes its arguments through and summarises the run", async () => {
  const { call, captured, textOf, runId } = await connect();
  const r = await call("capture", { screens: ["home"] });
  assert.deepEqual(captured, [{ screens: ["home"] }]);
  assert.match(textOf(r), new RegExp(runId));
});

test("diff returns the text report; audit reports findings", async () => {
  const { call, textOf } = await connect();
  assert.match(textOf(await call("diff")), /home\s+NEW \(no baseline\)/);
  assert.match(textOf(await call("audit")), /missing-label {2}button/);
});

test("screen returns a PNG image; unknown screens are tool errors, not crashes", async () => {
  const { call } = await connect();
  const img = await call("screen", { screen: "home", kind: "current" });
  assert.equal((img.content as { type: string; mimeType?: string }[])[0]?.mimeType, "image/png");
  const bad = await call("screen", { screen: "nope", kind: "current" });
  assert.equal(bad.isError, true);
});

test("explain_intent stores the note on the run", async () => {
  const { call, store, runId } = await connect();
  await call("explain_intent", { screen: "home", note: "New empty state" });
  assert.deepEqual(await store.readIntent(runId), { home: "New empty state" });
});

test("review slices by screens and checks; an unknown screen is an error, not an empty review", async () => {
  const { store, runId, call, textOf } = await connect();
  const doubled: A11yNode = { role: "other", frame: { x: 0, y: 0, width: 10, height: 60 }, children: [
    { role: "text", label: "Today", frame: { x: 0, y: 0, width: 10, height: 20 } },
    { role: "text", label: "Today", frame: { x: 0, y: 22, width: 10, height: 20 } },
  ] };
  await store.writeScreen(runId, "about", { png: png(10, 10, [255, 255, 255]), tree: doubled, stable: true });
  assert.equal(textOf(await call("review", { screens: ["about"], checks: ["copy"] })), [
    "1 check, 1 finding",
    'about  warn   copy   0,0 10×42 pt  text "Today" appears twice, stacked',
  ].join("\n"));
  assert.equal(textOf(await call("review", { screens: ["home"], checks: ["copy", "pixel"] })), [
    "Review incomplete, 0 findings",
    "pixel skipped, no baseline: home",
  ].join("\n"));
  const r = await call("review", { screens: ["nope"] });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /has no screen\(s\): nope/);
});

test("review caches swarm verdicts by screen content (PNG + tree + baseline + masks) per concern", async () => {
  const { store, runId, call, textOf } = await connect();
  const saved = textOf(await call("review", { runId, checks: ["copy"], verdicts: [{ screen: "home", concern: "top", note: "Save sits\nunder the fold" }] }));
  assert.match(saved, /^cached  home  top  Save sits\\nunder the fold$/m);
  // Same content in a new run: the verdict is reused.
  const same = await store.createRun({ fingerprint: fp, partial: false });
  await store.writeScreen(same, "home", { png: png(10, 10, [255, 255, 255]), tree, stable: true });
  await store.finishRun(same);
  assert.match(textOf(await call("review", { checks: ["copy"] })), /^cached  home  top  /m);
  // Any change to the PNG, the tree or the baseline is a miss.
  await store.accept(same);
  assert.doesNotMatch(textOf(await call("review", { checks: ["copy"] })), /cached/);
  const moved = await store.createRun({ fingerprint: fp, partial: false });
  await store.writeScreen(moved, "home", { png: png(10, 10, [0, 0, 0]), tree, stable: true });
  await store.finishRun(moved);
  assert.doesNotMatch(textOf(await call("review", { checks: ["copy"] })), /cached/);
  assert.equal((await call("review", { runId, verdicts: [{ screen: "home", concern: "vibes", note: "x" }] })).isError, true);
  assert.equal((await call("review", { runId, verdicts: [{ screen: "../x", concern: "slop", note: "x" }] })).isError, true);
  // Changing the masks changes the diff the verdict judged: a miss.
  await store.writeVerdict(moved, "home", "pixel", "fine", ["clock"]);
  assert.equal((await store.readVerdicts(moved, "home", ["clock"])).pixel, "fine");
  assert.equal((await store.readVerdicts(moved, "home", [])).pixel, undefined);
  // Verdicts pin the run they judged: without runId a newer run could take them.
  const unpinned = await call("review", { verdicts: [{ screen: "home", concern: "slop", note: "x" }] });
  assert.equal(unpinned.isError, true);
  assert.match(textOf(unpinned), /runId/);
  // An empty slice is an error, never "every screen" or "every check".
  assert.equal((await call("review", { screens: [] })).isError, true);
  assert.equal((await call("review", { checks: [] })).isError, true);
});

test("review validates every verdict before writing any", async () => {
  const { client, store, runId, call, textOf } = await connect();
  try {
    await store.writeVerdict(runId, "home", "top", "Existing note");
    const valid = [
      { screen: "home", concern: "top", note: "Replacement note" },
      { screen: "home", concern: "pixel", note: "New note" },
    ];
    const rejected = await call("review", {
      runId,
      verdicts: [...valid, { screen: "unknown", concern: "top", note: "Unknown screen" }],
    });
    assert.equal(rejected.isError, true);
    assert.match(textOf(rejected), /has no screen "unknown"/);
    assert.deepEqual(await store.readVerdicts(runId, "home"), { top: "Existing note" });

    const accepted = await call("review", { runId, checks: ["copy"], verdicts: valid });
    assert.notEqual(accepted.isError, true);
    assert.deepEqual(await store.readVerdicts(runId, "home"), { top: "Replacement note", pixel: "New note" });
  } finally {
    await client.close();
    await rm(join(store.root, ".."), { recursive: true, force: true });
  }
});

test("screen kind annotated draws the review findings; compare needs a baseline", async () => {
  const { store, runId, call, textOf } = await connect();
  const img = await call("screen", { screen: "home", kind: "annotated" });
  const block = (img.content as { type: string; data?: string; mimeType?: string }[])[0]!;
  assert.equal(block.type, "image");
  assert.equal(block.mimeType, "image/png");
  const drawn = PNG.sync.read(Buffer.from(block.data!, "base64"));
  assert.deepEqual([drawn.width, drawn.height], [10, 10]);
  assert.notDeepEqual([...drawn.data.subarray(0, 4)], [255, 255, 255, 255]); // the outline covers the corner

  const none = await call("screen", { screen: "home", kind: "compare" });
  assert.equal(none.isError, true);
  assert.match(textOf(none), /no baseline/i);

  await store.accept(runId);
  const cmp = await call("screen", { screen: "home", kind: "compare" });
  const out = PNG.sync.read(Buffer.from((cmp.content as { data: string }[])[0]!.data, "base64"));
  assert.equal(out.width, 10 + compareGap(1) + 10);
});

test("review reads style.allow from the config: an allowed check's findings are dropped, the rest stay", async () => {
  const config = { style: { allow: ["emoji-icon"] }, determinism: { masks: [] } } as unknown as Awaited<ReturnType<Parameters<typeof createServer>[0]["getConfig"]>>;
  const { store, call, textOf } = await connect(async () => config);
  const emoji: A11yNode = { role: "other", frame: { x: 0, y: 0, width: 390, height: 844 }, children: [
    { role: "text", label: "🔥", frame: { x: 20, y: 100, width: 44, height: 44 } },
    { role: "text", label: "Lorem ipsum", frame: { x: 20, y: 200, width: 100, height: 20 } },
  ] };
  const runId = await store.createRun({ fingerprint: fp, partial: false });
  await store.writeScreen(runId, "slop", { png: png(390, 844, [255, 255, 255]), tree: emoji, stable: true });
  await store.finishRun(runId);
  const out = textOf(await call("review", { runId, screens: ["slop"] }));
  assert.match(out, /placeholder-copy/);
  assert.doesNotMatch(out, /emoji-icon/);
  assert.match(textOf(await call("review", { runId, screens: ["slop"], checks: ["emoji-icon", "vague-error"] })), /^2 checks, 0 findings/);
});

test("screen annotated and compare apply style.allow like review: allowed findings are not drawn", async () => {
  let allow: string[] = [];
  const { store, call, textOf } = await connect(async () => ({ style: { allow }, determinism: { masks: [] } }) as unknown as Awaited<ReturnType<Parameters<typeof createServer>[0]["getConfig"]>>);
  const emoji: A11yNode = { role: "other", frame: { x: 0, y: 0, width: 390, height: 844 }, children: [{ role: "text", label: "🔥", frame: { x: 20, y: 100, width: 44, height: 44 } }] };
  const runId = await store.createRun({ fingerprint: fp, partial: false });
  await store.writeScreen(runId, "slop", { png: png(390, 844, [255, 255, 255]), tree: emoji, stable: true });
  await store.finishRun(runId);
  assert.match(textOf(await call("review", { runId, screens: ["slop"] })), /emoji-icon/);
  const image = async (kind: string) => (await call("screen", { screen: "slop", kind, runId })).content as { data: string }[];
  const white = (data: string) => PNG.sync.read(Buffer.from(data, "base64")).data.every((v) => v === 255);
  assert.equal(white((await image("annotated"))[0]!.data), false, "the finding is drawn");
  await store.accept(runId);
  const drawn = (await image("compare"))[0]!.data;
  allow = ["emoji-icon"];
  assert.equal(white((await image("annotated"))[0]!.data), true, "allowed: nothing drawn, so badge numbers match review");
  assert.notEqual((await image("compare"))[0]!.data, drawn, "compare drops the allowed finding too");
});

test("D25: diff, review and audit cover every run of a matrix capture under a device header; a run id picks one", async () => {
  const { store, call, textOf } = await connect();
  const batch = { id: "2000-01-01T00-00-00-000Z", size: 2 };
  const ids: string[] = [];
  for (const [device, variant] of [["iPhone 17e", undefined], ["iPhone 17 Pro", "largeText"]] as const) {
    const runId = await store.createRun({ fingerprint: { ...fp, device, ...(variant && { variant }) }, partial: false, batch });
    await store.writeScreen(runId, "home", { png: png(10, 10, [255, 255, 255]), tree, stable: true });
    await store.finishRun(runId);
    ids.push(runId);
  }
  const d = textOf(await call("diff"));
  assert.match(d, new RegExp(`^## iPhone 17e \\(run ${ids[0]}\\)\\nrun ${ids[0]}\\n.*\\n\\n## iPhone 17 Pro · largeText \\(run ${ids[1]}\\)\\nrun ${ids[1]}`, "s"));
  assert.doesNotMatch(textOf(await call("diff", { runId: ids[1] })), /^##/, "one run prints as before");
  const r = textOf(await call("review"));
  assert.equal(r.match(/^## /gm)?.length, 2);
  assert.equal(r.match(/button has no label/g)?.length, 2);
  assert.equal(textOf(await call("audit")).match(/^## /gm)?.length, 2);
  assert.match(textOf(await call("review", { runId: ids[0] })), /^11 checks/);
});

test("D25: capture passes device and variant through, and prints one line per run of a matrix", async () => {
  const { call, captured } = await connect();
  await call("capture", { device: "Pixel_9", variant: "largeText" });
  assert.deepEqual(captured, [{ device: "Pixel_9", variant: "largeText" }]);
  assert.equal((await call("capture", { variant: "huge" })).isError, true);
  const run = (runId: string, label: string, stable: boolean) => ({ runId, label, screens: [{ key: "home", stable }] });
  assert.equal(
    captureText({ ...run("r1", "A", true), batch: "b", runs: [run("r1", "A", true), run("r2", "A · dark", false)] }),
    ["run r1 (A): captured 1 screen(s): home", "run r2 (A · dark): captured 1 screen(s): home", "⚠ never settled: home", "Next: call `diff`."].join("\n"),
  );
  assert.equal(captureText(run("r1", "A", true)), "run r1: captured 1 screen(s): home\nNext: call `diff`.");
});
