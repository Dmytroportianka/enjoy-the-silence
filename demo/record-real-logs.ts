#!/usr/bin/env bun
// Real-log feature recording: revisits a run that actually happened in
// factory-data (task task-1793630975677, "Add rollback button to done
// task/feature") and replays its recorded stations against the real
// dashboard. Every agent call is mocked — no model, no tokens — but the
// plan, verdicts, review arguments, diff and retro are the run's own words,
// captured in demo/fixtures/real-run-rollback.json with host paths
// sanitised.
//
// The point is an honest short clip: the owner states one line in the UI,
// then the room fills with the real triage, dual red-team, build, review,
// land and retro records from that run.
//
//   bun demo/record-real-logs.ts                record demo/recordings/create-feature-real-logs.webm
//   bun demo/record-real-logs.ts --no-video     same replay without a browser (CI-safe)
//   bun demo/record-real-logs.ts --keep         keep the temp run dir
//   bun demo/record-real-logs.ts --out x.webm   record to a chosen path
import { execSync, spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chromium } from "playwright";
import { FactoryStore } from "../src/crew/store";
import type { Task } from "../src/crew/task";

const args = process.argv.slice(2);
const noVideo = args.includes("--no-video");
const keep = args.includes("--keep");
const outIndex = args.indexOf("--out");
const out = outIndex >= 0 ? (args[outIndex + 1] ?? "") : "";
const factoryRoot = join(import.meta.dir, "..");
const fixturePath = join(import.meta.dir, "fixtures", "real-run-rollback.json");
const port = 4322;
const baseUrl = `http://127.0.0.1:${port}`;

interface FixtureStation {
  id: string;
  role: "builder" | "qc" | "redteam" | "fixer" | "planner" | "sme" | "coder" | "outsider";
  summary: string;
  detail: string;
}

interface Fixture {
  sourceTaskId: string;
  sourceTitle: string;
  sourceCommit: string;
  project: string;
  prompt: string;
  triage: string;
  plan: string;
  stations: FixtureStation[];
  history: {
    kind: string;
    text: string;
  }[];
  diff: string;
  retro: string;
  verifyCommand: string;
}

const fixture = (await Bun.file(fixturePath).json()) as Fixture;

function ensureUiBuilt(): void {
  const dist = join(factoryRoot, "dashboard", "dist", "index.html");
  const srcDir = join(factoryRoot, "dashboard", "src");
  const newerThan = (dir: string, stamp: number): boolean =>
    readdirSync(dir, {
      withFileTypes: true,
    }).some((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return newerThan(path, stamp);
      return statSync(path).mtimeMs > stamp;
    });
  if (!existsSync(dist) || newerThan(srcDir, statSync(dist).mtimeMs)) {
    console.log("dashboard UI: rebuilding (source newer than dist)…");
    execSync("bun run build:ui", {
      cwd: factoryRoot,
      stdio: "inherit",
    });
  }
}

async function waitForDashboard(): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const res = await fetch(`${baseUrl}/`);
      if (res.ok) return;
    } catch {
      // server not up yet
    }
    if (Date.now() > deadline) throw new Error("dashboard server did not come up in 15s");
    await Bun.sleep(250);
  }
}

