import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  type CleanupStatus,
  decide,
  findFlagReferences,
  type FlagRemoval,
  type LlmClient,
  removeFlagFromFile,
} from "@flagguard/core";
import pc from "picocolors";
import type { Context } from "./context.js";

const exec = promisify(execFile);

export interface CleanupOutput {
  out: (text: string) => void;
}

export interface ScanRow extends CleanupStatus {
  references: number;
}

/** Cleanup readiness for each flag, plus how many files still reference it. */
export async function scanFlags(ctx: Context, flags: string[]): Promise<ScanRow[]> {
  const rows: ScanRow[] = [];
  for (const flag of flags) {
    const status = await ctx.engine.cleanupStatus(flag);
    const references = (await findFlagReferences(flag, ctx.cwd)).length;
    rows.push({ ...status, references });
  }
  return rows;
}

export function formatScan(rows: ScanRow[]): string {
  if (rows.length === 0)
    return pc.dim("No flags to check. Pass flag names, or create flags with FlagGuard first.");
  return rows
    .map((r) => {
      const mark = r.archived
        ? pc.dim("archived")
        : r.eligible
          ? pc.green("ready for cleanup")
          : pc.yellow("not yet");
      const refs =
        r.references === 0
          ? pc.dim("no code references")
          : `${r.references} file${r.references === 1 ? "" : "s"} reference it`;
      return `${pc.bold(r.flag.padEnd(28))} ${mark}  ${pc.dim("·")} ${refs}\n   ${pc.dim(r.reason)}`;
    })
    .join("\n");
}

export interface ProposeOptions {
  openPr: boolean;
  force: boolean;
  base: string;
}

export interface ProposeResult {
  status: CleanupStatus;
  removals: FlagRemoval[];
  prUrl?: string;
  message: string;
}

/**
 * Remove a fully rolled-out flag from the code. Without `openPr` this is a dry
 * run that only shows the diff. With it, the changes go to a new branch and a
 * pull request; nothing is ever pushed to the current branch.
 */
export async function proposeCleanup(
  ctx: Context,
  llm: LlmClient | null,
  flag: string,
  options: ProposeOptions,
  io: CleanupOutput,
): Promise<ProposeResult> {
  const status = await ctx.engine.cleanupStatus(flag);
  if (!status.eligible && !options.force) {
    return { status, removals: [], message: `Not ready for cleanup: ${status.reason}` };
  }

  const decision = decide(ctx.loaded.policy, "open_cleanup_pr");
  if (decision.kind === "deny") return { status, removals: [], message: decision.reason };

  const references = await findFlagReferences(flag, ctx.cwd);
  if (references.length === 0) {
    return {
      status,
      removals: [],
      message: `${flag} isn't referenced in this repository's code. Archive it with: flagguard cleanup archive ${flag}`,
    };
  }
  if (!llm) {
    return {
      status,
      removals: [],
      message: `Removing code needs an AI key (GROQ_API_KEYS / GEMINI_API_KEYS). References:\n${references.map((r) => `  ${r.path}:${r.lines.join(",")}`).join("\n")}`,
    };
  }

  io.out(pc.dim(`Removing ${flag} from ${references.length} file(s)…`));
  const removals: FlagRemoval[] = [];
  for (const ref of references) {
    const before = await readFile(path.join(ctx.cwd, ref.path), "utf8");
    const removal = await removeFlagFromFile(llm, flag, ref.path, before);
    removals.push(removal);
    io.out(
      removal.ok
        ? `${pc.green("✔")} ${ref.path} ${pc.dim(removal.summary ?? "")}${removal.repaired ? pc.dim(" (self-corrected)") : ""}`
        : `${pc.red("✖")} ${ref.path} ${pc.dim(removal.reason ?? "")}`,
    );
  }

  const good = removals.filter((r) => r.ok && r.after !== undefined);
  if (good.length !== removals.length) {
    // A partial removal would leave the flag half in place, so propose nothing.
    return {
      status,
      removals,
      message: "Some files could not be cleaned safely; no changes were made.",
    };
  }

  if (!options.openPr) {
    for (const r of good) io.out(await diff(r.path, r.before, r.after ?? ""));
    return {
      status,
      removals,
      message: "Dry run: re-run with --open-pr to open a pull request with these changes.",
    };
  }

  const prUrl = await openCleanupPr(ctx, flag, status, good, options.base);
  await ctx.engine.recordCleanup(flag, "applied", `Opened cleanup pull request ${prUrl}`, {
    url: prUrl,
    files: good.map((r) => r.path),
  });
  // Archiving removes a safety net, so the agent only asks (default policy: approval).
  await ctx.engine.archive(flag, "agent", `Archive ${flag} in Flagsmith once ${prUrl} is merged`);
  return { status, removals, prUrl, message: `Opened ${prUrl}` };
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, maxBuffer: 20 * 1024 * 1024 });
  return stdout.trim();
}

