import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import {
  AGENT_TASK_PRIORITIES,
  AGENT_TASK_STATUSES,
  AGENT_TASK_TYPES,
  MAX_TASK_STAGES,
  canActorTransitionWorkTask,
  isTaskOverBudget,
  type AgentTask,
  type AgentTaskStage,
  type AgentTaskEvidence,
  type AgentTaskEvidenceType,
  type AgentTaskExternalLink,
  type AgentTaskJiraSync,
  type AgentTaskPriority,
  type AgentTaskStatus,
  type AgentTaskType,
  type RoomJiraPublicConfig,
  type RoomTimelineEvent,
  type TaskActivity,
  type TaskActivityType,
  type TelegramBridgePublicConfig,
} from "../shared/work-tasks.ts";
import { redactSecretsInText } from "../shared/redact.ts";
import { writeFileAtomic } from "./atomic.ts";
import { decryptBrowserState, encryptBrowserState } from "./browser-sites.ts";
import type { ServerFrame } from "../shared/wire.ts";

const LEGACY_SECRETS_FILE = "work-tasks-secrets.json";
const SECRETS_FILE = "work-tasks-secrets.json.enc";
const SECRETS_KEY_FILE = "work-tasks-key";
const JIRA_WEBHOOK_SLOT = "__jira_webhook__";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Jira Basic auth carries the API token on every request, so it only travels over https (plain http only to this machine). */
export function normalizeJiraBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new WorkTaskError(400, `Jira Site URL "${trimmed}" is not a valid URL.`);
  }
  if (url.username || url.password) throw new WorkTaskError(400, "Jira Site URL must not contain a user name or password.");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new WorkTaskError(400, "Jira Site URL must start with https://");
  }
  if (url.search || url.hash) throw new WorkTaskError(400, "Jira Site URL must not contain ? or #.");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

const secretDigest = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

function actorReviewsTask(actor: WorkTaskActor, task: Pick<AgentTask, "qaBotId">): boolean {
  if (task.qaBotId) return actor.actorId !== undefined && task.qaBotId === actor.actorId;
  return Boolean(actor.isQa);
}

export interface WorkTaskActor {
  actorType: "user" | "agent" | "system";
  actorId?: string;
  actorName?: string;
  actorRole?: string;
  isCoordinator?: boolean;
  isQa?: boolean;
}

export interface RoomJiraStoredConfig {
  enabled: boolean;
  baseUrl: string;
  email: string;
  projectKey: string;
  issueType: string;
  assigneeCustomFieldId?: string;
  statusMap: Partial<Record<AgentTaskStatus, string>>;
  autoSync: boolean;
  lastSyncedAt?: number;
  lastError?: string;
}

export interface TelegramBridgeStoredConfig {
  enabled: boolean;
  botUsername?: string;
  allowedChatIds: string[];
  notifyOnBlocked: boolean;
  notifyOnBudgetExceeded: boolean;
  notifyOnDone: boolean;
  notifyOnRework: boolean;
  allowRemoteActions: boolean;
  lastPollAt?: number;
  lastError?: string;
}

export interface CreateWorkTaskInput {
  roomId: string;
  parentTaskId?: string;
  type?: AgentTaskType;
  title: string;
  description?: string;
  status?: AgentTaskStatus;
  priority?: AgentTaskPriority;
  coordinatorBotId?: string;
  assigneeBotId?: string;
  assigneeName?: string;
  assigneeRole?: string;
  qaBotId?: string;
  autoQa?: boolean;
  budgetUsd?: number;
  stages?: AgentTaskStage[];
  acceptanceCriteria?: string[];
  labels?: string[];
  dueAt?: number;
  estimate?: number;
  threadId?: string;
  assignmentId?: string;
  dependencies?: string[];
  blockedBy?: string[];
  externalLinks?: AgentTaskExternalLink[];
}

export interface UpdateWorkTaskInput {
  title?: string;
  description?: string;
  type?: AgentTaskType;
  status?: AgentTaskStatus;
  statusNote?: string;
  priority?: AgentTaskPriority;
  parentTaskId?: string | null;
  coordinatorBotId?: string | null;
  assigneeBotId?: string | null;
  assigneeName?: string | null;
  assigneeRole?: string | null;
  qaBotId?: string | null;
  autoQa?: boolean;
  budgetUsd?: number | null;
  /** The owner's steps; an empty list turns steps off. */
  stages?: AgentTaskStage[];
  acceptanceCriteria?: string[];
  labels?: string[];
  dueAt?: number | null;
  estimate?: number | null;
  threadId?: string | null;
  assignmentId?: string | null;
  dependencies?: string[];
  blockedBy?: string[];
  externalLinks?: AgentTaskExternalLink[];
  needsUserAction?: boolean;
  needsUserReason?: string | null;
  jiraSync?: AgentTaskJiraSync | null;
}

export interface WorkTaskFilter {
  roomId?: string;
  assigneeBotId?: string;
  assigneeRole?: string;
  status?: AgentTaskStatus;
  type?: AgentTaskType;
  priority?: AgentTaskPriority;
  parentTaskId?: string;
  q?: string;
  needsUserAction?: boolean;
  overdue?: boolean;
}

export class WorkTaskError extends Error {
  readonly status: number;
  /** A stable name for errors the page acts on, such as "stage-moved". */
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "WorkTaskError";
    this.status = status;
    if (code) this.code = code;
  }
}

/** The longest comments kept for a step done again; longer ones are cut, the same for the run now and a later one. */
export const STAGE_FEEDBACK_MAX = 8000;

/** A task in steps whose current step is being worked on keeps its agent until the owner stops the run. */
function assertNoStepRunning(task: AgentTask): void {
  if (task.stages?.length && task.stageRunId && (task.status === "in-progress" || task.status === "in-review")) {
    throw new WorkTaskError(409, `${task.key} is working on its current step; move it to Blocked before giving it to another agent.`);
  }
}

const DEFAULT_KEY_PREFIX = "LOOMA";
const DEFAULT_START_SEQ = 100;
const MAX_ACTIVITIES_PER_TASK = 250;
const MAX_TOTAL_ACTIVITIES = 10_000;

const externalLinkSchema = z.object({
  provider: z.enum(["jira", "github", "other"]),
  key: z.string().max(120).optional(),
  url: z.string().min(1).max(2048),
});

const evidenceSchema = z.object({
  id: z.string().min(1),
  type: z.enum(["file", "commit", "test", "url", "message"]),
  label: z.string().min(1).max(240),
  value: z.string().min(1).max(4000),
  createdAt: z.number().finite(),
  createdByBotId: z.string().optional(),
});

const jiraSyncSchema = z.object({
  issueKey: z.string().optional(),
  issueId: z.string().optional(),
  projectKey: z.string().optional(),
  lastSyncedAt: z.number().finite().optional(),
  lastError: z.string().optional(),
  lastSyncedFingerprint: z.string().optional(),
  lastRemoteUpdatedAt: z.number().finite().optional(),
  lastSyncDirection: z.enum(["push", "pull"]).optional(),
});

const usageSchema = z.object({
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  cachedInputTokens: z.number().nonnegative(),
  costUsd: z.number().nonnegative(),
  turns: z.number().int().nonnegative(),
  lastModel: z.string().optional(),
  lastUpdatedAt: z.number().finite().optional(),
});

const taskSchema = z.object({
  id: z.string().min(1),
  key: z.string().min(1),
  roomId: z.string().min(1),
  parentTaskId: z.string().optional(),
  type: z.enum(["epic", "task", "subtask", "bug"]),
  title: z.string().min(1).max(280),
  description: z.string().max(20_000).optional(),
  status: z.enum([
    "backlog",
    "todo",
    "in-progress",
    "blocked",
    "in-review",
    "rework",
    "done",
    "failed",
    "cancelled",
  ]),
  priority: z.enum(["lowest", "low", "medium", "high", "highest"]),
  coordinatorBotId: z.string().optional(),
  assigneeBotId: z.string().optional(),
  assigneeName: z.string().optional(),
  assigneeRole: z.string().optional(),
  qaBotId: z.string().optional(),
  autoQa: z.boolean().optional(),
  qaThreadId: z.string().optional(),
  reworkCount: z.number().int().nonnegative().optional(),
  awaitingSubtasks: z.boolean().optional(),
  stages: z.array(z.object({ title: z.string().min(1).max(120), instructions: z.string().max(2000).optional() })).max(MAX_TASK_STAGES).optional(),
  stageIndex: z.number().int().nonnegative().optional(),
  stageStartedAt: z.number().finite().optional(),
  stageAwaitingReview: z.boolean().optional(),
  stageReviewId: z.string().max(64).optional(),
  stageRunId: z.string().max(64).optional(),
  stageFeedback: z.string().max(STAGE_FEEDBACK_MAX).optional(),
  stageSplit: z.boolean().optional(),
  budgetUsd: z.number().finite().positive().optional(),
  usage: usageSchema.optional(),
  reporterType: z.enum(["user", "agent", "system"]),
  reporterId: z.string().optional(),
  acceptanceCriteria: z.array(z.string().max(1000)).optional(),
  labels: z.array(z.string().max(80)).optional(),
  dueAt: z.number().finite().optional(),
  estimate: z.number().finite().optional(),
  threadId: z.string().optional(),
  assignmentId: z.string().optional(),
  dependencies: z.array(z.string()).optional(),
  blockedBy: z.array(z.string()).optional(),
  externalLinks: z.array(externalLinkSchema).optional(),
  evidence: z.array(evidenceSchema).optional(),
  needsUserAction: z.boolean().optional(),
  needsUserReason: z.string().max(1000).optional(),
  jiraSync: jiraSyncSchema.optional(),
  createdAt: z.number().finite(),
  startedAt: z.number().finite().optional(),
  updatedAt: z.number().finite(),
  completedAt: z.number().finite().optional(),
});

const activitySchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  roomId: z.string().min(1),
  type: z.enum([
    "created",
    "assigned",
    "dispatched",
    "status-changed",
    "progress",
    "comment",
    "evidence-added",
    "blocked",
    "reviewed",
    "jira-synced",
    "budget-exceeded",
    "error",
  ]),
  actorType: z.enum(["user", "agent", "system"]),
  actorId: z.string().optional(),
  actorName: z.string().optional(),
  actorRole: z.string().optional(),
  message: z.string().min(1).max(4000),
  fromStatus: taskSchema.shape.status.optional(),
  toStatus: taskSchema.shape.status.optional(),
  durationMs: z.number().finite().nonnegative().optional(),
  costUsd: z.number().finite().nonnegative().optional(),
  tokens: z.number().finite().nonnegative().optional(),
  threadId: z.string().optional(),
  createdAt: z.number().finite(),
});

const roomJiraConfigSchema = z.object({
  enabled: z.boolean(),
  baseUrl: z.string(),
  email: z.string(),
  projectKey: z.string(),
  issueType: z.string().default("Task"),
  assigneeCustomFieldId: z.string().optional(),
  statusMap: z.record(z.string(), z.string()).default({}),
  autoSync: z.boolean().default(true),
  lastSyncedAt: z.number().finite().optional(),
  lastError: z.string().optional(),
});

const telegramConfigSchema = z.object({
  enabled: z.boolean().default(false),
  botUsername: z.string().optional(),
  allowedChatIds: z.array(z.string()).default([]),
  notifyOnBlocked: z.boolean().default(true),
  notifyOnBudgetExceeded: z.boolean().default(true),
  notifyOnDone: z.boolean().default(true),
  notifyOnRework: z.boolean().default(true),
  allowRemoteActions: z.boolean().default(true),
  lastPollAt: z.number().finite().optional(),
  lastError: z.string().optional(),
});

const fileSchema = z.object({
  version: z.literal(1),
  seq: z.number().int().nonnegative(),
  tasks: z.array(taskSchema),
  activities: z.array(activitySchema),
  jiraConfigs: z.record(z.string(), roomJiraConfigSchema).optional(),
  telegramConfig: telegramConfigSchema.optional(),
});

const secretsFileSchema = z.object({
  version: z.literal(1),
  tokens: z.record(z.string(), z.string()),
});

type PersistedWorkTasks = z.infer<typeof fileSchema>;

/** The owner's steps, trimmed and bounded; an empty title drops the step. */
export function cleanStages(input: unknown): AgentTaskStage[] {
  if (!Array.isArray(input)) return [];
  const stages: AgentTaskStage[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object") continue;
    const title = cleanText((raw as { title?: unknown }).title, 120);
    if (!title) continue;
    const instructions = cleanText((raw as { instructions?: unknown }).instructions, 2000);
    stages.push({ title, ...(instructions ? { instructions } : {}) });
    if (stages.length >= MAX_TASK_STAGES) break;
  }
  return stages;
}

const cleanText = (value: unknown, max: number): string =>
  typeof value === "string" ? redactSecretsInText(value).trim().slice(0, max) : "";

function emptyPersisted(): PersistedWorkTasks {
  return {
    version: 1,
    seq: DEFAULT_START_SEQ,
    tasks: [],
    activities: [],
    jiraConfigs: {},
  };
}

export interface WorkTaskStoreOptions {
  file: string;
  secretsFile?: string;
  now?: () => number;
  emit?: (frame: ServerFrame) => void;
  onTaskMutated?: (task: AgentTask, reason: string) => void;
}

export class WorkTaskStore {
  private readonly file: string;
  private readonly secretsFile: string;
  private readonly now: () => number;
  private readonly emit?: (frame: ServerFrame) => void;
  private readonly onTaskMutated?: (task: AgentTask, reason: string) => void;
  private readonly activityListeners = new Set<(task: AgentTask, activity: TaskActivity) => void>();
  private data: PersistedWorkTasks;
  private tokens: Record<string, string> = {};
  private readable = true;

  constructor(options: WorkTaskStoreOptions) {
    this.file = options.file;
    this.secretsFile = options.secretsFile ?? join(dirname(options.file), SECRETS_FILE);
    this.now = options.now ?? Date.now;
    this.emit = options.emit;
    this.onTaskMutated = options.onTaskMutated;
    this.data = this.load();
    this.tokens = this.loadSecrets();
  }

  private readonly parentListeners = new Set<(parentId: string) => void>();

  subscribeActivity(listener: (task: AgentTask, activity: TaskActivity) => void): () => void {
    this.activityListeners.add(listener);
    return () => {
      this.activityListeners.delete(listener);
    };
  }

  private load(): PersistedWorkTasks {
    try {
      const parsed = fileSchema.safeParse(JSON.parse(readFileSync(this.file, "utf8")));
      if (!parsed.success) throw parsed.error;
      // Subtasks saved by older versions may name their parent by key, in any case: they are tied to the parent's id
      // in memory (and saved that way on the next change), so every relationship check sees one form.
      const ids = new Set(parsed.data.tasks.map((t) => t.id));
      const byKey = new Map(parsed.data.tasks.map((t) => [t.key.toUpperCase(), t.id]));
      for (const t of parsed.data.tasks) {
        if (!t.parentTaskId || ids.has(t.parentTaskId)) continue;
        const resolved = byKey.get(t.parentTaskId.trim().toUpperCase());
        if (resolved) t.parentTaskId = resolved;
      }
      return {
        ...parsed.data,
        jiraConfigs: parsed.data.jiraConfigs ?? {},
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.readable = false;
      }
      return emptyPersisted();
    }
  }

  private get secretsKeyFile(): string {
    return join(dirname(this.secretsFile), SECRETS_KEY_FILE);
  }

  private secretsKey(create: boolean): string | null {
    try {
      const existing = readFileSync(this.secretsKeyFile, "utf8").trim();
      if (/^[a-f0-9]{64}$/u.test(existing)) return existing;
    } catch {}
    if (!create) return null;
    const key = randomBytes(32).toString("hex");
    mkdirSync(dirname(this.secretsKeyFile), { recursive: true });
    writeFileAtomic(this.secretsKeyFile, `${key}\n`, { mode: 0o600 });
    return key;
  }

  private loadSecrets(): Record<string, string> {
    const key = this.secretsKey(false);
    if (key && existsSync(this.secretsFile)) {
      try {
        const parsed = secretsFileSchema.safeParse(JSON.parse(decryptBrowserState(readFileSync(this.secretsFile), key)));
        if (parsed.success) return parsed.data.tokens;
      } catch {}
      return {};
    }
    const legacy = join(dirname(this.secretsFile), LEGACY_SECRETS_FILE);
    try {
      const parsed = secretsFileSchema.safeParse(JSON.parse(readFileSync(legacy, "utf8")));
      if (!parsed.success) return {};
      this.tokens = parsed.data.tokens;
      this.saveSecrets();
      rmSync(legacy, { force: true });
      return parsed.data.tokens;
    } catch {
      return {};
    }
  }

  private save(): void {
    if (!this.readable) {
      throw new WorkTaskError(500, "Saved work tasks file is unreadable; existing file left untouched.");
    }
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileAtomic(this.file, JSON.stringify(this.data, null, 2), { mode: 0o600 });
  }

  private saveSecrets(): void {
    mkdirSync(dirname(this.secretsFile), { recursive: true });
    const key = this.secretsKey(true)!;
    writeFileAtomic(
      this.secretsFile,
      encryptBrowserState(JSON.stringify({ version: 1, tokens: this.tokens }), key),
      { mode: 0o600 },
    );
  }

  jiraWebhookSecret(): string {
    let secret = this.tokens[JIRA_WEBHOOK_SLOT];
    if (!secret) {
      secret = randomBytes(24).toString("base64url");
      this.tokens[JIRA_WEBHOOK_SLOT] = secret;
      this.saveSecrets();
    }
    return secret;
  }

  rotateJiraWebhookSecret(): string {
    delete this.tokens[JIRA_WEBHOOK_SLOT];
    return this.jiraWebhookSecret();
  }

  jiraWebhookSecretMatches(candidate: string): boolean {
    const secret = this.tokens[JIRA_WEBHOOK_SLOT];
    if (!secret || !candidate) return false;
    return timingSafeEqual(secretDigest(secret), secretDigest(candidate));
  }

