import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { A11yNode } from "../src/a11y.ts";
import { fingerprintId } from "../src/fingerprint.ts";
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
  assert.equal(run(dir, "init").code, 2);
});

test("init --agents-md adds one lookci section to AGENTS.md, and running it again changes nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookci-cli-"));
  const first = run(dir, "init", "--agents-md");
  assert.equal(first.code, 0, first.out);
  const once = await readFile(join(dir, "AGENTS.md"), "utf8");
  assert.match(once, /<!-- lookci:agents-md -->/);
  assert.match(once, /Never run `lookci accept`/);
  const again = run(dir, "init", "--agents-md");
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /already/);
  assert.equal(await readFile(join(dir, "AGENTS.md"), "utf8"), once);
});

test("init --agents-md appends to an existing CLAUDE.md and keeps its text; plain init never writes it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookci-cli-"));
  assert.equal(run(dir, "init").code, 0);
  await assert.rejects(readFile(join(dir, "AGENTS.md")));
  await writeFile(join(dir, "CLAUDE.md"), "# My rules\n\nUse tabs.\n");
  const r = run(dir, "init", "--agents-md");
  assert.equal(r.code, 0, r.out);
  const text = await readFile(join(dir, "CLAUDE.md"), "utf8");
  assert.ok(text.startsWith("# My rules\n\nUse tabs.\n\n<!-- lookci:agents-md -->"), text);
  await assert.rejects(readFile(join(dir, "AGENTS.md")));
});

test("init --agents-md with both files picks the one Claude Code reads: CLAUDE.md, unless it imports AGENTS.md", async () => {
  for (const [claude, target] of [["# Rules\n", "CLAUDE.md"], ["@AGENTS.md\n", "AGENTS.md"]] as const) {
    const dir = await mkdtemp(join(tmpdir(), "lookci-cli-"));
    await writeFile(join(dir, "AGENTS.md"), "# Agents\n");
    await writeFile(join(dir, "CLAUDE.md"), claude);
    assert.equal(run(dir, "init", "--agents-md").code, 0);
    const other = target === "AGENTS.md" ? "CLAUDE.md" : "AGENTS.md";
    assert.match(await readFile(join(dir, target), "utf8"), /<!-- lookci:agents-md -->/, claude);
    assert.doesNotMatch(await readFile(join(dir, other), "utf8"), /lookci/, claude);
  }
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
  assert.match(html, /masks\/home\.png/);
  await readFile(join(dir, ".lookci", "runs", r2, "masks", "home.png")); // the red change overlay exists
  assert.match(html, /annotated\/home\.png/);
  assert.match(html, /@media print\{.*section\{break-after:page/);
  const drawn = await readFile(join(dir, ".lookci", "runs", r2, "annotated", "home.png"));
  assert.equal(drawn.subarray(1, 4).toString(), "PNG");
});

test("diff exits 2 when there is no capture to compare", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookci-cli-"));
  const r = run(dir, "diff");
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /no finished runs yet/i);
});

test("diff --json reports deterministic per-screen results and preserves exit codes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookci-cli-"));
  const store = openStore(join(dir, ".lookci"));
  const before = { png: png(10, 10, [255, 255, 255]), tree: tree("Save"), stable: true };
  const r1 = await store.createRun({ fingerprint: fp, partial: false });
  await store.writeScreen(r1, "home", before);
  await store.writeScreen(r1, "removed", before);
  await store.finishRun(r1);
  await store.accept(r1);

  const r2 = await store.createRun({ fingerprint: fp, partial: false });
  await store.writeScreen(r2, "home", { png: png(10, 10, [0, 0, 0]), tree: tree("Submit"), stable: true });
  await store.writeScreen(r2, "settings", before);
  await store.finishRun(r2);

  const changed = run(dir, "diff", "--run", r2, "--json");
  assert.equal(changed.code, 1, changed.out);
  const report = JSON.parse(changed.out);
  assert.equal(report.runId, r2);
  assert.deepEqual(report.results.map((result: { status: string }) => result.status), ["changed", "missing", "new"]);
  assert.equal(report.results[0].screen, "home");
  assert.equal(report.results[0].pixelPercent, 100);
  assert.equal(report.results[0].changes[0].before.label, "Save");
  assert.equal(report.results[0].changes[0].after.label, "Submit");
  assert.equal(Object.hasOwn(report.results[1], "pixelPercent"), false);
  assert.equal(Object.hasOwn(report.results[2], "pixelPercent"), false);
  assert.equal(run(dir, "diff", "--json").out, changed.out);

  const unchanged = run(dir, "diff", "--run", r1, "--json");
  assert.equal(unchanged.code, 0, unchanged.out);
  assert.equal(JSON.parse(unchanged.out).results[0].pixelPercent, 0);
});

