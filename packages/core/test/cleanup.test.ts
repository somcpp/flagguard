import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { human, MemoryAuditLog } from "../src/audit/audit-log.js";
import { findFlagReferences, removeFlagFromFile, validateRemoval } from "../src/cleanup/code.js";
import type { LlmClient, LlmRequest, LlmResponse } from "../src/llm/client.js";
import { parsePolicy } from "../src/policy/load.js";
import { MemoryFlagBackend } from "../src/rollout/backend.js";
import { RolloutEngine } from "../src/rollout/engine.js";
import { MemoryStateStore } from "../src/rollout/state.js";

const FLAG = "fg_dark_mode";

function setup() {
  let now = new Date("2026-11-20T10:00:00Z");
  const backend = new MemoryFlagBackend();
  const audit = new MemoryAuditLog();
  const engine = new RolloutEngine({
    policy: parsePolicy({
      version: 1,
      rollout: { minStageMinutes: 0 },
      cleanup: { staleAfterDays: 7 },
    }),
    backend,
    audit,
    state: new MemoryStateStore(),
    clock: () => now,
  });
  const days = (n: number) => {
    now = new Date(now.getTime() + n * 86_400_000);
  };
  const rollOutFully = async () => {
    await engine.createFlag(FLAG, "Dark mode");
    for (let i = 0; i < 4; i++) await engine.advance(FLAG, "Production", human("alice"));
  };
  return { engine, backend, audit, days, rollOutFully };
}

describe("cleanup readiness", () => {
  it("is not ready while any environment is below 100%", async () => {
    const { engine } = setup();
    await engine.createFlag(FLAG, "x");
    await engine.advance(FLAG, "Production", human("alice"));
    const status = await engine.cleanupStatus(FLAG);
    expect(status.eligible).toBe(false);
    expect(status.reason).toMatch(/Not fully rolled out yet \(Production 5%\)/);
  });

  it("waits for the policy's stale period, then becomes ready", async () => {
    const { engine, days, rollOutFully } = setup();
    await rollOutFully();

    expect((await engine.cleanupStatus(FLAG)).reason).toMatch(/cleanup after 7 days/);
    days(8);
    const ready = await engine.cleanupStatus(FLAG);
    expect(ready.eligible).toBe(true);
    expect(ready.reason).toMatch(/Fully on everywhere for 8\.0 days \(policy: 7 days\)/);
  });

  it("falls back to the flag system's last-modified date without local history", async () => {
    const { engine, backend, days } = setup();
    for (const env of ["Development", "Staging", "Production"])
      await backend.setPercentage(env, FLAG, 100);
    expect((await engine.cleanupStatus(FLAG)).reason).toMatch(/unknown since when/);

    backend.changedAt.set(FLAG, new Date("2026-11-01T00:00:00Z"));
    // fresh engine state has no stageStartedAt for drifted records, so Flagsmith's date is used
    days(0);
    expect((await engine.cleanupStatus(FLAG)).eligible).toBe(true);
  });
});

describe("archiving", () => {
  it("the agent only asks; a human approval archives the flag", async () => {
    const { engine, backend, rollOutFully } = setup();
    await rollOutFully();

    const asked = await engine.archive(FLAG, "agent");
    expect(asked.outcome).toBe("pending_approval");
    expect(backend.archived.has(FLAG)).toBe(false);

    const approved = await engine.approve(FLAG, "Production", human("alice"));
    expect(approved.outcome).toBe("applied");
    expect(backend.archived.has(FLAG)).toBe(true);
    expect(approved.record).toMatchObject({ status: "archived", percentage: 100 });

    expect((await engine.cleanupStatus(FLAG)).archived).toBe(true);
    expect((await engine.advance(FLAG, "Production", human("alice"))).outcome).toBe("noop");
    expect((await engine.archive(FLAG, human("alice"))).outcome).toBe("noop");
  });

  it("a human running archive is the approval", async () => {
    const { engine, backend, rollOutFully } = setup();
    await rollOutFully();
    expect((await engine.archive(FLAG, human("alice"))).outcome).toBe("applied");
    expect(backend.archived.has(FLAG)).toBe(true);
  });
});

