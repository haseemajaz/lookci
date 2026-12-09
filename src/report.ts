// Text agents read (docs/05-spec.md §3.3). Images are never inline; agents use the `screen` tool.
import type { A11yChange, A11yElement, AuditFinding } from "./a11y.ts";

export type ScreenStatus = "unchanged" | "changed" | "new" | "missing";

export type ScreenResult = {
  screen: string;
  status: ScreenStatus;
  /** Changed pixel fraction; absent for new/missing screens. */
  pixelRatio?: number;
  /** Baseline and capture differ in size: no diff image. */
  sizeMismatch?: boolean;
  stable: boolean;
  changes: A11yChange[];
};

const SHIFT_GROUP_MIN = 3;
const SIZE_TOLERANCE_PT = 2;

const signed = (n: number) => (n > 0 ? `+${n}` : String(n));
const describe = (el: A11yElement) => `${el.role}${el.label !== undefined ? ` ${JSON.stringify(el.label)}` : ""}`;
const idTag = (el: A11yElement) => (el.id ? `  [id ${el.id}]` : "");
const delta = (b: A11yElement, a: A11yElement) =>
  [Math.round(a.frame.x - b.frame.x), Math.round(a.frame.y - b.frame.y)] as const;
const resized = (b: A11yElement, a: A11yElement) =>
  Math.abs(a.frame.width - b.frame.width) > SIZE_TOLERANCE_PT || Math.abs(a.frame.height - b.frame.height) > SIZE_TOLERANCE_PT;

/** One line of a screen's change list, with the elements it is about (before and after). */
export type ChangeItem = { line: string; before: A11yElement[]; after: A11yElement[] };

export function changeItems(changes: A11yChange[]): { items: ChangeItem[]; semantic: number } {
  const items: ChangeItem[] = [];
  const shifts = new Map<string, { before: A11yElement; after: A11yElement }[]>();
  for (const c of changes) {
    if (c.kind === "added") items.push({ line: `+ ${describe(c.after)}${idTag(c.after)}`, before: [], after: [c.after] });
    else if (c.kind === "removed") items.push({ line: `- ${describe(c.before)}${idTag(c.before)}`, before: [c.before], after: [] });
    else if (c.fields.length === 1 && c.fields[0] === "frame" && !resized(c.before, c.after)) {
      const key = delta(c.before, c.after).join(",");
      shifts.set(key, [...(shifts.get(key) ?? []), c]);
    } else {
      const { before: b, after: a } = c;
      const parts: string[] = [];
      if (c.fields.includes("role")) parts.push(`role → ${a.role}`);
      if (c.fields.includes("label")) parts.push(`→ ${a.label === undefined ? "(no label)" : JSON.stringify(a.label)}`);
      if (c.fields.includes("value")) parts.push(`value ${JSON.stringify(b.value ?? "")} → ${JSON.stringify(a.value ?? "")}`);
      if (c.fields.includes("frame")) {
        const [dx, dy] = delta(b, a);
        if (dx || dy) parts.push(`moved (${signed(dx)}, ${signed(dy)})`);
        if (resized(b, a)) parts.push(`resized ${b.frame.width}×${b.frame.height} → ${a.frame.width}×${a.frame.height}`);
      }
      items.push({ line: `~ ${describe(b)} ${parts.join(", ")}${idTag(b)}`, before: [b], after: [a] });
    }
  }
  const semantic = items.length;
  for (const [key, pairs] of shifts) {
    const [dx, dy] = key.split(",").map(Number) as [number, number];
    const where = `(${signed(dx)}, ${signed(dy)})`;
    const before = pairs.map((p) => p.before);
    const after = pairs.map((p) => p.after);
    if (pairs.length >= SHIFT_GROUP_MIN) items.push({ line: `↕ ${pairs.length} elements shifted ${where}`, before, after });
    else for (const p of pairs) items.push({ line: `↕ ${describe(p.before)} shifted ${where}${idTag(p.before)}`, before: [p.before], after: [p.after] });
  }
  return { items, semantic };
}

export function formatDiff(results: ScreenResult[], opts: { noBaselineFor?: string } = {}): string {
  const width = Math.max(0, ...results.map((r) => r.screen.length)) + 2;
  const out: string[] = [];
  if (opts.noBaselineFor) {
    out.push(`No baselines for fingerprint ${opts.noBaselineFor} (new device, runtime, Xcode or platform). Review the captures, then run \`lookci accept\` to re-baseline.`);
  }
  for (const r of results) {
    const name = r.screen.padEnd(width);
    const unstable = r.stable ? "" : "  ⚠ unstable: never settled";
    if (r.status === "new") out.push(`${name}NEW (no baseline)${unstable}`);
    else if (r.status === "missing") out.push(`${name}MISSING (in baseline, not captured)`);
    else if (r.status === "unchanged") out.push(`${name}unchanged${unstable}`);
    else {
      const { items, semantic } = changeItems(r.changes);
      const lines = items.map((i) => `  ${i.line}`);
      const pixels = `pixels ${((r.pixelRatio ?? 0) * 100).toFixed(2)}%`;
      out.push(`${name}CHANGED  ${pixels}  (${semantic} semantic)${unstable}`, ...lines);
    }
  }
  const order: ScreenStatus[] = ["changed", "new", "missing", "unchanged"];
  const counts = order
    .map((s) => [s, results.filter((r) => r.status === s).length] as const)
    .filter(([, n]) => n)
    .map(([s, n]) => `${n} ${s}`);
  out.push("", `${results.length} screens: ${counts.join(", ") || "none"}`);
  return out.join("\n");
}

export function formatAudit(screens: { screen: string; findings: AuditFinding[] }[], platform?: "ios" | "android"): string {
  const unit = platform === "android" ? "dp" : "pt";
  const out: string[] = [];
  for (const { screen, findings } of screens) {
    if (!findings.length) {
      out.push(`${screen}  ok`);
      continue;
    }
    out.push(screen);
    for (const { rule, element: el } of findings) {
      const size = rule === "small-target" ? `  ${el.frame.width}×${el.frame.height} ${unit}` : "";
      out.push(`  ${rule}  ${describe(el)}${idTag(el)}${size}`);
    }
  }
  return out.join("\n");
}