/** A temp project the control room can show: a real git repo with a verify gate. */
async function prepareProjectStore(root: string): Promise<{
  repo: string;
  store: FactoryStore;
}> {
  const repo = join(root, "app");
  mkdirSync(repo, {
    recursive: true,
  });
  const git = (cmd: string) =>
    execSync(`git ${cmd}`, {
      cwd: repo,
      encoding: "utf8",
    });
  git("init -q -b main");
  git("config user.name factory");
  git("config user.email factory@local");
  writeFileSync(
    join(repo, "package.json"),
    `${JSON.stringify(
      {
        name: "demo-app",
        private: true,
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(repo, "README.md"), "# demo app\n\nA small app the factory works on.\n");
  git("add -A");
  git("commit -qm seed");
  const store = new FactoryStore(join(root, "store"));
  await store.registerProject(fixture.project, repo, {
    name: "demo app",
  });
  return {
    repo,
    store,
  };
}

/** A real worktree so the room's "edited files" panel shows the recorded file names. */
function prepareWorktreeRepo(root: string, diff: string): string {
  const wt = join(root, "worktrees", "slot-1");
  mkdirSync(wt, {
    recursive: true,
  });
  const git = (cmd: string) =>
    execSync(`git ${cmd}`, {
      cwd: wt,
      encoding: "utf8",
    });
  git("init -q -b main");
  git("config user.name factory");
  git("config user.email factory@local");
  writeFileSync(join(wt, "package.json"), '{"name":"factory-worktree","private":true}\n');
  writeFileSync(join(wt, "README.md"), "# worktree\n");
  git("add -A");
  git("commit -qm seed");
  const files = [
    ...new Set(
      [
        ...diff.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm),
      ].map((m) => m[2] ?? ""),
    ),
  ]
    .filter((f) => f && !f.includes("node_modules"))
    .slice(0, 10);
  for (const file of files) {
    const path = join(wt, file);
    mkdirSync(dirname(path), {
      recursive: true,
    });
    const body = file.endsWith(".md")
      ? `# ${file}\n`
      : file.endsWith(".json")
        ? "{}\n"
        : `// ${file}\n`;
    writeFileSync(path, body);
  }
  return wt;
}

const stageTips: Record<
  string,
  [
    string,
    string,
  ]
> = {
  triage: [
    "Triage",
    "First the factory sizes the work and chooses a lane. This one asks for two independent red-team reviewers.",
  ],
  planner: [
    "Planning",
    "A planner drafts intent, approach, success criteria and prerequisites — before any code is written.",
  ],
  "redteam-sme": [
    "Red-team — subject matter",
    "An independent agent attacks the plan: scope, reversal semantics, history. Its argument is recorded.",
  ],
  "redteam-outsider": [
    "Red-team — outsider",
    "A second agent, different context, checks the same plan from the outside. Both must pass.",
  ],
  "plan-reviser": [
    "Plan revised",
    "The planner answers every red-team point. The settled plan is what the builder receives.",
  ],
  builder: [
    "Building",
    "The builder works in its own worktree. The review below is a separate session — the builder never grades itself.",
  ],
  sme: [
    "Review — subject matter",
    "The first reviewer checks the diff against the plan and the project's recorded decisions.",
  ],
  coder: [
    "Review — code",
    "The second reviewer checks patterns, tests and craft. A REJECT would bounce the work back.",
  ],
  tradeoff: [
    "Tradeoffs recorded",
    "The chosen approach and the alternatives it beat are written down, so the next session inherits the reasoning.",
  ],
  landed: [
    "Landed",
    "The branch merged to main. The task stays reviewable; a rollback is one revert commit away.",
  ],
  retro: [
    "Retrospective",
    "A fresh agent reviews the whole run — what worked, what to try next — and files findings as candidate work.",
  ],
};

