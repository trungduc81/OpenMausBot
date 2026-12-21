import { randomUuid } from "@/lib/random-uuid";
import { api } from "@/state/api";
import type {
  AgentTask,
  AgentTaskStage,
  AgentTaskEvidenceType,
  AgentTaskPriority,
  AgentTaskStatus,
  AgentTaskType,
  DeliverableDecision,
  DeliverableItem,
  RoomJiraPublicConfig,
  RoomTimelineEvent,
  RoomWorkTaskOverview,
  StageGateView,
  TaskActivity,
  TelegramBridgePublicConfig,
} from "../../../shared/work-tasks";

export interface WorkTaskListResponse {
  tasks: AgentTask[];
  overview?: RoomWorkTaskOverview;
}

export interface WorkTaskDetailResponse {
  task: AgentTask;
  subtasks: AgentTask[];
  activities: TaskActivity[];
}

export interface RoomTimelineResponse {
  events: RoomTimelineEvent[];
  overview: RoomWorkTaskOverview;
}

export async function fetchRoomWorkTasks(roomId: string): Promise<WorkTaskListResponse> {
  return api<WorkTaskListResponse>(`/api/work-tasks?roomId=${encodeURIComponent(roomId)}`);
}

export async function fetchRoomTimeline(roomId: string, limit = 150): Promise<RoomTimelineResponse> {
  return api<RoomTimelineResponse>(`/api/work-tasks/rooms/${encodeURIComponent(roomId)}/timeline?limit=${limit}`);
}

export async function fetchWorkTaskDetail(idOrKey: string): Promise<WorkTaskDetailResponse> {
  return api<WorkTaskDetailResponse>(`/api/work-tasks/${encodeURIComponent(idOrKey)}`);
}