  private broadcastTask(task: AgentTask): void {
    this.emit?.({ kind: "work-task", groupId: task.roomId, task: structuredClone(task) });
  }

  private broadcastActivity(activity: TaskActivity): void {
    this.emit?.({
      kind: "work-task.activity",
      groupId: activity.roomId,
      taskId: activity.taskId,
      activity: structuredClone(activity),
    });
    if (this.activityListeners.size > 0) {
      const task = this.get(activity.taskId);
      if (task) {
        for (const listener of this.activityListeners) {
          try {
            listener(structuredClone(task), structuredClone(activity));
          } catch (err) {
            console.warn("[work-tasks] activity listener error:", err);
          }
        }
      }
    }
  }

  private recordActivity(
    task: AgentTask,
    input: {
      type: TaskActivityType;
      actor: WorkTaskActor;
      message: string;
      fromStatus?: AgentTaskStatus;
      toStatus?: AgentTaskStatus;
      durationMs?: number;
      costUsd?: number;
      tokens?: number;
      threadId?: string;
      at?: number;
    },
  ): TaskActivity {
    const activity: TaskActivity = {
      id: randomUUID(),
      taskId: task.id,
      roomId: task.roomId,
      type: input.type,
      actorType: input.actor.actorType,
      ...(input.actor.actorId ? { actorId: input.actor.actorId } : {}),
      ...(input.actor.actorName ? { actorName: input.actor.actorName } : {}),
      ...(input.actor.actorRole ? { actorRole: input.actor.actorRole } : {}),
      message: cleanText(input.message, 4000) || input.type,
      ...(input.fromStatus ? { fromStatus: input.fromStatus } : {}),
      ...(input.toStatus ? { toStatus: input.toStatus } : {}),
      ...(typeof input.durationMs === "number" && Number.isFinite(input.durationMs) ? { durationMs: input.durationMs } : {}),
      ...(typeof input.costUsd === "number" && Number.isFinite(input.costUsd) ? { costUsd: input.costUsd } : {}),
      ...(typeof input.tokens === "number" && Number.isFinite(input.tokens) ? { tokens: input.tokens } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      createdAt: input.at ?? this.now(),
    };
    this.data.activities.push(activity);
    // Bound per-task and total activity logs so disk usage stays bounded.
    const forTask = this.data.activities.filter((a) => a.taskId === task.id);
    if (forTask.length > MAX_ACTIVITIES_PER_TASK) {
      const dropId = forTask[0]!.id;
      const idx = this.data.activities.findIndex((a) => a.id === dropId);
      if (idx !== -1) this.data.activities.splice(idx, 1);
    }
    if (this.data.activities.length > MAX_TOTAL_ACTIVITIES) {
      this.data.activities.splice(0, this.data.activities.length - MAX_TOTAL_ACTIVITIES);
    }
    return activity;
  }

  private findIndex(idOrKey: string): number {
    const raw = idOrKey.trim();
    if (!raw) return -1;
    const upper = raw.toUpperCase();
    return this.data.tasks.findIndex((t) => t.id === raw || t.key.toUpperCase() === upper);
  }

  get(idOrKey: string): AgentTask | undefined {
    const idx = this.findIndex(idOrKey);
    return idx >= 0 ? structuredClone(this.data.tasks[idx]!) : undefined;
  }

  findByAssignmentId(assignmentId: string): AgentTask | undefined {
    const found = this.data.tasks.find((t) => t.assignmentId === assignmentId);
    return found ? structuredClone(found) : undefined;
  }

  findByThreadId(threadId: string): AgentTask | undefined {
    const matches = this.data.tasks.filter((t) => t.threadId === threadId || t.qaThreadId === threadId);
    if (!matches.length) return undefined;
    // Prefer active non-terminal tasks if multiple tasks ever shared a standing thread.
    const active = matches.find((t) => !["done", "cancelled"].includes(t.status)) ?? matches[matches.length - 1]!;
    return structuredClone(active);
  }

  findByJiraKey(issueKey: string): AgentTask | undefined {
    const upper = issueKey.trim().toUpperCase();
    const found = this.data.tasks.find(
      (t) =>
        t.jiraSync?.issueKey?.toUpperCase() === upper ||
        t.externalLinks?.some((l) => l.provider === "jira" && l.key?.toUpperCase() === upper),
    );
    return found ? structuredClone(found) : undefined;
  }

  list(filter: WorkTaskFilter = {}): AgentTask[] {
    const now = this.now();
    const q = filter.q?.trim().toLowerCase();
    const roleFilter = filter.assigneeRole?.trim().toLowerCase();
    return this.data.tasks
      .filter((task) => {
        if (filter.roomId && task.roomId !== filter.roomId) return false;
        if (filter.assigneeBotId && task.assigneeBotId !== filter.assigneeBotId) return false;
        if (roleFilter && !(task.assigneeRole ?? "").toLowerCase().includes(roleFilter)) return false;
        if (filter.status && task.status !== filter.status) return false;
        if (filter.type && task.type !== filter.type) return false;
        if (filter.priority && task.priority !== filter.priority) return false;
        if (filter.parentTaskId && !this.isChildOf(task, filter.parentTaskId)) return false;
        if (filter.needsUserAction && !task.needsUserAction) return false;
        if (filter.overdue) {
          if (task.dueAt === undefined || task.dueAt >= now || task.status === "done" || task.status === "cancelled") {
            return false;
          }
        }
        if (q) {
          const hay = `${task.key} ${task.title} ${task.description ?? ""} ${task.assigneeName ?? ""} ${(task.labels ?? []).join(" ")}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .map((t) => structuredClone(t));
  }

  subtasks(parentTaskId: string): AgentTask[] {
    return this.data.tasks.filter((t) => this.isChildOf(t, parentTaskId)).map((t) => structuredClone(t));
  }

  /** Whether a task is a subtask of the given one (named by id or key; parents are stored by id). */
  private isChildOf(task: AgentTask, parentRef: string): boolean {
    if (!task.parentTaskId) return false;
    const idx = this.findIndex(parentRef);
    return task.parentTaskId === (idx >= 0 ? this.data.tasks[idx]!.id : parentRef);
  }

  /** A subtask in steps of this task that is not finished (done or cancelled) yet, if any. */
  openStagedSubtask(parentRef: string): AgentTask | undefined {
    const open = this.data.tasks.find((t) => this.isChildOf(t, parentRef) && t.stages?.length && t.status !== "done" && t.status !== "cancelled");
    return open ? structuredClone(open) : undefined;
  }

  /** Called with a parent that lost a subtask (deleted or moved elsewhere): it may have nothing left to wait for. */
  subscribeParentRelease(listener: (parentId: string) => void): () => void {
    this.parentListeners.add(listener);
    return () => {
      this.parentListeners.delete(listener);
    };
  }

  private releaseParent(parentId: string | undefined): void {
    if (!parentId) return;
    for (const listener of this.parentListeners) {
      try {
        listener(parentId);
      } catch (err) {
        console.warn("[work-tasks] parent listener error:", err);
      }
    }
  }

  private validParentFor(task: AgentTask, parentRef: string): string {
    const parent = this.get(parentRef);
    if (!parent) throw new WorkTaskError(400, `Parent task "${parentRef}" not found.`);
    if (parent.id === task.id) throw new WorkTaskError(400, "Task cannot be its own parent.");
    if (parent.roomId !== task.roomId) {
      throw new WorkTaskError(400, "parentTaskId must reference a task in the same room.");
    }
    const seen = new Set<string>();
    for (let cursor: AgentTask | undefined = parent; cursor?.parentTaskId; ) {
      if (cursor.parentTaskId === task.id) {
        throw new WorkTaskError(400, `${parent.key} is a subtask of ${task.key}; it cannot become its parent.`);
      }
      if (seen.has(cursor.parentTaskId)) break;
      seen.add(cursor.parentTaskId);
      cursor = this.data.tasks.find((t) => t.id === cursor!.parentTaskId);
    }
    return parent.id;
  }

  hasUnfinishedSubtasks(parentTaskId: string): boolean {
    // A subtask in steps is finished only when its last step is approved (or it is cancelled): a step waiting for the
    // owner in review is not the end of it.
    return this.data.tasks.some(
      (t) =>
        this.isChildOf(t, parentTaskId) &&
        (t.stages?.length ? true : t.status !== "in-review") &&
        t.status !== "done" &&
        t.status !== "cancelled",
    );
  }

  activities(taskId: string): TaskActivity[] {
    return this.data.activities
      .filter((a) => a.taskId === taskId)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((a) => structuredClone(a));
  }

  create(
    input: CreateWorkTaskInput,
    actor: WorkTaskActor,
  ): { task: AgentTask; activities: TaskActivity[] } {
    if (actor.actorType === "agent" && !actor.isCoordinator) {
      // Workers can only create subtasks under an existing task assigned to them, or Coordinator/User creates tasks.
      const parent = input.parentTaskId ? this.get(input.parentTaskId) : undefined;
      if (!parent || parent.assigneeBotId !== actor.actorId) {
        throw new WorkTaskError(403, "Only User or Coordinator can create top-level tasks; workers can only create subtasks under their own active task.");
      }
    }
    const title = cleanText(input.title, 280);
    if (!title) throw new WorkTaskError(400, "Task title is required.");
    const roomId = cleanText(input.roomId, 128);
    if (!roomId) throw new WorkTaskError(400, "roomId is required.");

    const type: AgentTaskType = input.type && AGENT_TASK_TYPES.includes(input.type) ? input.type : input.parentTaskId ? "subtask" : "task";
    const priority: AgentTaskPriority =
      input.priority && AGENT_TASK_PRIORITIES.includes(input.priority) ? input.priority : "medium";
    const initialStatus: AgentTaskStatus =
      input.status && AGENT_TASK_STATUSES.includes(input.status)
        ? input.status
        : input.assigneeBotId
          ? "todo"
          : "backlog";

    // The parent is stored by its id, whichever way it was named (an agent may give its key).
    let parentId: string | undefined;
    if (input.parentTaskId) {
      const parent = this.get(input.parentTaskId);
      if (!parent || parent.roomId !== roomId) {
        throw new WorkTaskError(400, "parentTaskId must reference a task in the same room.");
      }
      parentId = parent.id;
    }
    const stages = cleanStages(input.stages);
    // A task in steps starts at the beginning: any later status would skip the owner's gate or have no wait to decide.
    if (stages.length && initialStatus !== "backlog" && initialStatus !== "todo") {
      throw new WorkTaskError(400, "A task in steps starts in Backlog or To do; it moves on by its runs and your decisions.");
    }

    this.data.seq += 1;
    const key = `${DEFAULT_KEY_PREFIX}-${this.data.seq}`;
    const now = this.now();
    const task: AgentTask = {
      id: randomUUID(),
      key,
      roomId,
      ...(parentId ? { parentTaskId: parentId } : {}),
      type,
      title,
      ...(input.description ? { description: cleanText(input.description, 20_000) } : {}),
      status: initialStatus,
      priority,
      ...(input.coordinatorBotId ? { coordinatorBotId: input.coordinatorBotId } : {}),
      ...(input.assigneeBotId ? { assigneeBotId: input.assigneeBotId } : {}),
      ...(input.assigneeName ? { assigneeName: cleanText(input.assigneeName, 120) } : {}),
      ...(input.assigneeRole ? { assigneeRole: cleanText(input.assigneeRole, 120) } : {}),
      ...(input.qaBotId ? { qaBotId: input.qaBotId } : {}),
      ...(typeof input.autoQa === "boolean" ? { autoQa: input.autoQa } : {}),
      ...(typeof input.budgetUsd === "number" && Number.isFinite(input.budgetUsd) && input.budgetUsd > 0
        ? { budgetUsd: input.budgetUsd }
        : {}),
      ...(stages.length ? { stages, stageIndex: 0 } : {}),
      reporterType: actor.actorType,
      ...(actor.actorId ? { reporterId: actor.actorId } : {}),
      ...(input.acceptanceCriteria?.length
        ? { acceptanceCriteria: input.acceptanceCriteria.map((c) => cleanText(c, 1000)).filter(Boolean) }
        : {}),
      ...(input.labels?.length ? { labels: input.labels.map((l) => cleanText(l, 80)).filter(Boolean) } : {}),
      ...(typeof input.dueAt === "number" && Number.isFinite(input.dueAt) ? { dueAt: input.dueAt } : {}),
      ...(typeof input.estimate === "number" && Number.isFinite(input.estimate) ? { estimate: input.estimate } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.assignmentId ? { assignmentId: input.assignmentId } : {}),
      ...(input.dependencies?.length ? { dependencies: [...new Set(input.dependencies)] } : {}),
      ...(input.blockedBy?.length ? { blockedBy: [...new Set(input.blockedBy)] } : {}),
      ...(input.externalLinks?.length ? { externalLinks: input.externalLinks } : {}),
      createdAt: now,
      ...(initialStatus === "in-progress" ? { startedAt: now } : {}),
      updatedAt: now,
      ...(initialStatus === "done" ? { completedAt: now } : {}),
    };

    const createdActs: TaskActivity[] = [];
    this.data.tasks.push(task);

    const who = actor.actorName || (actor.actorType === "user" ? "User" : "System");
    createdActs.push(
      this.recordActivity(task, {
        type: "created",
        actor,
        message: `${who} created ${task.key}: ${task.title}`,
        at: now,
      }),
    );

    if (task.assigneeBotId) {
      const target = task.assigneeName || task.assigneeBotId;
      createdActs.push(
        this.recordActivity(task, {
          type: "assigned",
          actor,
          message: `${who} assigned ${task.key} to ${target}${task.assigneeRole ? ` (${task.assigneeRole})` : ""}`,
          at: now,
        }),
      );
    }

    this.save();
    this.broadcastTask(task);
    for (const act of createdActs) this.broadcastActivity(act);
    this.onTaskMutated?.(structuredClone(task), "created");
    return { task: structuredClone(task), activities: createdActs.map((a) => structuredClone(a)) };
  }

  assign(
    idOrKey: string,
    assignee: {
      assigneeBotId: string;
      assigneeName?: string;
      assigneeRole?: string;
      qaBotId?: string;
      coordinatorBotId?: string;
      threadId?: string;
      assignmentId?: string;
    },
    actor: WorkTaskActor,
  ): AgentTask {
    if (actor.actorType === "agent" && !actor.isCoordinator) {
      throw new WorkTaskError(403, "Only User or Coordinator can assign or reassign tasks.");
    }
    const idx = this.findIndex(idOrKey);
    if (idx < 0) throw new WorkTaskError(404, `Task "${idOrKey}" not found.`);
    const task = this.data.tasks[idx]!;
    const now = this.now();

    // A step being worked on keeps its agent: stop it first (move it to Blocked), then give it to another one.
    if (task.assigneeBotId !== assignee.assigneeBotId) assertNoStepRunning(task);
    // A run started for the previous assignee no longer speaks for the task, and a step already begun by it is now
    // shared by two agents, whose earlier files may not all be found.
    if (task.assigneeBotId !== assignee.assigneeBotId) {
      task.stageRunId = undefined;
      if (task.stages?.length && task.stageStartedAt !== undefined) task.stageSplit = true;
    }
    task.assigneeBotId = assignee.assigneeBotId;
    if (assignee.assigneeName !== undefined) task.assigneeName = cleanText(assignee.assigneeName, 120);
    if (assignee.assigneeRole !== undefined) task.assigneeRole = cleanText(assignee.assigneeRole, 120);
    if (assignee.qaBotId !== undefined) task.qaBotId = assignee.qaBotId;
    if (assignee.coordinatorBotId !== undefined) task.coordinatorBotId = assignee.coordinatorBotId;
    if (assignee.threadId !== undefined) task.threadId = assignee.threadId;
    if (assignee.assignmentId !== undefined) task.assignmentId = assignee.assignmentId;
    if (task.status === "backlog") {
      task.status = "todo";
    }
    task.updatedAt = now;

    const who = actor.actorName || (actor.actorType === "user" ? "User" : "Coordinator");
    const target = task.assigneeName || task.assigneeBotId;
    const act = this.recordActivity(task, {
      type: "assigned",
      actor,
      message: `${who} assigned ${task.key} to ${target}${task.assigneeRole ? ` (${task.assigneeRole})` : ""}`,
      at: now,
    });

    this.save();
    this.broadcastTask(task);
    this.broadcastActivity(act);
    this.onTaskMutated?.(structuredClone(task), "assigned");
    return structuredClone(task);
  }

  transition(
    idOrKey: string,
    toStatus: AgentTaskStatus,
    actor: WorkTaskActor,
    options: {
      message?: string;
      needsUserAction?: boolean;
      needsUserReason?: string;
      activityType?: TaskActivityType;
      /** Set only by approving the last step of a task in steps: the one way such a task becomes Done. */
      stageApproval?: boolean;
    } = {},
  ): AgentTask {
    const idx = this.findIndex(idOrKey);
    if (idx < 0) throw new WorkTaskError(404, `Task "${idOrKey}" not found.`);
    const task = this.data.tasks[idx]!;
    const fromStatus = task.status;

    const check = canActorTransitionWorkTask(
      {
        actorType: actor.actorType,
        isCoordinator: actor.isCoordinator || (actor.actorId !== undefined && task.coordinatorBotId === actor.actorId),
        isQa: actorReviewsTask(actor, task),
        isAssignee: actor.actorId !== undefined && task.assigneeBotId === actor.actorId,
      },
      fromStatus,
      toStatus,
    );
    if (!check.ok) {
      throw new WorkTaskError(403, check.reason);
    }
    // A task in steps is finished only by approving its last step: not by an agent, a status menu or a Jira sync.
    if (toStatus === "done" && task.stages?.length && fromStatus !== toStatus && !options.stageApproval) {
      throw new WorkTaskError(409, `${task.key} is approved step by step in Deliverables: approve its last step, or remove its steps first.`);
    }
    // Whoever moves it (owner, agent, Jira): a parent is not done while a subtask in steps still has steps to go.
    if (toStatus === "done" && fromStatus !== toStatus) {
      const open = this.openStagedSubtask(task.id);
      if (open) throw new WorkTaskError(409, `${task.key} has a subtask in steps, ${open.key}, that is not finished yet.`);
    }

    if (fromStatus === toStatus) {
      if (options.message) {
        return this.addActivity(
          task.id,
          { type: options.activityType ?? "progress", message: options.message },
          actor,
        );
      }
      return structuredClone(task);
    }

    const now = this.now();
    task.status = toStatus;
    task.updatedAt = now;
    if (toStatus !== "in-progress") task.awaitingSubtasks = undefined;
    // Leaving review in any way ends the wait for the owner's decision on the current step, and the request to decide
    // goes with it (a new status may set a reason of its own below).
    if (fromStatus === "in-review") {
      if (task.stageAwaitingReview && options.needsUserAction === undefined) {
        task.needsUserAction = false;
        task.needsUserReason = undefined;
      }
      task.stageAwaitingReview = undefined;
      task.stageReviewId = undefined;
    }
    // Only a task that runs or has just been handed in has a run that may still speak for it: once the owner stops it
    // (Blocked, Failed, To do, Rework...), or it is finished or cancelled, what that run reports is ignored.
    if (toStatus !== "in-progress" && toStatus !== "in-review") task.stageRunId = undefined;
    if (toStatus === "in-progress" && task.startedAt === undefined) {
      task.startedAt = now;
    }
    if (toStatus === "done") {
      task.completedAt = now;
      task.needsUserAction = false;
      task.needsUserReason = undefined;
    } else if (toStatus === "rework" || toStatus === "in-progress" || toStatus === "todo") {
      task.completedAt = undefined;
      if (options.needsUserAction === undefined) {
        task.needsUserAction = false;
        task.needsUserReason = undefined;
      }
    }
    if (options.needsUserAction !== undefined) {
      task.needsUserAction = options.needsUserAction;
      task.needsUserReason = options.needsUserReason ? cleanText(options.needsUserReason, 1000) : undefined;
    } else if (toStatus === "blocked" || toStatus === "failed") {
      task.needsUserAction = true;
      if (options.message) task.needsUserReason = cleanText(options.message, 1000);
    }

    const who = actor.actorName || (actor.actorType === "user" ? "User" : "System");
    const defaultMsg =
      toStatus === "rework"
        ? `${who} requested Rework on ${task.key}`
        : `${who} moved ${task.key} from ${fromStatus} to ${toStatus}`;
    const activityType: TaskActivityType =
      options.activityType ??
      (toStatus === "blocked"
        ? "blocked"
        : toStatus === "failed"
          ? "error"
          : (fromStatus === "in-review" && (toStatus === "done" || toStatus === "rework"))
            ? "reviewed"
            : "status-changed");

    const act = this.recordActivity(task, {
      type: activityType,
      actor,
      fromStatus,
      toStatus,
      message: options.message ? `${defaultMsg}: ${options.message}` : defaultMsg,
      at: now,
    });

    this.save();
    this.broadcastTask(task);
    this.broadcastActivity(act);
    this.onTaskMutated?.(structuredClone(task), "status-changed");
    return structuredClone(task);
  }

  update(idOrKey: string, patch: UpdateWorkTaskInput, actor: WorkTaskActor): AgentTask {
    const idx = this.findIndex(idOrKey);
    if (idx < 0) throw new WorkTaskError(404, `Task "${idOrKey}" not found.`);
    const task = this.data.tasks[idx]!;
    const isCoordinator = Boolean(actor.isCoordinator || (actor.actorId && task.coordinatorBotId === actor.actorId));
    const isAssignee = Boolean(actor.actorId && task.assigneeBotId === actor.actorId);
    const isQa = actorReviewsTask(actor, task);

    if (actor.actorType === "agent" && !isCoordinator && !isAssignee && !isQa) {
      throw new WorkTaskError(403, "Workers can only update tasks assigned to them.");
    }
    const nextParentId =
      patch.parentTaskId === undefined || patch.parentTaskId === null
        ? patch.parentTaskId
        : this.validParentFor(task, patch.parentTaskId);

    // Steps are checked before anything else changes, so a refused change of steps leaves the whole task as it was.
    const stagesPlan = patch.stages === undefined ? undefined : this.planStages(task, patch.stages);

    if (patch.assigneeBotId !== undefined && patch.assigneeBotId !== task.assigneeBotId) {
      if (actor.actorType === "agent" && !isCoordinator) {
        throw new WorkTaskError(403, "Only User or Coordinator can change assignee.");
      }
      if (patch.assigneeBotId === null) {
        assertNoStepRunning(task);
        task.stageRunId = undefined;
        // As when it is given to another agent: the step begun by the one leaving may have files no longer found.
        if (task.stages?.length && task.stageStartedAt !== undefined) task.stageSplit = true;
        task.assigneeBotId = undefined;
        task.assigneeName = undefined;
        task.assigneeRole = undefined;
      } else {
        this.assign(
          task.id,
          {
            assigneeBotId: patch.assigneeBotId,
            assigneeName: patch.assigneeName ?? undefined,
            assigneeRole: patch.assigneeRole ?? undefined,
          },
          actor,
        );
      }
    }

    // Reload reference after potential assign() call
    const current = this.data.tasks[this.findIndex(task.id)]!;
    const fieldChanges: string[] = [];

    if (patch.title !== undefined) {
      const next = cleanText(patch.title, 280);
      if (!next) throw new WorkTaskError(400, "Task title cannot be empty.");
      if (next !== current.title) {
        current.title = next;
        fieldChanges.push("title");
      }
    }
    if (patch.description !== undefined) {
      current.description = cleanText(patch.description, 20_000) || undefined;
    }
    if (patch.type !== undefined && AGENT_TASK_TYPES.includes(patch.type)) {
      current.type = patch.type;
    }
    if (patch.priority !== undefined && AGENT_TASK_PRIORITIES.includes(patch.priority)) {
      if (patch.priority !== current.priority) {
        current.priority = patch.priority;
        fieldChanges.push(`priority=${patch.priority}`);
      }
    }
    let formerParent: string | undefined;
    if (nextParentId !== undefined) {
      if (current.parentTaskId && current.parentTaskId !== (nextParentId ?? undefined)) formerParent = current.parentTaskId;
      current.parentTaskId = nextParentId ?? undefined;
    }
    if (patch.coordinatorBotId !== undefined) current.coordinatorBotId = patch.coordinatorBotId ?? undefined;
    if (patch.qaBotId !== undefined) current.qaBotId = patch.qaBotId ?? undefined;
    if (patch.autoQa !== undefined) current.autoQa = patch.autoQa;
    if (patch.budgetUsd !== undefined) {
      current.budgetUsd =
        patch.budgetUsd !== null && Number.isFinite(patch.budgetUsd) && patch.budgetUsd > 0
          ? patch.budgetUsd
          : undefined;
      fieldChanges.push(current.budgetUsd ? `budget=$${current.budgetUsd}` : "budget=none");
    }
    if (stagesPlan) {
      if (stagesPlan.length) {
        current.stages = stagesPlan;
        current.stageIndex ??= 0;
      } else {
        current.stages = undefined;
        current.stageIndex = undefined;
        current.stageStartedAt = undefined;
        current.stageAwaitingReview = undefined;
        current.stageReviewId = undefined;
        current.stageRunId = undefined;
        current.stageFeedback = undefined;
        current.stageSplit = undefined;
      }
    }
    if (patch.acceptanceCriteria !== undefined) {
      current.acceptanceCriteria = patch.acceptanceCriteria.map((c) => cleanText(c, 1000)).filter(Boolean);
    }
    if (patch.labels !== undefined) {
      current.labels = patch.labels.map((l) => cleanText(l, 80)).filter(Boolean);
    }
    if (patch.dueAt !== undefined) current.dueAt = patch.dueAt ?? undefined;
    if (patch.estimate !== undefined) current.estimate = patch.estimate ?? undefined;
    if (patch.threadId !== undefined) current.threadId = patch.threadId ?? undefined;
    if (patch.assignmentId !== undefined) current.assignmentId = patch.assignmentId ?? undefined;
    if (patch.dependencies !== undefined) current.dependencies = [...new Set(patch.dependencies)];
    if (patch.blockedBy !== undefined) current.blockedBy = [...new Set(patch.blockedBy)];
    if (patch.externalLinks !== undefined) current.externalLinks = patch.externalLinks;
    if (patch.needsUserAction !== undefined) current.needsUserAction = patch.needsUserAction;
    if (patch.needsUserReason !== undefined) current.needsUserReason = patch.needsUserReason ?? undefined;
    if (patch.jiraSync !== undefined) current.jiraSync = patch.jiraSync ?? undefined;

    current.updatedAt = this.now();

    if (fieldChanges.length > 0) {
      const who = actor.actorName || (actor.actorType === "user" ? "User" : "Agent");
      const act = this.recordActivity(current, {
        type: "progress",
        actor,
        message: `${who} updated ${current.key} (${fieldChanges.join(", ")})`,
        at: current.updatedAt,
      });
      this.save();
      this.broadcastTask(current);
      this.broadcastActivity(act);
    } else {
      this.save();
      this.broadcastTask(current);
    }

    // The move to another parent is saved by now: the former parent is told even if the status change below is refused.
    try {
      if (patch.status !== undefined && patch.status !== current.status) {
        return this.transition(current.id, patch.status, actor, { message: patch.statusNote });
      }
      this.onTaskMutated?.(structuredClone(current), "updated");
      return structuredClone(current);
    } finally {
      this.releaseParent(formerParent);
    }
  }

  /** Where a task in steps stands: its current step, when work on it began, whether it waits for the owner. */
  setStage(
    idOrKey: string,
    patch: {
      stageIndex?: number;
      stageStartedAt?: number | null;
      stageAwaitingReview?: boolean;
      stageReviewId?: string | null;
      stageRunId?: string | null;
      stageFeedback?: string | null;
      stageSplit?: boolean | null;
    },
  ): AgentTask | undefined {
    const idx = this.findIndex(idOrKey);
    if (idx < 0) return undefined;
    const task = this.data.tasks[idx]!;
    if (!task.stages?.length) return structuredClone(task);
    if (patch.stageIndex !== undefined) {
      task.stageIndex = Math.min(Math.max(0, Math.floor(patch.stageIndex)), task.stages.length - 1);
    }
    if (patch.stageStartedAt !== undefined) task.stageStartedAt = patch.stageStartedAt ?? undefined;
    // A step that starts afresh has had one agent so far.
    if (patch.stageStartedAt === null) task.stageSplit = undefined;
    if (patch.stageAwaitingReview !== undefined) task.stageAwaitingReview = patch.stageAwaitingReview || undefined;
    if (patch.stageReviewId !== undefined) task.stageReviewId = patch.stageReviewId ?? undefined;
    if (patch.stageRunId !== undefined) task.stageRunId = patch.stageRunId ?? undefined;
    if (patch.stageFeedback !== undefined) task.stageFeedback = patch.stageFeedback ? cleanText(patch.stageFeedback, STAGE_FEEDBACK_MAX) : undefined;
    if (patch.stageSplit !== undefined) task.stageSplit = patch.stageSplit || undefined;
    task.updatedAt = this.now();
    this.save();
    this.broadcastTask(task);
    return structuredClone(task);
  }

  /** The steps a task would have after a change of its steps, or why it cannot change now. Changes nothing. */
  private planStages(current: AgentTask, input: unknown): AgentTaskStage[] {
    // Steps change only while nothing runs or waits on them: in review counts too (a step waits there, or a run handed
    // it in and is still finishing, or it is a task without steps that would have no wait to decide in). Never on a
    // finished task, and the steps already approved stay as they were approved.
    if (current.status === "in-progress" || current.status === "in-review" || current.stageAwaitingReview || current.stageRunId) {
      throw new WorkTaskError(409, `Change the steps of ${current.key} while it is not running or in review (move it to Rework or Blocked first).`);
    }
    if (current.status === "done") {
      throw new WorkTaskError(409, `${current.key} is done; reopen it before changing its steps.`);
    }
    const nextStages = cleanStages(input);
    const approvedCount = current.stages?.length ? (current.stageIndex ?? 0) : 0;
    if (nextStages.length && approvedCount >= nextStages.length) {
      throw new WorkTaskError(400, `${current.key} is already on step ${approvedCount + 1}; keep at least that many steps.`);
    }
    const approvedChanged = nextStages.length > 0 && current.stages?.slice(0, approvedCount).some((stage, i) =>
      stage.title !== nextStages[i]!.title || (stage.instructions ?? "") !== (nextStages[i]!.instructions ?? ""));
    if (approvedChanged) {
      throw new WorkTaskError(400, `The first ${approvedCount} step(s) of ${current.key} are already approved and cannot change.`);
    }
    return nextStages;
  }

  bindRuntime(
    idOrKey: string,
    binding: {
      threadId?: string;
      qaThreadId?: string;
      assignmentId?: string;
      coordinatorBotId?: string;
      reworkCount?: number;
      awaitingSubtasks?: boolean;
    },
  ): AgentTask | undefined {
    const idx = this.findIndex(idOrKey);
    if (idx < 0) return undefined;
    const task = this.data.tasks[idx]!;
    if (binding.threadId) task.threadId = binding.threadId;
    if (binding.qaThreadId) task.qaThreadId = binding.qaThreadId;
    if (binding.assignmentId) task.assignmentId = binding.assignmentId;
    if (binding.coordinatorBotId && !task.coordinatorBotId) task.coordinatorBotId = binding.coordinatorBotId;
    if (typeof binding.reworkCount === "number" && Number.isFinite(binding.reworkCount)) {
      task.reworkCount = Math.max(0, Math.floor(binding.reworkCount));
    }
    if (binding.awaitingSubtasks !== undefined) {
      task.awaitingSubtasks = binding.awaitingSubtasks || undefined;
    }
    task.updatedAt = this.now();
    this.save();
    this.broadcastTask(task);
    return structuredClone(task);
  }

  recordUsage(
    idOrKey: string,
    delta: {
      inputTokens: number;
      outputTokens: number;
      cachedInputTokens?: number;
      costUsd: number;
      model?: string;
      botId?: string;
      botName?: string;
      threadId?: string;
      durationMs?: number;
    },
  ): { task: AgentTask; exceededNow: boolean } | undefined {
    const idx = this.findIndex(idOrKey);
    if (idx < 0) return undefined;
    const task = this.data.tasks[idx]!;
    const wasOver = isTaskOverBudget(task);
    const now = this.now();
    const prev = task.usage ?? {
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      costUsd: 0,
      turns: 0,
    };
    const addIn = Math.max(0, Math.round(delta.inputTokens || 0));
    const addOut = Math.max(0, Math.round(delta.outputTokens || 0));
    const addCached = Math.max(0, Math.round(delta.cachedInputTokens || 0));
    const addCost = Math.max(0, Number.isFinite(delta.costUsd) ? delta.costUsd : 0);

    task.usage = {
      inputTokens: prev.inputTokens + addIn,
      outputTokens: prev.outputTokens + addOut,
      cachedInputTokens: prev.cachedInputTokens + addCached,
      costUsd: Number((prev.costUsd + addCost).toFixed(6)),
      turns: prev.turns + 1,
      ...(delta.model ? { lastModel: delta.model } : prev.lastModel ? { lastModel: prev.lastModel } : {}),
      lastUpdatedAt: now,
    };
    task.updatedAt = now;

    const exceededNow = !wasOver && isTaskOverBudget(task);
    let exceededAct: TaskActivity | undefined;
    if (exceededNow && task.budgetUsd !== undefined) {
      const reason = `Task budget exceeded ($${task.usage.costUsd.toFixed(4)} / $${task.budgetUsd.toFixed(2)})`;
      task.needsUserAction = true;
      task.needsUserReason = reason;
      exceededAct = this.recordActivity(task, {
        type: "budget-exceeded",
        actor: {
          actorType: "system",
          actorId: delta.botId,
          actorName: delta.botName || "Budget Guard",
        },
        message: reason,
        costUsd: task.usage.costUsd,
        tokens: task.usage.inputTokens + task.usage.outputTokens,
        threadId: delta.threadId ?? task.threadId,
        durationMs: delta.durationMs,
        at: now,
      });
    }

    this.save();
    this.broadcastTask(task);
    if (exceededAct) this.broadcastActivity(exceededAct);
    return { task: structuredClone(task), exceededNow };
  }

  listRoomTimeline(roomId: string, limit = 150): RoomTimelineEvent[] {
    const taskById = new Map(this.data.tasks.filter((t) => t.roomId === roomId).map((t) => [t.id, t]));
    const items: RoomTimelineEvent[] = [];
    for (let i = this.data.activities.length - 1; i >= 0 && items.length < limit; i--) {
      const act = this.data.activities[i]!;
      if (act.roomId !== roomId) continue;
      const task = taskById.get(act.taskId);
      items.push({
        ...structuredClone(act),
        taskKey: task?.key ?? act.taskId.slice(0, 8),
        taskTitle: task?.title ?? "",
        taskStatus: task?.status ?? act.toStatus ?? "todo",
        ...(task?.assigneeBotId ? { assigneeBotId: task.assigneeBotId } : {}),
      });
    }
    return items;
  }

  addActivity(
    idOrKey: string,
    input: {
      type?: TaskActivityType;
      message: string;
      durationMs?: number;
      costUsd?: number;
      tokens?: number;
      threadId?: string;
    },
    actor: WorkTaskActor,
  ): AgentTask {
    const idx = this.findIndex(idOrKey);
    if (idx < 0) throw new WorkTaskError(404, `Task "${idOrKey}" not found.`);
    const task = this.data.tasks[idx]!;
    if (actor.actorType === "agent") {
      const isAllowed =
        actor.isCoordinator ||
        actor.isQa ||
        (actor.actorId !== undefined && task.assigneeBotId === actor.actorId) ||
        (actor.actorId !== undefined && task.coordinatorBotId === actor.actorId);
      if (!isAllowed) {
        throw new WorkTaskError(403, "Workers can only add comments or progress to tasks assigned to them.");
      }
    }
    const msg = cleanText(input.message, 4000);
    if (!msg) throw new WorkTaskError(400, "Activity message is required.");
    const now = this.now();
    task.updatedAt = now;
    const act = this.recordActivity(task, {
      type: input.type ?? "comment",
      actor,
      message: msg,
      durationMs: input.durationMs,
      costUsd: input.costUsd,
      tokens: input.tokens,
      threadId: input.threadId,
      at: now,
    });
    this.save();
    this.broadcastTask(task);
    this.broadcastActivity(act);
    if (act.type === "comment" || act.type === "progress" || act.type === "reviewed") {
      this.onTaskMutated?.(structuredClone(task), act.type);
    }
    return structuredClone(task);
  }

  addEvidence(
    idOrKey: string,
    input: { type: AgentTaskEvidenceType; label: string; value: string },
    actor: WorkTaskActor,
  ): AgentTask {
    const idx = this.findIndex(idOrKey);
    if (idx < 0) throw new WorkTaskError(404, `Task "${idOrKey}" not found.`);
    const task = this.data.tasks[idx]!;
    if (actor.actorType === "agent") {
      const isAllowed =
        actor.isCoordinator ||
        actor.isQa ||
        (actor.actorId !== undefined && task.assigneeBotId === actor.actorId);
      if (!isAllowed) {
        throw new WorkTaskError(403, "Workers can only attach evidence to tasks assigned to them.");
      }
    }
    const label = cleanText(input.label, 240);
    const value = cleanText(input.value, 4000);
    if (!label || !value) throw new WorkTaskError(400, "Evidence label and value are required.");
    const now = this.now();
    const item: AgentTaskEvidence = {
      id: randomUUID(),
      type: input.type,
      label,
      value,
      createdAt: now,
      ...(actor.actorType === "agent" && actor.actorId ? { createdByBotId: actor.actorId } : {}),
    };
    task.evidence = [...(task.evidence ?? []), item];
    task.updatedAt = now;
    const who = actor.actorName || (actor.actorType === "user" ? "User" : "Agent");
    const act = this.recordActivity(task, {
      type: "evidence-added",
      actor,
      message: `${who} added ${input.type} evidence: ${label} (${value})`,
      at: now,
    });
    this.save();
    this.broadcastTask(task);
    this.broadcastActivity(act);
    return structuredClone(task);
  }

  setJiraSyncState(
    idOrKey: string,
    jiraSync: AgentTaskJiraSync,
    link?: AgentTaskExternalLink,
    activityNote?: string,
  ): AgentTask | undefined {
    const idx = this.findIndex(idOrKey);
    if (idx < 0) return undefined;
    const task = this.data.tasks[idx]!;
    task.jiraSync = { ...task.jiraSync, ...jiraSync };
    if (link) {
      const rest = (task.externalLinks ?? []).filter(
        (existing) => !(existing.provider === "jira" && existing.key === link.key),
      );
      task.externalLinks = [...rest, link];
    }
    const now = this.now();
    task.updatedAt = now;
    let act: TaskActivity | null = null;
    if (activityNote) {
      act = this.recordActivity(task, {
        type: "jira-synced",
        actor: { actorType: "system", actorName: "Jira Sync" },
        message: activityNote,
        at: now,
      });
    }
    this.save();
    this.broadcastTask(task);
    if (act) this.broadcastActivity(act);
    return structuredClone(task);
  }

  delete(idOrKey: string, actor: WorkTaskActor): boolean {
    if (actor.actorType === "agent" && !actor.isCoordinator) {
      throw new WorkTaskError(403, "Only User or Coordinator can delete a task.");
    }
    const idx = this.findIndex(idOrKey);
    if (idx < 0) return false;
    const [removed] = this.data.tasks.splice(idx, 1);
    this.data.activities = this.data.activities.filter((a) => a.taskId !== removed!.id);
    const now = this.now();
    const detached: Array<{ task: AgentTask; activity: TaskActivity }> = [];
    for (const child of this.data.tasks) {
      if (child.parentTaskId !== removed!.id) continue;
      child.parentTaskId = removed!.parentTaskId;
      if (!child.parentTaskId && child.type === "subtask") child.type = "task";
      child.updatedAt = now;
      const activity = this.recordActivity(child, {
        type: "progress",
        actor,
        message: child.parentTaskId
          ? `Parent ${removed!.key} was deleted; moved under ${this.get(child.parentTaskId)?.key ?? child.parentTaskId}`
          : `Parent ${removed!.key} was deleted; ${child.key} is now a standalone task`,
        at: now,
      });
      detached.push({ task: child, activity });
    }
    this.save();
    this.emit?.({ kind: "work-task.deleted", groupId: removed!.roomId, taskId: removed!.id });
    for (const { task, activity } of detached) {
      this.broadcastTask(task);
      this.broadcastActivity(activity);
    }
    this.releaseParent(removed!.parentTaskId);
    return true;
  }

  getRoomJiraConfig(roomId: string): RoomJiraPublicConfig {
    const stored = this.data.jiraConfigs?.[roomId];
    const token = this.tokens[roomId];
    return {
      enabled: stored?.enabled ?? false,
      baseUrl: stored?.baseUrl ?? "",
      email: stored?.email ?? "",
      hasApiToken: Boolean(token),
      projectKey: stored?.projectKey ?? "",
      issueType: stored?.issueType ?? "Task",
      ...(stored?.assigneeCustomFieldId ? { assigneeCustomFieldId: stored.assigneeCustomFieldId } : {}),
      statusMap: stored?.statusMap ?? {},
      autoSync: stored?.autoSync ?? true,
      ...(stored?.lastSyncedAt ? { lastSyncedAt: stored.lastSyncedAt } : {}),
      ...(stored?.lastError ? { lastError: stored.lastError } : {}),
    };
  }

  getRoomJiraSecrets(roomId: string): { config: RoomJiraStoredConfig | undefined; apiToken: string | undefined } {
    return {
      config: this.data.jiraConfigs?.[roomId] ? structuredClone(this.data.jiraConfigs[roomId]!) : undefined,
      apiToken: this.tokens[roomId],
    };
  }

  saveRoomJiraConfig(
    roomId: string,
    input: Partial<RoomJiraStoredConfig> & { apiToken?: string | null },
  ): RoomJiraPublicConfig {
    const existing = this.data.jiraConfigs?.[roomId];
    const baseUrl = input.baseUrl !== undefined ? normalizeJiraBaseUrl(input.baseUrl) : (existing?.baseUrl ?? "");
    const email = (input.email ?? existing?.email ?? "").trim();
    const accountChanged =
      existing !== undefined &&
      (baseUrl.toLowerCase() !== existing.baseUrl.toLowerCase() || email.toLowerCase() !== existing.email.toLowerCase());
    const next: RoomJiraStoredConfig = {
      enabled: input.enabled ?? existing?.enabled ?? false,
      baseUrl,
      email,
      projectKey: (input.projectKey ?? existing?.projectKey ?? "").trim().toUpperCase(),
      issueType: (input.issueType ?? existing?.issueType ?? "Task").trim() || "Task",
      ...(input.assigneeCustomFieldId !== undefined
        ? input.assigneeCustomFieldId.trim()
          ? { assigneeCustomFieldId: input.assigneeCustomFieldId.trim() }
          : {}
        : existing?.assigneeCustomFieldId
          ? { assigneeCustomFieldId: existing.assigneeCustomFieldId }
          : {}),
      statusMap: input.statusMap ?? existing?.statusMap ?? {},
      autoSync: input.autoSync ?? existing?.autoSync ?? true,
      ...(input.lastSyncedAt !== undefined
        ? { lastSyncedAt: input.lastSyncedAt }
        : existing?.lastSyncedAt
          ? { lastSyncedAt: existing.lastSyncedAt }
          : {}),
      ...(input.lastError !== undefined
        ? input.lastError
          ? { lastError: input.lastError }
          : {}
        : existing?.lastError
          ? { lastError: existing.lastError }
          : {}),
    };
    this.data.jiraConfigs = { ...this.data.jiraConfigs, [roomId]: next };
    this.save();

    if (input.apiToken !== undefined) {
      if (input.apiToken === null || input.apiToken === "") {
        delete this.tokens[roomId];
      } else {
        this.tokens[roomId] = input.apiToken.trim();
      }
      this.saveSecrets();
    } else if (accountChanged && this.tokens[roomId]) {
      delete this.tokens[roomId];
      this.saveSecrets();
    }
    return this.getRoomJiraConfig(roomId);
  }

  private defaultTelegramConfig(): TelegramBridgeStoredConfig {
    return {
      enabled: false,
      allowedChatIds: [],
      notifyOnBlocked: true,
      notifyOnBudgetExceeded: true,
      notifyOnDone: true,
      notifyOnRework: true,
      allowRemoteActions: true,
    };
  }

  getTelegramConfig(): TelegramBridgePublicConfig {
    const stored = this.data.telegramConfig ?? this.defaultTelegramConfig();
    return {
      enabled: stored.enabled,
      hasBotToken: Boolean(this.tokens.__telegram_bot__),
      ...(stored.botUsername ? { botUsername: stored.botUsername } : {}),
      allowedChatIds: [...stored.allowedChatIds],
      notifyOnBlocked: stored.notifyOnBlocked,
      notifyOnBudgetExceeded: stored.notifyOnBudgetExceeded,
      notifyOnDone: stored.notifyOnDone,
      notifyOnRework: stored.notifyOnRework,
      allowRemoteActions: stored.allowRemoteActions,
      ...(stored.lastPollAt ? { lastPollAt: stored.lastPollAt } : {}),
      ...(stored.lastError ? { lastError: stored.lastError } : {}),
    };
  }

  getTelegramSecrets(): { config: TelegramBridgeStoredConfig; botToken?: string } {
    const stored = this.data.telegramConfig ?? this.defaultTelegramConfig();
    return {
      config: structuredClone(stored),
      ...(this.tokens.__telegram_bot__ ? { botToken: this.tokens.__telegram_bot__ } : {}),
    };
  }

  saveTelegramConfig(
    input: Partial<TelegramBridgeStoredConfig> & { botToken?: string | null },
  ): TelegramBridgePublicConfig {
    const existing = this.data.telegramConfig ?? this.defaultTelegramConfig();
    const cleanedChats = input.allowedChatIds !== undefined
      ? [...new Set(input.allowedChatIds.map((id) => id.trim()).filter(Boolean))]
      : existing.allowedChatIds;
    const next: TelegramBridgeStoredConfig = {
      enabled: input.enabled ?? existing.enabled,
      ...(input.botUsername !== undefined
        ? input.botUsername.trim()
          ? { botUsername: input.botUsername.trim() }
          : {}
        : existing.botUsername
          ? { botUsername: existing.botUsername }
          : {}),
      allowedChatIds: cleanedChats,
      notifyOnBlocked: input.notifyOnBlocked ?? existing.notifyOnBlocked,
      notifyOnBudgetExceeded: input.notifyOnBudgetExceeded ?? existing.notifyOnBudgetExceeded,
      notifyOnDone: input.notifyOnDone ?? existing.notifyOnDone,
      notifyOnRework: input.notifyOnRework ?? existing.notifyOnRework,
      allowRemoteActions: input.allowRemoteActions ?? existing.allowRemoteActions,
      ...(input.lastPollAt !== undefined
        ? { lastPollAt: input.lastPollAt }
        : existing.lastPollAt
          ? { lastPollAt: existing.lastPollAt }
          : {}),
      ...(input.lastError !== undefined
        ? input.lastError
          ? { lastError: input.lastError }
          : {}
        : existing.lastError
          ? { lastError: existing.lastError }
          : {}),
    };
    this.data.telegramConfig = next;
    this.save();

    if (input.botToken !== undefined) {
      if (input.botToken === null || input.botToken === "") {
        delete this.tokens.__telegram_bot__;
      } else {
        this.tokens.__telegram_bot__ = input.botToken.trim();
      }
      this.saveSecrets();
    }
    return this.getTelegramConfig();
  }

  /** Evaluates Telegram Bridge control-plane commands (`/tasks`, `/task`, `/blocked`, `/status`). */
  formatTelegramCommand(
    rawCommand: string,
    rooms: readonly { id: string; name: string }[],
    roomId?: string,
  ): { ok: boolean; command: string; text: string; data?: unknown } {
    const trimmed = rawCommand.trim();
    const parts = trimmed.split(/\s+/);
    const cmd = (parts[0] ?? "").toLowerCase();
    const arg = parts.slice(1).join(" ").trim();
    const targetRooms = roomId ? rooms.filter((r) => r.id === roomId) : rooms;
    const roomTasks = (rid: string) => this.list({ roomId: rid });
    const latestActivityLine = (taskId: string) => {
      const acts = this.activities(taskId);
      const last = acts.at(-1);
      return last?.message ?? "";
    };
    const statusLabel = (status: AgentTaskStatus): string => {
      const map: Record<AgentTaskStatus, string> = {
        backlog: "Backlog",
        todo: "To Do",
        "in-progress": "In Progress",
        blocked: "Blocked",
        "in-review": "In Review",
        rework: "Rework",
        done: "Done",
        failed: "Failed",
        cancelled: "Cancelled",
      };
      return map[status];
    };

    if (cmd === "/task" && arg) {
      const task = this.get(arg);
      if (!task) {
        return { ok: false, command: cmd, text: `Task "${arg}" not found.` };
      }
      const acts = this.activities(task.id).slice(-5);
      const lines = [
        `${task.key}: ${task.title}`,
        `Trạng thái: ${statusLabel(task.status)} | Priority: ${task.priority} | Type: ${task.type}`,
        `Phụ trách: ${task.assigneeName ?? "Chưa gán"}${task.assigneeRole ? ` (${task.assigneeRole})` : ""}`,
        ...(task.needsUserAction && task.needsUserReason ? [`Cần xử lý: ${task.needsUserReason}`] : []),
        ...(task.jiraSync?.issueKey ? [`Jira: ${task.jiraSync.issueKey}`] : []),
        ...(acts.length ? ["", "Hoạt động gần nhất:", ...acts.map((a) => `- ${a.message}`)] : []),
      ];
      return { ok: true, command: cmd, text: lines.join("\n"), data: { task, activities: acts } };
    }

    if (cmd === "/blocked") {
      const blocked = this.list(roomId ? { roomId } : {}).filter(
        (t) => t.status === "blocked" || t.status === "failed",
      );
      if (!blocked.length) {
        return { ok: true, command: cmd, text: "Không có Task nào đang bị Blocked hoặc Failed.", data: { tasks: [] } };
      }
      const lines = [
        `Danh sách Task Blocked / Failed (${blocked.length}):`,
        ...blocked.map((t) => {
          const reason = t.needsUserReason || latestActivityLine(t.id);
          return `- ${t.key} [${statusLabel(t.status)}] ${t.title} (${t.assigneeName ?? "Unassigned"})${reason ? `\n  Chờ: ${reason}` : ""}`;
        }),
      ];
      return { ok: true, command: cmd, text: lines.join("\n"), data: { tasks: blocked } };
    }

    if (cmd === "/tasks") {
      const list = this.list(roomId ? { roomId } : {}).filter((t) => {
        if (!arg) return true;
        const needle = arg.toLowerCase();
        return (
          (t.assigneeName ?? "").toLowerCase().includes(needle) ||
          (t.assigneeBotId ?? "").toLowerCase() === needle ||
          (t.assigneeRole ?? "").toLowerCase().includes(needle)
        );
      });
      if (!list.length) {
        return {
          ok: true,
          command: cmd,
          text: arg ? `Không tìm thấy Task nào cho "${arg}".` : "Chưa có Task nào.",
          data: { tasks: [] },
        };
      }
      const lines = [
        arg ? `Tasks của ${arg} (${list.length}):` : `Tất cả Tasks (${list.length}):`,
        ...list.map(
          (t) =>
            `- ${t.key} [${statusLabel(t.status)}] ${t.title} — ${t.assigneeName ?? "Unassigned"}${t.assigneeRole ? ` (${t.assigneeRole})` : ""}`,
        ),
      ];
      return { ok: true, command: cmd, text: lines.join("\n"), data: { tasks: list } };
    }

    if (cmd === "/status" || cmd === "") {
      const sections: string[] = [];
      for (const room of targetRooms) {
        const tasks = roomTasks(room.id).filter((t) => t.status !== "cancelled");
        if (!tasks.length && targetRooms.length > 1) continue;
        const byAgent = new Map<string, AgentTask[]>();
        for (const task of tasks) {
          const agentLabel = task.assigneeName || task.assigneeBotId || "Unassigned";
          const arr = byAgent.get(agentLabel) ?? [];
          arr.push(task);
          byAgent.set(agentLabel, arr);
        }
        const roomLines: string[] = [room.name];
        if (!byAgent.size) {
          roomLines.push("- Chưa có Task nào.");
        } else {
          for (const [agentName, agentTasks] of byAgent) {
            roomLines.push("");
            roomLines.push(agentName);
            for (const task of agentTasks) {
              roomLines.push(`- ${task.key}: ${statusLabel(task.status)}`);
              const note = task.status === "blocked" && task.needsUserReason
                ? `Chờ: ${task.needsUserReason}`
                : latestActivityLine(task.id)
                  ? `Hoạt động: ${latestActivityLine(task.id)}`
                  : "";
              if (note) roomLines.push(`- ${note}`);
            }
          }
        }
        sections.push(roomLines.join("\n"));
      }
      return {
        ok: true,
        command: "/status",
        text: sections.join("\n\n") || "Không có dữ liệu dự án.",
        data: { rooms: targetRooms.map((r) => ({ room: r, tasks: roomTasks(r.id) })) },
      };
    }

    return {
      ok: false,
      command: cmd,
      text: "Lệnh không hợp lệ. Hỗ trợ: /tasks, /tasks <Agent>, /task <KEY>, /blocked, /status",
    };
  }
}