describe("validateRemoval", () => {
  const before = `const x = 1;\n${"// keep this code\n".repeat(30)}if (flags.isEnabled("${FLAG}")) { a(); } else { b(); }\n`;
  it("accepts a focused removal", () => {
    expect(validateRemoval(FLAG, before, before.replace(/if \(.*\n/, "a();\n"))).toBeNull();
  });
  it.each([
    ["empty", "", /empty/],
    ["unchanged", before, /changed nothing/],
    ["flag still present", before.replace("a();", "c();"), /still appears/],
    ["gutted", "a();\n", /removed \d+% of the file/],
  ])("rejects a rewrite that is %s", (_name, after, message) => {
    expect(validateRemoval(FLAG, before, after)).toMatch(message);
  });
});

class ScriptedLlm implements LlmClient {
  readonly provider = "fake";
  readonly model = "fake";
  calls: LlmRequest[] = [];
  constructor(private readonly replies: string[]) {}
  complete(request: LlmRequest): Promise<LlmResponse> {
    this.calls.push(request);
    const text = this.replies[Math.min(this.calls.length - 1, this.replies.length - 1)] ?? "";
    return Promise.resolve({
      text,
      model: this.model,
      usage: { inputTokens: 10, outputTokens: 5 },
    });
  }
}

describe("removeFlagFromFile", () => {
  const before = `export function theme(user) {\n  if (flags.isEnabled("${FLAG}", user)) return "dark";\n  return "light";\n}\n`;
  const good = JSON.stringify({
    content: 'export function theme(user) {\n  return "dark";\n}',
    summary: "Always dark",
  });

  it("returns the validated rewrite, restoring the trailing newline", async () => {
    const result = await removeFlagFromFile(new ScriptedLlm([good]), FLAG, "theme.ts", before);
    expect(result).toMatchObject({ ok: true, repaired: false, summary: "Always dark" });
    expect(result.after).toBe('export function theme(user) {\n  return "dark";\n}\n');
  });

  it("self-corrects once when the first rewrite still mentions the flag", async () => {
    const llm = new ScriptedLlm([
      JSON.stringify({ content: before.replace('"dark"', '"night"'), summary: "" }),
      good,
    ]);
    const result = await removeFlagFromFile(llm, FLAG, "theme.ts", before);
    expect(result).toMatchObject({ ok: true, repaired: true });
    expect(llm.calls[1]?.prompt).toMatch(/rejected: the flag name "fg_dark_mode" still appears/);
  });

  it("gives up safely after two bad rewrites or garbage", async () => {
    expect(
      (
        await removeFlagFromFile(
          new ScriptedLlm([JSON.stringify({ content: before })]),
          FLAG,
          "t.ts",
          before,
        )
      ).ok,
    ).toBe(false);
    const garbage = await removeFlagFromFile(new ScriptedLlm(["not json"]), FLAG, "t.ts", before);
    expect(garbage).toMatchObject({ ok: false });
    expect(garbage.reason).toMatch(/AI rewrite failed/);
  });
});

describe("findFlagReferences", () => {
  it("finds tracked code that mentions the flag, skipping docs and config", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "flagguard-refs-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
    git("init", "-q");
    await mkdir(path.join(dir, "src"));
    await writeFile(
      path.join(dir, "src", "theme.ts"),
      `// header\nif (on("${FLAG}")) x();\nconst y = "${FLAG}";\n`,
    );
    await writeFile(path.join(dir, "src", "other.ts"), "export const z = 1;\n");
    await writeFile(path.join(dir, "README.md"), `We use ${FLAG}.\n`);
    await writeFile(path.join(dir, "flagguard.yml"), `# ${FLAG}\nversion: 1\n`);
    git("add", ".");

    expect(await findFlagReferences(FLAG, dir)).toEqual([{ path: "src/theme.ts", lines: [2, 3] }]);
    expect(await findFlagReferences("fg_nowhere", dir)).toEqual([]);
  });
});
