// Deterministic checks over one stored capture (docs/06-ux-cases.md). lookci finds; the coding agent fixes (D3, D11).
import {
  auditA11y, clippedElements, copySlop, flatten, INTERACTIVE_ROLES, insetViolations, leaves, overlappingTargets, targetMinAxes,
  type A11yElement, type A11yNode, type Frame,
} from "./a11y.ts";
import { PNG } from "pngjs";
import { z } from "zod";
import { annotate, compare } from "./annotate.ts";
import { textContrast } from "./contrast.ts";
import { diffPixels, PixelImageError } from "./pixel.ts";
import { maskRects, pixelScale, pngWidth, stripMasked, type Concern, type Store } from "./store.ts";

export const CHECKS = [
  "a11y", "copy", "layout", "pixel", "insets", "clipped", "overlap", "contrast", "emoji-icon", "placeholder-copy", "vague-error",
] as const;
export type Check = (typeof CHECKS)[number];
/** `suggest` is taste: sorted last, shown, never a failure (D20). */
export type Severity = "error" | "warn" | "info" | "suggest";
export type Finding = { check: Check; screen: string; rect: [number, number, number, number]; severity: Severity; note: string };
export type Capture = { png: Buffer; tree: A11yNode };

const SEVERITY_RANK: Record<Severity, number> = { error: 0, warn: 1, info: 2, suggest: 3 };
const NOTE_MAX = 80;
const PIXEL_REGION_LIMIT = 8;

const rectOf = (f: Frame): Finding["rect"] => [Math.round(f.x), Math.round(f.y), Math.round(f.width), Math.round(f.height)];
const clip = (text: string, limit: number) => text.length > limit ? text.slice(0, Math.max(0, limit - 1)) + "…" : text;
const escape = (text: string) => JSON.stringify(text).slice(1, -1)
  .replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");

/** Keep the reason visible and prefer a complete locator when the label is long. */
function elementNote(el: A11yElement, suffix: string, prefix = ""): string {
  const role = escape(el.role);
  const label = el.label?.trim() ? escape(el.label) : "";
  const id = el.id ? escape(el.id).replaceAll("]", "\\u005d") : "";
  const budget = NOTE_MAX - prefix.length - suffix.length;
  const labelBudget = budget - role.length - 3;
  const idBudget = budget - role.length - 6;
  let name = clip(role, budget);
  if (label && label.length <= labelBudget) name += ' "' + label + '"';
  else if (id && idBudget >= 2) name += " [id " + clip(id, idBudget) + "]";
  else if (label && labelBudget >= 2) name += ' "' + clip(label, labelBudget) + '"';
  return prefix + name + suffix;
}

function a11yFindings(screen: string, tree: A11yNode): Finding[] {
  return auditA11y(tree).map(({ rule, element: el }) => {
    const base = { check: "a11y" as const, screen, rect: rectOf(el.frame) };
    if (rule === "missing-label") return { ...base, severity: "error" as const, note: elementNote(el, " has no label") };
    if (rule === "small-target") {
      const unit = tree.platform === "android" ? "dp" : "pt";
      const { width: minW, height: minH } = targetMinAxes(tree, el.frame);
      return { ...base, severity: "warn" as const, note: elementNote(el, ` target ${Math.round(el.frame.width)}×${Math.round(el.frame.height)} ${unit}, under ${minW}×${minH}`) };
    }
    return { ...base, severity: "warn" as const, note: elementNote(el, " looks truncated") };
  });
}

const intersects = (a: Frame, b: Frame) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const union = (a: Frame, b: Frame): Frame => {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
};

/** The same text stacked with a gap under half its height: a doubled header. */
function copyFindings(screen: string, tree: A11yNode, out: Finding[] = []): Finding[] {
  const groups = new Map<string, A11yNode[]>();
  for (const el of tree.children ?? []) {
    const label = el.label?.trim();
    if (el.role !== "text" || !label || el.frame.width <= 0 || el.frame.height <= 0) continue;
    const group = groups.get(label) ?? [];
    for (const a of group) {
      const b = el;
      if (intersects(a.frame, b.frame)) continue;
      const overlapX = Math.min(a.frame.x + a.frame.width, b.frame.x + b.frame.width) - Math.max(a.frame.x, b.frame.x);
      const [top, bottom] = a.frame.y <= b.frame.y ? [a.frame, b.frame] : [b.frame, a.frame];
      const gap = bottom.y - (top.y + top.height);
      if (overlapX <= 0 || gap > Math.min(a.frame.height, b.frame.height) / 2) continue;
      out.push({ check: "copy", screen, rect: rectOf(union(a.frame, b.frame)), severity: "warn", note: elementNote(a, " appears twice, stacked") });
    }
    group.push(el);
    groups.set(label, group);
  }
  for (const child of tree.children ?? []) copyFindings(screen, child, out);
  return out;
}