function excerpt(text: string, max: number): string {
  const clean = text.replace(/\n{3,}/g, "\n\n").trim();
  return clean.length > max ? `${clean.slice(0, max).trimEnd()}…` : clean;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: recording script wires several staged UI states on purpose
// biome-ignore lint/complexity/noExcessiveLinesPerFunction: recording script runs one linear scene
async function main(): Promise<void> {
  ensureUiBuilt();
  const root = keep
    ? join(tmpdir(), "real-run-recording")
    : mkdtempSync(join(tmpdir(), "real-run-"));
  if (keep && existsSync(root))
    rmSync(root, {
      recursive: true,
      force: true,
    });
  const { store } = await prepareProjectStore(root);
  const server = spawn(
    "bun",
    [
      "dashboard/server.ts",
    ],
    {
      cwd: factoryRoot,
      env: {
        ...process.env,
        FACTORY_DATA: join(root, "store"),
        DASHBOARD_PORT: String(port),
        DASHBOARD_HOST: "127.0.0.1",
        // A pure viewer: no dispatch, no real agent command in this replay.
        DASHBOARD_DISPATCH: "off",
        DASHBOARD_RAM_FLOOR_MB: "0",
        DASHBOARD_AGENT_COMMAND: "bun -e process.exit(0)",
      },
      stdio: [
        "ignore",
        "ignore",
        "pipe",
      ],
    },
  );
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  try {
    await waitForDashboard();
    if (noVideo) {
      // Headless proof the replay data shape works without a browser.
      const taskId = await replayWithoutBrowser(store, root);
      console.log(
        `replay: task ${taskId} reached done with ${(await store.listCards(taskId)).length} stations`,
      );
      return;
    }
    browser = await chromium.launch();
    const context = await browser.newContext({
      viewport: {
        width: 1440,
        height: 900,
      },
      deviceScaleFactor: 1,
      recordVideo: {
        dir: join(root, "video"),
        size: {
          width: 1440,
          height: 900,
        },
      },
    });
    const page = await context.newPage();
    const stills = join(factoryRoot, "demo", "recordings", "stills");
    mkdirSync(stills, {
      recursive: true,
    });
    const shot = async (name: string) =>
      page.screenshot({
        path: join(stills, name),
      });

    await page.goto(baseUrl);
    await page.waitForTimeout(1_500);
    await page.evaluate(() =>
      (window as any).showTip(
        "#tour-main",
        "Inbox",
        "The factory only interrupts you for things it cannot decide alone. Right now: nothing needs you.",
      ),
    );
    await page.waitForTimeout(3_000);
    await shot("01-inbox-empty.png");
    await page.evaluate(() => (window as any).clearTip());
    await page.waitForTimeout(600);

    // The floor: every feature and where it is.
    await page.click("#tour-nav-features");
    await page.waitForTimeout(1_500);
    await page.evaluate(() =>
      (window as any).showTip(
        "#tour-main",
        "Features board",
        "Every feature, grouped by where it is in the factory: created, planning, implementation, review, retro, closed.",
      ),
    );
    await page.waitForTimeout(2_500);
    await shot("02-floor.png");
    await page.evaluate(() => (window as any).clearTip());
    await page.waitForTimeout(600);

    // State the work the way the owner did in the real run.
    await page.click("#tour-nav-state");
    await page.waitForSelector('[data-testid="nt-prompt"]');
    await page.fill('[data-testid="nt-prompt"]', fixture.prompt);
    await page.waitForTimeout(1_500);
    await page.evaluate(() =>
      (window as any).showTip(
        "#tour-main",
        "One sentence",
        "The owner states the deliverable, not the steps. Triage and planning start without another click.",
      ),
    );
    await page.waitForTimeout(2_500);
    await shot("03-state-task.png");
    await page.evaluate(() => (window as any).clearTip());
    await page.waitForTimeout(600);
    await page.click('[data-testid="state-task-submit"]');
    await page.waitForURL(/\/tasks\/task-\d+/, {
      timeout: 30_000,
    });
    const taskId = page.url().split("/tasks/")[1] ?? "";
    if (!taskId) throw new Error("task id missing from the URL after submit");
    const fresh = await store.readTask(taskId);
    if (!fresh) throw new Error("created task not found in the store");
    // The real run's project and verify command come from the capture.
    await store.writeTask({
      ...fresh,
      title: fixture.sourceTitle,
      triage: fixture.triage,
      verifyCommand: fixture.verifyCommand,
    });
    await page.waitForTimeout(4_000);
    await page.evaluate(() => (window as any).clearTip());

    const now = () => new Date().toISOString();
    const append = async (kind: "system" | "agent", text: string) =>
      store.appendPrompt(taskId, {
        at: now(),
        kind,
        text,
      });
    // The real delivery detail already opens with its verdict line; using it
    // alone keeps the feed free of the summary repeated twice.
    const feed = async (label: string, s: FixtureStation, max = 800) =>
      append("agent", `${label}: ${excerpt(s.detail || s.summary, max)}`);
    const patch = async (fields: Partial<Task>) => {
      const current = await store.readTask(taskId);
      if (!current) return;
      await store.writeTask({
        ...current,
        ...fields,
        updatedAt: now(),
      });
    };
    const station = async (
      s: FixtureStation,
      extra: {
        state?: "running" | "in-review";
      } = {},
    ) => {
      await store.writeCard({
        id: s.id,
        jobId: taskId,
        role: s.role,
        task: `${s.id}: ${excerpt(s.summary, 240)}`,
        worktree: join(root, "worktrees", "slot-1"),
        constraints: [],
        gates: [],
      });
      await store.saveDelivery(taskId, {
        stationId: s.id,
        status: "done",
        summary: s.summary,
        detail: s.detail,
        sessionId: null,
        artifacts: [],
        provider: "muse",
        model: "muse-wonder-1.0",
      });
      const [title, desc] = stageTips[s.id] ?? [
        s.id,
        excerpt(s.summary, 160),
      ];
      await page.evaluate(({ title, desc }) => (window as any).showTip("#tour-main", title, desc), {
        title,
        desc,
      });
      if (extra.state)
        await patch({
          state: extra.state,
        });
      // The room polls every 5s; hold each stage long enough for at least
      // one refresh so the recording shows what the tip is describing.
      await page.waitForTimeout(5_200);
    };
    const scrollHistory = () =>
      page.evaluate(() => {
        const el = document.getElementById("task-history");
        if (el) el.scrollTop = el.scrollHeight;
      });

    // triage
    await append("system", `triage: standard lane (size S) — ${fixture.triage}`);
    await station(requireStation("triage"));
    await scrollHistory();

    // plan
    await append("system", "planning: planner started (extracting context, drafting)");
    await feed("planner", requireStation("planner"));
    await patch({
      plan: fixture.plan,
      planState: "approved",
      planRequested: false,
      planBaseCommit: (await store.readTask(taskId))?.planBaseCommit || fixture.sourceCommit,
    });
    await station(requireStation("planner"));
    await scrollHistory();

    // dual red-team
    await feed("redteam-sme", requireStation("redteam-sme"));
    await station(requireStation("redteam-sme"));
    await scrollHistory();
    await feed("redteam-outsider", requireStation("redteam-outsider"));
    await station(requireStation("redteam-outsider"));
    await scrollHistory();

    // plan revised, build
    await feed("plan-reviser", requireStation("plan-reviser"));
    await station(requireStation("plan-reviser"));
    await append("system", "plan auto-approved — implementation starts automatically");
    await feed("builder (attempt 1)", requireStation("builder"));
    const worktree = prepareWorktreeRepo(root, fixture.diff);
    mkdirSync(join(root, "worktrees", "diffs"), {
      recursive: true,
    });
    writeFileSync(join(root, "worktrees", "diffs", `${taskId}.diff`), fixture.diff);
    await patch({
      state: "running",
      worktree,
      attempts: 1,
      baseCommit: (await store.readTask(taskId))?.baseCommit || fixture.sourceCommit,
    });
    await station(requireStation("builder"), {
      state: "in-review",
    });
    await scrollHistory();
    await shot("04-task-running.png");

    // dual review + tradeoffs
    await feed("sme", requireStation("sme"));
    await station(requireStation("sme"));
    await scrollHistory();
    await feed("coder", requireStation("coder"));
    await station(requireStation("coder"));
    await scrollHistory();
    await feed("tradeoff", requireStation("tradeoff"), 600);
    await station(requireStation("tradeoff"));
    await scrollHistory();

    // verify + land
    await append(
      "system",
      `final verify passed (${fixture.verifyCommand}) on the final worktree state.`,
    );
    await append(
      "system",
      `auto-commit: pushed branch task/${taskId} — merged into main (${fixture.sourceCommit}) and pushed — undo with: git revert -m 1 ${fixture.sourceCommit}`,
    );
    await patch({
      state: "done",
    });
    await page.evaluate(({ title, desc }) => (window as any).showTip("#tour-main", title, desc), {
      title: stageTips.landed?.[0] ?? "Landed",
      desc: stageTips.landed?.[1] ?? "Merged to main.",
    });
    await page.waitForTimeout(4_000);
    await scrollHistory();

    // retro
    await store.writeRetro(taskId, {
      text: fixture.retro,
      findings: [],
      at: now(),
    });
    await append("agent", `retro: ${excerpt(fixture.retro, 900)}`);
    await station(requireStation("retro"));
    await patch({
      retroReviewedAt: now(),
    });
    await scrollHistory();
    await page.waitForTimeout(3_000);
    await shot("05-task-done.png");

    await page.evaluate(() =>
      (window as any).showTip(
        "#tour-main",
        "Closed",
        "The run is done and reviewable: plan, every station's argument, the diff, the verification, and the retro all live in the task record.",
      ),
    );
    await page.waitForTimeout(4_000);
    await page.evaluate(() => (window as any).clearTip());
    await page.waitForTimeout(600);

    // Close on the floor, with the feature sitting in its final column.
    await page.click("#tour-nav-features");
    await page.waitForTimeout(2_000);
    await page.evaluate(() =>
      (window as any).showTip(
        "#tour-main",
        "Landed and closed",
        "The feature sits in the board at its real stage, still open for the record. Nothing needs you.",
      ),
    );
    await page.waitForTimeout(3_000);
    await shot("06-floor-populated.png");
    await page.waitForTimeout(2_000);
    await page.evaluate(() => (window as any).clearTip());
    await page.waitForTimeout(800);
    await context.close();

    const recordings = readdirSync(join(root, "video")).filter((f) => f.endsWith(".webm"));
    if (recordings.length !== 1)
      throw new Error(`expected one recording, found ${recordings.length}`);
    const target = out || join(import.meta.dir, "recordings", "create-feature-real-logs.webm");
    mkdirSync(dirname(target), {
      recursive: true,
    });
    copyFileSync(join(root, "video", recordings[0] ?? ""), target);
    console.log(`video: ${target}`);
    console.log(`stills: ${stills}`);
    console.log(`replayed from ${fixture.sourceTaskId} (${fixture.sourceTitle})`);
    if (keep) console.log(`run dir kept: ${root}`);
  } finally {
    await browser?.close().catch(() => {});
    server.kill();
    if (!keep) {
      rmSync(root, {
        recursive: true,
        force: true,
      });
    }
  }
}

function requireStation(id: string): FixtureStation {
  const s = fixture.stations.find((x) => x.id === id);
  if (!s) throw new Error(`fixture is missing station ${id}`);
  return s;
}

/** No-browser twin: proves the fixture can seed a complete task record. */
async function replayWithoutBrowser(store: FactoryStore, root: string): Promise<string> {
  const now = new Date().toISOString();
  const created = await fetch(`${baseUrl}/api/tasks`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify({
      projectId: fixture.project,
      prompt: fixture.prompt,
    }),
  });
  const payload = (await created.json()) as {
    task?: {
      id?: string;
    };
  };
  const id = payload.task?.id;
  if (!id) throw new Error("no-video replay: task creation returned no id");
  const t = await store.readTask(id);
  if (!t) throw new Error("task not created in the no-video replay");
  await store.writeTask({
    ...t,
    title: fixture.sourceTitle,
    prompt: fixture.prompt,
    triage: fixture.triage,
    plan: fixture.plan,
    planState: "approved",
    planRequested: false,
    state: "done",
    worktree: join(root, "worktrees", "slot-1"),
    retroReviewedAt: now,
    updatedAt: now,
  });
  for (const s of fixture.stations) {
    await store.writeCard({
      id: s.id,
      jobId: id,
      role: s.role,
      task: `${s.id}: ${excerpt(s.summary, 240)}`,
      worktree: join(root, "worktrees", "slot-1"),
      constraints: [],
      gates: [],
    });
    await store.saveDelivery(id, {
      stationId: s.id,
      status: "done",
      summary: s.summary,
      detail: s.detail,
      sessionId: null,
      artifacts: [],
    });
  }
  await store.writeRetro(id, {
    text: fixture.retro,
    findings: [],
    at: now,
  });
  return id;
}

await main().catch((error) => {
  console.error(`record-real-logs: ${(error as Error).message}`);
  process.exit(1);
});
