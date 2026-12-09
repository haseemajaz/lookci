#!/usr/bin/env node
// lookci CLI (docs/05-spec.md). `accept` is the only command that writes baselines, and it is for humans.
import { constants } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { capture } from "./capture.ts";
import { loadConfig, VARIANTS, type Config } from "./config.ts";
import { captureText, createServer, diffText, perRun } from "./mcp.ts";
import { formatAudit } from "./report.ts";
import { addAgentsSection } from "./agents-md.ts";
import { annotatedScreen, formatReview, reviewRun, type Check, type Finding } from "./review.ts";
import type { A11yNode } from "./a11y.ts";
import { changeMask } from "./pixel.ts";
import { auditRun, compareRun, maskRects, openStore, pixelScale, pngWidth, runLabel, type Store } from "./store.ts";
import { serveReview } from "./serve.ts";
import { reviewPage, type ViewerScreen } from "./viewer.ts";

const USAGE = `Usage: lookci <command> [options]

  init [--agents-md]                 write an example lookci.yml; --agents-md adds the lookci loop to AGENTS.md or CLAUDE.md
  capture [--screens a,b] [--affected <git-ref>] [--platform ios|android] [--device <name>] [--variant default|largeText|dark]
                                     run flows on each configured device in turn, store screens
  diff [--run <id>] [--json]         compare with baselines (exit 1 on any change); no --run covers every run of the latest capture
  review [--run <id>] [--screens a,b] [--check a11y,copy,layout,pixel,insets,clipped,overlap,contrast,
                                emoji-icon,placeholder-copy,vague-error]
                                     print findings, write a local HTML review page
          [--serve]                  serve the page on 127.0.0.1 and wait for a human to accept or
                                     decline each screen there; prints the decision (exit 1 on any decline)
  audit [--run <id>] [--json]        accessibility audit (exit 1 on findings)
  accept [--run <id>] [--screen a,b] accept screens as the new baseline (humans only)
  mcp                                MCP server on stdio, for coding agents
  --version, -v                      print the version

Exit codes: 0 = success/no changes or findings; 1 = changes or findings; 2 = error.
`;

const str = { type: "string" } as const;
const OPTIONS = {
  init: { "agents-md": { type: "boolean" as const } },
  capture: { screens: str, affected: str, platform: str, device: str, variant: str },
  diff: { run: str, json: { type: "boolean" as const } },
  review: { run: str, screens: str, check: str, serve: { type: "boolean" as const } },
  audit: { run: str, json: { type: "boolean" as const } },
  accept: { run: str, screen: str },
  mcp: {},
};

const EXAMPLE = new URL("../examples/lookci.yml", import.meta.url);
const optionalConfig = () =>
  loadConfig().catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? undefined : Promise.reject(e)));

type Reviewed = { file: string; dir: string; run: Awaited<ReturnType<typeof compareRun>>["run"]; screensData: ViewerScreen[]; narrowed: boolean };

async function review(store: Store, config: Config | undefined, runId: string | undefined, screens: string[] | undefined, findings: Finding[]): Promise<Reviewed> {
  const { run, results: all } = await compareRun(store, { runId, masks: config?.determinism.masks, tolerance: config?.determinism.tolerance });
  const results = screens?.length ? all.filter((r) => screens.includes(r.screen)) : all;
  const intent = await store.readIntent(run.runId);
  const dir = join(store.root, "runs", run.runId);
  const base = relative(dir, join(store.root, "baselines", run.fingerprintId));
  await mkdir(join(dir, "annotated"), { recursive: true });
  const annotated = new Set<string>();
  for (const { screen, status } of results) {
    const mine = findings.filter((f) => f.screen === screen);
    if (status === "missing" || mine.length === 0) continue;
    // A damaged PNG or tree costs that screen its annotated image, not the whole page.
    await annotatedScreen(store, run.runId, screen, mine)
      .then((png) => writeFile(join(dir, "annotated", `${screen}.png`), png))
      .then(() => annotated.add(screen), () => {});
  }
  const masks = new Set(config?.determinism.masks);
  const image = (src: string, png: Buffer, tree: A11yNode) => {
    const width = pngWidth(png);
    const height = png.readUInt32BE(20);
    if (!width || !height) throw new Error(`${src}: empty PNG`);
    return { src, width, height, scale: pixelScale(tree, width), masks: maskRects(tree, masks, width) };
  };
  const tree = async (runId: string, screen: string) => JSON.parse((await store.readScreen(runId, screen, "a11y")).toString("utf8")) as A11yNode;
  await mkdir(join(dir, "masks"), { recursive: true });
  const screensData: ViewerScreen[] = [];
  for (const r of results) {
    const s: ViewerScreen = { result: r, annotated: annotated.has(r.screen) ? `annotated/${r.screen}.png` : undefined };
    if (Object.hasOwn(intent, r.screen)) s.intent = intent[r.screen];
    // Like the annotated images above: an unreadable PNG or tree drops that side's image, never the page.
    if (r.status !== "new") {
      s.baseline = await store.readBaseline(run.fingerprintId, r.screen).then((b) => image(`${base}/${r.screen}.png`, b.png, b.tree)).catch(() => undefined);
    }
    if (r.status !== "missing") {
      s.current = await Promise.all([store.readScreen(run.runId, r.screen, "current"), tree(run.runId, r.screen)])
        .then(([png, t]) => image(`${r.screen}.png`, png, t)).catch(() => undefined);
      if (s.current && r.status === "changed" && r.pixelRatio && !r.sizeMismatch) {
        // A red-on-transparent copy of the diff, laid over the dimmed capture; diffs/ stays as the MCP returns it.
        const cur = s.current;
        await store.readScreen(run.runId, r.screen, "diff")
          .then(async (diff) => {
            const { png: mask, bands } = changeMask(diff);
            await writeFile(join(dir, "masks", `${r.screen}.png`), mask);
            Object.assign(cur, { mask: `masks/${r.screen}.png`, rows: bands });
          }).catch(() => {});
      }
    }
    screensData.push(s);
  }
  const narrowed = Boolean(screens?.length);
  const file = join(dir, "review.html");
  await writeFile(file, reviewPage(run, screensData, narrowed));
  return { file, dir, run, screensData, narrowed };
}

