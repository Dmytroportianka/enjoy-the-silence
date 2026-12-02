import { execSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { clarificationGate } from "../governance/gates";
import type { JobCard } from "./jobcard";
import { runStation } from "./orchestrator";
import type { FactoryStore } from "./store";

export interface TemplateManifest {
  id: string;
  name: string;
  description: string;
  stack: string;
  verifyCommand: string;
  pros: string[];
  cons: string[];
}

export type BriefSource = "owner" | "drafted";

export interface BriefSheet {
  goals: string[];
  goalsSource: BriefSource;
  targetUsers: string;
  targetUsersSource: BriefSource;
  domain: string;
  domainSource: BriefSource;
  limitations: string[];
  limitationsSource: BriefSource;
  approved: boolean;
}

export interface Brief {
  idea: string;
  purpose: string;
  scopeIn: string;
  scopeOut: string;
  sheet: BriefSheet;
}

export interface SenseQuestion {
  area: string;
  question: string;
  pros: string[];
  cons: string[];
}

export type IntakeStatus =
  | "asked"
  | "answered"
  | "accepted"
  | "overridden"
  | "abandoned"
  | "created";

export interface IntakeRecord {
  id: string;
  projectId: string;
  name: string;
  template: string;
  parentPath: string;
  testMode: "dev" | "checks" | "push-only";
  idea: string;
  ownerSheet: Partial<{
    goals: string[];
    targetUsers: string;
    domain: string;
    limitations: string[];
  }>;
  status: IntakeStatus;
  rounds: number;
  questions: SenseQuestion[];
  answers: string;
  brief: Brief | null;
  recommendation: "accept" | "edit" | "abandon" | "";
  rationale: string;
  createdProjectId: string;
  at: string;
  updatedAt: string;
}

export interface CreateInput {
  id: string;
  idea: string;
  template: string;
  parentPath: string;
  name?: string;
  testMode?: string;
  goals?: string[];
  targetUsers?: string;
  domain?: string;
  limitations?: string[];
}

export type SenseRunner = (task: string, cwd: string, fileName: string) => Promise<void>;

export interface CreateOptions {
  templatesRoot?: string;
  runner?: SenseRunner;
  command?: readonly string[];
  now?: () => string;
  skipInstall?: boolean;
}

const MAX_ROUNDS = 2;
const MAX_QUESTIONS = 5;

export function templatesRootDefault(): string {
  return join(import.meta.dir, "..", "..", "templates");
}

function parseManifest(file: string): TemplateManifest | null {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<TemplateManifest>;
    if (!raw.id || !raw.name || !raw.stack) return null;
    return {
      id: String(raw.id),
      name: String(raw.name),
      description: String(raw.description ?? ""),
      stack: String(raw.stack),
      verifyCommand: String(raw.verifyCommand ?? ""),
      pros: Array.isArray(raw.pros) ? raw.pros.map(String) : [],
      cons: Array.isArray(raw.cons) ? raw.cons.map(String) : [],
    };
  } catch {
    return null; // a broken manifest is skipped, never fatal to listing
  }
}

export function listTemplates(root = templatesRootDefault()): TemplateManifest[] {
  if (!existsSync(root)) return [];
  const out: TemplateManifest[] = [];
  for (const name of readdirSync(root).sort()) {
    const file = join(root, name, "template.json");
    if (!existsSync(file)) continue;
    const manifest = parseManifest(file);
    if (manifest) out.push(manifest);
  }
  return out;
}

function intakeDir(store: FactoryStore): string {
  const dir = join(store.dir, "intakes");
  mkdirSync(dir, {
    recursive: true,
  });
  return dir;
}

export async function saveIntake(store: FactoryStore, rec: IntakeRecord): Promise<void> {
  await Bun.write(join(intakeDir(store), `${rec.id}.json`), JSON.stringify(rec, null, 2));
}

export async function readIntake(
  store: FactoryStore,
  intakeId: string,
): Promise<IntakeRecord | null> {
  const raw = (await Bun.file(join(intakeDir(store), `${intakeId}.json`))
    .json()
    .catch(() => null)) as IntakeRecord | null;
  return raw && raw.id === intakeId ? raw : null;
}

