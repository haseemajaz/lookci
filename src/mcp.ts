// MCP server (docs/05-spec.md §4). Six M1 tools; `pr_status` arrives with the portal (M2).
// There is no accept/approve tool, ever (D3, D11): baselines change only by a human.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { VARIANTS, type Config } from "./config.ts";
import { formatAudit, formatDiff } from "./report.ts";
import { CHECKS, annotatedScreen, compareScreen, reviewRun, formatReview } from "./review.ts";
import { auditRun, compareRun, CONCERNS, runLabel, type RunMeta, type Store } from "./store.ts";

/** `device` (a name from lookci.yml) and `variant` (`default` or a configured variant) narrow a matrix capture (D25). */
export type CaptureRequest = { screens?: string[]; affectedSince?: string; platform?: "ios" | "android"; device?: string; variant?: string };
/** A matrix capture (D25) returns its first run at the top level and every run, with its label, in `runs`. */
export type CaptureSummary = { runId: string; screens: { key: string; stable: boolean }[]; note?: string; label?: string; batch?: string; runs?: CaptureSummary[] };

export type ServerDeps = {
  store: Store;
  getConfig: () => Promise<Config | undefined>;
  capture: (req: CaptureRequest) => Promise<CaptureSummary>;
};

type ToolResult = { content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[]; isError?: boolean };

const text = (t: string): ToolResult => ({ content: [{ type: "text", text: t }] });

/** Tool failures are results the agent can read, not protocol errors. */
const guard = <A>(fn: (args: A) => Promise<ToolResult>) => async (args: A): Promise<ToolResult> => {
  try {
    return await fn(args);
  } catch (e) {
    return { ...text(e instanceof Error ? e.message : String(e)), isError: true };
  }
};

/** D25: no `runId` means the latest capture, which may be a batch. A batch prints one section per run under a device (and variant) header; one run prints as before. */
export async function perRun(store: Store, runId: string | undefined, section: (run: RunMeta) => Promise<string>): Promise<string> {
  const runs = await store.targetRuns(runId);
  const texts: string[] = []; // one at a time: each section reads and diffs images
  for (const run of runs) texts.push(await section(run));
  return runs.length === 1 ? texts[0]! : texts.map((t, i) => `## ${runLabel(runs[i]!)} (run ${runs[i]!.runId})\n${t}`).join("\n\n");
}

export async function diffText(store: Store, config: Config | undefined, runId?: string): Promise<{ text: string; changed: boolean }> {
  let changed = false;
  const text = await perRun(store, runId, async (run) => {
    const r = await compareRun(store, { runId: run.runId, masks: config?.determinism.masks, tolerance: config?.determinism.tolerance });
    changed ||= r.results.some((x) => x.status !== "unchanged");
    return `run ${r.run.runId}\n${formatDiff(r.results, r.noBaselineFor ? { noBaselineFor: r.noBaselineFor } : {})}`;
  });
  return { text, changed };
}

export function captureText(s: CaptureSummary): string {
  const line = (r: CaptureSummary) => {
    const unstable = r.screens.filter((x) => !x.stable).map((x) => x.key);
    return [
      `run ${r.runId}${r.label && s.runs ? ` (${r.label})` : ""}: captured ${r.screens.length} screen(s)${r.screens.length ? `: ${r.screens.map((x) => x.key).join(", ")}` : ""}`,
      ...(unstable.length ? [`⚠ never settled: ${unstable.join(", ")}`] : []),
    ];
  };
  return [...(s.runs ?? [s]).flatMap(line), ...(s.note ? [s.note] : []), "Next: call `diff`."].join("\n");
}

