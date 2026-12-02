import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  answerIntake,
  checkIntake,
  confirmIntake,
  createProject,
  listTemplates,
  readIntake,
  type SenseRunner,
} from "./create";
import { FactoryStore } from "./store";

const mockRunner: SenseRunner = async (task, cwd, fileName) => {
  if (fileName === "SENSE.json") {
    if (task.includes("a todo list with React")) {
      await Bun.write(
        join(cwd, fileName),
        JSON.stringify({
          verdict: "ask",
          questions: [
            {
              area: "differentiation",
              question:
                "Todo apps are saturated — is this to learn, a portfolio piece, or a product?",
              pros: [
                "component ecosystem",
              ],
              cons: [
                "bundle overhead for a one-view list",
              ],
            },
            {
              area: "stack",
              question: "Why React for this app?",
              pros: [
                "component ecosystem",
              ],
              cons: [
                "build tooling overhead",
              ],
            },
          ],
          brief: {
            idea: "a todo list with React",
            purpose: "",
            scopeIn: "",
            scopeOut: "",
            sheet: {
              goals: [],
              targetUsers: "",
              domain: "",
              limitations: [],
            },
          },
        }),
      );
      return;
    }
    await Bun.write(
      join(cwd, fileName),
      JSON.stringify({
        verdict: "accept",
        questions: [],
        brief: {
          idea: "a candle inventory CLI for my shop",
          purpose: "track candle stock",
          scopeIn: "add and list candles",
          scopeOut: "no online sales",
          sheet: {
            goals: [
              "track stock without spreadsheets",
            ],
            targetUsers: "me, in my shop",
            domain: "retail inventory",
            limitations: [
              "local-only",
            ],
          },
        },
      }),
    );
    return;
  }
  await Bun.write(
    join(cwd, fileName),
    JSON.stringify({
      recommendation: "accept",
      rationale: "learning goal is a valid purpose",
      brief: {
        idea: "a todo list with React",
        purpose: "learn React by shipping one working app",
        scopeIn: "local todo list",
        scopeOut: "no accounts, no sync",
        sheet: {
          goals: [
            "learn React state management by shipping one working app",
          ],
          targetUsers: "just me, on my laptop",
          domain: "personal productivity / learning",
          limitations: [
            "local-only",
            "no accounts",
            "no sync",
          ],
        },
      },
    }),
  );
};

function setup() {
  const base = mkdtempSync(join(tmpdir(), "factory-create-"));
  const store = new FactoryStore(join(base, "store"));
  const parent = join(base, "projects");
  mkdirSync(parent, {
    recursive: true,
  });
  return {
    base,
    store,
    parent,
  };
}

describe("create templates", () => {
  test("catalogue lists the five templates with pros and cons", () => {
    const ids = listTemplates().map((t) => t.id);
    expect(ids).toEqual([
      "bun-ts",
      "node-ts",
      "python-cli",
      "rust-cli",
      "web-react",
    ]);
    for (const t of listTemplates()) {
      expect(t.pros.length).toBeGreaterThan(0);
      expect(t.verifyCommand.length).toBeGreaterThan(0);
    }
  });
});

