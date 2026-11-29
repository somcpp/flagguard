import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  human,
  type LlmClient,
  type LlmRequest,
  type LlmResponse,
  MemoryAuditLog,
  MemoryFlagBackend,
  MemoryStateStore,
  parsePolicy,
  RolloutEngine,
  silentLogger,
} from "@flagguard/core";
import { beforeEach, describe, expect, it } from "vitest";
import { proposeCleanup, scanFlags } from "../src/cleanup-commands.js";
import type { Context } from "../src/context.js";

const FLAG = "fg_dark_mode";
const SOURCE = `export function theme(user: string) {\n  if (flags.isEnabled("${FLAG}", user)) return "dark";\n  return "light";\n}\n`;

class OneShotLlm implements LlmClient {
  readonly provider = "fake";
  readonly model = "fake";
  calls = 0;
  complete(_request: LlmRequest): Promise<LlmResponse> {
    this.calls++;
    const content = 'export function theme(user: string) {\n  return "dark";\n}\n';
    return Promise.resolve({
      text: JSON.stringify({ content, summary: "Always use the dark theme" }),
      model: this.model,
      usage: { inputTokens: 1, outputTokens: 1 },
    });
  }
}

describe("flagguard cleanup", () => {
  let dir: string;
  let ctx: Context;
  let backend: MemoryFlagBackend;
  const out: string[] = [];
  const io = { out: (s: string) => out.push(s) };

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "flagguard-cleanup-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    await mkdir(path.join(dir, "src"));
    await writeFile(path.join(dir, "src", "theme.ts"), SOURCE);
    execFileSync("git", ["add", "."], { cwd: dir });

    backend = new MemoryFlagBackend();
    const policy = parsePolicy({
      version: 1,
      rollout: { minStageMinutes: 0 },
      cleanup: { staleAfterDays: 0 },
    });
    const audit = new MemoryAuditLog();
    const engine = new RolloutEngine({ policy, backend, audit, state: new MemoryStateStore() });
    ctx = {
      cwd: dir,
      envFile: null,
      loaded: { policy, path: null },
      backend,
      engine,
      audit,
      metricsUrl: undefined,
      stateDir: ".flagguard",
      logger: silentLogger,
    };
    await engine.createFlag(FLAG, "Dark mode");
    out.length = 0;
  });

  it("refuses while the flag is still rolling out", async () => {
    await ctx.engine.advance(FLAG, "Production", human("alice"));
    const result = await proposeCleanup(
      ctx,
      new OneShotLlm(),
      FLAG,
      { openPr: false, force: false, base: "main" },
      io,
    );
    expect(result.message).toMatch(/Not ready for cleanup: Not fully rolled out yet/);
  });

  it("previews the removal as a diff without touching the working tree", async () => {
    for (let i = 0; i < 4; i++) await ctx.engine.advance(FLAG, "Production", human("alice"));
    const llm = new OneShotLlm();
    const result = await proposeCleanup(
      ctx,
      llm,
      FLAG,
      { openPr: false, force: false, base: "main" },
      io,
    );

    expect(result.message).toMatch(/Dry run/);
    expect(result.removals).toHaveLength(1);
    expect(result.removals[0]).toMatchObject({ path: "src/theme.ts", ok: true });
    expect(out.join("\n")).toContain(
      '-  if (flags.isEnabled("fg_dark_mode", user)) return "dark";',
    );
    expect(await readFile(path.join(dir, "src", "theme.ts"), "utf8")).toBe(SOURCE);
  });

  it("needs an AI key to rewrite code, and lists the references instead", async () => {
    for (let i = 0; i < 4; i++) await ctx.engine.advance(FLAG, "Production", human("alice"));
    const result = await proposeCleanup(
      ctx,
      null,
      FLAG,
      { openPr: false, force: false, base: "main" },
      io,
    );
    expect(result.message).toMatch(/needs an AI key/);
    expect(result.message).toContain("src/theme.ts:2");
  });

  it("reports readiness and code references in scan", async () => {
    for (let i = 0; i < 4; i++) await ctx.engine.advance(FLAG, "Production", human("alice"));
    const rows = await scanFlags(ctx, [FLAG, "fg_unused"]);
    expect(rows[0]).toMatchObject({ flag: FLAG, eligible: true, references: 1 });
    expect(rows[1]).toMatchObject({ flag: "fg_unused", eligible: false, references: 0 });
  });
});
