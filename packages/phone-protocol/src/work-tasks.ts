export type AgentTaskType = "epic" | "task" | "subtask" | "bug";

export type AgentTaskStatus =
  | "backlog"
  | "todo"
  | "in-progress"
  | "blocked"
  | "in-review"
  | "rework"
  | "done"
  | "failed"
  | "cancelled";

export type AgentTaskPriority = "lowest" | "low" | "medium" | "high" | "highest";

export type AgentTaskExternalProvider = "jira" | "github" | "other";

export interface AgentTaskExternalLink {
  provider: AgentTaskExternalProvider;
  key?: string;
  url: string;
}

export type AgentTaskEvidenceType = "file" | "commit" | "test" | "url" | "message";

export interface AgentTaskEvidence {
  id: string;
  type: AgentTaskEvidenceType;
  label: string;
  value: string;
  createdAt: number;
  createdByBotId?: string;
}

export interface AgentTaskJiraSync {
  issueKey?: string;
  issueId?: string;
  projectKey?: string;
  lastSyncedAt?: number;
  lastError?: string;
  lastSyncedFingerprint?: string;
  lastRemoteUpdatedAt?: number;
  lastSyncDirection?: "push" | "pull";
}

export interface AgentTaskUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  costUsd: number;
  turns: number;
  lastModel?: string;
  lastUpdatedAt?: number;
}

/** One step of a task the owner approves before the next one starts (a rough storyboard before the detailed design). */
export interface AgentTaskStage {
  title: string;
  /** What this step should produce, in the owner's words. */
  instructions?: string;
}

export const MAX_TASK_STAGES = 10;

export interface AgentTask {
  id: string;
  key: string;
  roomId: string;
  parentTaskId?: string;
  type: AgentTaskType;
  title: string;
  description?: string;
  status: AgentTaskStatus;
  priority: AgentTaskPriority;
  coordinatorBotId?: string;
  assigneeBotId?: string;
  assigneeName?: string;
  assigneeRole?: string;
  qaBotId?: string;
  autoQa?: boolean;
  qaThreadId?: string;
  reworkCount?: number;
  /** The assignee finished its own turn and the task now waits for its subtasks before review. */
  awaitingSubtasks?: boolean;
  /** Steps the owner approves one by one; with stages, the owner's review replaces Auto-QA. */
  stages?: AgentTaskStage[];
  /** The step being worked on or waiting for review (0-based). */
  stageIndex?: number;
  /** When work on the current step began: files changed since then belong to it. */
  stageStartedAt?: number;
  /** The current step's run finished and the task waits for the owner's decision. */
  stageAwaitingReview?: boolean;
  /** Names one wait for the owner: a decision made on an earlier wait (another window, an old page) is refused. */
  stageReviewId?: string;
  /** Names the run working on the current step: what an earlier run reports when it ends is ignored. */
  stageRunId?: string;
  /** The owner's comments for the step being done again, kept until that run is handed in. */
  stageFeedback?: string;
  /** The current step was worked on by more than one agent (it was given to another one mid-way): files of the earlier
   * agent may not be listed, so the step waits for a decision on the whole step. */
  stageSplit?: boolean;
  budgetUsd?: number;
  usage?: AgentTaskUsage;
  reporterType: "user" | "agent" | "system";
  reporterId?: string;
  acceptanceCriteria?: string[];
  labels?: string[];
  dueAt?: number;
  estimate?: number;
  threadId?: string;
  assignmentId?: string;
  dependencies?: string[];
  blockedBy?: string[];
  externalLinks?: AgentTaskExternalLink[];
  evidence?: AgentTaskEvidence[];
  needsUserAction?: boolean;
  needsUserReason?: string;
  jiraSync?: AgentTaskJiraSync;
  createdAt: number;
  startedAt?: number;
  updatedAt: number;
  completedAt?: number;
}

export type TaskActivityType =
  | "created"
  | "assigned"
  | "dispatched"
  | "status-changed"
  | "progress"
  | "comment"
  | "evidence-added"
  | "blocked"
  | "reviewed"
  | "jira-synced"
  | "budget-exceeded"
  | "error";

export interface TaskActivity {
  id: string;
  taskId: string;
  roomId: string;
  type: TaskActivityType;
  actorType: "user" | "agent" | "system";
  actorId?: string;
  actorName?: string;
  actorRole?: string;
  message: string;
  fromStatus?: AgentTaskStatus;
  toStatus?: AgentTaskStatus;
  durationMs?: number;
  costUsd?: number;
  tokens?: number;
  threadId?: string;
  createdAt: number;
}