test("audit --json reports findings in screen-name order and exits 1", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookci-cli-"));
  const store = openStore(join(dir, ".lookci"));
  const runId = await store.createRun({ fingerprint: fp, partial: false });
  const pngBytes = png(10, 10, [255, 255, 255]);
  const field: A11yNode = { role: "textfield", id: "email", frame: { x: 0, y: 0, width: 120, height: 44 } };
  await store.writeScreen(runId, "settings", { png: pngBytes, tree: field, stable: true });
  await store.writeScreen(runId, "home", {
    png: pngBytes,
    tree: { role: "text", label: "Welcome", frame: { x: 0, y: 0, width: 100, height: 20 } },
    stable: true,
  });
  await store.finishRun(runId);

  const audit = run(dir, "audit", "--run", runId, "--json");
  assert.equal(audit.code, 1, audit.out);
  assert.deepEqual(JSON.parse(audit.out), {
    runId,
    screens: [
      { screen: "home", findings: [] },
      { screen: "settings", findings: [{ rule: "missing-label", element: field }] },
    ],
  });
});

test("options are per command: accept rejects capture's --screens instead of accepting everything", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookci-cli-"));
  const r = run(dir, "accept", "--screens", "home");
  assert.equal(r.code, 2);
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
  assert.equal(run(dir, "accept", "--screen", ",").code, 2);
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
  assert.doesNotMatch(await readFile(join(dir, ".lookci", "runs", r2, "review.html"), "utf8"), /masks\/home\.png/);
});

test("review: a damaged PNG costs that screen its images, not the whole page", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookci-cli-"));
  const store = openStore(join(dir, ".lookci"));
  const r1 = await store.createRun({ fingerprint: fp, partial: false });
  for (const k of ["home", "broken"]) await store.writeScreen(r1, k, { png: png(10, 10, [255, 255, 255]), tree: tree("Save"), stable: true });
  await store.finishRun(r1);
  await writeFile(join(dir, ".lookci", "runs", r1, "broken.png"), "xx");
  const rv = run(dir, "review");
  assert.equal(rv.code, 0, rv.out);
  const page = await readFile(join(dir, ".lookci", "runs", r1, "review.html"), "utf8");
  assert.match(page, /"key":"broken"[^}]*"cur":null/);
  assert.match(page, /"src":"home\.png"/);
});

test("unknown command prints usage and exits 2", () => {
  const r = run(tmpdir(), "nope");
  assert.equal(r.code, 2);
  assert.match(r.out, /Usage: lookci/);
});

test("after a failed capture, diff/audit/review/accept refuse the stale run instead of reporting it as current", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookci-cli-"));
  const store = openStore(join(dir, ".lookci"));
  const r1 = await store.createRun({ fingerprint: fp, partial: false });
  await store.writeScreen(r1, "home", { png: png(10, 10, [255, 255, 255]), tree: tree("Save"), stable: true });
  await store.finishRun(r1);
  assert.equal(run(dir, "accept").code, 0);
  await store.createRun({ fingerprint: fp, partial: false }); // capture that failed mid-flow
  for (const cmd of ["diff", "audit", "review", "accept"]) {
    const r = run(dir, cmd);
    assert.equal(r.code, 2, `${cmd}: ${r.out}`);
    assert.match(r.out, /latest capture .* did not finish/, cmd);
  }
  assert.equal(run(dir, "diff", "--run", r1).code, 0);
});

