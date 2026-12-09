import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditA11y, flatten, insetViolations, minTarget, type A11yNode } from "../src/a11y.ts";
import { fromMaestroHierarchy } from "../src/maestro-hierarchy.ts";
import { reviewRun } from "../src/review.ts";
import { maskRects, openStore } from "../src/store.ts";
import { png } from "./helpers.ts";

const load = async (name: string) => readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const near = (a: number, b: number, eps = 0.01) => assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);
const find = (t: A11yNode, label: string) => flatten(t).find((e) => e.label === label);

test("real Android inspect_screen (Journaly chat + modal, API 36): px → dp at 420 dpi, roles from class/clickable", async () => {
  const tree = fromMaestroHierarchy(await load("maestro-inspect-android-chat-modal.json"), { density: 420 });
  assert.equal(tree.platform, "android");
  near(tree.frame.width, 1080 * 160 / 420);
  near(tree.frame.height, 2400 * 160 / 420);
  assert.equal(find(tree, "Go Pro")?.role, "button"); // android.widget.Button
  assert.equal(find(tree, "Message")?.role, "textfield"); // EditText, content-desc as label
  assert.equal(find(tree, "Performance")?.role, "button"); // clickable FrameLayout (bottom nav item)
  assert.equal(find(tree, "What did you trade today?")?.role, "text");
  const go = find(tree, "Go Pro")!;
  near(go.frame.x, 106 * 160 / 420);
  near(go.frame.width, (530 - 106) * 160 / 420);
});

test("Android system UI windows are stripped (status bar clock, wifi, battery) and measured as the top inset", async () => {
  const tree = fromMaestroHierarchy(await load("maestro-inspect-android-chat-modal.json"), { density: 420 });
  const labels = flatten(tree).map((e) => `${e.label ?? ""}|${e.id ?? ""}`).join("\n");
  assert.doesNotMatch(labels, /systemui|9:41|Wifi signal|Battery 100|T-Mobile/);
  near(tree.insets!.top, 132 * 160 / 420, 0.05); // real status bar window height from the tree
  assert.equal(tree.insets!.bottom, 24); // gesture bar is not in the tree: spike S2 measured 24 dp
  assert.ok(tree.children!.length >= 1);
});

test("status bar window listed before the app (second real capture) is stripped as well", async () => {
  const tree = fromMaestroHierarchy(await load("maestro-inspect-android-performance.json"), { density: 420 });
  assert.doesNotMatch(flatten(tree).map((e) => e.id ?? "").join(), /systemui/);
  assert.equal(find(tree, "Overview")?.role, "button");
  assert.equal(find(tree, "Equity curve over 2 trades, ending at +$2,621.50")?.role, "slider"); // SeekBar
  near(tree.frame.width, 1080 * 160 / 420);
});

test("masks on Android: dp frames scale back to screenshot pixels", async () => {
  const tree = fromMaestroHierarchy(await load("maestro-inspect-android-chat-modal.json"), { density: 420 });
  const id = "com.example.demo:id/navigation_bar_item_large_label_view";
  const [r] = maskRects(tree, new Set([id]), 1080);
  assert.ok(r);
  near(r.x, 74, 0.5);
  near(r.width, 68, 0.5);
});

test("Android audit: 48 dp targets (32 dp at the screen edge), px-sized frames never judged as dp", async () => {
  const tree = fromMaestroHierarchy(await load("maestro-inspect-android-chat-modal.json"), { density: 420 });
  const small = auditA11y(tree).filter((f) => f.rule === "small-target").map((f) => f.element.label);
  assert.ok(small.includes("Open menu"), "116 px = 44 dp is under 48");
  assert.ok(!small.includes("Turn on reminders"), "136 px = 52 dp");
  assert.equal(minTarget(tree), 48);
  assert.equal(minTarget({ role: "other", frame: { x: 0, y: 0, width: 390, height: 844 } }), 44);
});

test("ATF edge rule: only the axis touching the screen edge relaxes to 32 dp", () => {
  const tree: A11yNode = {
    role: "other", platform: "android", insets: { top: 24, bottom: 24 }, frame: { x: 0, y: 0, width: 400, height: 800 },
    children: [
      { role: "button", label: "Edge row", frame: { x: 0, y: 300, width: 40, height: 28 } }, // hugs the left edge: width ok (40 ≥ 32), height under 48 → flagged
      { role: "button", label: "Edge ok", frame: { x: 368, y: 500, width: 32, height: 48 } }, // hugs the right edge: both axes pass
      { role: "button", label: "Inner", frame: { x: 100, y: 300, width: 32, height: 48 } }, // inside the screen: width under 48 → flagged
    ],
  };
  assert.deepEqual(auditA11y(tree).map((f) => f.element.label), ["Edge row", "Inner"]);
});

test("a stored Android tree keeps platform and insets through `review` (found e2e: the stored-tree schema dropped them)", async () => {
  const store = openStore(join(await mkdtemp(join(tmpdir(), "lookci-droid-review-")), ".lookci"));
  const tree = fromMaestroHierarchy(await load("maestro-inspect-android-chat-modal.json"), { density: 420 });
  const fingerprint = { platform: "android" as const, device: "Pixel_9", api: "36", image: "x", abi: "arm64-v8a", density: 420, fontScale: 1, tz: "UTC" };
  const runId = await store.createRun({ fingerprint, partial: false });
  await store.writeScreen(runId, "chat", { png: png(10, 10, [255, 255, 255]), tree, stable: true });
  await store.finishRun(runId);
  const { findings } = await reviewRun(store, { runId, checks: ["a11y"] });
  assert.match(findings.find((f) => f.note.includes("Open menu"))!.note, /44×44 dp, under 48/);
});

test("Android insets use the tree's real bands, on any screen height", () => {
  const leaf = (label: string, y: number): A11yNode => ({ role: "text", label, frame: { x: 10, y, width: 100, height: 14 } });
  const tree: A11yNode = {
    role: "other", platform: "android", insets: { top: 50, bottom: 24 }, frame: { x: 0, y: 0, width: 360, height: 640 },
    children: [leaf("Clock", 20), leaf("Body", 300), leaf("Gesture", 620)],
  };
  assert.deepEqual(insetViolations(tree).map((v) => [v.element.label, v.band, v.size]), [["Clock", "top", 50], ["Gesture", "bottom", 24]]);
});