export async function createWorkTask(input: {
  roomId: string;
  title: string;
  description?: string;
  type?: AgentTaskType;
  priority?: AgentTaskPriority;
  status?: AgentTaskStatus;
  parentTaskId?: string;
  assigneeBotId?: string;
  qaBotId?: string;
  autoQa?: boolean;
  budgetUsd?: number;
  stages?: AgentTaskStage[];
  acceptanceCriteria?: string[];
  labels?: string[];
  dueAt?: number;
  dependencies?: string[];
}): Promise<{ task: AgentTask; activities: TaskActivity[] }> {
  return api(`/api/work-tasks`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function updateWorkTask(
  idOrKey: string,
  patch: {
    title?: string;
    description?: string;
    type?: AgentTaskType;
    priority?: AgentTaskPriority;
    status?: AgentTaskStatus;
    statusNote?: string;
    parentTaskId?: string | null;
    assigneeBotId?: string | null;
    qaBotId?: string | null;
    autoQa?: boolean;
    budgetUsd?: number | null;
    acceptanceCriteria?: string[];
    stages?: AgentTaskStage[];
    labels?: string[];
    dueAt?: number | null;
    dependencies?: string[];
    blockedBy?: string[];
    needsUserAction?: boolean;
    needsUserReason?: string | null;
  },
): Promise<{ task: AgentTask }> {
  return api(`/api/work-tasks/${encodeURIComponent(idOrKey)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export async function runWorkTask(
  idOrKey: string,
  options?: { botId?: string; prompt?: string; force?: boolean },
): Promise<{ ok: boolean; task: AgentTask; threadId?: string; error?: string }> {
  return api(`/api/work-tasks/${encodeURIComponent(idOrKey)}/run`, {
    method: "POST",
    body: JSON.stringify(options ?? {}),
  });
}

export async function triggerWorkTaskQa(
  idOrKey: string,
): Promise<{ dispatched: boolean; qaBotId?: string; qaBotName?: string; threadId?: string; reason?: string }> {
  return api(`/api/work-tasks/${encodeURIComponent(idOrKey)}/qa`, {
    method: "POST",
    body: "{}",
  });
}

export async function addWorkTaskComment(
  idOrKey: string,
  message: string,
): Promise<{ task: AgentTask; activities: TaskActivity[] }> {
  return api(`/api/work-tasks/${encodeURIComponent(idOrKey)}/comments`, {
    method: "POST",
    body: JSON.stringify({ message }),
  });
}

export async function addWorkTaskEvidence(
  idOrKey: string,
  input: { type: AgentTaskEvidenceType; label: string; value: string },
): Promise<{ task: AgentTask; activities: TaskActivity[] }> {
  return api(`/api/work-tasks/${encodeURIComponent(idOrKey)}/evidence`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function deleteWorkTask(idOrKey: string): Promise<{ ok: boolean }> {
  return api(`/api/work-tasks/${encodeURIComponent(idOrKey)}`, {
    method: "DELETE",
  });
}

export async function fetchRoomDeliverables(roomId: string): Promise<{ items: DeliverableItem[]; gates?: StageGateView[]; reviewsReadable?: boolean; truncated?: boolean }> {
  return api(`/api/work-tasks/rooms/${encodeURIComponent(roomId)}/deliverables`);
}

/** What a decision on a file did to the step of a task in steps it belongs to. */
export interface StageOutcome {
  taskKey: string;
  outcome: "waiting" | "advanced" | "done" | "sent-back";
  waiting?: number;
  /** The step cannot move on by itself: decide on the whole step. */
  manual?: boolean;
  /** False when the next run could not start; error says why. */
  dispatched?: boolean;
  error?: string;
}

/** The owner's decision on the step of a task that waits: approve it or send it back with a comment. */
export async function decideTaskStage(
  taskId: string,
  action: "approve" | "send-back",
  /** The wait being decided on (AgentTask.stageReviewId): a decision for an earlier wait is refused. */
  reviewId: string,
  comment?: string,
): Promise<{ task: AgentTask; outcome?: "advanced" | "done"; dispatched?: boolean; error?: string }> {
  return api(`/api/work-tasks/${encodeURIComponent(taskId)}/stage`, {
    method: "POST",
    body: JSON.stringify({ action, reviewId, ...(comment ? { comment } : {}) }),
  });
}

export async function reviewDeliverable(
  roomId: string,
  id: string,
  decision: DeliverableDecision,
  /** The version the person looked at: the server refuses the decision if the file moved on since. */
  version: { modifiedAt: number; bytes: number },
  comment?: string,
  /** The wait of the step the file belongs to, as the page showed it. */
  stageReviewId?: string,
): Promise<{ item: DeliverableItem; stage?: StageOutcome }> {
  return api(`/api/work-tasks/rooms/${encodeURIComponent(roomId)}/deliverables/${encodeURIComponent(id)}/review`, {
    method: "POST",
    body: JSON.stringify({ decision, modifiedAt: version.modifiedAt, bytes: version.bytes, ...(comment ? { comment } : {}), ...(stageReviewId ? { stageReviewId } : {}) }),
  });
}

/** The file is reached by its id; `version` (its modification time) keeps a changed file from showing a cached copy. */
export function deliverableFileUrl(roomId: string, id: string, options: { text?: boolean; download?: boolean; version?: string } = {}): string {
  const query = new URLSearchParams();
  if (options.text) query.set("text", "1");
  if (options.download) query.set("download", "1");
  if (options.version) query.set("v", options.version);
  const suffix = query.toString();
  return `/api/work-tasks/rooms/${encodeURIComponent(roomId)}/deliverables/${encodeURIComponent(id)}/file${suffix ? `?${suffix}` : ""}`;
}

/** A line from the person in one of a bot's own threads, as the composer sends it. */
export async function postBotThreadMessage(botId: string, threadId: string, text: string, sendId: string = randomUuid()): Promise<void> {
  await api(`/api/bots/${encodeURIComponent(botId)}/messages`, {
    method: "POST",
    body: JSON.stringify({ text, threadId, sendId }),
  });
}

/** A line from the person in the room, as the composer sends it. */
export async function postRoomMessage(roomId: string, threadId: string, text: string, mentions?: readonly string[], sendId: string = randomUuid()): Promise<void> {
  await api(`/api/groups/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    body: JSON.stringify({ text, threadId, sendId, ...(mentions?.length ? { mentions } : {}) }),
  });
}

export async function fetchJiraWebhookUrl(rotate = false): Promise<{ url: string; publicReachable: boolean }> {
  return api("/api/work-tasks/jira/webhook-url", rotate ? { method: "POST", body: "{}" } : {});
}

export async function fetchRoomJiraConfig(roomId: string): Promise<{ config: RoomJiraPublicConfig }> {
  return api(`/api/work-tasks/rooms/${encodeURIComponent(roomId)}/jira`);
}

export async function saveRoomJiraConfig(
  roomId: string,
  input: Partial<RoomJiraPublicConfig> & { apiToken?: string | null },
): Promise<{ config: RoomJiraPublicConfig }> {
  return api(`/api/work-tasks/rooms/${encodeURIComponent(roomId)}/jira`, {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export async function createJiraForTask(idOrKey: string): Promise<{ ok: boolean; task?: AgentTask; error?: string }> {
  return api(`/api/work-tasks/${encodeURIComponent(idOrKey)}/jira/create`, { method: "POST", body: "{}" });
}

export async function linkJiraToTask(
  idOrKey: string,
  issueKey: string,
): Promise<{ ok: boolean; task?: AgentTask; error?: string }> {
  return api(`/api/work-tasks/${encodeURIComponent(idOrKey)}/jira/link`, {
    method: "POST",
    body: JSON.stringify({ issueKey }),
  });
}

export async function syncJiraForTask(idOrKey: string): Promise<{ ok: boolean; task?: AgentTask; error?: string }> {
  return api(`/api/work-tasks/${encodeURIComponent(idOrKey)}/jira/sync`, { method: "POST", body: "{}" });
}

export async function pullJiraForTask(idOrKey: string): Promise<{
  ok: boolean;
  task?: AgentTask;
  createdSubtasks: AgentTask[];
  updatedSubtasks: AgentTask[];
  error?: string;
}> {
  return api(`/api/work-tasks/${encodeURIComponent(idOrKey)}/jira/pull`, { method: "POST", body: "{}" });
}

export async function fetchTelegramConfig(): Promise<{ config: TelegramBridgePublicConfig }> {
  return api(`/api/work-tasks/telegram/config`);
}

export async function saveTelegramConfig(
  input: Partial<TelegramBridgePublicConfig> & { botToken?: string | null },
): Promise<{ config: TelegramBridgePublicConfig }> {
  return api(`/api/work-tasks/telegram/config`, {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export async function testTelegramConnection(): Promise<{
  ok: boolean;
  botUsername?: string;
  error?: string;
  config?: TelegramBridgePublicConfig;
}> {
  return api(`/api/work-tasks/telegram/test`, { method: "POST", body: "{}" });
}

