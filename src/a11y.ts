// Platform-neutral accessibility tree, semantic diff and audit (docs/05-spec.md §3).

export type Frame = { x: number; y: number; width: number; height: number };

export type A11yNode = {
  role: string;
  label?: string;
  id?: string;
  value?: string;
  frame: Frame;
  children?: A11yNode[];
  /** Root only. Absent = iOS (points). `android`: frames are dp, and `insets` are the status bar and gesture bar heights in dp (D21). */
  platform?: "android";
  insets?: { top: number; bottom: number };
};

export type A11yElement = Omit<A11yNode, "children">;

export type A11yField = "role" | "label" | "value" | "frame";

export type A11yChange =
  | { kind: "added"; after: A11yElement }
  | { kind: "removed"; before: A11yElement }
  | { kind: "changed"; before: A11yElement; after: A11yElement; fields: A11yField[] };

export type AuditRule = "missing-label" | "small-target" | "truncated";
export type AuditFinding = { rule: AuditRule; element: A11yElement };

export const INTERACTIVE_ROLES = new Set([
  "button", "link", "switch", "checkbox", "textfield", "slider", "tab", "menuitem", "cell",
]);

const MOVE_TOLERANCE_PT = 2;
const NEAR_PT = 24;
const MIN_TARGET_PT = 44;
const MIN_TARGET_DP = 48;
const MIN_TARGET_EDGE_DP = 32; // Google ATF TouchTargetSizeCheck: controls at the screen edge

/** Meaningful elements in document order. Pure layout containers are dropped. */
export function flatten(node: A11yNode, out: A11yElement[] = []): A11yElement[] {
  const { children, ...el } = node;
  if (el.label || el.id || el.value || INTERACTIVE_ROLES.has(el.role)) out.push(el);
  for (const child of children ?? []) flatten(child, out);
  return out;
}

const center = (f: Frame) => ({ x: f.x + f.width / 2, y: f.y + f.height / 2 });

function frameMoved(a: Frame, b: Frame): boolean {
  return (
    Math.abs(a.x - b.x) > MOVE_TOLERANCE_PT ||
    Math.abs(a.y - b.y) > MOVE_TOLERANCE_PT ||
    Math.abs(a.width - b.width) > MOVE_TOLERANCE_PT ||
    Math.abs(a.height - b.height) > MOVE_TOLERANCE_PT
  );
}

function changedFields(a: A11yElement, b: A11yElement): A11yField[] {
  const fields: A11yField[] = [];
  if (a.role !== b.role) fields.push("role");
  if (a.label !== b.label) fields.push("label");
  if (a.value !== b.value) fields.push("value");
  if (frameMoved(a.frame, b.frame)) fields.push("frame");
  return fields;
}

/** Match in passes (id → role+label in order → role+nearby frame); each element matches at most once. */
export function diffA11y(beforeTree: A11yNode, afterTree: A11yNode): A11yChange[] {
  const before = flatten(beforeTree);
  const after = flatten(afterTree);
  const pairOf = new Map<number, number>(); // before index → after index
  const taken = new Set<number>();

  const pass = (pick: (b: A11yElement) => number) => {
    before.forEach((b, i) => {
      if (pairOf.has(i)) return;
      const j = pick(b);
      if (j >= 0) {
        pairOf.set(i, j);
        taken.add(j);
      }
    });
  };
  const firstFree = (ok: (a: A11yElement) => boolean) => after.findIndex((a, j) => !taken.has(j) && ok(a));

  pass((b) => (b.id ? firstFree((a) => a.id === b.id) : -1));
  // Two different ids are two different elements, however alike they look.
  const idsAgree = (a: A11yElement, b: A11yElement) => !(a.id && b.id && a.id !== b.id);
  pass((b) => (b.label ? firstFree((a) => a.role === b.role && a.label === b.label && idsAgree(a, b)) : -1));
  pass((b) => {
    const cb = center(b.frame);
    let best = -1;
    let bestDist = NEAR_PT;
    after.forEach((a, j) => {
      if (taken.has(j) || a.role !== b.role || !idsAgree(a, b)) return;
      const ca = center(a.frame);
      const d = Math.hypot(ca.x - cb.x, ca.y - cb.y);
      if (d <= bestDist) [best, bestDist] = [j, d];
    });
    return best;
  });

  const changes: A11yChange[] = [];
  before.forEach((b, i) => {
    const j = pairOf.get(i);
    if (j === undefined) return void changes.push({ kind: "removed", before: b });
    const a = after[j]!;
    const fields = changedFields(b, a);
    if (fields.length) changes.push({ kind: "changed", before: b, after: a, fields });
  });
  after.forEach((a, j) => {
    if (!taken.has(j)) changes.push({ kind: "added", after: a });
  });
  return changes;
}

/** Smallest touch target for the tree's platform: 44 pt on iOS, 48 dp on Android. */
export const minTarget = (tree: A11yNode): number => (tree.platform === "android" ? MIN_TARGET_DP : MIN_TARGET_PT);

