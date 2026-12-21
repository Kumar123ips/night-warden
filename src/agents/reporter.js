/**
 * Reporter: at the end of the night, turns the progress store and the night's JSONL log into a
 * morning report: runs/morning-report-<date>.md and one self-contained runs/morning-report-<date>.html
 * (inline CSS, no external assets, readable on a phone).
 *
 * Every number comes from the progress store or the log. Only the one-line headline is written by
 * the Omega agent; when the model fails the headline comes from a template.
 *
 * `npm run report` regenerates the report from the existing state and logs.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { runAgent } from "@future-agi/omega-sdk";
import { claudeCodeProvider } from "./scout.js";
import { loadConfig } from "../lib/config.js";
import { DEFAULT_LOG_DIR } from "../lib/log.js";
import { StateStore } from "../lib/state.js";

export const REPORTER = Object.freeze({ name: "reporter", role: "Write the morning report of the night's work." });

export const HEADLINE_TIMEOUT_MS = 60_000;
const HEADLINE_INSTRUCTIONS =
  "You are Omega, writing the one-line headline of a morning report for an overnight bug-fixing shift. Use only the numbers given. One short, playful sentence, no preamble, no markdown.";
const DAY_MS = 24 * 60 * 60 * 1000;

const KINDS = Object.freeze([
  ["empty diff", /empty diff|no changes/i],
  ["tests failed", /tests? failed/i],
  ["gate failed", /quality gate|gate error/i],
  ["timeout", /timeout|timed out/i]
]);

/** Sorts a rejection reason into tests failed, gate failed, timeout, empty diff or other. */
export function classifyRejection(reason) {
  const text = String(reason ?? "");
  const hit = KINDS.find(([, pattern]) => pattern.test(text));
  return hit ? hit[0] : "other";
}

/** Reads the JSONL log files of the given UTC days, skipping lines that are not JSON. */
export function readEvents(dir, days) {
  const events = [];
  for (const day of days) {
    const file = join(dir, `night-${day}.jsonl`);
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (line.trim() === "") continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        // a torn last line after a crash is ignored
      }
    }
  }
  return events.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function shiftDays(startMs) {
  return [0, 1].map((n) => new Date(startMs + n * DAY_MS).toISOString().slice(0, 10));
}