const NUDGE_MIN_PT = 2; // 1 pt is rounding
const NUDGE_MAX_PT = 8; // further off is a different column

/** A child whose left edge sits 2–8 pt off the one edge most of its siblings share. */
function layoutFindings(screen: string, node: A11yNode, out: Finding[] = []): Finding[] {
  const kids = node.children ?? [];
  const peers = new Map<string, Map<number, A11yNode[]>>();
  for (const kid of kids) {
    if (!(kid.label || kid.id) || kid.frame.width <= 0 || kid.frame.height <= 0) continue;
    const edges = peers.get(kid.role) ?? new Map<number, A11yNode[]>();
    const x = Math.round(kid.frame.x);
    const atEdge = edges.get(x) ?? [];
    atEdge.push(kid);
    edges.set(x, atEdge);
    peers.set(kid.role, edges);
  }
  for (const edges of peers.values()) {
    const ranked = [...edges].sort((a, b) => b[1].length - a[1].length);
    const [edge, aligned] = ranked[0]!;
    if (aligned.length < 2 || aligned.length === ranked[1]?.[1].length) continue;
    for (const [x, elements] of edges) {
      const off = Math.abs(x - edge);
      if (elements.length !== 1 || off < NUDGE_MIN_PT || off > NUDGE_MAX_PT) continue;
      const el = elements[0]!;
      out.push({ check: "layout", screen, rect: rectOf(el.frame), severity: "warn", note: elementNote(el, ` left edge ${off} pt off its siblings at x ${edge}`) });
    }
  }
  for (const k of kids) layoutFindings(screen, k, out);
  return out;
}

const area = (f: Frame) => f.width * f.height;
const namedElements = (tree: A11yNode) =>
  flatten(tree).filter((el) => (el.label || el.id) && area(el.frame) > 0).sort((a, b) => area(a.frame) - area(b.frame));

const at = (el: A11yElement, check: Check, screen: string, severity: Severity, note: string): Finding =>
  ({ check, screen, rect: rectOf(el.frame), severity, note });

function insetFindings(screen: string, tree: A11yNode): Finding[] {
  const unit = tree.platform === "android" ? "dp" : "pt";
  return insetViolations(tree).map(({ element: el, band, size }) => at(el, "insets", screen, "warn", elementNote(
    el, band === "top" ? ` sits in the top ${Math.round(size)} ${unit} (status bar)` : ` sits in the bottom ${Math.round(size)} ${unit} (${tree.platform === "android" ? "gesture bar" : "home indicator"})`,
  )));
}

function clippedFindings(screen: string, tree: A11yNode): Finding[] {
  return clippedElements(tree).map(({ element: el, edge, by, of }) => at(el, "clipped", screen, "warn", elementNote(
    el, of === "parent" ? ` extends ${by} pt past the ${edge} of its parent` : ` extends ${by} pt past the screen's ${edge} edge`,
  )));
}

function overlapFindings(screen: string, tree: A11yNode): Finding[] {
  return overlappingTargets(tree).map(({ a, b, rect }) => {
    const other = clip(`${escape(b.role)}${b.label?.trim() ? ` "${escape(b.label)}"` : ""}`, 24);
    const note = elementNote(a, ` overlaps ${other} by ${Math.round(rect.width)}×${Math.round(rect.height)} pt`);
    return { check: "overlap" as const, screen, rect: rectOf(rect), severity: "warn" as const, note };
  });
}

const SLOP_NOTE = {
  "emoji-icon": { severity: "suggest", suffix: " is only an emoji; use an icon or add text" },
  "placeholder-copy": { severity: "warn", suffix: " looks like placeholder copy" },
  "vague-error": { severity: "suggest", suffix: " is error copy with no cause or next step" },
} as const;

function slopFindings(screen: string, tree: A11yNode): Finding[] {
  return copySlop(tree).map(({ rule, element: el }) => at(el, rule, screen, SLOP_NOTE[rule].severity, elementNote(el, SLOP_NOTE[rule].suffix)));
}

const LARGE_TEXT_HEIGHT_PT = 22; // frame height as the size proxy: 18 pt type on a 1.2 line height; taller multi-line text gets the laxer 3:1
const MIN_TEXT_CONTRAST = 4.5;
const MIN_LARGE_CONTRAST = 3;