export async function listIntakes(store: FactoryStore): Promise<IntakeRecord[]> {
  const dir = intakeDir(store);
  const out: IntakeRecord[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".json")) continue;
    const rec = await readIntake(store, name.replace(/\.json$/, "")).catch(() => null);
    if (rec) out.push(rec);
  }
  return out;
}

function ownerSheetOf(input: CreateInput): IntakeRecord["ownerSheet"] {
  return {
    ...(input.goals?.length
      ? {
          goals: input.goals,
        }
      : {}),
    ...(input.targetUsers
      ? {
          targetUsers: input.targetUsers,
        }
      : {}),
    ...(input.domain
      ? {
          domain: input.domain,
        }
      : {}),
    ...(input.limitations?.length
      ? {
          limitations: input.limitations,
        }
      : {}),
  };
}

function sheetFrom(
  owner: IntakeRecord["ownerSheet"],
  draft: Partial<BriefSheet> | null,
): BriefSheet {
  const goals = owner.goals?.length ? owner.goals : (draft?.goals ?? []);
  const targetUsers = owner.targetUsers || draft?.targetUsers || "";
  const domain = owner.domain || draft?.domain || "";
  const limitations = owner.limitations?.length ? owner.limitations : (draft?.limitations ?? []);
  return {
    goals,
    goalsSource: owner.goals?.length ? "owner" : "drafted",
    targetUsers,
    targetUsersSource: owner.targetUsers ? "owner" : "drafted",
    domain,
    domainSource: owner.domain ? "owner" : "drafted",
    limitations,
    limitationsSource: owner.limitations?.length ? "owner" : "drafted",
    approved: false,
  };
}

function briefFrom(rec: IntakeRecord, draft: Record<string, unknown> | null): Brief {
  const inner = (draft?.brief ?? draft ?? {}) as Record<string, unknown>;
  const sheetDraft = (inner.sheet ?? {}) as Partial<BriefSheet>;
  return {
    idea: typeof inner.idea === "string" && inner.idea ? inner.idea : rec.idea,
    purpose: typeof inner.purpose === "string" ? inner.purpose : "",
    scopeIn: typeof inner.scopeIn === "string" ? inner.scopeIn : "",
    scopeOut: typeof inner.scopeOut === "string" ? inner.scopeOut : "",
    sheet: sheetFrom(rec.ownerSheet, sheetDraft),
  };
}

function stationRunner(store: FactoryStore, opts: CreateOptions): SenseRunner {
  if (opts.runner) return opts.runner;
  return async (task, cwd, fileName) => {
    const card: JobCard = {
      id: "sense-check",
      jobId: `sense-${Date.now()}`,
      role: "planner",
      task,
      worktree: cwd,
      constraints: [
        `write only ${fileName}, in your cwd`,
        "do not modify anything else",
      ],
      gates: [],
    };
    await store.writeCard(card);
    const done = await runStation(card, {
      store,
      command: opts.command,
    });
    if (done.status !== "done") throw new Error(`sense-check failed: ${done.summary}`);
  };
}

function sensePrompt(
  rec: IntakeRecord,
  tpl: TemplateManifest,
  templates: TemplateManifest[],
): string {
  const catalogue = templates
    .map(
      (t) =>
        `- ${t.id} (${t.stack}): ${t.description} Pros: ${t.pros.join("; ")}. Cons: ${t.cons.join("; ")}.`,
    )
    .join("\n");
  return [
    "Sense-check this project idea before anything is created. Decide whether it makes sense as stated.",
    `Idea: ${rec.idea}`,
    `Selected template: ${tpl.id} (${tpl.name}). Pros: ${tpl.pros.join("; ")}. Cons: ${tpl.cons.join("; ")}.`,
    `Owner-stated goals: ${rec.ownerSheet.goals?.join("; ") || "(none)"}`,
    `Owner-stated target users: ${rec.ownerSheet.targetUsers || "(none)"}`,
    `Owner-stated domain: ${rec.ownerSheet.domain || "(none)"}`,
    `Owner-stated limitations: ${rec.ownerSheet.limitations?.join("; ") || "(none)"}`,
    "Template catalogue:\n" + catalogue,
    "Challenge at most these areas: purpose, differentiation/saturation, stack rationale (show the selected option pros/cons), scope honesty, success. Max 5 questions. Never re-ask an area the owner already answered. Learning, portfolio, and personal use are valid purposes. 'Everyone/users' as target user names no one: challenge it.",
    "Write exactly one file, SENSE.json, in your cwd, as JSON:",
    '- "verdict": "accept" (brief already names purpose, audience, differentiator) or "ask"',
    '- "questions": [{area, question, pros: [..], cons: [..]}] (empty when accept)',
    '- "brief": {idea, purpose, scopeIn, scopeOut, sheet: {goals: [..], targetUsers, domain, limitations: [..]}} drafting only what the input supports.',
    "Reply first line: SENSE_DONE",
  ].join("\n");
}

