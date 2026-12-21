import { randomUUID } from "node:crypto";
import type { CoordinateBotsCall, HandoffView } from "./coordinator.ts";
import { isQaBot, isTaskOverBudget, type AgentTask } from "../shared/work-tasks.ts";
import { chiefLevel } from "./chief-level.ts";
import type { BotRecord, GroupRecord, Store } from "./store.ts";
import type { JiraSyncService } from "./work-tasks-jira.ts";
import { STAGE_FEEDBACK_MAX, WorkTaskError, type WorkTaskActor, type WorkTaskStore } from "./work-tasks.ts";
import { currentStage, isStagedTask, stagePromptLines, type StagedTask } from "./work-task-stages.ts";

export const MAX_AUTO_REWORK_LOOPS = 3;

export interface WorkTaskDispatchResult {
  ok: boolean;
  threadId?: string;
  botId?: string;
  botName?: string;
  error?: string;
}

export interface WorkTaskDispatcher {
  dispatchToBot: (params: {
    botId: string;
    roomId: string;
    existingThreadId?: string;
    threadTitle: string;
    prompt: string;
    onSettled?: (outcome: { ok: boolean; text: string }) => void;
  }) => Promise<WorkTaskDispatchResult>;
}

function botActor(bot: BotRecord | null | undefined, fallbackId: string, roomDefaultResponderId?: string): WorkTaskActor {
  if (!bot) {
    return { actorType: "agent", actorId: fallbackId, actorName: fallbackId, actorRole: "Worker" };
  }
  const isCoordinator = chiefLevel(bot) || roomDefaultResponderId === bot.id;
  const isQa = isQaBot(bot);
  const actorRole = bot.title?.trim() || (isCoordinator ? "Coordinator" : isQa ? "QA" : "Worker");
  return {
    actorType: "agent",
    actorId: bot.id,
    actorName: bot.name,
    actorRole,
    isCoordinator,
    isQa,
  };
}

function triggerAutoJira(workTasks: WorkTaskStore, jira: JiraSyncService | undefined, task: AgentTask | undefined): void {
  if (!jira || !task) return;
  const cfg = workTasks.getRoomJiraConfig(task.roomId);
  if (!cfg.enabled || !cfg.autoSync) return;
  if (!task.jiraSync?.issueKey) {
    jira.maybeAutoCreateIssue(task.id);
    return;
  }
  void jira.syncTaskToJira(task.id).catch((err) => {
    console.warn(`[work-tasks] Jira auto-sync failed for ${task.key}:`, err instanceof Error ? err.message : err);
  });
}

function markAwaitingSubtasks(workTasks: WorkTaskStore, task: AgentTask, workerName: string, threadId?: string): void {
  workTasks.bindRuntime(task.id, { awaitingSubtasks: true });
  workTasks.addActivity(
    task.id,
    {
      type: "progress",
      message: `${workerName} finished its part of ${task.key}; waiting on subtasks before review`,
      ...(threadId ? { threadId } : {}),
    },
    { actorType: "system", actorName: "Runtime" },
  );
}

const STAGE_GATE: WorkTaskActor = { actorType: "system", actorName: "Stage gate" };

/** The runs of each task in this process (by task id): attempts still waiting for the agent or running, the newest
 * one the agent accepted, and the attempt that moved the task to In Progress. Numbers grow with each attempt. */
interface TaskRuns {
  /** Attempts waiting for the agent or running: the step run's id for a run of a step, null for a plain run. */
  live: Map<number, string | null>;
  accepted: number;
  movedBy?: number;
  /** Dispatches whose answer from the agent has not come back yet. */
  pending: number;
}
const taskRuns = new Map<string, TaskRuns>();
let runSeq = 0;
function runsOf(taskId: string): TaskRuns {
  let runs = taskRuns.get(taskId);
  if (!runs) {
    runs = { live: new Map(), accepted: -1, pending: 0 };
    taskRuns.set(taskId, runs);
  }
  return runs;
}
/** Forgets a task's runs once nothing can report about them any more (no attempt running, no answer outstanding). */
function forgetIdle(taskId: string, runs: TaskRuns): void {
  if (runs.live.size === 0 && runs.pending === 0 && taskRuns.get(taskId) === runs) taskRuns.delete(taskId);
}

/** How many tasks have run bookkeeping kept in this process (for tests). */
export function trackedRunCount(): number {
  return taskRuns.size;
}

/** Whether an attempt is still waiting or running and still speaks for the task: a run of a step that no longer owns
 * the step (the owner stopped it, or removed the steps) does not. */
function stillLive(runs: TaskRuns, seq: number, task: AgentTask | undefined): boolean {
  // An attempt older than the newest accepted one has been replaced, whatever it still does.
  if (!runs.live.has(seq) || seq < runs.accepted) return false;
  const stepRunId = runs.live.get(seq);
  return stepRunId === null || task?.stageRunId === stepRunId;
}

/** A step's run ended: the task waits in review for the owner, instead of going to Auto-QA. */
export function submitStageForReview(
  workTasks: WorkTaskStore,
  jira: JiraSyncService | undefined,
  task: StagedTask,
  worker: WorkTaskActor,
): AgentTask {
  const { index, stage, count } = currentStage(task);
  let current: AgentTask = task;
  if (current.status === "in-progress") {
    current = workTasks.transition(task.id, "in-review", worker, {
      message: `${worker.actorName ?? "The agent"} finished step ${index + 1}/${count} "${stage.title}" of ${task.key}`,
    });
  }
  if (current.status !== "in-review") return current;
  // A new wait, with a name of its own: decisions made for an earlier wait are refused from now on.
  workTasks.setStage(current.id, { stageAwaitingReview: true, stageReviewId: randomUUID(), stageRunId: null, stageFeedback: null });
  const reason = `Step ${index + 1}/${count} "${stage.title}" is waiting for your review in Deliverables`;
  const waiting = workTasks.update(current.id, { needsUserAction: true, needsUserReason: reason }, STAGE_GATE);
  workTasks.addActivity(current.id, { type: "progress", message: reason }, STAGE_GATE);
  triggerAutoJira(workTasks, jira, waiting);
  return workTasks.get(current.id) ?? waiting;
}