/** Labelled leaves whose rendered glyphs are too close to their background. Interactive labels may be icons, so they get the 3:1 bar. */
function contrastFindings(screen: string, tree: A11yNode, img: PNG): Finding[] {
  const scale = pixelScale(tree, img.width);
  const out: Finding[] = [];
  for (const { children: _children, ...el } of leaves(tree)) {
    if (!el.label?.trim()) continue;
    const ratio = textContrast(img, { x: el.frame.x * scale, y: el.frame.y * scale, width: el.frame.width * scale, height: el.frame.height * scale });
    const min = INTERACTIVE_ROLES.has(el.role) || el.frame.height >= LARGE_TEXT_HEIGHT_PT ? MIN_LARGE_CONTRAST : MIN_TEXT_CONTRAST;
    if (ratio !== undefined && ratio < min) {
      out.push(at(el, "contrast", screen, "warn", elementNote(el, ` contrast ${(Math.floor(ratio * 10) / 10).toFixed(1)}:1, under ${min}`)));
    }
  }
  return out;
}

function coveringRect(r: Frame): Finding["rect"] {
  const x = Math.floor(r.x);
  const y = Math.floor(r.y);
  return [x, y, Math.ceil(r.x + r.width) - x, Math.ceil(r.y + r.height) - y];
}

function pixelFindings(screen: string, current: Capture, baseline: Capture, maskIds: Set<string>, currentImage?: PNG): Finding[] {
  // Short buffers are rejected by the PNG decoder below.
  const currentWidth = current.png.length >= 24 ? pngWidth(current.png) : 0;
  const baselineWidth = baseline.png.length >= 24 ? pngWidth(baseline.png) : 0;
  const masks = [...maskRects(baseline.tree, maskIds, baselineWidth), ...maskRects(current.tree, maskIds, currentWidth)];
  const diff = diffPixels(baseline.png, current.png, { masks, image: false, regions: true, ...(currentImage && { currentImage }) });
  const scale = pixelScale(current.tree, currentWidth);
  const wholeScreen = (): Finding["rect"] =>
    coveringRect({ x: 0, y: 0, width: currentWidth / scale, height: current.png.readUInt32BE(20) / scale });
  if (diff.sizeMismatch) return [{ check: "pixel", screen, rect: wholeScreen(), severity: "warn", note: "screen size changed vs baseline" }];
  const regions = diff.regions ?? [];
  if (regions.length === 0) return [];
  const after = namedElements(stripMasked(current.tree, maskIds));
  const before = namedElements(stripMasked(baseline.tree, maskIds));
  const findings: Finding[] = regions.sort((a, b) => area(b) - area(a)).slice(0, PIXEL_REGION_LIMIT).map((px) => {
    const r = { x: px.x / scale, y: px.y / scale, width: px.width / scale, height: px.height / scale };
    const overlaps = ({ frame }: A11yElement) => intersects(frame, r) && diff.overlapsChangedPixels?.(px, {
      x: frame.x * scale, y: frame.y * scale, width: frame.width * scale, height: frame.height * scale,
    });
    const currentElement = after.find(overlaps);
    const previousElement = currentElement ? undefined : before.find(overlaps);
    const note = currentElement ? elementNote(currentElement, "", "changed vs baseline at ")
      : previousElement ? elementNote(previousElement, " was", "changed vs baseline where ")
      : "changed vs baseline";
    return { check: "pixel", screen, rect: coveringRect(r), severity: "info", note };
  });
  if (regions.length > PIXEL_REGION_LIMIT) {
    findings.push({
      check: "pixel", screen, rect: wholeScreen(), severity: "info",
      note: `${regions.length - PIXEL_REGION_LIMIT} more changed regions, run diff then get screen kind "diff"`,
    });
  }
  return findings;
}

function treeFindings(screen: string, tree: A11yNode, maskIds: Set<string>, checks: readonly Check[] = CHECKS, img?: PNG): Finding[] {
  const unmasked = stripMasked(tree, maskIds);
  const on = (c: Check) => checks.includes(c);
  return [
    ...(on("a11y") ? a11yFindings(screen, tree) : []),
    ...(on("copy") ? copyFindings(screen, unmasked) : []),
    ...(on("layout") ? layoutFindings(screen, unmasked) : []),
    ...(on("insets") ? insetFindings(screen, unmasked) : []),
    ...(on("clipped") ? clippedFindings(screen, unmasked) : []),
    ...(on("overlap") ? overlapFindings(screen, unmasked) : []),
    ...(on("contrast") && img ? contrastFindings(screen, unmasked, img) : []),
    ...slopFindings(screen, unmasked).filter((f) => on(f.check)),
  ];
}