async function openCleanupPr(
  ctx: Context,
  flag: string,
  status: CleanupStatus,
  removals: FlagRemoval[],
  base: string,
): Promise<string> {
  const cwd = ctx.cwd;
  const files = removals.map((r) => r.path);
  const dirty = await git(cwd, ["status", "--porcelain", "--", ...files]);
  if (dirty)
    throw new Error(`These files have uncommitted changes; commit or stash them first:\n${dirty}`);

  const original = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = `flagguard/remove-${flag.replace(/_/g, "-")}`;
  const identity = (await git(cwd, ["config", "user.email"]).catch(() => ""))
    ? []
    : ["-c", "user.name=FlagGuard", "-c", "user.email=flagguard@users.noreply.github.com"];

  await git(cwd, ["checkout", "-b", branch]);
  try {
    for (const r of removals) await writeFile(path.join(cwd, r.path), r.after ?? r.before, "utf8");
    await git(cwd, ["add", "--", ...files]);
    await git(cwd, [
      ...identity,
      "commit",
      "-m",
      `chore: remove fully rolled-out flag ${flag}\n\n${status.reason}. Opened by FlagGuard.`,
    ]);
    await git(cwd, ["push", "-u", "origin", branch]);

    const body = [
      `## 🧹 Remove \`${flag}\`: it's fully rolled out`,
      "",
      `FlagGuard found that \`${flag}\` is on for **100% of users in every environment**. ${status.reason}.`,
      "The flag-off code path can no longer run, so this PR removes it and the flag check.",
      "",
      "| File | Change |",
      "| --- | --- |",
      ...removals.map(
        (r) =>
          `| \`${r.path}\` | ${(r.summary ?? "").replace(/\|/g, "\\|")}${r.repaired ? " _(self-corrected)_" : ""} |`,
      ),
      "",
      "### After merging",
      "",
      `Archive the flag in Flagsmith. Removing a flag removes a safety net, so a human approves it: comment \`/flagguard archive\`, click **Approve** in the dashboard, or run \`flagguard approve ${flag}\`.`,
      "",
      `<!-- flagguard:flag=${flag} -->`,
    ].join("\n");

    let stdout: string;
    try {
      ({ stdout } = await exec(
        "gh",
        [
          "pr",
          "create",
          "--base",
          base,
          "--head",
          branch,
          "--title",
          `Remove fully rolled-out flag ${flag}`,
          "--body",
          body,
        ],
        { cwd },
      ));
    } catch (error) {
      // Keep the message short: exec errors echo the whole command, including the PR body.
      const stderr = ((error as { stderr?: string }).stderr ?? (error as Error).message).trim();
      const lastLine = stderr.split("\n").at(-1) ?? stderr;
      throw new Error(`Pushed branch ${branch}, but could not open the pull request: ${lastLine}`, {
        cause: error,
      });
    }
    return stdout.trim().split("\n").at(-1) ?? "";
  } finally {
    await git(cwd, ["checkout", original]).catch(() => undefined);
  }
}

/** Unified diff of the proposed rewrite, via git's own differ. */
async function diff(file: string, before: string, after: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "flagguard-diff-"));
  try {
    await writeFile(path.join(dir, "a"), before);
    await writeFile(path.join(dir, "b"), after);
    const { stdout } = await exec("git", ["diff", "--no-index", "--no-color", "a", "b"], {
      cwd: dir,
    }).catch(
      (error: unknown) => ({ stdout: (error as { stdout?: string }).stdout ?? "" }), // exit 1 = differences found
    );
    return `\n${pc.bold(file)}\n${stdout
      .split("\n")
      .slice(4)
      .map((l) =>
        l.startsWith("+")
          ? pc.green(l)
          : l.startsWith("-")
            ? pc.red(l)
            : l.startsWith("@@")
              ? pc.cyan(l)
              : l,
      )
      .join("\n")}`;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
