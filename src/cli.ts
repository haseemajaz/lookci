#!/usr/bin/env node
// lookci CLI (docs/05-spec.md). `accept` is the only command that writes baselines, and it is for humans.
import { constants } from "node:fs";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { capture } from "./capture.ts";
import { loadConfig, type Config } from "./config.ts";
import { captureText, createServer, diffText } from "./mcp.ts";
import { formatAudit } from "./report.ts";
import { auditRun, compareRun, openStore, type Store } from "./store.ts";

const USAGE = `Usage: lookci <command> [options]

  init                               write an example lookci.yml
  capture [--screens a,b] [--affected <git-ref>]
                                     run flows on the simulator, store screens
  diff [--run <id>]                  compare with baselines (exit 1 on any change)
  review [--run <id>]                write a local HTML review page
  audit [--run <id>]                 accessibility audit (exit 1 on findings)
  accept [--run <id>] [--screen a,b] accept screens as the new baseline (humans only)
  mcp                                MCP server on stdio, for coding agents
  --version, -v                      print the version
`;

const str = { type: "string" } as const;
const OPTIONS = {
  init: {},
  capture: { screens: str, affected: str },
  diff: { run: str },
  review: { run: str },
  audit: { run: str },
  accept: { run: str, screen: str },
  mcp: {},
};

const EXAMPLE = new URL("../examples/lookci.yml", import.meta.url);
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const optionalConfig = () =>
  loadConfig().catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? undefined : Promise.reject(e)));

async function review(store: Store, config: Config | undefined, runId?: string): Promise<string> {
  const { run, results } = await compareRun(store, { runId, masks: config?.determinism.masks, tolerance: config?.determinism.tolerance });
  const intent = await store.readIntent(run.runId);
  const dir = join(store.root, "runs", run.runId);
  const base = relative(dir, join(store.root, "baselines", run.fingerprintId));
  const img = (src: string, alt: string) => `<figure><img src="${esc(src)}" alt="${alt}"><figcaption>${alt}</figcaption></figure>`;
  const sections = results.map((r) => {
    const imgs = [
      r.status !== "new" && img(`${base}/${r.screen}.png`, "baseline"),
      r.status !== "missing" && img(`${r.screen}.png`, "current"),
      r.status === "changed" && r.pixelRatio && !r.sizeMismatch && img(`diffs/${r.screen}.png`, "diff"),
    ].filter(Boolean);
    const changes = r.changes.map((c) => {
      const el = c.kind === "added" ? c.after : c.before;
      return `<li>${c.kind} ${esc(el.role)} ${esc(el.label ?? "")}</li>`;
    });
    const pct = r.pixelRatio ? ` · ${(r.pixelRatio * 100).toFixed(2)}%` : "";
    const note = Object.hasOwn(intent, r.screen) ? intent[r.screen] : undefined;
    return `<section class="${r.status}"><h2>${esc(r.screen)} <small>${r.status}${pct}</small></h2>
${note ? `<p class="intent">Intent: ${esc(note)}</p>` : ""}${changes.length ? `<ul>${changes.join("")}</ul>` : ""}<div class="imgs">${imgs.join("")}</div></section>`;
  });
  const html = `<!doctype html><meta charset="utf-8"><title>lookci ${esc(run.runId)}</title>
<style>body{font:14px system-ui;margin:24px;background:#fff;color:#111}@media(prefers-color-scheme:dark){body{background:#111;color:#eee}}
section{border-top:1px solid #8884;padding:12px 0}.unchanged{opacity:.6}.imgs{display:flex;gap:12px;flex-wrap:wrap}
img{max-width:260px;border:1px solid #8886}figure{margin:0}.intent{font-style:italic}small{font-weight:400;color:#888}</style>
<h1>Run ${esc(run.runId)}</h1><p>Fingerprint ${esc(run.fingerprintId)}. Accept with <code>lookci accept --run ${esc(run.runId)}</code>.</p>
${sections.join("\n")}`;
  const file = join(dir, "review.html");
  await writeFile(file, html);
  return file;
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
    values: Partial<Record<"run" | "screens" | "screen" | "affected", string>>;
  };
  const list = (s?: string) => s?.split(",").map((x) => x.trim()).filter(Boolean);
  const store = openStore();

  switch (cmd) {
    case "init":
      await copyFile(EXAMPLE, "lookci.yml", constants.COPYFILE_EXCL).catch((e: NodeJS.ErrnoException) => {
        throw e.code === "EEXIST" ? new Error("lookci.yml already exists") : e;
      });
      console.log("Wrote lookci.yml. Edit app, flows and device, then run `lookci capture`.");
      return 0;
    case "capture": {
      const screens = list(values.screens);
      const req = { ...(screens && { screens }), ...(values.affected !== undefined && { affectedSince: values.affected }) };
      console.log(captureText(await capture({ config: await loadConfig(), store }, req)));
      return 0;
    }
    case "diff": {
      const r = await diffText(store, await optionalConfig(), values.run);
      console.log(r.text);
      return r.changed ? 1 : 0;
    }
    case "review":
      console.log(`Wrote ${await review(store, await optionalConfig(), values.run)}`);
      return 0;
    case "audit": {
      const { screens } = await auditRun(store, values.run);
      console.log(formatAudit(screens));
      return screens.some((s) => s.findings.length) ? 1 : 0;
    }
    case "accept": {
      const { accepted, removed } = await store.accept(values.run, list(values.screen));
      console.log(`Accepted ${accepted.length} screen(s): ${accepted.join(", ")}`);
      if (removed.length) console.log(`Removed ${removed.length} obsolete baseline(s): ${removed.join(", ")}`);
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
    process.exitCode = 1;
  },
);