function decodePng(buf: Buffer): PNG | undefined {
  try {
    return PNG.sync.read(buf);
  } catch {
    return undefined;
  }
}

/** Drop findings of the checks a project allowed in `style.allow` (brand choices). */
const allowed = (findings: Finding[], allow: readonly string[] = []) => findings.filter((f) => !allow.includes(f.check));

export function reviewScreen(screen: string, current: Capture, opts: { baseline?: Capture; masks?: string[]; allow?: readonly string[] } = {}): Finding[] {
  const maskIds = new Set(opts.masks ?? []);
  const img = decodePng(current.png);
  const findings = treeFindings(screen, current.tree, maskIds, CHECKS, img);
  if (opts.baseline) findings.push(...pixelFindings(screen, current, opts.baseline, maskIds, img));
  return allowed(findings, opts.allow).sort(byPlace);
}

const storedTree: z.ZodType<A11yNode> = z.object({
  role: z.string(),
  label: z.string().optional(),
  id: z.string().optional(),
  value: z.string().optional(),
  frame: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
  children: z.array(z.lazy(() => storedTree)).optional(),
  platform: z.literal("android").optional(),
  insets: z.object({ top: z.number(), bottom: z.number() }).optional(),
});

type SkippedChecks = Partial<Record<
  "all checks skipped, unreadable a11y tree" | "pixel skipped, no baseline" |
  "pixel skipped, unreadable baseline" | "pixel skipped, unreadable current PNG" |
  "pixel skipped, capture did not settle" | "contrast skipped, unreadable current PNG",
  string[]
>>;

/** Review each screen independently so a damaged artifact does not hide other findings. */
export async function reviewRun(store: Store, opts: { runId?: string; masks?: string[]; allow?: readonly string[]; screens?: string[]; checks?: readonly Check[] } = {}) {
  const run = await store.finishedRun(opts.runId);
  if (opts.screens?.length === 0 || opts.checks?.length === 0) throw new Error("Empty screens or checks list; omit it to review everything");
  const checks = opts.checks ? [...new Set(opts.checks)] : CHECKS;
  const unknown = opts.checks?.filter((c) => !CHECKS.includes(c)) ?? [];
  if (unknown.length) throw new Error(`Unknown check ${JSON.stringify(unknown[0])}; use ${CHECKS.join(", ")}`);
  const missing = opts.screens?.filter((s) => !Object.hasOwn(run.screens, s)) ?? [];
  if (missing.length) throw new Error(`Run ${run.runId} has no screen(s): ${missing.join(", ")}`);
  const verdicts: Record<string, Partial<Record<Concern, string>>> = {};
  const baselineKeys = new Set(await store.baselineKeys(run.fingerprintId));
  const maskIds = new Set(opts.masks ?? []);
  const findings: Finding[] = [];
  const skipped: SkippedChecks = {};
  const skip = (reason: keyof SkippedChecks, screen: string) => (skipped[reason] ??= []).push(screen);
  for (const screen of (opts.screens ? [...new Set(opts.screens)] : Object.keys(run.screens)).sort()) {
    verdicts[screen] = await store.readVerdicts(run.runId, screen, opts.masks);
    const tree = await store.readScreen(run.runId, screen, "a11y")
      .then((json) => storedTree.parse(JSON.parse(json.toString("utf8"))))
      .catch(() => undefined);
    if (!tree) {
      skip("all checks skipped, unreadable a11y tree", screen);
      continue;
    }
    const shot = checks.includes("contrast") ? await store.readScreen(run.runId, screen, "current").catch(() => undefined) : undefined;
    const img = shot && decodePng(shot);
    if (checks.includes("contrast") && !img) skip("contrast skipped, unreadable current PNG", screen);
    const screenFindings = treeFindings(screen, tree, maskIds, checks, img);
    if (!checks.includes("pixel")) { /* sliced out: no pixel work, no skip line */ }
    else if (run.screens[screen]?.stable === false) skip("pixel skipped, capture did not settle", screen);
    else if (!baselineKeys.has(screen)) skip("pixel skipped, no baseline", screen);
    else {
      const baseline = await store.readBaseline(run.fingerprintId, screen)
        .then(({ png, tree }) => ({ png, tree: storedTree.parse(tree) }))
        .catch(() => undefined);
      const png = baseline && await store.readScreen(run.runId, screen, "current").catch(() => undefined);
      if (!baseline) skip("pixel skipped, unreadable baseline", screen);
      else if (!png) skip("pixel skipped, unreadable current PNG", screen);
      else {
        try {
          screenFindings.push(...pixelFindings(screen, { png, tree }, baseline, maskIds, img));
        } catch (error) {
          if (!(error instanceof PixelImageError)) throw error;
          skip(error.image === "baseline" ? "pixel skipped, unreadable baseline" : "pixel skipped, unreadable current PNG", screen);
        }
      }
    }
    findings.push(...allowed(screenFindings, opts.allow).sort(byPlace));
  }
  return { runId: run.runId, findings, skipped, partial: run.partial, checks: checks.length, verdicts };
}