/** Smallest touch target per axis (Google ATF TouchTargetSizeCheck). On Android, an element touching the
 * left/right screen edge relaxes only the width minimum (32 dp); one touching the top/bottom edge relaxes
 * only the height minimum. iOS keeps 44 pt on both axes. */
export function targetMinAxes(tree: A11yNode, f: Frame): { width: number; height: number } {
  const base = minTarget(tree);
  if (tree.platform !== "android") return { width: base, height: base };
  const s = tree.frame;
  const touchesX = f.x <= s.x + 1 || f.x + f.width >= s.x + s.width - 1;
  const touchesY = f.y <= s.y + 1 || f.y + f.height >= s.y + s.height - 1;
  return {
    width: touchesX ? MIN_TARGET_EDGE_DP : base,
    height: touchesY ? MIN_TARGET_EDGE_DP : base,
  };
}

/** Tightest single-axis minimum for the tree's platform (kept for callers that want one number). */
export function targetMinAt(tree: A11yNode, f: Frame): number {
  const { width, height } = targetMinAxes(tree, f);
  return Math.min(width, height);
}

/** Deterministic a11y rules (§3.4). iOS points (44); Android dp (48, 32 at the screen edge). */
export function auditA11y(tree: A11yNode): AuditFinding[] {
  const findings: AuditFinding[] = [];
  for (const el of flatten(tree)) {
    const interactive = INTERACTIVE_ROLES.has(el.role);
    if (interactive && !el.label && !(el.role === "textfield" && el.value)) {
      findings.push({ rule: "missing-label", element: el });
    }
    const { width: minW, height: minH } = targetMinAxes(tree, el.frame);
    if (interactive && (el.frame.width < minW || el.frame.height < minH)) {
      findings.push({ rule: "small-target", element: el });
    }
    if (el.label && /(…|\.\.\.)$/.test(el.label.trim())) findings.push({ rule: "truncated", element: el });
  }
  return findings;
}

// ---- Region rules (D21): insets, clipped, overlap, copy slop. All pure, all conservative: a miss beats a false alarm.

const isInteractive = (n: A11yNode) => INTERACTIVE_ROLES.has(n.role);
const hasArea = (f: Frame) => f.width > 0 && f.height > 0;
const isReadable = (n: A11yNode) => hasArea(n.frame) && Boolean(n.label?.trim() || isInteractive(n));
/** Leaves with a label or an interactive role: what a person reads or taps. Containers are skipped. */
export function leaves(node: A11yNode, out: A11yNode[] = []): A11yNode[] {
  if (node.children?.length) node.children.forEach((c) => leaves(c, out));
  else if (isReadable(node)) out.push(node);
  return out;
}
const element = ({ children: _children, ...el }: A11yNode): A11yElement => el;

// shortcut: iOS notch-class bands (47 pt top, 34 pt bottom) because the stripped status bar is not kept in the iOS tree. Android trees carry measured `insets` (dp) and skip these. Upgrade iOS when its tree carries insets.
export const TOP_BAND_PT = 47;
export const BOTTOM_BAND_PT = 34;
const MIN_BANDED_SCREEN_PT = 800; // iPhone SE/8 (≤ 736 pt) have a 20 pt status bar and no home indicator: bands unknown
const INSET_TOLERANCE_PT = 1;

export type InsetViolation = { element: A11yElement; band: "top" | "bottom"; size: number };

/**
 * Text or controls lying entirely inside the status-bar band or the home-indicator band.
 * shortcut: elements only partly in a band are not reported, because a list scrolled under the bar looks the same; upgrade when the tree marks scroll containers.
 */
export function insetViolations(tree: A11yNode): InsetViolation[] {
  const s = tree.frame;
  const { top, bottom } = tree.insets ?? { top: TOP_BAND_PT, bottom: BOTTOM_BAND_PT };
  if (s.width <= 0 || s.height <= 0 || (!tree.insets && s.height < MIN_BANDED_SCREEN_PT)) return [];
  const bands = [
    { band: "top" as const, size: top, from: s.y, to: s.y + top },
    { band: "bottom" as const, size: bottom, from: s.y + s.height - bottom, to: s.y + s.height },
  ];
  const out: InsetViolation[] = [];
  for (const leaf of leaves(tree)) {
    for (const { band, size, from, to } of bands) {
      if (leaf.frame.y >= from - INSET_TOLERANCE_PT && leaf.frame.y + leaf.frame.height <= to + INSET_TOLERANCE_PT) out.push({ element: element(leaf), band, size });
    }
  }
  return out;
}

const CLIP_TOLERANCE_PT = 2; // rounding and sub-pixel frames

export type ClippedElement = { element: A11yElement; edge: "left" | "right" | "top" | "bottom"; by: number; of: "parent" | "screen" };

/**
 * A leaf that straddles the edge of its parent (a labelled or interactive element) or, at the top level, the screen's side edge.
 * Fully offscreen leaves, vertical overhang at the screen edge and unlabelled containers are scrolling, not clipping.
 */