export function createServer(deps: ServerDeps): McpServer {
  const { store } = deps;
  const server = new McpServer({ name: "lookci", version: "0.1.0" });
  const runId = z.string().optional().describe("Run id; default is the latest capture (`diff`, `review` and `audit` cover every run of a matrix capture; `screen` the newest run)");

  server.registerTool(
    "capture",
    {
      description:
        "Capture app screens on the iOS simulator or Android emulator (runs the project's Maestro flows with deterministic settings). Call after changing UI, before `diff`. Prefer `affectedSince` (a git ref) or `screens` to keep it fast. With several devices or variants in lookci.yml it captures each in turn on one booted device, shuts down what it booted, and returns one run per combination; `device` and `variant` narrow it. Never run two captures at once.",
      inputSchema: {
        screens: z.array(z.string()).optional().describe("Only these screen names"),
        affectedSince: z.string().optional().describe("Git ref; capture screens mapped to files changed since it (lookci.yml `affected`)"),
        platform: z.enum(["ios", "android"]).optional().describe("Default: the only platform in lookci.yml, else ios"),
        device: z.string().optional().describe("Only this device from lookci.yml (a simulator or AVD name); default: every configured device, one at a time"),
        variant: z.enum(["default", ...VARIANTS]).optional().describe("Only this variant (`default` is the plain run); default: the plain run and every variant in lookci.yml"),
      },
    },
    guard(async (args) => text(captureText(await deps.capture(args)))),
  );

  server.registerTool(
    "diff",
    {
      description:
        "Compare a run with the accepted baselines (default: every run of the latest capture, one section per device and variant). Returns text: per screen unchanged / CHANGED (pixel % + semantic accessibility changes) / NEW / MISSING. Fix unintended changes; explain intended ones with `explain_intent`.",
      inputSchema: { runId },
    },
    guard(async (args) => text((await diffText(store, await deps.getConfig(), args.runId)).text)),
  );

  server.registerTool(
    "screen",
    {
      description:
        "Fetch one screen as a PNG (current, baseline, or the diff image) or its accessibility tree as JSON (a11y). `annotated` is the current PNG with each `review` finding boxed and numbered in the order `review` prints them, so you can show the human what you found. `compare` is baseline | arrow | current with findings on the baseline and green checks where they are fixed; needs an accepted baseline.",
      inputSchema: {
        screen: z.string(),
        kind: z.enum(["current", "baseline", "diff", "a11y", "annotated", "compare"]),
        runId,
      },
    },
    guard(async (args) => {
      const image = (png: Buffer): ToolResult => ({ content: [{ type: "image", data: png.toString("base64"), mimeType: "image/png" }] });
      if (args.kind === "annotated" || args.kind === "compare") {
        const config = await deps.getConfig();
        const masks = config?.determinism.masks;
        const allow = config?.style.allow; // the same drops as `review`, so badge numbers match its output
        if (args.kind === "compare") return image(await compareScreen(store, args.runId, args.screen, masks, allow));
        const r = await reviewRun(store, { runId: args.runId, masks, allow, screens: [args.screen] });
        return image(await annotatedScreen(store, r.runId, args.screen, r.findings));
      }
      const data = await store.readScreen(args.runId, args.screen, args.kind);
      return args.kind === "a11y" ? text(data.toString("utf8")) : image(data);
    }),
  );

  server.registerTool(
    "audit",
    {
      description: "Deterministic accessibility audit of a run: missing labels, touch targets under 44×44 pt, truncated text.",
      inputSchema: { runId },
    },
    guard(async (args) => text(await perRun(store, args.runId, async (run) => formatAudit((await auditRun(store, run.runId)).screens, run.fingerprint.platform)))),
  );

  server.registerTool(
    "review",
    {
      description:
        "Run deterministic checks on a run: a11y, copy (doubled text), layout (misaligned), pixel (changes vs baseline), insets (status bar / home indicator), clipped, overlap, contrast, emoji-icon, placeholder-copy, vague-error. One line per finding: screen, severity (error, warn, info, suggest), check, rect in pt, note naming the element. `suggest` is taste and never a failure. Fix them in code, then `capture` again. `screens` and `checks` narrow the review. `verdicts` stores a reviewer's verdict per screen and concern; it is listed as a `cached` line while that screen's PNG, tree and baseline stay the same.",
      inputSchema: {
        runId,
        screens: z.array(z.string()).optional().describe("Only these screens; default all in the run"),
        checks: z.array(z.enum(CHECKS)).optional().describe("Only these checks; default all"),
        verdicts: z.array(z.object({ screen: z.string(), concern: z.enum(CONCERNS), note: z.string().min(1).max(2000) })).optional()
          .describe("Save verdicts before reviewing; needs runId. Never accepts a change."),
      },
    },
    guard(async (args) => {
      if (args.verdicts?.length && !args.runId) throw new Error("Pass runId with verdicts, so they attach to the run that was judged");
      const config = await deps.getConfig();
      const verdicts = args.verdicts ?? [];
      const masks = config?.determinism.masks;
      // Reject an invalid verdict before changing any cached notes.
      for (const v of verdicts) await store.verdictKey(args.runId, v.screen, masks);
      for (const v of verdicts) await store.writeVerdict(args.runId, v.screen, v.concern, v.note, masks);
      return text(await perRun(store, args.runId, async (run) => {
        const r = await reviewRun(store, { runId: run.runId, masks: config?.determinism.masks, allow: config?.style.allow, screens: args.screens, checks: args.checks });
        return formatReview(r.findings, r.skipped, r.partial, r);
      }));
    }),
  );

  server.registerTool(
    "explain_intent",
    {
      description:
        "Record why a screen changed on purpose. The note is shown to the human reviewer. This does NOT accept the change; only a human can.",
      inputSchema: { screen: z.string(), note: z.string().min(1).max(2000), runId },
    },
    guard(async (args) => {
      const id = await store.writeIntent(args.runId, args.screen, args.note);
      return text(`Noted for "${args.screen}" in run ${id}. A human reviews and accepts.`);
    }),
  );

  return server;
}
