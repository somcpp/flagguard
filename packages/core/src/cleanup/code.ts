import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { LlmClient, LlmUsage } from "../llm/client.js";

const exec = promisify(execFile);

export interface FlagReference {
  path: string;
  /** 1-based line numbers that mention the flag. */
  lines: number[];
}

/** Files that mention a flag but are not code to rewrite. */
const SKIP = [
  /\.md$/i,
  /(^|\/)flagguard\.ya?ml$/i,
  /(^|\/)\.flagguard\//,
  /package-lock\.json$/,
  /\.lock$/,
];

/**
 * Every tracked file that mentions the flag, via `git grep` (fast, respects
 * .gitignore). Docs, lockfiles and FlagGuard's own config are skipped.
 */
export async function findFlagReferences(flag: string, cwd: string): Promise<FlagReference[]> {
  let stdout: string;
  try {
    ({ stdout } = await exec("git", ["grep", "-n", "-F", "--", flag], {
      cwd,
      maxBuffer: 20 * 1024 * 1024,
    }));
  } catch (error) {
    // git grep exits 1 when nothing matches
    if ((error as { code?: number }).code === 1) return [];
    throw error;
  }
  const byFile = new Map<string, number[]>();
  for (const line of stdout.split("\n")) {
    const match = /^(.+?):(\d+):/.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const path = match[1];
    if (SKIP.some((re) => re.test(path))) continue;
    byFile.set(path, [...(byFile.get(path) ?? []), Number(match[2])]);
  }
  return [...byFile].map(([path, lines]) => ({ path, lines }));
}

const SYSTEM = `You are FlagGuard's cleanup agent. A feature flag has been fully rolled out (on for 100% of
users everywhere) and is being removed. Rewrite the file so it behaves EXACTLY as it does today with the
flag ON, without the flag:

- Keep the code path that runs when the flag is on. Delete the path that runs when it is off.
- Remove the flag check itself, and any variable, constant, import or helper that only existed for it.
- In tests, delete cases that only exercise the flag-off path, and keep the rest passing.
- Change nothing unrelated: same formatting, indentation, comments and behaviour.
- The flag name must not appear anywhere in the result.

Respond with JSON only: {"content": "<the complete new file>", "summary": "<one sentence>"}`;

const RewriteSchema = z.object({ content: z.string(), summary: z.string().max(400).default("") });

export interface FlagRemoval {
  path: string;
  ok: boolean;
  before: string;
  after?: string;
  summary?: string;
  /** Why the rewrite was rejected, when ok is false. */
  reason?: string;
  /** True when the first attempt failed validation and the model fixed it. */
  repaired: boolean;
  usage: LlmUsage;
}

/** Reasons a rewrite is unsafe to propose, or null when it passes. */
export function validateRemoval(flag: string, before: string, after: string): string | null {
  if (after.trim() === "") return "the rewrite is empty";
  if (after === before) return "the rewrite changed nothing";
  if (after.includes(flag)) return `the flag name "${flag}" still appears in the file`;
  // Removing a branch shrinks a file; losing most of it means the model dropped real code.
  if (before.length > 400 && after.length < before.length * 0.4) {
    return `the rewrite removed ${Math.round((1 - after.length / before.length) * 100)}% of the file, which is more than a flag removal should`;
  }
  return null;
}

function parse(text: string): z.infer<typeof RewriteSchema> {
  const trimmed = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  return RewriteSchema.parse(JSON.parse(trimmed));
}

/**
 * Ask the model to remove the flag from one file, validate the result, and give
 * it one chance to fix a rejected rewrite. Never throws for model problems;
 * failures come back as `ok: false` with a reason.
 */
export async function removeFlagFromFile(
  llm: LlmClient,
  flag: string,
  path: string,
  before: string,
): Promise<FlagRemoval> {
  const usage: LlmUsage = { inputTokens: 0, outputTokens: 0 };
  const prompt = `Flag to remove: "${flag}" (it is ON for everyone)\nFile: ${path}\n\n${before}`;
  let feedback = "";

  for (let attempt = 0; attempt < 2; attempt++) {
    let candidate: z.infer<typeof RewriteSchema>;
    try {
      const response = await llm.complete({
        system: SYSTEM,
        prompt: feedback
          ? `${prompt}\n\nYour previous rewrite was rejected: ${feedback}. Fix it.`
          : prompt,
        json: true,
        temperature: 0,
      });
      usage.inputTokens += response.usage.inputTokens;
      usage.outputTokens += response.usage.outputTokens;
      candidate = parse(response.text);
    } catch (error) {
      return {
        path,
        ok: false,
        before,
        reason: `AI rewrite failed: ${(error as Error).message}`,
        repaired: false,
        usage,
      };
    }
    // Models often drop or add a trailing newline; match the original.
    const after =
      before.endsWith("\n") && !candidate.content.endsWith("\n")
        ? `${candidate.content}\n`
        : candidate.content;
    const problem = validateRemoval(flag, before, after);
    if (!problem) {
      return {
        path,
        ok: true,
        before,
        after,
        summary: candidate.summary,
        repaired: attempt > 0,
        usage,
      };
    }
    feedback = problem;
  }
  return { path, ok: false, before, reason: `rejected twice: ${feedback}`, repaired: false, usage };
}