interface StageDeps {
  workTasks: WorkTaskStore;
  jira?: JiraSyncService;
  group: (id: string) => GroupRecord | undefined;
  botLookup: (id: string) => BotRecord | undefined;
  dispatcher?: WorkTaskDispatcher;
}

function waitingStage(workTasks: WorkTaskStore, taskId: string, reviewId: string | undefined): StagedTask {
  const task = workTasks.get(taskId);
  if (!task) throw new WorkTaskError(404, `Task "${taskId}" not found.`);
  if (!isStagedTask(task)) throw new WorkTaskError(400, `${task.key} is not a task in steps.`);
  if (task.status !== "in-review" || !task.stageAwaitingReview) {
    throw new WorkTaskError(409, `No step of ${task.key} is waiting for review right now.`, "stage-moved");
  }
  // A decision is for the wait the owner looked at; a later wait (the next step, or the same step done again) is not it.
  if (reviewId !== undefined && reviewId !== task.stageReviewId) {
    throw new WorkTaskError(409, `The step of ${task.key} you decided on has moved on since you looked at it. Look again.`, "stage-moved");
  }
  return task;
}

/** What a run of a task in steps reports when it ends, if it is still the run working on the current step: handed in
 * for the owner's review, or marked failed for the owner to run again. Whatever an earlier run reports is ignored. */
export function finishStageRun(
  workTasks: WorkTaskStore,
  jira: JiraSyncService | undefined,
  taskId: string,
  runId: string,
  outcome: { ok: boolean; text: string },
  worker: WorkTaskActor,
): void {
  const latest = workTasks.get(taskId);
  if (!isStagedTask(latest) || latest.stageRunId !== runId) return;
  const handedIn = latest.status === "in-progress" || (latest.status === "in-review" && !latest.stageAwaitingReview);
  if (!outcome.ok) {
    workTasks.setStage(latest.id, { stageRunId: null });
    if (!handedIn && !["todo", "rework", "blocked"].includes(latest.status)) return;
    const reason = (outcome.text || "Agent run failed").slice(0, 400);
    const failed = workTasks.transition(latest.id, "failed", { actorType: "system", actorName: "Runtime" }, {
      message: reason, needsUserAction: true, needsUserReason: reason, activityType: "error",
    });
    triggerAutoJira(workTasks, jira, failed);
    return;
  }
  if (workTasks.hasUnfinishedSubtasks(latest.id)) {
    workTasks.setStage(latest.id, { stageRunId: null });
    if (latest.status === "in-progress") markAwaitingSubtasks(workTasks, latest, worker.actorName ?? "The agent");
    return;
  }
  if (handedIn) submitStageForReview(workTasks, jira, latest, worker);
  else workTasks.setStage(latest.id, { stageRunId: null });
}

/** Runs the task's current step (after an approval moved it on, or to do it again); a refusal (budget, a removed
 * agent) leaves the task for the owner with the reason. */