function byPlace(a: Finding, b: Finding): number {
  return (
    SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
    a.rect[1] - b.rect[1] ||
    a.rect[0] - b.rect[0] ||
    a.check.localeCompare(b.check) ||
    a.note.localeCompare(b.note)
  );
}

/** Badge number = 1-based position in `findings`, the order `formatReview` prints them. */
const marks = (findings: Finding[]) => findings.map(({ rect, severity }) => ({ rect, severity }));
const treeOf = (raw: Buffer) => storedTree.parse(JSON.parse(raw.toString("utf8")));

/** The run's PNG for `screen` with `findings` (that screen's, as `reviewRun` returned them) drawn on it. */
export async function annotatedScreen(store: Store, runId: string | undefined, screen: string, findings: Finding[]): Promise<Buffer> {
  const png = await store.readScreen(runId, screen, "current");
  const tree = treeOf(await store.readScreen(runId, screen, "a11y"));
  return annotate(png, marks(findings), pixelScale(tree, pngWidth(png)));
}

/** Baseline | arrow | current. Findings are the baseline's own; a green check marks those the current screen no longer has. */
export async function compareScreen(store: Store, runId: string | undefined, screen: string, masks?: string[], allow?: readonly string[]): Promise<Buffer> {
  const run = await store.finishedRun(runId);
  if (!(await store.baselineKeys(run.fingerprintId)).includes(screen)) {
    throw new Error(`No baseline for screen "${screen}" in run ${run.runId}; a human runs \`lookci accept\` first`);
  }
  const stored = await store.readBaseline(run.fingerprintId, screen);
  const before = { png: stored.png, tree: storedTree.parse(stored.tree) };
  const png = await store.readScreen(run.runId, screen, "current");
  const current = { png, tree: treeOf(await store.readScreen(run.runId, screen, "a11y")) };
  const key = (f: Finding) => `${f.check}${f.rect}${f.note}`;
  const was = reviewScreen(screen, before, { masks, allow });
  const now = new Set(reviewScreen(screen, current, { baseline: before, masks, allow }).map(key));
  return compare(before.png, png, {
    beforeFindings: marks(was),
    fixedRects: was.filter((f) => !now.has(key(f))).map((f) => f.rect),
    pixelScale: pixelScale(before.tree, pngWidth(before.png)),
  });
}

/** Agent-facing text: one header line, then one line per finding. */
export function formatReview(
  findings: Finding[], skipped: SkippedChecks = {}, partial = false,
  opts: { checks?: number; verdicts?: Record<string, Partial<Record<Concern, string>>> } = {},
): string {
  const checks = opts.checks ?? CHECKS.length;
  const w = findings.reduce((width, f) => Math.max(width, f.screen.length), 0);
  const sw = findings.reduce((width, f) => Math.max(width, f.severity.length), 5);
  const cw = findings.reduce((width, f) => Math.max(width, f.check.length), 5);
  const incomplete = Object.keys(skipped).length > 0 || partial;
  const header = incomplete && findings.length === 0 ? "Review incomplete" : `${checks} check${checks === 1 ? "" : "s"}`;
  const lines = [`${header}, ${findings.length} finding${findings.length === 1 ? "" : "s"}`];
  for (const f of findings) {
    const [x, y, width, height] = f.rect;
    lines.push(`${f.screen.padEnd(w)}  ${f.severity.padEnd(sw)}  ${f.check.padEnd(cw)}  ${x},${y} ${width}×${height} pt  ${f.note}`);
  }
  for (const [reason, screens] of Object.entries(skipped)) {
    if (screens.length) lines.push(`${reason}: ${screens.join(", ")}`);
  }
  if (partial) lines.push("Partial capture, reviewed only the screens captured");
  for (const [screen, byConcern] of Object.entries(opts.verdicts ?? {})) {
    for (const [concern, note] of Object.entries(byConcern)) lines.push(`cached  ${screen}  ${concern}  ${escape(note)}`);
  }
  return lines.join("\n");
}