export function clippedElements(tree: A11yNode): ClippedElement[] {
  const out: ClippedElement[] = [];
  const walk = (parent: A11yNode, isRoot: boolean) => {
    const p = parent.frame;
    const bounded = hasArea(p) && (isRoot || Boolean(parent.label?.trim()) || isInteractive(parent));
    for (const child of parent.children ?? []) {
      const c = child.frame;
      const visible = c.x < p.x + p.width && p.x < c.x + c.width && c.y < p.y + p.height && p.y < c.y + c.height;
      if (bounded && !child.children?.length && isReadable(child) && visible) {
        const overhangs = [
          { edge: "left" as const, by: p.x - c.x },
          { edge: "right" as const, by: c.x + c.width - (p.x + p.width) },
          ...(isRoot ? [] : [{ edge: "top" as const, by: p.y - c.y }, { edge: "bottom" as const, by: c.y + c.height - (p.y + p.height) }]),
        ];
        const worst = overhangs.reduce((a, b) => (b.by > a.by ? b : a));
        if (worst.by > CLIP_TOLERANCE_PT) out.push({ element: element(child), edge: worst.edge, by: Math.round(worst.by), of: isRoot ? "screen" : "parent" });
      }
      walk(child, false);
    }
  };
  walk(tree, true);
  return out;
}

const OVERLAP_MIN_PT = 2; // per axis: adjacent frames overlap by a rounding pt
const OVERLAP_MIN_AREA_PT2 = 16;

export type TargetOverlap = { a: A11yElement; b: A11yElement; rect: Frame };

/** Sibling controls whose frames intersect by more than 2 pt on both axes and 16 pt²: one tap lands on two things. */
export function overlappingTargets(tree: A11yNode): TargetOverlap[] {
  const out: TargetOverlap[] = [];
  const walk = (node: A11yNode) => {
    const kids = (node.children ?? []).filter((k) => isInteractive(k) && hasArea(k.frame));
    kids.forEach((a, i) => {
      for (const b of kids.slice(i + 1)) {
        const x = Math.max(a.frame.x, b.frame.x);
        const y = Math.max(a.frame.y, b.frame.y);
        const width = Math.min(a.frame.x + a.frame.width, b.frame.x + b.frame.width) - x;
        const height = Math.min(a.frame.y + a.frame.height, b.frame.y + b.frame.height) - y;
        if (width > OVERLAP_MIN_PT && height > OVERLAP_MIN_PT && width * height > OVERLAP_MIN_AREA_PT2) {
          out.push({ a: element(a), b: element(b), rect: { x, y, width, height } });
        }
      }
    });
    node.children?.forEach(walk);
  };
  walk(tree);
  return out;
}

export type SlopRule = "emoji-icon" | "placeholder-copy" | "vague-error";
export type SlopFinding = { rule: SlopRule; element: A11yElement };

// Emoji presentation only: digits, ©, ™ and ★ read as text, not as an icon.
const EMOJI_PARTS = /\p{Emoji_Presentation}|\p{Extended_Pictographic}️|\p{Emoji_Modifier}|‍|️/gu;
const isEmojiOnly = (text: string) => {
  const t = text.replace(/\s/g, "");
  return /\p{Emoji_Presentation}|\p{Extended_Pictographic}️/u.test(t) && t.replace(EMOJI_PARTS, "") === "";
};
// TODO is case-sensitive; a Kanban column named "TODO" is allowed with `style.allow: [placeholder-copy]`.
const PLACEHOLDER = [/lorem ipsum/i, /\b(?:john|jane) doe\b/i, /\bTODO\b/, /@(?:email|example|test|domain)\.com\b/i, /^untitled(?: \d+)?$/i, /^(?:undefined|null|NaN|\[object Object\])$/];
const VAGUE_ERROR = [/something went wrong/i, /\ban error (?:has )?occurred\b/i, /^error[.!]?$/i];
const REPEATED_ZERO = /\$0\.00/;
const REPEATED_ZERO_MIN = 3; // one or two zero balances are real; a screen full of them is stub data

/** Emoji-only labels (suggest), placeholder data (warn) and vague error copy (suggest), on leaf labels only. */
export function copySlop(tree: A11yNode): SlopFinding[] {
  const all = leaves(tree).filter((n) => n.label?.trim());
  const zeros = all.filter((n) => REPEATED_ZERO.test(n.label!)).length;
  const out: SlopFinding[] = [];
  for (const n of all) {
    const text = n.label!.trim();
    const rules: SlopRule[] = [];
    if (isEmojiOnly(text)) rules.push("emoji-icon");
    if (PLACEHOLDER.some((re) => re.test(text)) || (zeros >= REPEATED_ZERO_MIN && REPEATED_ZERO.test(text))) rules.push("placeholder-copy");
    if (VAGUE_ERROR.some((re) => re.test(text))) rules.push("vague-error");
    for (const rule of rules) out.push({ rule, element: element(n) });
  }
  return out;
}