function answerPrompt(rec: IntakeRecord, tpl: TemplateManifest): string {
  return [
    "Fold the owner's answers into a revised project brief. You challenged this idea in a previous round; the questions and answers are below.",
    `Idea: ${rec.idea}`,
    `Selected template: ${tpl.id}`,
    `Questions asked: ${rec.questions.map((q) => `[${q.area}] ${q.question}`).join(" | ")}`,
    `Owner answers: ${rec.answers}`,
    `Owner-stated goals: ${rec.ownerSheet.goals?.join("; ") || "(none)"}`,
    "Write exactly one file, SENSE-ANSWER.json, in your cwd, as JSON:",
    '- "recommendation": "accept" | "edit" | "abandon", and "rationale": one sentence',
    '- "brief": {idea, purpose, scopeIn, scopeOut, sheet: {goals: [..], targetUsers, domain, limitations: [..]}}',
    "Draft goals, target users, domain, and limitations only from the stated answers. Reply first line: SENSE_DONE",
  ].join("\n");
}

async function readSenseFile(cwd: string, fileName: string): Promise<Record<string, unknown>> {
  const raw = (await Bun.file(join(cwd, fileName))
    .json()
    .catch(() => null)) as Record<string, unknown> | null;
  if (!raw) throw new Error(`sense-check did not produce a usable ${fileName}`);
  return raw;
}

export async function checkIntake(
  store: FactoryStore,
  input: CreateInput,
  opts: CreateOptions = {},
): Promise<{
  intake: IntakeRecord;
  verdict: "accept" | "ask";
}> {
  const verdict = clarificationGate(input.idea);
  if (verdict.decision === "ask") {
    throw new Error(`clarification-needed: ${verdict.reasons.join("; ")}`);
  }
  const templates = listTemplates(opts.templatesRoot);
  const tpl = templates.find((t) => t.id === input.template);
  if (!tpl) throw new Error(`unknown template: ${input.template}`);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(input.id)) {
    throw new Error(`project ${input.id}: id must be lowercase letters, digits, dashes`);
  }
  const now = opts.now ?? (() => new Date().toISOString());
  const rec: IntakeRecord = {
    id: `intake-${Date.now()}`,
    projectId: input.id,
    name: input.name ?? input.id,
    template: input.template,
    parentPath: input.parentPath,
    testMode: ([
      "dev",
      "checks",
      "push-only",
    ].includes(input.testMode ?? "")
      ? input.testMode
      : "checks") as IntakeRecord["testMode"],
    idea: input.idea,
    ownerSheet: ownerSheetOf(input),
    status: "asked",
    rounds: 1,
    questions: [],
    answers: "",
    brief: null,
    recommendation: "",
    rationale: "",
    createdProjectId: "",
    at: now(),
    updatedAt: now(),
  };
  const cwd = join(intakeDir(store), `${rec.id}-work`);
  mkdirSync(cwd, {
    recursive: true,
  });
  await stationRunner(store, opts)(sensePrompt(rec, tpl, templates), cwd, "SENSE.json");
  const raw = await readSenseFile(cwd, "SENSE.json");
  rec.brief = briefFrom(rec, raw);
  const questions = Array.isArray(raw.questions)
    ? (raw.questions as SenseQuestion[]).slice(0, MAX_QUESTIONS)
    : [];
  if (raw.verdict === "ask" && questions.length) {
    rec.questions = questions;
    rec.status = "asked";
    await saveIntake(store, rec);
    return {
      intake: rec,
      verdict: "ask",
    };
  }
  rec.status = "answered";
  rec.recommendation = "accept";
  await saveIntake(store, rec);
  return {
    intake: rec,
    verdict: "accept",
  };
}