// D27: the human decides in the served page; accepts go through the same planAccept/applyAccept as `lookci accept`.
async function serve(store: Store, r: Reviewed): Promise<number> {
  const srcs = r.screensData.flatMap((s) => [s.baseline?.src, s.current?.src, s.current?.mask, s.annotated]).filter((x): x is string => Boolean(x));
  const served = await serveReview({
    dir: r.dir,
    srcs,
    screens: r.screensData.map((s) => s.result.screen),
    page: (token) => reviewPage(r.run, r.screensData, r.narrowed, { token }),
    decide: async (d) => {
      const plan = d.accept.length ? await store.planAccept(r.run.runId, d.accept) : { accepted: [], removed: [] };
      if ("meta" in plan) await store.applyAccept(plan);
      await writeFile(join(r.dir, "decision.json"), JSON.stringify({ decidedAt: new Date().toISOString(), accepted: plan.accepted, removed: plan.removed, declined: d.decline }, null, 2));
      const lines = [...plan.accepted.map((s) => `accepted: ${s}`), ...plan.removed.map((s) => `removed baseline: ${s}`)];
      lines.push(...d.decline.map(({ screen, note }) => `declined: ${screen} — ${note || "(no note)"}`));
      return lines;
    },
  });
  console.log(`Review waiting at ${served.url}: accept or decline there; this command exits with the decision.`);
  const { decision, lines } = await served.done;
  for (const line of lines) console.log(line);
  return decision.decline.length ? 1 : 0;
}

