#!/usr/bin/env node
/* eslint-disable no-console -- this is a terminal script */
/**
 * `npm run demo`: start everything the FlagGuard demo needs in one terminal.
 *
 *   1. the demo shop (the app being protected)        → http://localhost:3000
 *   2. the dashboard with the agent loop (--watch)    → http://localhost:4000
 *   3. simulated checkout traffic
 *
 * Mode is picked automatically:
 *   - live:    .env (or the environment) has FLAGSMITH_API_KEY, FLAGSMITH_PROJECT_ID and
 *              FLAGSMITH_SERVER_KEY, so flags are real Flagsmith flags
 *   - offline: no keys needed; the shop runs its own percentage rollout
 *
 * Options:
 *   --offline     force offline mode even when keys are present
 *   --keep        keep the previous dashboard timeline (default: start fresh)
 *   --rps <n>     checkouts per second (default 20)
 *   --no-traffic  don't start the traffic simulator
 *
 * Plain Node with no shell, so it behaves the same on Windows, macOS and Linux.
 * Ctrl+C stops every child process.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, parseEnv } from "node:util";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHOP_PORT = 3000;
const DASHBOARD_PORT = 4000;
const FLAG = "fg_new_checkout";
const POLICY = "examples/shop/flagguard.yml";
const shopUrl = `http://localhost:${SHOP_PORT}`;
const dashboardUrl = `http://localhost:${DASHBOARD_PORT}/#${FLAG}`;

const { values } = parseArgs({
  options: {
    offline: { type: "boolean", default: false },
    keep: { type: "boolean", default: false },
    rps: { type: "string", default: "20" },
    "no-traffic": { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help) {
  console.log("Usage: npm run demo -- [--offline] [--keep] [--rps <n>] [--no-traffic]");
  process.exit(0);
}

const colors = { setup: 90, shop: 36, dashboard: 35, traffic: 33 };
const tag = (name) => `\x1b[${colors[name] ?? 37}m[${name}]\x1b[0m`;
const say = (message) => console.log(`${tag("setup")} ${message}`);

// ── Pick the mode ─────────────────────────────────────────────────────────────
const envFile = path.join(root, ".env");
const fileEnv = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};
const has = (key) => Boolean((process.env[key] ?? fileEnv[key] ?? "").trim());
const canGoLive = ["FLAGSMITH_API_KEY", "FLAGSMITH_PROJECT_ID", "FLAGSMITH_SERVER_KEY"].every(has);
const live = canGoLive && !values.offline;
const stateDir = live ? ".flagguard/demo" : ".flagguard/demo-offline";

// ── Preflight ─────────────────────────────────────────────────────────────────
const built = [
  "examples/shop/dist/server.js",
  "examples/shop/dist/simulate.js",
  "packages/cli/dist/bin.js",
].every((file) => existsSync(path.join(root, file)));
if (!built) {
  console.error("Not built yet. Run `npm run build` first (or use `npm run demo`, which builds).");
  process.exit(1);
}

for (const port of [SHOP_PORT, DASHBOARD_PORT]) {
  if (await portInUse(port)) {
    console.error(
      `Port ${port} is already in use. Stop whatever is running there (an earlier shop or dashboard?) and try again.`,
    );
    process.exit(1);
  }
}

if (!values.keep) {
  // Only FlagGuard's own local timeline for this demo; never touches Flagsmith.
  rmSync(path.join(root, stateDir), { recursive: true, force: true });
}

say(
  live
    ? "mode: \x1b[32mlive\x1b[0m (real Flagsmith flags from your .env)"
    : `mode: \x1b[33moffline\x1b[0m (no Flagsmith account needed)${canGoLive ? ", forced with --offline" : ""}`,
);
say(`timeline: ${stateDir}${values.keep ? " (kept)" : " (fresh)"}`);

// ── Start the processes ───────────────────────────────────────────────────────
const children = [];
let stopping = false;

const shopEnv = { PORT: String(SHOP_PORT) };
if (!live) shopEnv.FLAGSMITH_SERVER_KEY = ""; // an empty preset beats .env, so the shop stays offline
start("shop", ["examples/shop/dist/server.js"], shopEnv);
await waitFor(`${shopUrl}/healthz`, "shop");
// A fresh shop has no bug injected, but a reset makes the starting point explicit.
await fetch(`${shopUrl}/admin/chaos`, { method: "DELETE" }).catch(() => undefined);

const target = live ? ["--metrics", shopUrl] : ["--offline", shopUrl];
start("dashboard", [
  "packages/cli/dist/bin.js",
  "--policy",
  POLICY,
  "--state-dir",
  stateDir,
  ...target,
  "dashboard",
  "--watch",
  "--flag",
  FLAG,
  "--port",
  String(DASHBOARD_PORT),
]);
await waitFor(`http://localhost:${DASHBOARD_PORT}/`, "dashboard");

if (!values["no-traffic"]) {
  start("traffic", ["examples/shop/dist/simulate.js", "--target", shopUrl, "--rps", values.rps]);
}

console.log(`
\x1b[1mFlagGuard demo is running\x1b[0m
  Dashboard  ${dashboardUrl}
  Shop       ${shopUrl}

Try it:
  1. Dashboard → \x1b[1mPropose next stage\x1b[0m, then \x1b[1mApprove\x1b[0m (you are the human in the loop)
  2. Shop → \x1b[1mInject bug into new checkout\x1b[0m
  3. Watch the agent roll the flag back by itself within ~10 s
${live ? "\n  Production fg_new_checkout should start Off (0%). The dashboard shows it.\n" : ""}
Press Ctrl+C to stop everything.
`);

process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

// ── Helpers ───────────────────────────────────────────────────────────────────
function start(name, args, extraEnv = {}) {
  const child = spawn(process.execPath, args, {
    cwd: root,
    env: { ...process.env, ...extraEnv, FORCE_COLOR: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  for (const stream of [child.stdout, child.stderr]) prefixLines(stream, name);
  child.on("exit", (code) => {
    if (stopping) return;
    console.error(`${tag(name)} exited with code ${code ?? "?"}; stopping the demo`);
    stop(code || 1);
  });
  return child;
}

function prefixLines(stream, name) {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) console.log(`${tag(name)} ${line}`);
  });
  stream.on("end", () => {
    if (buffer) console.log(`${tag(name)} ${buffer}`);
  });
}

function stop(code) {
  if (stopping) return;
  stopping = true;
  say("stopping…");
  for (const child of children) if (child.exitCode === null) child.kill();
  setTimeout(() => process.exit(code), 500).unref();
}

async function waitFor(url, name, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (stopping) process.exit(1);
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  console.error(`${tag(name)} didn't come up within ${timeoutMs / 1000}s`);
  stop(1);
  await new Promise(() => undefined);
}

function portInUse(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(true));
    server.once("listening", () => server.close(() => resolve(false)));
    server.listen(port);
  });
}