export async function answerIntake(
  store: FactoryStore,
  intakeId: string,
  answers: string,
  opts: CreateOptions = {},
): Promise<IntakeRecord> {
  const rec = await readIntake(store, intakeId);
  if (!rec) throw new Error(`intake ${intakeId}: not found`);
  if (rec.rounds > MAX_ROUNDS) throw new Error(`intake ${intakeId}: question rounds exhausted`);
  const templates = listTemplates(opts.templatesRoot);
  const tpl = templates.find((t) => t.id === rec.template);
  if (!tpl) throw new Error(`unknown template: ${rec.template}`);
  rec.answers = answers;
  const cwd = join(intakeDir(store), `${rec.id}-work`);
  mkdirSync(cwd, {
    recursive: true,
  });
  await stationRunner(store, opts)(answerPrompt(rec, tpl), cwd, "SENSE-ANSWER.json");
  const raw = await readSenseFile(cwd, "SENSE-ANSWER.json");
  rec.brief = briefFrom(rec, raw);
  rec.recommendation = (
    [
      "accept",
      "edit",
      "abandon",
    ].includes(String(raw.recommendation))
      ? raw.recommendation
      : "accept"
  ) as IntakeRecord["recommendation"];
  rec.rationale = typeof raw.rationale === "string" ? raw.rationale : "";
  rec.status = "answered";
  rec.rounds += 1;
  rec.updatedAt = (opts.now ?? (() => new Date().toISOString()))();
  await saveIntake(store, rec);
  return rec;
}

export function projectsRootDefault(store: FactoryStore): string {
  return process.env.FACTORY_PROJECTS_ROOT ?? dirname(resolve(store.dir));
}

function substitute(text: string, projectId: string, name: string): string {
  return text
    .replaceAll("__PROJECT_ID_PY__", projectId.replaceAll("-", "_"))
    .replaceAll("__PROJECT_ID__", projectId)
    .replaceAll("__PROJECT_NAME__", name);
}

function copyTemplate(srcDir: string, target: string, projectId: string, name: string): void {
  mkdirSync(target, {
    recursive: true,
  });
  for (const entry of readdirSync(srcDir, {
    withFileTypes: true,
  })) {
    if (entry.name === "template.json") continue;
    const from = join(srcDir, entry.name);
    const to = join(target, substitute(entry.name, projectId, name));
    if (entry.isDirectory()) {
      copyTemplate(from, to, projectId, name);
    } else {
      writeFileSync(to, substitute(readFileSync(from, "utf8"), projectId, name));
    }
  }
}

function git(args: string, cwd: string): string {
  return execSync(`git ${args}`, {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
  }).trim();
}

function resolveTarget(store: FactoryStore, rec: IntakeRecord): string {
  const parent = resolve(rec.parentPath || projectsRootDefault(store));
  if (!existsSync(parent) || !statSync(parent).isDirectory()) {
    throw new Error(`parent folder not found: ${parent}`);
  }
  const target = join(realpathSync(parent), rec.projectId);
  if (existsSync(target) && readdirSync(target).length) {
    throw new Error(`target folder is not empty: ${target}`);
  }
  return target;
}

async function registerCreated(
  store: FactoryStore,
  rec: IntakeRecord,
  target: string,
): Promise<void> {
  const brief = rec.brief;
  if (!brief) throw new Error(`intake ${rec.id}: no brief to create from`);
  const sheet = brief.sheet;
  const description = [
    brief.purpose || brief.idea,
    brief.scopeIn,
  ]
    .filter(Boolean)
    .join(" ");
  const businessPlan = [
    sheet.domain ? `Domain: ${sheet.domain}.` : "",
    sheet.targetUsers ? `Who will use it: ${sheet.targetUsers}.` : "",
    brief.purpose,
  ]
    .filter(Boolean)
    .join(" ");
  const rules = sheet.limitations.length
    ? `v1 limitations:\n${sheet.limitations.map((l) => `- ${l}`).join("\n")}`
    : "";
  await store.registerProject(rec.projectId, target, {
    name: rec.name,
    description,
    businessPlan,
    goals: sheet.goals,
    rules,
    testMode: rec.testMode,
  });
}