async function main(argv: string[]): Promise<number | "serving"> {
  const [cmd, ...rest] = argv;
  if (cmd === "--version" || cmd === "-v") {
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    console.log(pkg.version);
    return 0;
  }
  if (!cmd || !Object.hasOwn(OPTIONS, cmd)) {
    process.stderr.write(USAGE);
    return !cmd || cmd === "help" || cmd === "--help" ? 0 : 2;
  }
  // Per-command options: a flag from another command (accept --screens) is an error, never ignored.
  const { values } = parseArgs({ args: rest, options: OPTIONS[cmd as keyof typeof OPTIONS] }) as {
    values: Partial<Record<"run" | "screens" | "screen" | "affected" | "check" | "platform" | "device" | "variant", string>> & { json?: boolean; serve?: boolean; "agents-md"?: boolean };
  };
  const list = (s?: string) => s?.split(",").map((x) => x.trim()).filter(Boolean);
  const store = openStore();

  switch (cmd) {
    case "init": {
      const agentsMd = values["agents-md"] === true;
      // With --agents-md an existing lookci.yml is fine: the flag also serves repos set up before it existed.
      const wrote = await copyFile(EXAMPLE, "lookci.yml", constants.COPYFILE_EXCL).then(() => true, (e: NodeJS.ErrnoException) => {
        if (e.code === "EEXIST" && agentsMd) return false;
        throw e.code === "EEXIST" ? new Error("lookci.yml already exists") : e;
      });
      if (wrote) console.log("Wrote lookci.yml. Edit app, flows and device, then run `lookci capture`.");
      // No prompt: agents run init in pseudo-terminals and would hang on one.
      console.log(agentsMd ? await addAgentsSection(process.cwd()) : "Tip: `lookci init --agents-md` adds the lookci loop to AGENTS.md or CLAUDE.md.");
      return 0;
    }
    case "capture": {
      const screens = list(values.screens);
      if (values.platform !== undefined && values.platform !== "ios" && values.platform !== "android") throw new Error("--platform must be ios or android");
      const platform = values.platform as "ios" | "android" | undefined; // checked above
      if (values.variant !== undefined && values.variant !== "default" && !(VARIANTS as readonly string[]).includes(values.variant)) throw new Error(`--variant must be default, ${VARIANTS.join(" or ")}`);
      const req = {
        ...(screens && { screens }), ...(values.affected !== undefined && { affectedSince: values.affected }), ...(platform && { platform }),
        ...(values.device !== undefined && { device: values.device }), ...(values.variant !== undefined && { variant: values.variant }),
      };
      console.log(captureText(await capture({ config: await loadConfig(), store }, req)));
      return 0;
    }
    case "diff": {
      const config = await optionalConfig();
      if (values.json) {
        const runs = [];
        for (const meta of await store.targetRuns(values.run)) {
          const { run, results } = await compareRun(store, { runId: meta.runId, masks: config?.determinism.masks, tolerance: config?.determinism.tolerance });
          const screens = results.map(({ pixelRatio, ...result }) => ({
            ...result,
            ...(pixelRatio !== undefined && { pixelPercent: pixelRatio * 100 }),
          }));
          runs.push({ runId: run.runId, device: run.fingerprint.device, ...(run.fingerprint.variant && { variant: run.fingerprint.variant }), results: screens });
        }
        // One run keeps the flat shape; a matrix capture lists its runs (D25).
        console.log(JSON.stringify(runs.length === 1 ? { runId: runs[0]!.runId, results: runs[0]!.results } : { runs }));
        return runs.some((r) => r.results.some((result) => result.status !== "unchanged")) ? 1 : 0;
      }
      const r = await diffText(store, config, values.run);
      console.log(r.text);
      return r.changed ? 1 : 0;
    }
    case "review": {
      const config = await optionalConfig();
      const screens = list(values.screens);
      const checks = list(values.check);
      const pages: Reviewed[] = [];
      // shortcut: --serve takes one run, so a matrix capture needs --run; serve every run on one page when people ask.
      if (values.serve && (await store.targetRuns(values.run)).length > 1) throw new Error("--serve reviews one run: pass --run <id>");
      console.log(await perRun(store, values.run, async (run) => {
        const r = await reviewRun(store, { runId: run.runId, masks: config?.determinism.masks, allow: config?.style.allow, screens, checks: checks as Check[] | undefined });
        pages.push(await review(store, config, r.runId, screens, r.findings));
        return formatReview(r.findings, r.skipped, r.partial, r);
      }));
      for (const { file } of pages) console.log(`Wrote ${file}`);
      return values.serve ? serve(store, pages[0]!) : 0;
    }
    case "audit": {
      const audits = [];
      for (const meta of await store.targetRuns(values.run)) audits.push(await auditRun(store, meta.runId));
      if (values.json) console.log(JSON.stringify(audits.length === 1 ? { runId: audits[0]!.run.runId, screens: audits[0]!.screens } : { runs: audits.map(({ run, screens }) => ({ runId: run.runId, device: run.fingerprint.device, ...(run.fingerprint.variant && { variant: run.fingerprint.variant }), screens })) }));
      else console.log(audits.length === 1 ? formatAudit(audits[0]!.screens, audits[0]!.run.fingerprint.platform) : audits.map(({ run, screens }) => `## ${runLabel(run)} (run ${run.runId})\n${formatAudit(screens, run.fingerprint.platform)}`).join("\n\n"));
      return audits.some((a) => a.screens.some((s) => s.findings.length)) ? 1 : 0;
    }
    case "accept": {
      // No --run on a matrix capture accepts every run of it, each into its own device's baselines (D25).
      // All or nothing: every run (and every --screen key against each) is checked before any baseline is touched.
      const runs = await store.targetRuns(values.run);
      const plans = [];
      for (const run of runs) plans.push(await store.planAccept(run.runId, list(values.screen)));
      for (const plan of plans) {
        await store.applyAccept(plan);
        const head = runs.length > 1 ? `${runLabel(plan.meta)}: ` : "";
        console.log(`${head}Accepted ${plan.accepted.length} screen(s): ${plan.accepted.join(", ")}`);
        if (plan.removed.length) console.log(`${head}Removed ${plan.removed.length} obsolete baseline(s): ${plan.removed.join(", ")}`);
      }
      return 0;
    }
    default: {
      const server = createServer({
        store,
        getConfig: optionalConfig,
        capture: async (req) => capture({ config: await loadConfig(), store }, req),
      });
      await server.connect(new StdioServerTransport());
      return "serving";
    }
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code !== "serving") process.exitCode = code;
  },
  (e: unknown) => {
    console.error(`lookci: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 2;
  },
);
