import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseVerifyCommand, runVerifyTwice, snapshotTree, treeDrifted } from "./verify-twice";

function scriptPath(): string {
  return join(import.meta.dir, "verify-twice.ts");
}

async function runScript(cmd: string): Promise<{
  stdout: string;
  stderr: string;
  code: number;
}> {
  const proc = Bun.spawn(
    [
      "bun",
      scriptPath(),
    ],
    {
      env: {
        ...process.env,
        VERIFY_TWICE_CMD: cmd,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return {
    stdout,
    stderr,
    code,
  };
}

describe("runVerifyTwice", () => {
  test("pass/pass is ok with codes [0, 0]", async () => {
    const result = await runVerifyTwice(async () => 0);
    expect(result.ok).toBe(true);
    expect(result.codes).toEqual([
      0,
      0,
    ]);
  });

  test("pass/fail is not ok", async () => {
    const sequence = [
      0,
      3,
    ];
    const result = await runVerifyTwice(async () => sequence.shift() ?? 0);
    expect(result.ok).toBe(false);
    expect(result.codes).toEqual([
      0,
      3,
    ]);
  });

  test("fail/pass is not ok", async () => {
    const sequence = [
      2,
      0,
    ];
    const result = await runVerifyTwice(async () => sequence.shift() ?? 0);
    expect(result.ok).toBe(false);
    expect(result.codes).toEqual([
      2,
      0,
    ]);
  });

  test("fail/fail is not ok", async () => {
    const result = await runVerifyTwice(async () => 1);
    expect(result.ok).toBe(false);
    expect(result.codes).toEqual([
      1,
      1,
    ]);
  });

  test("always runs the second pass even when the first fails", async () => {
    let calls = 0;
    const result = await runVerifyTwice(async () => {
      calls += 1;
      return calls === 1 ? 1 : 0;
    });
    expect(calls).toBe(2);
    expect(result.codes).toEqual([
      1,
      0,
    ]);
  });

  test("runs sequentially, never in parallel", async () => {
    const events: string[] = [];
    let active = 0;
    let maxActive = 0;
    const result = await runVerifyTwice(async () => {
      const id = events.length;
      active += 1;
      maxActive = Math.max(maxActive, active);
      events.push(`start${id}`);
      await Bun.sleep(10);
      events.push(`end${id}`);
      active -= 1;
      return 0;
    });
    expect(result.ok).toBe(true);
    expect(maxActive).toBe(1);
    expect(events).toEqual([
      "start0",
      "end0",
      "start2",
      "end2",
    ]);
  });

  test("invokes betweenRuns hook exactly once between the passes", async () => {
    const order: string[] = [];
    await runVerifyTwice(
      async () => {
        order.push("run");
        return 0;
      },
      {
        betweenRuns: () => {
          order.push("between");
        },
      },
    );
    expect(order).toEqual([
      "run",
      "between",
      "run",
    ]);
  });
});

describe("parseVerifyCommand", () => {
  test("defaults to bun run verify when unset or blank", () => {
    expect(parseVerifyCommand(undefined)).toEqual([
      "bun",
      "run",
      "verify",
    ]);
    expect(parseVerifyCommand("")).toEqual([
      "bun",
      "run",
      "verify",
    ]);
    expect(parseVerifyCommand("   ")).toEqual([
      "bun",
      "run",
      "verify",
    ]);
  });

  test("splits an override on whitespace", () => {
    expect(parseVerifyCommand("bun  scripts/stub.ts")).toEqual([
      "bun",
      "scripts/stub.ts",
    ]);
    expect(parseVerifyCommand("true")).toEqual([
      "true",
    ]);
  });
});

describe("treeDrifted", () => {
  test("identical snapshots do not drift, changed head or status do", () => {
    const base = {
      head: "abc1234deadbeef",
      status: "",
    };
    expect(
      treeDrifted(base, {
        ...base,
      }),
    ).toBe(false);
    expect(
      treeDrifted(base, {
        head: "def5678deadbeef",
        status: "",
      }),
    ).toBe(true);
    expect(
      treeDrifted(base, {
        head: base.head,
        status: " M package.json\n",
      }),
    ).toBe(true);
  });

  test("a missing snapshot never counts as drift", () => {
    const snap = {
      head: "abc1234",
      status: "",
    };
    expect(treeDrifted(null, snap)).toBe(false);
    expect(treeDrifted(snap, null)).toBe(false);
  });

  test("snapshotTree returns HEAD and tracked status for this repo", () => {
    const snap = snapshotTree(join(import.meta.dir, ".."));
    expect(snap).not.toBeNull();
    expect(snap?.head.length).toBeGreaterThanOrEqual(7);
    expect(typeof snap?.status).toBe("string");
  });
});

describe("verify-twice script (stub commands)", () => {
  test("exits 0 and reports 2/2 when both stub runs pass", async () => {
    const result = await runScript("true");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("verify:twice run 1:");
    expect(result.stdout).toContain("verify:twice run 2:");
    expect(result.stdout).toContain("2/2 passed");
    expect(result.stdout).toContain("HEAD=");
  }, 30_000);

  test("exits 1 and reports 0/2 when both stub runs fail, running both", async () => {
    const result = await runScript("false");
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("verify:twice run 1:");
    expect(result.stdout).toContain("verify:twice run 2:");
    expect(result.stdout).toContain("0/2 passed");
  }, 30_000);

  test("counts a spawn failure as a failed run and still runs both passes", async () => {
    const result = await runScript("definitely-not-a-real-command-verify-twice");
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("0/2 passed");
    expect(result.stderr).toContain("spawn failed");
  }, 30_000);

  test("reports 1/2 with which run failed for a pass-then-fail sequence", async () => {
    const base = mkdtempSync(join(tmpdir(), "verify-twice-test-"));
    const counter = join(base, "counter.txt");
    const stub = join(base, "stub.ts");
    writeFileSync(
      stub,
      [
        'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
        `const counter = ${JSON.stringify(counter)};`,
        "const n = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;",
        "writeFileSync(counter, String(n + 1));",
        "process.exit(n === 0 ? 0 : 5);",
        "",
      ].join("\n"),
    );
    expect(existsSync(stub)).toBe(true);
    const result = await runScript(`bun ${stub}`);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("1/2 passed");
    expect(result.stdout).toContain("run 1 passed");
    expect(result.stdout).toContain("run 2 failed (exit 5)");
    expect(readFileSync(counter, "utf8")).toBe("2");
  }, 30_000);
});