function installWarning(target: string, tpl: TemplateManifest, skip: boolean): string {
  if (skip || !existsSync(join(target, "package.json"))) return "";
  try {
    execSync("bun install", {
      cwd: target,
      encoding: "utf8",
      timeout: 120_000,
    });
    if (tpl.verifyCommand)
      execSync(tpl.verifyCommand, {
        cwd: target,
        encoding: "utf8",
        timeout: 120_000,
      });
    return "";
  } catch (err) {
    return `dependencies/verify not completed: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`;
  }
}

export async function createProject(
  store: FactoryStore,
  rec: IntakeRecord,
  opts: CreateOptions = {},
): Promise<{
  projectId: string;
  repoPath: string;
  warning: string;
}> {
  if (rec.status !== "accepted" && rec.status !== "overridden") {
    throw new Error(`intake ${rec.id}: brief is not settled (status ${rec.status})`);
  }
  if (!rec.brief) throw new Error(`intake ${rec.id}: no brief to create from`);
  if (store.isProjectRegistered(rec.projectId)) {
    throw new Error(`project ${rec.projectId}: already registered`);
  }
  const tpl = listTemplates(opts.templatesRoot).find((t) => t.id === rec.template);
  if (!tpl) throw new Error(`unknown template: ${rec.template}`);
  const target = resolveTarget(store, rec);
  copyTemplate(
    join(opts.templatesRoot ?? templatesRootDefault(), tpl.id),
    target,
    rec.projectId,
    rec.name,
  );
  git("init -q", target);
  git("add -A", target);
  git(
    '-c user.name="factory" -c user.email="factory@localhost" commit -qm "chore: scaffold project"',
    target,
  );
  await registerCreated(store, rec, target);
  return {
    projectId: rec.projectId,
    repoPath: target,
    warning: installWarning(target, tpl, Boolean(opts.skipInstall)),
  };
}

function settleAccept(rec: IntakeRecord, approved: boolean | undefined): void {
  if (!rec.brief) throw new Error(`intake ${rec.id}: no brief to accept`);
  const sheet = rec.brief.sheet;
  const sources = [
    sheet.goalsSource,
    sheet.targetUsersSource,
    sheet.domainSource,
    sheet.limitationsSource,
  ];
  if (!approved && !sheet.approved && sources.includes("drafted")) {
    throw new Error("brief sheet not approved");
  }
  if (approved) rec.brief.sheet.approved = true;
  rec.status = "accepted";
}

export async function confirmIntake(
  store: FactoryStore,
  intakeId: string,
  action: "accept" | "edit" | "override" | "abandon",
  opts: CreateOptions & {
    briefSheetApproved?: boolean;
    brief?: Brief;
    template?: string;
  } = {},
): Promise<{
  intake: IntakeRecord;
  created?: {
    projectId: string;
    repoPath: string;
    warning: string;
  };
}> {
  const rec = await readIntake(store, intakeId);
  if (!rec) throw new Error(`intake ${intakeId}: not found`);
  if (opts.brief) rec.brief = opts.brief;
  if (opts.template) rec.template = opts.template;
  if (action === "abandon") {
    rec.status = "abandoned";
    await saveIntake(store, rec);
    return {
      intake: rec,
    };
  }
  if (action === "edit") {
    if (rec.rounds > MAX_ROUNDS) throw new Error(`intake ${intakeId}: question rounds exhausted`);
    rec.status = "asked";
    await saveIntake(store, rec);
    return {
      intake: rec,
    };
  }
  if (action === "accept") {
    settleAccept(rec, opts.briefSheetApproved);
  } else {
    rec.status = "overridden";
  }
  const created = await createProject(store, rec, opts);
  rec.status = "created";
  rec.createdProjectId = created.projectId;
  rec.updatedAt = (opts.now ?? (() => new Date().toISOString()))();
  await saveIntake(store, rec);
  return {
    intake: rec,
    created,
  };
}