describe("sense-check gate", () => {
  test("vague idea is refused deterministically with no folder", async () => {
    const { store, parent } = setup();
    await expect(
      checkIntake(
        store,
        {
          id: "x1",
          idea: "fix it",
          template: "bun-ts",
          parentPath: parent,
        },
        {
          runner: mockRunner,
        },
      ),
    ).rejects.toThrow("clarification-needed");
    expect(existsSync(join(parent, "x1"))).toBe(false);
  });

  test("saturated idea asks with pros/cons, then drafted sheet blocks confirm until approved", async () => {
    const { store, parent } = setup();
    const { intake, verdict } = await checkIntake(
      store,
      {
        id: "todo-app",
        idea: "create a todo list with React",
        template: "web-react",
        parentPath: parent,
      },
      {
        runner: mockRunner,
        skipInstall: true,
      },
    );
    expect(verdict).toBe("ask");
    expect(intake.questions[0]?.pros.length).toBeGreaterThan(0);
    expect(existsSync(join(parent, "todo-app"))).toBe(false);
    const answered = await answerIntake(
      store,
      intake.id,
      "to learn React, local-only, just for me",
      {
        runner: mockRunner,
      },
    );
    expect(answered.brief?.sheet.goalsSource).toBe("drafted");
    expect(answered.brief?.sheet.targetUsers).toBe("just me, on my laptop");
    await expect(
      confirmIntake(store, intake.id, "accept", {
        skipInstall: true,
      }),
    ).rejects.toThrow("brief sheet not approved");
    expect(existsSync(join(parent, "todo-app"))).toBe(false);
    const { created } = await confirmIntake(store, intake.id, "accept", {
      skipInstall: true,
      briefSheetApproved: true,
    });
    expect(created?.projectId).toBe("todo-app");
    const target = join(parent, "todo-app");
    expect(existsSync(join(target, "package.json"))).toBe(true);
    expect(await Bun.file(join(target, "package.json")).text()).not.toContain("__PROJECT_ID__");
    const head = execSync("git rev-parse HEAD", {
      cwd: target,
      encoding: "utf8",
    }).trim();
    expect(head.length).toBeGreaterThan(6);
    const project = await store.readProject("todo-app");
    expect(project?.goals).toEqual([
      "learn React state management by shipping one working app",
    ]);
    expect(project?.rules).toContain("local-only");
    expect(await Bun.file(join(target, ".gitignore")).text()).toContain("data/");
    expect((await readIntake(store, intake.id))?.status).toBe("created");
  });
});

describe("sense-check gate outcomes", () => {
  test("owner-written sheet is carried verbatim and needs no drafting approval", async () => {
    const { store, parent } = setup();
    const { intake, verdict } = await checkIntake(
      store,
      {
        id: "candle-cli",
        idea: "a candle inventory CLI for my shop",
        template: "rust-cli",
        parentPath: parent,
        goals: [
          "my own goal",
        ],
        targetUsers: "me, in my shop",
        domain: "retail inventory",
        limitations: [
          "offline only",
        ],
      },
      {
        runner: mockRunner,
        skipInstall: true,
      },
    );
    expect(verdict).toBe("accept");
    expect(intake.brief?.sheet.goals).toEqual([
      "my own goal",
    ]);
    expect(intake.brief?.sheet.goalsSource).toBe("owner");
    const { created } = await confirmIntake(store, intake.id, "accept", {
      skipInstall: true,
    });
    expect(created?.projectId).toBe("candle-cli");
    expect((await store.readProject("candle-cli"))?.goals).toEqual([
      "my own goal",
    ]);
  });

  test("abandon creates no folder and createProject refuses an unsettled intake", async () => {
    const { store, parent } = setup();
    const { intake } = await checkIntake(
      store,
      {
        id: "todo-app",
        idea: "create a todo list with React",
        template: "web-react",
        parentPath: parent,
      },
      {
        runner: mockRunner,
        skipInstall: true,
      },
    );
    await expect(
      createProject(store, intake, {
        skipInstall: true,
      }),
    ).rejects.toThrow("not settled");
    await confirmIntake(store, intake.id, "abandon", {});
    expect(existsSync(join(parent, "todo-app"))).toBe(false);
    expect((await readIntake(store, intake.id))?.status).toBe("abandoned");
  });

  test("non-empty target is refused and its files are untouched", async () => {
    const { store, parent } = setup();
    const target = join(parent, "candle-cli");
    mkdirSync(target, {
      recursive: true,
    });
    await Bun.write(join(target, "keep.txt"), "mine\n");
    const { intake } = await checkIntake(
      store,
      {
        id: "candle-cli",
        idea: "a candle inventory CLI for my shop",
        template: "rust-cli",
        parentPath: parent,
      },
      {
        runner: mockRunner,
        skipInstall: true,
      },
    );
    // owner sheet is drafted here, so approve it; the refusal must come from the target check
    await expect(
      confirmIntake(store, intake.id, "accept", {
        skipInstall: true,
        briefSheetApproved: true,
      }),
    ).rejects.toThrow("not empty");
    expect(await Bun.file(join(target, "keep.txt")).text()).toBe("mine\n");
  });
});