/** Formats a number of milliseconds as "7h 05m". */
export function formatDuration(ms) {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

function endOfShift(inShift, startMs) {
  const endEvent = [...inShift].reverse().find((e) => e.message === "SHIFT END" || e.message === "SHIFT PAUSED");
  if (endEvent) return Date.parse(endEvent.ts);
  return inShift.length > 0 ? Date.parse(inShift.at(-1).ts) : startMs;
}

/** Works out the numbers, tables and timeline from the issues and the events. */
export function summarize({ issues, events, repo, shift }) {
  const firstStart = events.find((e) => e.message === "SHIFT START");
  const startedAt = shift?.startedAt ?? firstStart?.data?.startedAt ?? events[0]?.ts ?? null;
  const startMs = startedAt ? Date.parse(startedAt) : null;
  const inShift = startMs === null ? events : events.filter((e) => Date.parse(e.ts) >= startMs);
  const endMs = endOfShift(inShift, startMs);
  const byStatus = (status) => issues.filter((issue) => issue.status === status);
  const prUrl = (n) => (repo && n ? `https://github.com/${repo}/pull/${n}` : null);

  const keysOf = (match) => new Set(inShift.filter((e) => match(e.message) && e.data?.key).map((e) => e.data.key));
  const mergedInShift = keysOf((m) => m === "merged");
  const rejectedInShift = keysOf((m) => m.startsWith("rejected"));
  const mergedBefore = byStatus("merged").filter((i) => !mergedInShift.has(i.key)).length;
  const merged = byStatus("merged").filter((i) => mergedInShift.has(i.key)).map((i) => ({ key: i.key, rule: i.rule, file: i.file, line: i.line, prNumber: i.prNumber, prUrl: prUrl(i.prNumber), summary: i.summary ?? i.message ?? "" }));
  const rejected = byStatus("rejected").filter((i) => rejectedInShift.has(i.key)).map((i) => ({ key: i.key, rule: i.rule, file: i.file, prNumber: i.prNumber, kind: classifyRejection(i.reason), reason: i.reason ?? "no reason recorded" }));
  const skipped = byStatus("skipped").map((i) => ({ key: i.key, rule: i.rule, file: i.file, reason: i.reason ?? "no reason recorded" }));
  const needsHuman = inShift
    .filter((e) => e.message.startsWith("NEEDS_HUMAN"))
    .map((e) => ({ key: e.data?.key, prNumber: e.data?.prNumber, reason: e.message.replace(/^NEEDS_HUMAN:\s*/, "") + (e.data?.reason ? ` (${e.data.reason})` : "") }));

  const numbers = {
    shiftLength: startMs !== null && endMs !== null ? formatDuration(endMs - startMs) : "unknown",
    issuesSeen: issues.length,
    merged: merged.length,
    mergedBefore,
    rejected: rejected.length,
    skipped: skipped.length,
    rateLimitWaits: inShift.filter((e) => e.message === "RATE_LIMITED").length,
    restarts: Math.max(0, inShift.filter((e) => e.message === "SHIFT START").length - 1),
    resumes: inShift.filter((e) => e.message.startsWith("RESUMING after crash")).length
  };
  return { startedAt, endedAt: endMs === null ? null : new Date(endMs).toISOString(), numbers, merged, rejected, skipped, needsHuman, timeline: buildTimeline(inShift) };
}

function describeEvent(e) {
  const key = e.data?.key ? ` ${String(e.data.key).slice(0, 12)}` : "";
  if (e.message === "merged") return `merged${key} (PR #${e.data?.prNumber ?? "?"})`;
  if (e.message === "PR opened") return `PR #${e.data?.prNumber ?? "?"} opened${key}`;
  if (e.message === "rejected") return `rejected${key}: ${e.data?.reason ?? ""}`;
  if (e.message === "RATE_LIMITED") return `rate limited${key}`;
  if (e.message === "queued") return `queued${key}`;
  if (e.message === "scan finished") return `scout scan: ${e.data?.queued ?? 0} queued, ${e.data?.skipped ?? 0} skipped`;
  if (e.message === "SHIFT START") return "shift started";
  if (e.message === "SHIFT END") return "shift ended";
  if (e.message === "SHIFT PAUSED") return "shift paused";
  if (e.message.startsWith("RESUMING")) return "resumed after a crash";
  if (e.message.startsWith("NEEDS_HUMAN")) return `needs a human${key}`;
  return null;
}

/** Groups the interesting events by hour of the night. */
export function buildTimeline(events) {
  const hours = new Map();
  for (const e of events) {
    const text = describeEvent(e);
    if (!text) continue;
    const hour = `${e.ts.slice(0, 13)}:00Z`;
    if (!hours.has(hour)) hours.set(hour, []);
    hours.get(hour).push(`${e.ts.slice(11, 16)} ${text}`);
  }
  return [...hours].map(([hour, items]) => ({ hour, items }));
}

/** The fallback headline, built from the numbers only. */
export function templateHeadline(n) {
  return `Night shift of ${n.shiftLength}: ${n.merged} merged, ${n.rejected} rejected, ${n.skipped} skipped out of ${n.issuesSeen} issues seen.`;
}

/** The runAgent model and providers for the configured Omega backend (or the given fake providers). */
export function backendOptions(backend, providers) {
  if (providers) return { model: providers[0].id, providers };
  return backend === "claude-code" ? { model: "claude-code", providers: [claudeCodeProvider()] } : { model: backend };
}

/** Creates `writeHeadline(numbers, { signal })`, which asks the Omega agent for the headline. */
export function createHeadlineWriter({ backend = "claude-code", providers } = {}) {
  const opts = backendOptions(backend, providers);
  const agent = { name: "Omega", instructions: HEADLINE_INSTRUCTIONS, model: opts.model };
  return async (numbers, { signal } = {}) => {
    const output = await runAgent(agent, `Numbers: ${JSON.stringify(numbers)}`, { ...(opts.providers ? { providers: opts.providers } : {}), run: { signal } });
    const content = output.content;
    const text = typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("");
    const line = text.replaceAll(/\s+/g, " ").trim();
    if (line === "") throw new Error("the model returned an empty headline");
    return line;
  };
}

async function headlineFor(numbers, { writeHeadline, logger, timeoutMs }) {
  const controller = new AbortController();
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`timed out after ${timeoutMs} ms`));
      }, timeoutMs);
    });
    return await Promise.race([writeHeadline(numbers, { signal: controller.signal }), timeout]);
  } catch (error) {
    logger?.warn("headline model failed; using the template", { error: error.message });
    return templateHeadline(numbers);
  } finally {
    clearTimeout(timer);
  }
}