test("review --screens --check prints the sliced findings and rejects unknown checks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookci-cli-"));
  const store = openStore(join(dir, ".lookci"));
  const r1 = await store.createRun({ fingerprint: fp, partial: false });
  for (const k of ["home", "about"]) await store.writeScreen(r1, k, { png: png(10, 10, [255, 255, 255]), tree: tree("Save"), stable: true });
  await store.finishRun(r1);
  const rv = run(dir, "review", "--screens", "about", "--check", "a11y");
  assert.equal(rv.code, 0, rv.out);
  assert.match(rv.out, /^1 check, 1 finding\nabout  warn   a11y   0,0 10×10 pt  button "Save" target 10×10 pt, under 44×44\n/);
  assert.doesNotMatch(rv.out, /home/);
  const page = await readFile(join(dir, ".lookci", "runs", r1, "review.html"), "utf8");
  assert.doesNotMatch(page, /<h2>home/);
  // The copied accept line covers only the screens the page shows, never the whole run.
  assert.match(page, new RegExp(`<code id="accept">lookci accept --run ${r1} --screen about</code>`));
  const bad = run(dir, "review", "--check", "vibes");
  assert.equal(bad.code, 2);
  assert.match(bad.out, /Unknown check "vibes"/);
  for (const flag of ["--screens", "--check"]) {
    const empty = run(dir, "review", flag, ",");
    assert.equal(empty.code, 2, `${flag} ,`);
    assert.match(empty.out, /Empty screens or checks/);
  }
});

test("D25: with a matrix capture, diff and accept cover every device's run; --run picks one; each device gets its own baseline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookci-cli-"));
  const store = openStore(join(dir, ".lookci"));
  const batch = { id: "2000-01-01T00-00-00-000Z", size: 2 };
  const ids: string[] = [];
  for (const device of ["iPhone 17e", "iPhone 17 Pro Max"]) {
    const runId = await store.createRun({ fingerprint: { ...fp, device }, partial: false, batch });
    await store.writeScreen(runId, "home", { png: png(10, 10, [255, 255, 255]), tree: tree("Save"), stable: true });
    await store.finishRun(runId);
    ids.push(runId);
  }
  const d = run(dir, "diff");
  assert.equal(d.code, 1, d.out);
  assert.match(d.out, /## iPhone 17e \(run .*\n[\s\S]*## iPhone 17 Pro Max \(run /);
  const json = JSON.parse(run(dir, "diff", "--json").out) as { runs: { device: string }[] };
  assert.deepEqual(json.runs.map((r) => r.device), ["iPhone 17e", "iPhone 17 Pro Max"]);
  const a = run(dir, "accept");
  assert.match(a.out, /iPhone 17e: Accepted 1 screen[\s\S]*iPhone 17 Pro Max: Accepted 1 screen/);
  assert.equal(run(dir, "diff").code, 0);
  assert.equal(run(dir, "diff", "--run", ids[0]!).out.includes("##"), false);
});

test("accept across a batch is all or nothing: a --screen key missing from any run changes no baseline; home@dark names home in a dark-variant run", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookci-cli-"));
  const store = openStore(join(dir, ".lookci"));
  const batch = { id: "2000-01-01T00-00-00-000Z", size: 2 };
  const make = async (variant: "dark" | undefined, keys: string[]) => {
    const fingerprint = { ...fp, ...(variant && { variant }) };
    const runId = await store.createRun({ fingerprint, partial: false, batch });
    for (const k of keys) await store.writeScreen(runId, k, { png: png(10, 10, [255, 255, 255]), tree: tree("Save"), stable: true });
    await store.finishRun(runId);
    return fingerprintId(fingerprint);
  };
  const plain = await make(undefined, ["home", "home@dark"]);
  const dark = await make("dark", ["home"]);

  const bad = run(dir, "accept", "--screen", "home,nope");
  assert.equal(bad.code, 2, bad.out);
  assert.match(bad.out, /has no screen\(s\): nope/);
  assert.deepEqual([await store.baselineKeys(plain), await store.baselineKeys(dark)], [[], []], "nothing copied before the bad key was found");

  // In the dark-variant run every screen is dark, so `home@dark` is its `home`: one --screen list fits the whole batch.
  const ok = run(dir, "accept", "--screen", "home@dark");
  assert.equal(ok.code, 0, ok.out);
  assert.deepEqual(await store.baselineKeys(plain), ["home@dark"]);
  assert.deepEqual(await store.baselineKeys(dark), ["home"]);
});

