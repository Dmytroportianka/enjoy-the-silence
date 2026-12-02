#!/usr/bin/env bun
import { clarificationGate } from "../governance/gates";
// Crew CLI: submit + reconcile from the terminal (dashboard is optional).
//   bun run crew submit "add hello service and expose it at /hello"
//   bun run crew reconcile demo
//   bun run crew create my-app --idea "a todo list to learn React" --template web-react
import { answerIntake, checkIntake, confirmIntake } from "./create";
import { FactoryStore } from "./store";

const dataDir = process.env.FACTORY_DATA ?? "factory-data";
const store = new FactoryStore(dataDir);
const [cmd, ...rest] = process.argv.slice(2);

if (cmd === "submit") {
  const order = rest.join(" ");
  const v = clarificationGate(order);
  if (v.decision === "ask") {
    console.error(`clarification needed: ${v.reasons.join("; ")}`);
    process.exit(2);
  }
  const jobId = process.env.JOB_ID ?? `job-${Date.now()}`;
  await store.writeCard({
    id: "builder",
    jobId,
    role: "builder",
    task: order,
    worktree: process.cwd(),
    constraints: [],
    gates: [
      "redteam",
    ],
  });
  await store.writeCard({
    id: "qc",
    jobId,
    role: "qc",
    task: `Review builder output for: ${order}`,
    worktree: process.cwd(),
    constraints: [
      "different context from builder",
    ],
    gates: [
      "redteam",
    ],
  });
  console.log(`queued ${jobId}: builder, qc (cards in ${dataDir}/jobs/${jobId})`);
} else if (cmd === "reconcile") {
  const jobId = rest[0] ?? "demo";
  const r = await store.reconcile(jobId);
  console.log(JSON.stringify(r, null, 2));
} else if (cmd === "create") {
  const flag = (name: string) => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? (rest[i + 1] ?? "") : "";
  };
  const id = rest.find((a) => !a.startsWith("--") && a !== flag("idea")) ?? "";
  const idea =
    flag("idea") ||
    rest
      .filter((a) => !a.startsWith("--"))
      .slice(1)
      .join(" ");
  if (!id || !idea || !flag("template")) {
    console.error(
      'usage: crew create <id> --idea "<text>" --template <t> [--parent <dir>] [--name <n>] [--accept-brief]',
    );
    process.exit(2);
  }
  const { intake, verdict } = await checkIntake(store, {
    id,
    idea,
    template: flag("template"),
    parentPath: flag("parent"),
    name: flag("name") || undefined,
  });
  console.log(`intake ${intake.id}: ${verdict}`);
  let current = intake;
  if (verdict === "ask") {
    for (const q of intake.questions)
      console.log(
        `[${q.area}] ${q.question} (pros: ${q.pros.join("; ")} | cons: ${q.cons.join("; ")})`,
      );
    const answers = process.env.CREW_CREATE_ANSWERS ?? "";
    if (!answers) {
      console.error(
        "set CREW_CREATE_ANSWERS to answer the questions, then confirm in the dashboard",
      );
      process.exit(2);
    }
    current = await answerIntake(store, intake.id, answers);
    console.log(`recommendation: ${current.recommendation} — ${current.rationale}`);
    console.log(
      `brief sheet: goals=${current.brief?.sheet.goals.join("; ")} users=${current.brief?.sheet.targetUsers} domain=${current.brief?.sheet.domain}`,
    );
  }
  const acceptBrief = rest.includes("--accept-brief");
  const { created } = await confirmIntake(store, current.id, acceptBrief ? "override" : "accept", {
    briefSheetApproved: acceptBrief,
  });
  console.log(
    `created ${created?.projectId} at ${created?.repoPath}${created?.warning ? ` (warning: ${created.warning})` : ""}`,
  );
} else {
  console.log(
    "usage: crew submit <order> | crew reconcile <jobId> | crew create <id> --idea <text> --template <t>",
  );
}