const NUMBER_LABELS = Object.freeze([
  ["Shift length", "shiftLength"],
  ["Issues seen", "issuesSeen"],
  ["Merged", "merged"],
  ["Rejected", "rejected"],
  ["Skipped", "skipped"],
  ["Rate-limit waits", "rateLimitWaits"],
  ["Restarts", "restarts"],
  ["Resumes after a crash", "resumes"]
]);

const mdCell = (text) => String(text ?? "").replaceAll("|", String.raw`\|`).replaceAll(/\s+/g, " ");

/** The report as Markdown. */
export function renderMarkdown({ date, headline, summary }) {
  const s = summary;
  const out = [`# Morning report ${date}`, "", `**${headline}**`, "", "## Numbers", "", "| What | Value |", "| --- | --- |"];
  for (const [label, key] of NUMBER_LABELS) out.push(`| ${label} | ${s.numbers[key]} |`);
  out.push("", `Already merged before this shift: ${s.numbers.mergedBefore}`);
  out.push("", "## Merged PRs", "");
  if (s.merged.length === 0) out.push("Nothing merged tonight.");
  else {
    out.push("| PR | Sonar rule | File | Tirion's summary |", "| --- | --- | --- | --- |");
    for (const m of s.merged) out.push(`| ${m.prUrl ? `[#${m.prNumber}](${m.prUrl})` : `#${m.prNumber ?? "?"}`} | ${mdCell(m.rule)} | ${mdCell(m.file)} | ${mdCell(m.summary)} |`);
  }
  out.push("", "## What went wrong", "");
  if (s.rejected.length === 0) out.push("No rejections.");
  for (const r of s.rejected) out.push(`- **${r.kind}**: \`${r.rule}\` in \`${r.file}\`${r.prNumber ? ` (PR #${r.prNumber})` : ""} - ${mdCell(r.reason)}`);
  out.push("", "## Needs a human", "");
  if (s.skipped.length === 0 && s.needsHuman.length === 0) out.push("Nothing is waiting for a human.");
  for (const h of s.needsHuman) out.push(`- ${h.prNumber ? `PR #${h.prNumber}` : "Issue"} ${h.key ? `\`${h.key}\`` : ""}: ${mdCell(h.reason)}`);
  for (const k of s.skipped) out.push(`- Refused \`${k.rule}\` in \`${k.file}\`: ${mdCell(k.reason)}`);
  out.push("", "## Timeline", "");
  if (s.timeline.length === 0) out.push("No events were logged.");
  for (const slot of s.timeline) {
    out.push(`### ${slot.hour}`, "");
    for (const item of slot.items) out.push(`- ${item}`);
    out.push("");
  }
  return `${out.join("\n").trimEnd()}\n`;
}

const escapeHtml = (text) => String(text ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

const CSS = `body{font-family:system-ui,sans-serif;margin:0 auto;padding:1rem;max-width:60rem;line-height:1.45;color:#1b1f24;background:#f7f8fa}
h1{font-size:1.5rem}h2{margin-top:2rem;border-bottom:2px solid #d0d7de}.headline{font-size:1.2rem;font-weight:600;background:#fff;padding:1rem;border-left:4px solid #2da44e}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(9rem,1fr));gap:.5rem}.card{background:#fff;border:1px solid #d0d7de;border-radius:6px;padding:.6rem}
.card b{display:block;font-size:1.4rem}.wrap{overflow-x:auto}table{border-collapse:collapse;width:100%;background:#fff}th,td{border:1px solid #d0d7de;padding:.4rem;text-align:left;vertical-align:top}
code{background:#eef1f4;padding:0 .2rem;word-break:break-all}.tag{background:#cf222e;color:#fff;border-radius:4px;padding:0 .4rem;font-size:.85rem}li{margin:.2rem 0}a{color:#0969da}`;

function htmlMergedTable(merged, e) {
  if (merged.length === 0) return "<p>Nothing merged tonight.</p>";
  const rows = merged.map((m) => {
    const link = m.prUrl ? `<a href="${e(m.prUrl)}">#${e(m.prNumber)}</a>` : `#${e(m.prNumber ?? "?")}`;
    return `<tr><td>${link}</td><td><code>${e(m.rule)}</code></td><td><code>${e(m.file)}</code></td><td>${e(m.summary)}</td></tr>`;
  });
  return `<div class="wrap"><table><tr><th>PR</th><th>Sonar rule</th><th>File</th><th>Tirion's summary</th></tr>${rows.join("")}</table></div>`;
}

/** The report as one self-contained HTML page. */
export function renderHtml({ date, headline, summary }) {
  const s = summary;
  const e = escapeHtml;
  const cards = NUMBER_LABELS.map(([label, key]) => `<div class="card"><b>${e(s.numbers[key])}</b>${e(label)}</div>`).join("");
  const wrong = s.rejected.length === 0 ? "<p>No rejections.</p>" : `<ul>${s.rejected.map((r) => `<li><span class="tag">${e(r.kind)}</span> <code>${e(r.rule)}</code> in <code>${e(r.file)}</code>${r.prNumber ? ` (PR #${e(r.prNumber)})` : ""}: ${e(r.reason)}</li>`).join("")}</ul>`;
  const human = [
    ...s.needsHuman.map((h) => `<li>${h.prNumber ? `PR #${e(h.prNumber)}` : "Issue"} ${h.key ? `<code>${e(h.key)}</code>` : ""}: ${e(h.reason)}</li>`),
    ...s.skipped.map((k) => `<li>Refused <code>${e(k.rule)}</code> in <code>${e(k.file)}</code>: ${e(k.reason)}</li>`)
  ];
  const timeline = s.timeline.length === 0 ? "<p>No events were logged.</p>" : s.timeline.map((slot) => `<h3>${e(slot.hour)}</h3><ul>${slot.items.map((i) => `<li>${e(i)}</li>`).join("")}</ul>`).join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Morning report ${e(date)}</title><style>${CSS}</style></head>
<body><h1>Morning report ${e(date)}</h1><p class="headline">${e(headline)}</p>
<h2>Numbers</h2><div class="grid">${cards}</div><p>Already merged before this shift: ${e(s.numbers.mergedBefore)}</p>
<h2>Merged PRs</h2>${htmlMergedTable(s.merged, e)}
<h2>What went wrong</h2>${wrong}
<h2>Needs a human</h2>${human.length === 0 ? "<p>Nothing is waiting for a human.</p>" : `<ul>${human.join("")}</ul>`}
<h2>Timeline</h2>${timeline}
</body></html>
`;
}

/**
 * Writes the morning report for the current shift. Resolves to `{ date, headline, markdownFile, htmlFile, summary }`.
 * `writeHeadline`, `logDir`, `outDir` and `shiftFile` can be replaced (tests do).
 */
export async function report({
  config,
  store,
  logger,
  logDir = DEFAULT_LOG_DIR,
  outDir = logDir,
  shiftFile = join(dirname(store.file), "shift.json"),
  writeHeadline = createHeadlineWriter({ backend: config?.omegaBackend }),
  headlineTimeoutMs = HEADLINE_TIMEOUT_MS
}) {
  const shift = readJson(shiftFile);
  const startMs = shift?.startedAt ? Date.parse(shift.startedAt) : Date.now();
  const events = readEvents(logDir, shiftDays(startMs));
  const summary = summarize({ issues: store.list(), events, repo: config?.targetGithubRepo, shift });
  const date = (summary.startedAt ?? new Date(startMs).toISOString()).slice(0, 10);
  const headline = await headlineFor(summary.numbers, { writeHeadline, logger, timeoutMs: headlineTimeoutMs });
  mkdirSync(outDir, { recursive: true });
  const markdownFile = join(outDir, `morning-report-${date}.md`);
  const htmlFile = join(outDir, `morning-report-${date}.html`);
  writeFileSync(markdownFile, renderMarkdown({ date, headline, summary }));
  writeFileSync(htmlFile, renderHtml({ date, headline, summary }));
  logger?.info("morning report written", { markdownFile, htmlFile, ...summary.numbers });
  return { date, headline, markdownFile, htmlFile, summary };
}

/** `npm run report`: rebuilds the report from state/progress.json and the logs in runs/. */
export async function main() {
  let config;
  try {
    config = loadConfig();
  } catch {
    config = { omegaBackend: process.env.OMEGA_BACKEND || "claude-code", targetGithubRepo: process.env.TARGET_GITHUB_REPO };
  }
  const result = await report({ config, store: new StateStore() });
  console.log(`${result.headline}\n${result.markdownFile}\n${result.htmlFile}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