test("review --serve waits for the human's decision, applies accepts and exits 1 on a decline (D27)", async () => {
  const { spawn } = await import("node:child_process");
  const http = await import("node:http");
  const dir = await mkdtemp(join(tmpdir(), "lookci-cli-"));
  const store = openStore(join(dir, ".lookci"));
  const r1 = await store.createRun({ fingerprint: fp, partial: false });
  for (const s of ["home", "about"]) await store.writeScreen(r1, s, { png: png(10, 10, [255, 255, 255]), tree: tree("Save"), stable: true });
  await store.finishRun(r1);
  assert.equal(run(dir, "accept").code, 0);
  const r2 = await store.createRun({ fingerprint: fp, partial: false });
  for (const s of ["home", "about"]) await store.writeScreen(r2, s, { png: png(10, 10, [0, 0, 0]), tree: tree("Submit"), stable: true });
  await store.finishRun(r2);

  const child = spawn(process.execPath, [cli, "review", "--serve"], { cwd: dir });
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (c: string) => (out += c));
  child.stderr.setEncoding("utf8").on("data", (c: string) => (out += c));
  const exited = new Promise<number | null>((r) => child.on("exit", r));
  const url = await new Promise<string>((resolve, reject) => {
    const t = setInterval(() => {
      const m = /Review waiting at (http:\/\/127\.0\.0\.1:\d+\/)/.exec(out);
      if (m) { clearInterval(t); resolve(m[1]!); }
    }, 20);
    child.on("exit", () => { clearInterval(t); reject(new Error(out)); });
  });
  const call = (method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(new URL(path, url), { method, headers }, (res) => {
        let b = "";
        res.setEncoding("utf8").on("data", (c: string) => (b += c)).on("end", () => resolve({ status: res.statusCode!, body: b }));
      });
      req.on("error", reject);
      req.end(body);
    });
  const page = await call("GET", "/");
  assert.equal(page.status, 200);
  const token = (JSON.parse(/<script type="application\/json" id="lookci-data">(.*?)<\/script>/s.exec(page.body)![1]!) as { token: string }).token;
  assert.equal((await call("GET", "/home.png")).status, 200);
  const origin = url.slice(0, -1);
  const decided = await call("POST", "/decide", { origin, "x-lookci-token": token, "content-type": "application/json" },
    JSON.stringify({ accept: ["home"], decline: [{ screen: "about", note: "Button should stay \"Save\"" }] }));
  assert.equal(decided.status, 200, decided.body);
  assert.equal(await exited, 1, out);
  assert.match(out, /accepted: home/);
  assert.match(out, /declined: about — Button should stay "Save"/);
  const baseDir = join(dir, ".lookci", "baselines", fingerprintId(fp));
  assert.deepEqual(await readFile(join(baseDir, "home.png")), await readFile(join(dir, ".lookci", "runs", r2, "home.png")));
  assert.notDeepEqual(await readFile(join(baseDir, "about.png")), await readFile(join(dir, ".lookci", "runs", r2, "about.png")));
  const saved = JSON.parse(await readFile(join(dir, ".lookci", "runs", r2, "decision.json"), "utf8")) as { accepted: string[]; declined: { screen: string; note: string }[] };
  assert.deepEqual(saved.accepted, ["home"]);
  assert.deepEqual(saved.declined, [{ screen: "about", note: 'Button should stay "Save"' }]);
});

test("--version and -v print the package version and exit 0", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  for (const flag of ["--version", "-v"]) {
    const r = run(tmpdir(), flag);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.out.trim(), pkg.version);
  }
});
