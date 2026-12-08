import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { A11yNode } from "../src/a11y.ts";
import { openStore } from "../src/store.ts";
import { png } from "./helpers.ts";

const cli = new URL("../src/cli.ts", import.meta.url).pathname;
const run = (cwd: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr };
};
const fp = { platform: "ios" as const, device: "iPhone 16", runtime: "iOS 18.2", xcode: "16.2", macos: "15.2", arch: "arm64" };
const tree = (label: string): A11yNode => ({
  role: "other",
  frame: { x: 0, y: 0, width: 10, height: 10 },
  children: [{ role: "button", label, frame: { x: 0, y: 0, width: 10, height: 10 } }],
});

test("init writes a lookci.yml once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookci-cli-"));
  assert.equal(run(dir, "init").code, 0);
  assert.match(await readFile(join(dir, "lookci.yml"), "utf8"), /^version: 1/m);
  assert.equal(run(dir, "init").code, 1);
});

test("diff exits 1 on changes, accept re-baselines, then diff exits 0; review writes HTML", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookci-cli-"));
  const store = openStore(join(dir, ".lookci"));
  const r1 = await store.createRun({ fingerprint: fp, partial: false });
  await store.writeScreen(r1, "home", { png: png(10, 10, [255, 255, 255]), tree: tree("Save"), stable: true });
  await store.finishRun(r1);
  let d = run(dir, "diff");
  assert.equal(d.code, 1, d.out);
  assert.match(d.out, /home\s+NEW/);
  assert.match(run(dir, "accept").out, /Accepted 1 screen/);
  assert.equal(run(dir, "diff").code, 0);

  const r2 = await store.createRun({ fingerprint: fp, partial: false });
  await store.writeScreen(r2, "home", { png: png(10, 10, [0, 0, 0]), tree: tree("Submit"), stable: true });
  await store.finishRun(r2);
  await store.writeIntent(r2, "home", "Renamed <Save>");
  d = run(dir, "diff");
  assert.equal(d.code, 1);
  assert.match(d.out, /~ button "Save" → "Submit"/);
  const rv = run(dir, "review");
  assert.equal(rv.code, 0, rv.out);
  const html = await readFile(join(dir, ".lookci", "runs", r2, "review.html"), "utf8");
  assert.match(html, /Renamed &lt;Save&gt;/);
  assert.match(html, /diffs\/home\.png/);
});

test("options are per command: accept rejects capture's --screens instead of accepting everything", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookci-cli-"));
  const r = run(dir, "accept", "--screens", "home");
  assert.equal(r.code, 1);
  assert.match(r.out, /screens/);
});

test("review handles a screen named like an Object.prototype member", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookci-cli-"));
  const store = openStore(join(dir, ".lookci"));
  const r1 = await store.createRun({ fingerprint: fp, partial: false });
  await store.writeScreen(r1, "constructor", { png: png(10, 10, [255, 255, 255]), tree: tree("Save"), stable: true });
  await store.finishRun(r1);
  const rv = run(dir, "review");
  assert.equal(rv.code, 0, rv.out);
});

test("accept with an empty --screen list fails instead of accepting nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookci-cli-"));
  const store = openStore(join(dir, ".lookci"));
  const r1 = await store.createRun({ fingerprint: fp, partial: false });
  await store.writeScreen(r1, "home", { png: png(10, 10, [255, 255, 255]), tree: tree("Save"), stable: true });
  await store.finishRun(r1);
  assert.equal(run(dir, "accept", "--screen", ",").code, 1);
});

test("review shows no diff image when the screen size changed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookci-cli-"));
  const store = openStore(join(dir, ".lookci"));
  const r1 = await store.createRun({ fingerprint: fp, partial: false });
  await store.writeScreen(r1, "home", { png: png(10, 10, [255, 255, 255]), tree: tree("Save"), stable: true });
  await store.finishRun(r1);
  run(dir, "accept");
  const r2 = await store.createRun({ fingerprint: fp, partial: false });
  await store.writeScreen(r2, "home", { png: png(12, 12, [255, 255, 255]), tree: tree("Save"), stable: true });
  await store.finishRun(r2);
  assert.equal(run(dir, "review").code, 0);
  assert.doesNotMatch(await readFile(join(dir, ".lookci", "runs", r2, "review.html"), "utf8"), /diffs\/home\.png/);
});

test("unknown command prints usage and exits 2", () => {
  const r = run(tmpdir(), "nope");
  assert.equal(r.code, 2);
  assert.match(r.out, /Usage: lookci/);
});

test("--version and -v print the package version and exit 0", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  for (const flag of ["--version", "-v"]) {
    const r = run(tmpdir(), flag);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.out.trim(), pkg.version);
  }
});
