#!/usr/bin/env bun
// Consecutive verify regression check: run `bun run verify` twice,
// sequentially, on the same untouched tree and exit 0 only when both
// runs pass. Opt-in only — wired as `bun run verify:twice`; `verify`
// itself and CI defaults are unchanged.
// Override the command with VERIFY_TWICE_CMD (simple whitespace argv
// split), e.g. VERIFY_TWICE_CMD=true for a plumbing smoke test. The
// default with the variable unset is exactly `bun run verify`.

import { execFileSync } from "node:child_process";
import { join } from "node:path";

export type VerifyTwiceResult = {
  codes: [
    number,
    number,
  ];
  ok: boolean;
};

export type VerifyTwiceHooks = {
  betweenRuns?: () => void | Promise<void>;
};

export type TreeSnapshot = {
  head: string;
  status: string;
};

export function parseVerifyCommand(raw: string | undefined): string[] {
  const parts = (raw ?? "").split(/\s+/).filter(Boolean);
  return parts.length > 0
    ? parts
    : [
        "bun",
        "run",
        "verify",
      ];
}

export async function runVerifyTwice(
  run: () => Promise<number>,
  hooks?: VerifyTwiceHooks,
): Promise<VerifyTwiceResult> {
  const first = await run();
  await hooks?.betweenRuns?.();
  const second = await run();
  const codes: [
    number,
    number,
  ] = [
    first,
    second,
  ];
  return {
    codes,
    ok: first === 0 && second === 0,
  };
}

export function snapshotTree(cwd: string): TreeSnapshot | null {
  try {
    const head = execFileSync(
      "git",
      [
        "rev-parse",
        "HEAD",
      ],
      {
        cwd,
        encoding: "utf8",
      },
    ).trim();
    const status = execFileSync(
      "git",
      [
        "status",
        "--porcelain",
        "--untracked-files=no",
      ],
      {
        cwd,
        encoding: "utf8",
      },
    );
    return {
      head,
      status,
    };
  } catch {
    return null;
  }
}

export function treeDrifted(before: TreeSnapshot | null, after: TreeSnapshot | null): boolean {
  if (before === null || after === null) {
    return false;
  }
  return before.head !== after.head || before.status !== after.status;
}

export function shortSha(head: string): string {
  return head.slice(0, 7);
}

function makeRunner(
  command: string[],
  repoRoot: string,
  headForLog: () => string,
): () => Promise<number> {
  let runIndex = 0;
  return async (): Promise<number> => {
    runIndex += 1;
    const started = new Date();
    const startedMs = Date.now();
    let code = 1;
    try {
      const proc = Bun.spawn(command, {
        cwd: repoRoot,
        stdout: "inherit",
        stderr: "inherit",
      });
      code = await proc.exited;
    } catch (error) {
      console.error(
        `verify:twice run ${runIndex}: spawn failed (${error instanceof Error ? error.message : String(error)})`,
      );
      code = 1;
    }
    const ended = new Date();
    const durationMs = Date.now() - startedMs;
    const sha = headForLog();
    console.log(
      `verify:twice run ${runIndex}: start=${started.toISOString()} end=${ended.toISOString()} duration=${durationMs}ms exit=${code} HEAD=${sha}`,
    );
    return code;
  };
}

async function main(): Promise<number> {
  const repoRoot = join(import.meta.dir, "..");
  const command = parseVerifyCommand(process.env.VERIFY_TWICE_CMD);
  const before = snapshotTree(repoRoot);
  let between: TreeSnapshot | null = null;
  const headForLog = (): string => {
    const snap = snapshotTree(repoRoot);
    return snap ? shortSha(snap.head) : before ? shortSha(before.head) : "unknown";
  };
  const result = await runVerifyTwice(makeRunner(command, repoRoot, headForLog), {
    betweenRuns: () => {
      between = snapshotTree(repoRoot);
    },
  });
  const after = snapshotTree(repoRoot);
  const drifted = treeDrifted(before, between) || treeDrifted(between, after);
  if (drifted) {
    console.error(
      "verify:twice: tree drifted between runs — the two passes no longer evidence the same tree",
    );
  }
  const passed = result.codes.filter((code) => code === 0).length;
  const shaLabel = before ? ` HEAD=${shortSha(before.head)}` : "";
  const detail = result.codes
    .map((code, index) => `run ${index + 1} ${code === 0 ? "passed" : `failed (exit ${code})`}`)
    .join(", ");
  console.log(
    `verify:twice: ${passed}/2 passed — ${detail}${shaLabel}${drifted ? " (tree drifted)" : ""}`,
  );
  return result.ok && !drifted ? 0 : 1;
}

if (import.meta.main) {
  process.exit(await main());
}