export interface RoomTimelineEvent extends TaskActivity {
  taskKey: string;
  taskTitle: string;
  taskStatus: AgentTaskStatus;
  assigneeBotId?: string;
}

export interface RoomJiraPublicConfig {
  enabled: boolean;
  baseUrl: string;
  email: string;
  hasApiToken: boolean;
  projectKey: string;
  issueType: string;
  assigneeCustomFieldId?: string;
  statusMap: Partial<Record<AgentTaskStatus, string>>;
  autoSync: boolean;
  lastSyncedAt?: number;
  lastError?: string;
}

export interface TelegramBridgePublicConfig {
  enabled: boolean;
  hasBotToken: boolean;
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

export type WorkTaskActorRole = "user" | "coordinator" | "qa" | "worker" | "observer";

export const AGENT_TASK_TYPES: readonly AgentTaskType[] = ["epic", "task", "subtask", "bug"];
export const AGENT_TASK_STATUSES: readonly AgentTaskStatus[] = [
  "backlog",
  "todo",
  "in-progress",
  "blocked",
  "in-review",
  "rework",
  "done",
  "failed",
  "cancelled",
];
export const AGENT_TASK_PRIORITIES: readonly AgentTaskPriority[] = ["lowest", "low", "medium", "high", "highest"];

export const BOARD_COLUMNS: readonly AgentTaskStatus[] = [
  "backlog",
  "todo",
  "in-progress",
  "blocked",
  "in-review",
  "done",
];

/** Canonical Jira-style workflow transitions enforced on server and UI. */
export const WORK_TASK_TRANSITIONS: Readonly<Record<AgentTaskStatus, readonly AgentTaskStatus[]>> = {
  backlog: ["todo", "cancelled"],
  todo: ["in-progress", "blocked", "backlog", "cancelled"],
  "in-progress": ["blocked", "in-review", "failed", "cancelled"],
  blocked: ["todo", "in-progress", "failed", "cancelled"],
  "in-review": ["rework", "done", "failed", "cancelled"],
  rework: ["in-progress", "blocked", "cancelled"],
  done: ["rework"],
  failed: ["todo", "rework", "in-progress", "cancelled"],
  cancelled: ["backlog", "todo"],
};

export function canTransitionWorkTask(from: AgentTaskStatus, to: AgentTaskStatus): boolean {
  if (from === to) return true;
  return WORK_TASK_TRANSITIONS[from]?.includes(to) ?? false;
}

/** Shortest chain of allowed transitions from `from` to `to`, never passing through Failed or Cancelled on the way. */
export function workflowPath(from: AgentTaskStatus, to: AgentTaskStatus): AgentTaskStatus[] | null {
  if (from === to) return [];
  const previous = new Map<AgentTaskStatus, AgentTaskStatus>();
  const queue: AgentTaskStatus[] = [from];
  while (queue.length) {
    const current = queue.shift()!;
    for (const next of WORK_TASK_TRANSITIONS[current] ?? []) {
      if (next === from || previous.has(next)) continue;
      previous.set(next, current);
      if (next === to) {
        const path: AgentTaskStatus[] = [];
        for (let step: AgentTaskStatus | undefined = to; step && step !== from; step = previous.get(step)) path.unshift(step);
        return path;
      }
      if (next !== "failed" && next !== "cancelled") queue.push(next);
    }
  }
  return null;
}

const QA_ROLE_PATTERN = /\b(qa|quality assurance|reviewer|tester|auditor)\b/i;

/** A bot reviews a task when it is the task's chosen QA bot, or, with none chosen, when its role (title) is a QA role. */
export function isQaBot(
  bot: { id: string; name?: string | null; title?: string | null } | null | undefined,
  task?: Pick<AgentTask, "qaBotId"> | null,
): boolean {
  if (!bot) return false;
  if (task?.qaBotId) return task.qaBotId === bot.id;
  return QA_ROLE_PATTERN.test(bot.title ?? "");
}

export interface ActorTransitionContext {
  actorType: "user" | "agent" | "system";
  isCoordinator?: boolean;
  isQa?: boolean;
  isAssignee?: boolean;
}

export function canActorTransitionWorkTask(
  ctx: ActorTransitionContext,
  from: AgentTaskStatus,
  to: AgentTaskStatus,
): { ok: true } | { ok: false; reason: string } {
  if (from === to) return { ok: true };
  if (!canTransitionWorkTask(from, to)) {
    return {
      ok: false,
      reason: `Workflow transition "${from}" -> "${to}" is not allowed.`,
    };
  }
  if (ctx.actorType === "user" || ctx.actorType === "system") {
    return { ok: true };
  }
  if (ctx.isCoordinator) {
    return { ok: true };
  }
  // Workers cannot self-approve their own tasks as Done.
  if (ctx.isQa && ctx.isAssignee && from === "in-review" && (to === "done" || to === "rework")) {
    return { ok: false, reason: "QA cannot review a task it worked on; another QA or the Coordinator must review it." };
  }
  if (to === "done") {
    if (ctx.isQa && from === "in-review") return { ok: true };
    return {
      ok: false,
      reason: "Only QA or Coordinator can move a task from In Review to Done.",
    };
  }
  if (to === "rework" && from === "in-review") {
    if (ctx.isQa) return { ok: true };
    return {
      ok: false,
      reason: "Only QA or Coordinator can request Rework from In Review.",
    };
  }
  if (from === "done") {
    return {
      ok: false,
      reason: "Only Coordinator, QA, or the user can reopen a completed task.",
    };
  }
  if (!ctx.isAssignee) {
    if (ctx.isQa && from === "in-review") {
      return {
        ok: false,
        reason: `QA cannot move a task from "${from}" to "${to}".`,
      };
    }
    return {
      ok: false,
      reason: "Workers can only update tasks assigned to them.",
    };
  }
  const workerTargets: ReadonlySet<AgentTaskStatus> = new Set([
    "in-progress",
    "blocked",
    "in-review",
    "failed",
  ]);
  if (!workerTargets.has(to)) {
    return {
      ok: false,
      reason: `Assigned workers cannot move a task to "${to}".`,
    };
  }
  return { ok: true };
}

/** Which Kanban column visually hosts a task's status (keeps 6-column layout while surfacing Rework/Failed). */
export function boardColumnForStatus(status: AgentTaskStatus): AgentTaskStatus {
  if (status === "rework") return "todo";
  if (status === "failed") return "blocked";
  if (status === "cancelled") return "done";
  return status;
}

export interface AgentWorkloadSummary {
  botId: string;
  name: string;
  role?: string;
  total: number;
  inProgress: number;
  blocked: number;
  inReview: number;
  failed: number;
  busy: boolean;
  hasNoTasks: boolean;
  hasFailures: boolean;
}

export function isTaskOverBudget(task: Pick<AgentTask, "budgetUsd" | "usage">): boolean {
  return (
    typeof task.budgetUsd === "number" &&
    Number.isFinite(task.budgetUsd) &&
    task.budgetUsd > 0 &&
    (task.usage?.costUsd ?? 0) >= task.budgetUsd
  );
}

export interface RoomWorkTaskOverview {
  total: number;
  backlog: number;
  todo: number;
  inProgress: number;
  blocked: number;
  inReview: number;
  rework: number;
  done: number;
  failed: number;
  cancelled: number;
  overdue: number;
  waitingQa: number;
  totalCostUsd: number;
  totalTokens: number;
  overBudget: number;
  byAgent: AgentWorkloadSummary[];
}

export function computeRoomTaskOverview(
  tasks: readonly AgentTask[],
  members: readonly { id: string; name: string; title?: string; busy?: boolean }[],
  now = Date.now(),
): RoomWorkTaskOverview {
  const counts: Record<AgentTaskStatus, number> = {
    backlog: 0,
    todo: 0,
    "in-progress": 0,
    blocked: 0,
    "in-review": 0,
    rework: 0,
    done: 0,
    failed: 0,
    cancelled: 0,
  };
  let overdue = 0;
  let totalCostUsd = 0;
  let totalTokens = 0;
  let overBudget = 0;
  const agentBuckets = new Map<string, AgentWorkloadSummary>();

  for (const member of members) {
    agentBuckets.set(member.id, {
      botId: member.id,
      name: member.name,
      ...(member.title ? { role: member.title } : {}),
      total: 0,
      inProgress: 0,
      blocked: 0,
      inReview: 0,
      failed: 0,
      busy: Boolean(member.busy),
      hasNoTasks: true,
      hasFailures: false,
    });
  }

  for (const task of tasks) {
    counts[task.status] = (counts[task.status] ?? 0) + 1;
    if (task.usage) {
      totalCostUsd += task.usage.costUsd;
      totalTokens += task.usage.inputTokens + task.usage.outputTokens;
    }
    if (isTaskOverBudget(task)) {
      overBudget += 1;
    }
    if (
      task.dueAt !== undefined &&
      task.dueAt < now &&
      task.status !== "done" &&
      task.status !== "cancelled"
    ) {
      overdue += 1;
    }
    if (task.assigneeBotId) {
      let bucket = agentBuckets.get(task.assigneeBotId);
      if (!bucket) {
        bucket = {
          botId: task.assigneeBotId,
          name: task.assigneeName ?? task.assigneeBotId,
          ...(task.assigneeRole ? { role: task.assigneeRole } : {}),
          total: 0,
          inProgress: 0,
          blocked: 0,
          inReview: 0,
          failed: 0,
          busy: false,
          hasNoTasks: true,
          hasFailures: false,
        };
        agentBuckets.set(task.assigneeBotId, bucket);
      }
      if (task.status !== "cancelled") {
        bucket.total += 1;
        bucket.hasNoTasks = false;
      }
      if (task.status === "in-progress") bucket.inProgress += 1;
      else if (task.status === "blocked") bucket.blocked += 1;
      else if (task.status === "in-review") bucket.inReview += 1;
      else if (task.status === "failed") {
        bucket.failed += 1;
        bucket.hasFailures = true;
      }
    }
  }

  return {
    total: tasks.length,
    backlog: counts.backlog,
    todo: counts.todo,
    inProgress: counts["in-progress"],
    blocked: counts.blocked,
    inReview: counts["in-review"],
    rework: counts.rework,
    done: counts.done,
    failed: counts.failed,
    cancelled: counts.cancelled,
    overdue,
    waitingQa: counts["in-review"],
    totalCostUsd,
    totalTokens,
    overBudget,
    byAgent: [...agentBuckets.values()],
  };
}

/** A file a room member produced: in its own folder, the room's folder, a task's folder, or attached in the room chat. */
export type DeliverableKind = "image" | "video" | "audio" | "document" | "other";
export type DeliverableSource = "agent-folder" | "room-folder" | "task-folder" | "chat-attachment";
export type DeliverableDecision = "approved" | "rejected" | "changes_requested";
/** `revised`: the file changed after the last decision, so it waits for a new one. */
export type DeliverableStatus = "pending" | DeliverableDecision | "revised";

export interface DeliverableReview {
  decision: DeliverableDecision;
  comment?: string;
  decidedAt: number;
  decidedBy: string;
  /** The file's modification time when the decision was made. */
  fileModifiedAt: number;
  /** Its size then; a file saved again at the same size and time is the rare case this cannot tell apart. */
  fileBytes?: number;
  /** The wait of a step the decision was made in: a step counts only the decisions made in its current wait. */
  stageReviewId?: string;
}

export interface DeliverableItem {
  /** Opaque: the file is only ever reached through this id, never by path. */
  id: string;
  roomId: string;
  botId?: string;
  botName?: string;
  name: string;
  /** Where it is, for people: relative to its folder. */
  location: string;
  source: DeliverableSource;
  taskId?: string;
  taskKey?: string;
  /** A task folder's own thread: feedback on its files goes there, where the agent works in that folder. */
  threadId?: string;
  kind: DeliverableKind;
  /** Plain text, markdown or code that can be shown as text. */
  textual: boolean;
  bytes: number;
  modifiedAt: number;
  status: DeliverableStatus;
  history: DeliverableReview[];
  /** Also attached in the room chat by its agent. */
  sharedInChat?: boolean;
  /** The step of a task in steps this file belongs to, while that step waits for the owner's review. */
  stage?: DeliverableStageRef;
}

export interface DeliverableStageRef {
  taskId: string;
  taskKey: string;
  /** The wait this file is reviewed in; decisions send it back so a stale one is refused. */
  reviewId: string;
  /** 0-based. */
  index: number;
  count: number;
  title: string;
}

/** A step of a task in steps that waits for the owner, with how far the owner got through its files. */
export type StageIncompleteReason = "large" | "unreadable" | "hidden" | "reassigned" | "agent-left" | "missing";

export interface StageGateView extends DeliverableStageRef {
  taskTitle: string;
  /** False when the step's files may not all be listed (a big folder, files this viewer cannot see): the step then
   * waits for a decision on the whole step instead of moving on by itself. */
  complete: boolean;
  /** Why not every file may be listed, when complete is false, so the owner can tell what to do about it. */
  incomplete?: StageIncompleteReason;
  files: number;
  approved: number;
  waiting: number;
  sentBack: number;
}

export const DELIVERABLE_DECISIONS: readonly DeliverableDecision[] = ["approved", "rejected", "changes_requested"];