async function runStage(deps: StageDeps, task: AgentTask, actor: WorkTaskActor, options: { reworkReason?: string; dispatchMessage: string }) {
  if (!deps.dispatcher) {
    flagStageForOwner(deps.workTasks, task.id, "The task runtime is not available; press Run to continue.");
    return { dispatched: false, error: "dispatcher_unavailable" };
  }
  try {
    // A dispatch the agent refused leaves the task Failed with the reason (dispatchWorkTaskRun does that), and the
    // owner's comments stay with the task for the next run.
    const run = await dispatchWorkTaskRun({ ...deps, dispatcher: deps.dispatcher, taskId: task.id, actor, ...options });
    return { dispatched: run.ok, ...(run.error ? { error: run.error } : {}) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    flagStageForOwner(deps.workTasks, task.id, `The next run could not start: ${message}`);
    return { dispatched: false, error: message };
  }
}

function flagStageForOwner(workTasks: WorkTaskStore, taskId: string, reason: string): void {
  workTasks.update(taskId, { needsUserAction: true, needsUserReason: reason }, STAGE_GATE);
}

/** The owner approves the waiting step: the next step starts by itself, or the task is done after the last one. */
export async function approveTaskStage(
  params: StageDeps & { taskId: string; actor: WorkTaskActor; note?: string; reviewId?: string },
): Promise<{ task: AgentTask; outcome: "advanced" | "done"; dispatched?: boolean; error?: string }> {
  const { workTasks, jira, actor, note } = params;
  const task = waitingStage(workTasks, params.taskId, params.reviewId);
  const { index, stage, count, last } = currentStage(task);
  const approved = `Step ${index + 1}/${count} "${stage.title}" approved${note ? ` (${note})` : ""}`;
  if (last && workTasks.hasUnfinishedSubtasks(task.id)) {
    throw new WorkTaskError(409, `${task.key} still has unfinished subtasks; it can be finished once they are done.`);
  }
  if (last) {
    const done = workTasks.transition(task.id, "done", actor, { message: `${approved}; every step is done`, stageApproval: true });
    triggerAutoJira(workTasks, jira, done);
    return { task: done, outcome: "done" };
  }
  const next = task.stages[index + 1]!;
  const moved = workTasks.transition(task.id, "rework", actor, {
    message: `${approved}; step ${index + 2}/${count} "${next.title}" starts`,
    activityType: "reviewed",
  });
  workTasks.setStage(moved.id, { stageIndex: index + 1, stageStartedAt: null });
  const run = await runStage(params, moved, actor, {
    dispatchMessage: `Step ${index + 2}/${count} "${next.title}" of ${task.key} dispatched to ${task.assigneeName ?? task.assigneeBotId ?? "its agent"}`,
  });
  return { task: workTasks.get(task.id) ?? moved, outcome: "advanced", ...run };
}

/** The owner sends the waiting step back: the agent does the same step again, with the owner's comments. */
export async function reworkTaskStage(
  params: StageDeps & { taskId: string; actor: WorkTaskActor; feedback: string; reviewId?: string },
): Promise<{ task: AgentTask; dispatched?: boolean; error?: string }> {
  const { workTasks, actor } = params;
  const full = params.feedback.trim();
  if (!full) throw new WorkTaskError(400, "Say what should change in this step.");
  // One limit for the run now and for a run later: what does not fit is named, not lost silently.
  const cutNote = "\n(Comments cut here; the rest is with each file in Deliverables.)";
  const feedback = full.length > STAGE_FEEDBACK_MAX ? `${full.slice(0, STAGE_FEEDBACK_MAX - cutNote.length)}${cutNote}` : full;
  const task = waitingStage(workTasks, params.taskId, params.reviewId);
  const { index, stage, count } = currentStage(task);
  // Kept with the task until the step is handed in again, so a run that cannot start now still gets them later.
  workTasks.setStage(task.id, { stageFeedback: feedback });
  const moved = workTasks.transition(task.id, "rework", actor, {
    message: `Step ${index + 1}/${count} "${stage.title}" sent back: ${feedback.slice(0, 600)}`,
    activityType: "reviewed",
  });
  const run = await runStage(params, moved, actor, {
    reworkReason: feedback,
    dispatchMessage: `Step ${index + 1}/${count} "${stage.title}" of ${task.key} sent back to ${task.assigneeName ?? task.assigneeBotId ?? "its agent"}`,
  });
  return { task: workTasks.get(task.id) ?? moved, ...run };
}

interface RollUpDeps {
  workTasks: WorkTaskStore;
  jira?: JiraSyncService;
  group: (id: string) => GroupRecord | undefined;
  botLookup: (id: string) => BotRecord | undefined;
  dispatcher?: WorkTaskDispatcher;
}

/** Moves a parent whose assignee already finished to In Review once its last subtask is finished. */
export async function maybeRollUpParentTask(params: RollUpDeps & { childTaskId: string }): Promise<AgentTask | undefined> {
  const child = params.workTasks.get(params.childTaskId);
  if (!child?.parentTaskId) return undefined;
  return rollUpParent(params, child.parentTaskId);
}

/** A parent waiting for its subtasks goes to review once none is left unfinished. */
export async function rollUpParent(params: RollUpDeps, parentId: string): Promise<AgentTask | undefined> {
  const { workTasks, jira, dispatcher } = params;
  const parent = workTasks.get(parentId);
  if (!parent || parent.status !== "in-progress" || !parent.awaitingSubtasks) return undefined;
  // A parent in steps that runs again now hands its step in when that run ends.
  if (isStagedTask(parent) && parent.stageRunId) return undefined;
  if (workTasks.hasUnfinishedSubtasks(parent.id)) return undefined;
  const reviewed = workTasks.transition(
    parent.id,
    "in-review",
    { actorType: "system", actorName: "Runtime" },
    { message: `All subtasks of ${parent.key} are finished` },
  );
  if (isStagedTask(reviewed)) return submitStageForReview(workTasks, jira, reviewed, { actorType: "system", actorName: "Runtime" });
  triggerAutoJira(workTasks, jira, reviewed);
  if (dispatcher) {
    await maybeTriggerAutoQaReview({ ...params, taskId: reviewed.id });
  }
  return reviewed;
}

const ROLL_UP_CHILD_STATUSES: ReadonlySet<string> = new Set(["in-review", "done", "cancelled"]);

export function installParentTaskRollUp(deps: RollUpDeps): () => void {
  // A parent whose last open subtask was deleted or moved elsewhere has nothing left to wait for either.
  const offRelease = deps.workTasks.subscribeParentRelease((parentId) => {
    queueMicrotask(() => {
      rollUpParent(deps, parentId).catch((err) => {
        console.warn(`[work-tasks] parent roll-up failed for ${parentId}:`, err instanceof Error ? err.message : err);
      });
    });
  });
  const offActivity = deps.workTasks.subscribeActivity((task, activity) => {
    if (!task.parentTaskId || !activity.toStatus || !ROLL_UP_CHILD_STATUSES.has(activity.toStatus)) return;
    queueMicrotask(() => {
      maybeRollUpParentTask({ ...deps, childTaskId: task.id }).catch((err) => {
        console.warn(`[work-tasks] parent roll-up failed for ${task.key}:`, err instanceof Error ? err.message : err);
      });
    });
  });
  return () => {
    offRelease();
    offActivity();
  };
}

export function resolveQaBotForTask(
  task: AgentTask,
  room: GroupRecord | undefined,
  botLookup: (id: string) => BotRecord | undefined,
): BotRecord | undefined {
  if (task.qaBotId) {
    const explicit = botLookup(task.qaBotId);
    if (explicit && explicit.id !== task.assigneeBotId) return explicit;
  }
  if (!room) return undefined;
  for (const id of room.memberIds) {
    if (id === task.assigneeBotId) continue;
    const member = botLookup(id);
    if (member && isQaBot(member, task)) return member;
  }
  return undefined;
}

export function buildWorkTaskPrompt(task: AgentTask, extraPrompt?: string, reworkReason?: string): string {
  const lines: string[] = [
    `[Work Task ${task.key}] ${task.title}`,
    `Priority: ${task.priority} | Type: ${task.type}`,
  ];
  if (task.description?.trim()) {
    lines.push("", "Description:", task.description.trim());
  }
  if (task.acceptanceCriteria?.length) {
    lines.push("", "Acceptance Criteria:", ...task.acceptanceCriteria.map((c, idx) => `${idx + 1}. ${c}`));
  }
  if (isStagedTask(task)) lines.push(...stagePromptLines(task));
  if (reworkReason?.trim()) {
    const heading = isStagedTask(task) ? "The owner's feedback on this step (address every point):" : "QA Rework Feedback (address all points):";
    lines.push("", heading, reworkReason.trim());
  }
  if (extraPrompt?.trim()) {
    lines.push("", "Additional Instructions:", extraPrompt.trim());
  }
  lines.push(
    "",
    isStagedTask(task)
      ? `You may attach evidence using work task tools (taskId: "${task.key}"), but leave its status alone.`
      : `When finished, attach concrete evidence using work task tools (taskId: "${task.key}") and move status to "in-review".`,
  );
  return lines.join("\n");
}

export function buildQaReviewPrompt(task: AgentTask, workerSummary?: string): string {
  const lines: string[] = [
    `[Auto-QA Review for ${task.key}] ${task.title}`,
    `Assigned worker: ${task.assigneeName ?? task.assigneeBotId ?? "Unknown"}`,
  ];
  if (task.description?.trim()) {
    lines.push("", "Task Description:", task.description.trim());
  }
  if (task.acceptanceCriteria?.length) {
    lines.push("", "Acceptance Criteria to Verify:", ...task.acceptanceCriteria.map((c, idx) => `${idx + 1}. ${c}`));
  }
  if (task.evidence?.length) {
    lines.push(
      "",
      "Submitted Evidence:",
      ...task.evidence.slice(-8).map((ev) => `- [${ev.type}] ${ev.label}: ${ev.value}`),
    );
  }
  if (workerSummary?.trim()) {
    lines.push("", "Worker Final Output:", workerSummary.trim().slice(0, 2000));
  }
  lines.push(
    "",
    `Verify the work against every acceptance criterion. Update task "${task.key}" via work task tools:`,
    `- If everything passes, set status to "done" with a brief verification note.`,
    `- If anything fails or is missing, set status to "rework" with clear, actionable feedback in statusNote.`,
  );
  return lines.join("\n");
}

export async function maybeTriggerAutoQaReview(params: {
  workTasks: WorkTaskStore;
  jira?: JiraSyncService;
  group: (id: string) => GroupRecord | undefined;
  botLookup: (id: string) => BotRecord | undefined;
  dispatcher?: WorkTaskDispatcher;
  taskId: string;
  workerSummary?: string;
  force?: boolean;
}): Promise<{ dispatched: boolean; qaBotId?: string; qaBotName?: string; threadId?: string; reason?: string }> {
  const { workTasks, jira, group, botLookup, dispatcher, taskId, workerSummary, force } = params;
  if (!dispatcher) return { dispatched: false, reason: "dispatcher_unavailable" };
  const task = workTasks.get(taskId);
  if (!task) return { dispatched: false, reason: "not_found" };
  if (task.status !== "in-review") return { dispatched: false, reason: "not_in_review" };
  // A task in steps is reviewed by the owner, step by step.
  if (isStagedTask(task)) return { dispatched: false, reason: "reviewed_by_owner" };
  if (!force && task.autoQa === false) return { dispatched: false, reason: "auto_qa_disabled" };
  if (!force && isTaskOverBudget(task)) return { dispatched: false, reason: "budget_exceeded" };

  const room = group(task.roomId);
  const qaBot = resolveQaBotForTask(task, room, botLookup);
  if (!qaBot) return { dispatched: false, reason: "no_qa_bot" };

  const prompt = buildQaReviewPrompt(task, workerSummary);
  const startedAt = Date.now();
  const result = await dispatcher.dispatchToBot({
    botId: qaBot.id,
    roomId: task.roomId,
    existingThreadId: task.qaThreadId,
    threadTitle: `QA · ${task.key}: ${task.title}`,
    prompt,
    onSettled: (outcome) => {
      const latest = workTasks.get(task.id);
      if (!latest) return;
      const durationMs = Date.now() - startedAt;
      if (!outcome.ok && latest.status === "in-review") {
        workTasks.addActivity(
          latest.id,
          {
            type: "error",
            message: `Auto-QA review by ${qaBot.name} failed: ${outcome.text.slice(0, 600)}`,
            durationMs,
            threadId: latest.qaThreadId,
          },
          { actorType: "system", actorName: "Auto-QA" },
        );
      }
    },
  });

  if (!result.ok) {
    workTasks.addActivity(
      task.id,
      {
        type: "error",
        message: `Auto-QA dispatch to ${qaBot.name} failed: ${result.error ?? "unknown error"}`,
      },
      { actorType: "system", actorName: "Auto-QA" },
    );
    return { dispatched: false, qaBotId: qaBot.id, qaBotName: qaBot.name, reason: result.error };
  }

  if (result.threadId) {
    workTasks.bindRuntime(task.id, { qaThreadId: result.threadId });
  }
  workTasks.addActivity(
    task.id,
    {
      type: "dispatched",
      message: `Auto-QA review dispatched to ${qaBot.name}`,
      threadId: result.threadId,
    },
    { actorType: "system", actorName: "Auto-QA", actorRole: "QA" },
  );
  triggerAutoJira(workTasks, jira, workTasks.get(task.id));
  return { dispatched: true, qaBotId: qaBot.id, qaBotName: qaBot.name, threadId: result.threadId };
}

export async function maybeTriggerAutoRework(params: {
  workTasks: WorkTaskStore;
  jira?: JiraSyncService;
  group: (id: string) => GroupRecord | undefined;
  botLookup: (id: string) => BotRecord | undefined;
  dispatcher?: WorkTaskDispatcher;
  taskId: string;
  reason?: string;
}): Promise<{ dispatched: boolean; reworkCount?: number; threadId?: string; reason?: string }> {
  const { workTasks, jira, group, botLookup, dispatcher, taskId, reason } = params;
  if (!dispatcher) return { dispatched: false, reason: "dispatcher_unavailable" };
  const task = workTasks.get(taskId);
  if (!task) return { dispatched: false, reason: "not_found" };
  if (task.status !== "rework") return { dispatched: false, reason: "not_rework" };
  if (isStagedTask(task)) return { dispatched: false, reason: "reviewed_by_owner" };
  if (task.autoQa === false) return { dispatched: false, reason: "auto_qa_disabled" };
  if (!task.assigneeBotId) return { dispatched: false, reason: "no_assignee" };
  if (isTaskOverBudget(task)) return { dispatched: false, reason: "budget_exceeded" };

  const currentLoops = task.reworkCount ?? 0;
  if (currentLoops >= MAX_AUTO_REWORK_LOOPS) {
    const capMsg = `Reached maximum ${MAX_AUTO_REWORK_LOOPS} automatic QA rework cycles — manual review required.`;
    workTasks.update(
      task.id,
      { needsUserAction: true, needsUserReason: capMsg },
      { actorType: "system", actorName: "Auto-QA" },
    );
    workTasks.addActivity(
      task.id,
      { type: "blocked", message: capMsg },
      { actorType: "system", actorName: "Auto-QA" },
    );
    return { dispatched: false, reworkCount: currentLoops, reason: "max_rework_reached" };
  }

  const nextLoops = currentLoops + 1;
  workTasks.bindRuntime(task.id, { reworkCount: nextLoops });
  const dispatched = await dispatchWorkTaskRun({
    workTasks,
    jira,
    group,
    botLookup,
    dispatcher,
    taskId: task.id,
    actor: { actorType: "system", actorName: "Auto-QA", actorRole: "QA" },
    reworkReason: reason || "QA requested rework on this task.",
    dispatchMessage: `Auto-Rework #${nextLoops} dispatched to ${task.assigneeName ?? task.assigneeBotId}`,
  });
  return {
    dispatched: dispatched.ok,
    reworkCount: nextLoops,
    threadId: dispatched.threadId,
    reason: dispatched.error,
  };
}

export async function dispatchWorkTaskRun(params: {
  workTasks: WorkTaskStore;
  jira?: JiraSyncService;
  group: (id: string) => GroupRecord | undefined;
  botLookup: (id: string) => BotRecord | undefined;
  dispatcher: WorkTaskDispatcher;
  taskId: string;
  actor: WorkTaskActor;
  botIdOverride?: string;
  extraPrompt?: string;
  reworkReason?: string;
  dispatchMessage?: string;
  force?: boolean;
}): Promise<{ ok: boolean; task: AgentTask; threadId?: string; error?: string }> {
  const { workTasks, jira, group, botLookup, dispatcher, taskId, actor, botIdOverride, extraPrompt, reworkReason, dispatchMessage, force } = params;
  let task = workTasks.get(taskId);
  if (!task) throw new WorkTaskError(404, `Task "${taskId}" not found.`);

  // Not even force runs past the owner's gate: a step waiting for review moves on only by the owner's decision.
  if (isStagedTask(task) && task.status === "in-review" && task.stageAwaitingReview) {
    throw new WorkTaskError(409, `Task ${task.key} is waiting for your review of its current step in Deliverables: approve it or send it back there.`);
  }

  // A parent that finished its part waits for its subtasks; running it again (even forced) would lose that wait if the
  // run were refused. Move it to Blocked first to run it again now.
  if (task.status === "in-progress" && task.awaitingSubtasks) {
    throw new WorkTaskError(409, `Task ${task.key} has done its part and is waiting for its subtasks. Move it to Blocked first to run it again.`);
  }

  // A step being worked on is not run a second time: its run owns the step until it reports, or until the owner stops
  // it (Blocked or Failed) and runs it again.
  if (isStagedTask(task) && task.stageRunId && (task.status === "in-progress" || task.status === "in-review")) {
    throw new WorkTaskError(409, `Task ${task.key} is working on its current step. Move it to Blocked or Failed first to run it again.`);
  }

  if (!force && isTaskOverBudget(task)) {
    throw new WorkTaskError(
      409,
      `Task ${task.key} has reached its budget cap ($${(task.usage?.costUsd ?? 0).toFixed(4)} / $${task.budgetUsd?.toFixed(2)}). Increase budget or pass force=true to run.`,
    );
  }

  if (!force && (task.status === "in-progress" || task.status === "in-review")) {
    const state = task.status === "in-progress" ? "already running" : "waiting for QA review";
    throw new WorkTaskError(
      409,
      `Task ${task.key} is ${state}. Move it to Blocked or Failed first, or pass force=true to run it again.`,
    );
  }

  const room = group(task.roomId);
  const targetBotId = botIdOverride || task.assigneeBotId || (room?.defaultResponder.kind === "member" ? room.defaultResponder.botId : undefined);
  if (!targetBotId) {
    throw new WorkTaskError(400, `Assign an agent to ${task.key} before running.`);
  }
  const targetBot = botLookup(targetBotId);
  if (!targetBot) {
    throw new WorkTaskError(404, `Assigned agent "${targetBotId}" no longer exists.`);
  }

  if (task.assigneeBotId !== targetBot.id) {
    task = workTasks.assign(
      task.id,
      {
        assigneeBotId: targetBot.id,
        assigneeName: targetBot.name,
        assigneeRole: targetBot.title ?? (isQaBot(targetBot) ? "QA" : "Worker"),
      },
      actor,
    );
  }

  // What this dispatch changes, so that a dispatch the agent refuses undoes only that, never a run already going.
  const wasRunning = task.status === "in-progress";

  // Transition cleanly to in-progress
  if (task.status === "backlog") {
    task = workTasks.transition(task.id, "todo", { actorType: "system", actorName: "Runtime" });
  }
  if (["todo", "rework", "blocked", "failed"].includes(task.status)) {
    task = workTasks.transition(task.id, "in-progress", actor, {
      message: dispatchMessage ?? `Dispatched ${task.key} to ${targetBot.name}`,
    });
  } else if (task.status === "done" || task.status === "cancelled") {
    throw new WorkTaskError(409, `Cannot run a task in "${task.status}" status. Reopen it first.`);
  }

  // A step that starts now owns the files changed from now on; a step done again keeps its start. Each run gets a
  // name, so only the run working on the step now can hand it in.
  const runId = randomUUID();
  // This attempt, among the task's others: an older one that settles or returns late changes nothing once a newer one
  // counts, and a refused one gives way to the run that is really going.
  const seq = ++runSeq;
  const runs = runsOf(task.id);
  // Decided now, not when the run ends: a run of a step always reports through the step's rules (and is ignored if the
  // step has moved on or its steps were removed), whatever the task looks like by then.
  const stepRun = isStagedTask(task);
  runs.live.set(seq, stepRun ? runId : null);
  if (!wasRunning && task.status === "in-progress") runs.movedBy = seq;
  if (stepRun) {
    task = workTasks.setStage(task.id, { stageRunId: runId, ...(task.stageStartedAt === undefined ? { stageStartedAt: Date.now() } : {}) }) ?? task;
  }
  const startedAt = Date.now();
  const activeTaskId = task.id;
  const prompt = buildWorkTaskPrompt(task, extraPrompt, reworkReason ?? (isStagedTask(task) ? task.stageFeedback : undefined));
  // Whether this run still owned the step when it reported (a dispatcher may report before it returns).
  let settledAsOwner = false;
  // A dispatcher that throws (a thread that could not be made, a store that could not save) is a refusal like any other.
  let dispatched: Awaited<ReturnType<WorkTaskDispatcher["dispatchToBot"]>>;
  try {
    runs.pending += 1;
    dispatched = await dispatcher.dispatchToBot({
      botId: targetBot.id,
      roomId: task.roomId,
      existingThreadId: task.threadId,
      threadTitle: `${task.key}: ${task.title}`,
      prompt,
      onSettled: (outcome) => {
        const latest = workTasks.get(activeTaskId);
        // Whether a newer attempt has been accepted by the agent (the owner stopped this run and ran the task again). One
        // still waiting for the agent does not count yet: if it is refused, this run's report is the one that stands.
        const superseded = seq < runs.accepted;
        runs.live.delete(seq);
        if (runs.movedBy === seq) runs.movedBy = undefined;
        forgetIdle(activeTaskId, runs);
        if (!latest) return;
        if (latest.stageRunId === runId) settledAsOwner = true;
        if (stepRun || isStagedTask(latest)) {
          const defaultRespId = room?.defaultResponder.kind === "member" ? room.defaultResponder.botId : undefined;
          finishStageRun(workTasks, jira, latest.id, runId, outcome, botActor(targetBot, targetBot.id, defaultRespId));
          return;
        }
        if (superseded) return;
        const durationMs = Date.now() - startedAt;
        if (!outcome.ok) {
          if (["in-progress", "todo", "rework", "blocked"].includes(latest.status)) {
            const failed = workTasks.transition(
              latest.id,
              "failed",
              { actorType: "system", actorName: "Runtime" },
              {
                message: (outcome.text || "Agent run failed").slice(0, 800),
                needsUserAction: true,
                needsUserReason: (outcome.text || "Agent run failed").slice(0, 400),
                activityType: "error",
              },
            );
            triggerAutoJira(workTasks, jira, failed);
          }
          return;
        }
        if (latest.status === "in-progress" && !workTasks.hasUnfinishedSubtasks(latest.id)) {
          const defaultRespId = room?.defaultResponder.kind === "member" ? room.defaultResponder.botId : undefined;
          const workerActor = botActor(targetBot, targetBot.id, defaultRespId);
          const reviewed = workTasks.transition(latest.id, "in-review", workerActor, {
            message: `${targetBot.name} finished execution (${Math.round(durationMs / 1000)}s) and moved ${latest.key} to In Review`,
          });
          triggerAutoJira(workTasks, jira, reviewed);
          void maybeTriggerAutoQaReview({
            workTasks,
            jira,
            group,
            botLookup,
            dispatcher,
            taskId: reviewed.id,
            workerSummary: outcome.text,
          });
        } else if (latest.status === "in-progress") {
          markAwaitingSubtasks(workTasks, latest, targetBot.name);
        }
      },
    });
  } catch (err) {
    dispatched = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  runs.pending -= 1;
  const result = dispatched;

  if (!result.ok) {
    // The agent never started: the task must not sit In Progress with nothing running. Failed can be run again.
    const reason = `Failed to dispatch ${task.key} to ${targetBot.name}: ${result.error ?? "unknown error"}`;
    const latest = workTasks.get(task.id);
    // Only what this dispatch set up is undone: a step now owned by another run is left to it.
    runs.live.delete(seq);
    // A step now owned by another run is left to it.
    const stepStillOwn = !stepRun || latest?.stageRunId === runId;
    if (stepRun && stepStillOwn) workTasks.setStage(task.id, { stageRunId: null });
    // A step this attempt still owns is the step's only run (an older one was disowned when the owner stopped it), so
    // its refusal fails the step whatever older attempts are still around. Otherwise In Progress is undone only when no
    // newer attempt was accepted, no attempt is still waiting or running, and the task shows In Progress because of this
    // attempt or of one that is over (not because of a run outside this process, such as a coordinator's).
    const liveNow = [...runs.live.keys()].filter((other) => stillLive(runs, other, latest));
    const movedByOver = runs.movedBy !== undefined && !liveNow.includes(runs.movedBy);
    const nothingRuns = stepRun
      ? stepStillOwn
      : runs.accepted < seq && liveNow.length === 0 && (!wasRunning || movedByOver);
    if (latest?.status === "in-progress" && stepStillOwn && nothingRuns) {
      runs.movedBy = undefined;
      workTasks.transition(task.id, "failed", { actorType: "system", actorName: "Runtime" }, {
        message: reason, needsUserAction: true, needsUserReason: reason.slice(0, 400), activityType: "error",
      });
    } else {
      workTasks.addActivity(task.id, { type: "error", message: reason }, { actorType: "system", actorName: "Runtime" });
    }
    forgetIdle(task.id, runs);
    return { ok: false, task: workTasks.get(task.id) ?? task, error: result.error };
  }

  // A run that another run has replaced in the meantime (the owner stopped it and ran the step again) does not take the
  // task's conversation back.
  if (seq > runs.accepted) runs.accepted = seq;
  // The newest accepted attempt holds the task's conversation; one still waiting for the agent takes it over only if
  // it is accepted in turn.
  const ownsStep = seq >= runs.accepted && (!stepRun || workTasks.get(task.id)?.stageRunId === runId || settledAsOwner);
  if (result.threadId && ownsStep) {
    task = workTasks.bindRuntime(task.id, { threadId: result.threadId }) ?? task;
  }
  workTasks.addActivity(
    task.id,
    {
      type: "dispatched",
      message: dispatchMessage ?? `Dispatched ${task.key} to ${targetBot.name}`,
      threadId: result.threadId,
    },
    actor,
  );
  triggerAutoJira(workTasks, jira, task);
  forgetIdle(task.id, runs);
  return { ok: true, task: workTasks.get(task.id) ?? task, threadId: result.threadId };
}

export function syncTaskOnCoordinateDispatch(params: {
  workTasks: WorkTaskStore;
  jira?: JiraSyncService;
  store: Store;
  sender: BotRecord;
  recipient: BotRecord;
  senderThreadId: string;
  node: HandoffView;
  call: CoordinateBotsCall;
}): AgentTask | undefined {
  const { workTasks, jira, store, sender, recipient, senderThreadId, node, call } = params;
  if (call.consult) return undefined;

  const parentWorkTask =
    (node.parentId ? workTasks.findByAssignmentId(node.parentId) : undefined) ??
    workTasks.findByThreadId(senderThreadId);
  const targetRoom =
    (node.groupId ? store.group(node.groupId) : undefined) ??
    (call.groupId ? store.group(call.groupId) : undefined) ??
    store.groupByThread(senderThreadId) ??
    (parentWorkTask ? store.group(parentWorkTask.roomId) : undefined);

  const roomId = targetRoom?.id ?? parentWorkTask?.roomId;
  const defaultRespId =
    targetRoom?.defaultResponder.kind === "member" ? targetRoom.defaultResponder.botId : undefined;
  const senderActor = {
    ...botActor(sender, sender.id, defaultRespId),
    isCoordinator: true,
  };

  if (call.workTaskId) {
    const existing = workTasks.get(call.workTaskId);
    if (!existing) return undefined;
    const assigned = workTasks.assign(
      existing.id,
      {
        assigneeBotId: recipient.id,
        assigneeName: recipient.name,
        assigneeRole: recipient.title ?? (isQaBot(recipient) ? "QA" : "Worker"),
        coordinatorBotId: sender.id,
        threadId: node.threadId,
        assignmentId: node.id,
      },
      senderActor,
    );
    triggerAutoJira(workTasks, jira, assigned);
    return assigned;
  }

  if (!roomId) return undefined;

  const alreadyBound = workTasks.findByAssignmentId(node.id);
  if (alreadyBound) return alreadyBound;

  const firstLine = call.message.replace(/\s+/g, " ").trim().slice(0, 80);
  const title = call.title?.trim() || firstLine || `Work for ${recipient.name}`;
  const created = workTasks.create(
    {
      roomId,
      ...(parentWorkTask ? { parentTaskId: parentWorkTask.id, type: "subtask" as const } : { type: "task" as const }),
      title,
      description: call.message,
      status: "todo",
      coordinatorBotId: sender.id,
      assigneeBotId: recipient.id,
      assigneeName: recipient.name,
      assigneeRole: recipient.title ?? (isQaBot(recipient) ? "QA" : "Worker"),
      ...(call.doneWhen ? { acceptanceCriteria: [call.doneWhen] } : {}),
      threadId: node.threadId,
      assignmentId: node.id,
    },
    senderActor,
  );
  jira?.maybeAutoCreateIssue(created.task.id);
  return created.task;
}

export function syncTaskOnRuntimeStart(params: {
  workTasks: WorkTaskStore;
  jira?: JiraSyncService;
  store: Store;
  node: HandoffView;
  bot: BotRecord;
}): void {
  const { workTasks, jira, store, node, bot } = params;
  const task = workTasks.findByAssignmentId(node.id);
  if (!task) return;
  // A task in steps is run by Run and moved on only by the owner's decisions, never by a coordinator's turn.
  if (isStagedTask(task)) return;
  if (task.threadId !== node.threadId) {
    workTasks.bindRuntime(task.id, { threadId: node.threadId });
  }
  const room = store.group(task.roomId);
  const defaultRespId = room?.defaultResponder.kind === "member" ? room.defaultResponder.botId : undefined;
  const actor = botActor(bot, bot.id, defaultRespId);

  if (task.status === "backlog") {
    const asTodo = workTasks.transition(task.id, "todo", {
      actorType: "system",
      actorName: "Runtime",
    });
    const started = workTasks.transition(asTodo.id, "in-progress", actor, {
      message: `${bot.name} started working on ${asTodo.key}`,
    });
    triggerAutoJira(workTasks, jira, started);
    return;
  }

  if (task.status === "todo" || task.status === "rework" || task.status === "blocked") {
    const started = workTasks.transition(task.id, "in-progress", actor, {
      message: `${bot.name} started execution in thread ${node.threadId}`,
    });
    triggerAutoJira(workTasks, jira, started);
  }
}

export function syncTaskOnRuntimePark(params: {
  workTasks: WorkTaskStore;
  jira?: JiraSyncService;
  store: Store;
  node: HandoffView;
  question: string;
}): void {
  const { workTasks, jira, store, node, question } = params;
  const task = workTasks.findByAssignmentId(node.id);
  if (!task) return;
  // A task in steps is run by Run and moved on only by the owner's decisions, never by a coordinator's turn.
  if (isStagedTask(task)) return;
  if (!["todo", "in-progress", "rework"].includes(task.status)) return;
  const bot = store.bot(node.botId);
  const room = store.group(task.roomId);
  const defaultRespId = room?.defaultResponder.kind === "member" ? room.defaultResponder.botId : undefined;
  const actor = botActor(bot, node.botId, defaultRespId);
  const blocked = workTasks.transition(task.id, "blocked", actor, {
    message: question || "Waiting for user or coordinator answer",
    needsUserAction: true,
    needsUserReason: question || "Needs input",
  });
  triggerAutoJira(workTasks, jira, blocked);
}

export function syncTaskOnRuntimeReport(params: {
  workTasks: WorkTaskStore;
  jira?: JiraSyncService;
  store: Store;
  dispatcher?: WorkTaskDispatcher;
  child: HandoffView;
  hasActiveChildren: boolean;
}): void {
  const { workTasks, jira, store, dispatcher, child, hasActiveChildren } = params;
  const task = workTasks.findByAssignmentId(child.id);
  if (!task) return;
  // A task in steps is run by Run and moved on only by the owner's decisions, never by a coordinator's turn.
  if (isStagedTask(task)) return;
  const bot = store.bot(child.botId);
  const room = store.group(task.roomId);
  const defaultRespId = room?.defaultResponder.kind === "member" ? room.defaultResponder.botId : undefined;
  const actor = botActor(bot, child.botId, defaultRespId);

  if (child.status === "completed") {
    const unfinishedChildren = hasActiveChildren || workTasks.hasUnfinishedSubtasks(task.id);
    if (unfinishedChildren) {
      const waiting =
        task.status === "todo" || task.status === "rework" ? workTasks.transition(task.id, "in-progress", actor) : task;
      if (waiting.status === "in-progress") {
        markAwaitingSubtasks(workTasks, waiting, bot?.name ?? child.botId, child.threadId);
      } else {
        workTasks.addActivity(
          task.id,
          {
            type: "progress",
            message: `${bot?.name ?? child.botId} finished turn, waiting on child subtasks before review`,
            threadId: child.threadId,
          },
          actor,
        );
      }
      return;
    }
    let reviewed: AgentTask | undefined;
    if (task.status === "in-progress") {
      reviewed = workTasks.transition(task.id, "in-review", actor, {
        message: `${bot?.name ?? child.botId} completed work and moved ${task.key} to In Review`,
      });
    } else if (task.status === "todo" || task.status === "rework") {
      const inProg = workTasks.transition(task.id, "in-progress", actor);
      reviewed = workTasks.transition(inProg.id, "in-review", actor, {
        message: `${bot?.name ?? child.botId} completed work and moved ${task.key} to In Review`,
      });
    }
    if (reviewed) {
      triggerAutoJira(workTasks, jira, reviewed);
      if (dispatcher) {
        void maybeTriggerAutoQaReview({
          workTasks,
          jira,
          group: (id) => store.group(id),
          botLookup: (id) => store.bot(id) ?? undefined,
          dispatcher,
          taskId: reviewed.id,
          workerSummary: child.result,
        });
      }
    }
    return;
  }

  if (child.status === "failed") {
    const cause = child.outcomeDetail || child.result || "Agent runtime failed";
    if (["todo", "in-progress", "blocked", "in-review"].includes(task.status)) {
      const failed = workTasks.transition(task.id, "failed", { actorType: "system", actorName: "Runtime" }, {
        message: cause.slice(0, 800),
        needsUserAction: true,
        needsUserReason: cause.slice(0, 400),
        activityType: "error",
      });
      triggerAutoJira(workTasks, jira, failed);
    } else {
      workTasks.addActivity(task.id, { type: "error", message: cause.slice(0, 800), threadId: child.threadId }, { actorType: "system", actorName: "Runtime" });
    }
  }
}
