import { createHash } from "node:crypto";

import { workflowPath, type AgentTask, type AgentTaskStatus } from "../shared/work-tasks.ts";
import type { RoomJiraStoredConfig, WorkTaskActor, WorkTaskStore } from "./work-tasks.ts";

const NEGATED_STATUS = /\b(not|won'?t|wont|cannot|can'?t|never|un(?:done|resolved))\b/;

/** Reads a Jira status name nobody mapped by hand; negated names ("Not Done", "Won't Do") are left unmapped. */
export function guessLoomaStatus(statusName: string): AgentTaskStatus | undefined {
  const name = statusName.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (!name || NEGATED_STATUS.test(name)) return undefined;
  const has = (pattern: RegExp) => pattern.test(name);
  if (has(/\bprogress\b|\bdoing\b/)) return "in-progress";
  if (has(/\b(in )?review\b|\bqa\b|\btesting\b|\bverif(y|ication)\b/)) return "in-review";
  if (has(/\bblock(ed|er)?\b|\bon hold\b/)) return "blocked";
  if (has(/\brework\b|\breopen(ed)?\b/)) return "rework";
  if (has(/\b(done|closed|resolved|complete|completed|finished)\b/)) return "done";
  if (has(/\bcancel(l)?ed\b|\bduplicate\b/)) return "cancelled";
  if (has(/\bto ?do\b|^open$|\bselected for development\b|\bready\b/)) return "todo";
  if (has(/\bbacklog\b/)) return "backlog";
  return undefined;
}

export interface ResolvedJiraBot {
  id: string;
  name: string;
  title?: string;
}

export interface JiraSyncServiceOptions {
  store: WorkTaskStore;
  fetchImpl?: typeof fetch;
  now?: () => number;
  resolveRoomBot?: (roomId: string, hint: string) => ResolvedJiraBot | undefined;
}

const DEFAULT_STATUS_TO_JIRA: Record<AgentTaskStatus, string> = {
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

const JIRA_TO_LOOMA_PRIORITY: Record<string, AgentTask["priority"]> = {
  lowest: "lowest",
  low: "low",
  medium: "medium",
  high: "high",
  highest: "highest",
};

const PRIORITY_TO_JIRA: Record<AgentTask["priority"], string> = {
  lowest: "Lowest",
  low: "Low",
  medium: "Medium",
  high: "High",
  highest: "Highest",
};

const sanitizeLabel = (value: string): string =>
  value
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9._:-]/g, "")
    .slice(0, 60);

function adfDocument(text: string): unknown {
  const lines = text.split(/\r?\n/).filter((l, i, arr) => l.length > 0 || (arr.length === 1 && i === 0));
  return {
    type: "doc",
    version: 1,
    content: (lines.length ? lines : [""]).map((line) => ({
      type: "paragraph",
      content: line ? [{ type: "text", text: line }] : [],
    })),
  };
}

function adfToPlainText(node: unknown): string {
  if (typeof node === "string") return node;
  if (!node || typeof node !== "object") return "";
  const rec = node as { text?: unknown; content?: unknown };
  if (typeof rec.text === "string") return rec.text;
  if (Array.isArray(rec.content)) {
    return rec.content.map(adfToPlainText).filter(Boolean).join("\n");
  }
  return "";
}

export function taskSyncFingerprint(task: Pick<AgentTask, "title" | "status" | "priority" | "assigneeName" | "assigneeRole">): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        title: task.title,
        status: task.status,
        priority: task.priority,
        assigneeName: task.assigneeName ?? "",
        assigneeRole: task.assigneeRole ?? "",
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

export function logicalAgentLabels(task: Pick<AgentTask, "key" | "assigneeName" | "assigneeRole" | "labels">): string[] {
  const base = (task.labels ?? []).map(sanitizeLabel).filter(Boolean);
  const out = new Set<string>(base);
  out.add(`looma-key:${sanitizeLabel(task.key)}`);
  if (task.assigneeName) out.add(`looma-agent:${sanitizeLabel(task.assigneeName)}`);
  if (task.assigneeRole) out.add(`looma-role:${sanitizeLabel(task.assigneeRole)}`);
  return [...out];
}

export function formatJiraAttributedComment(
  message: string,
  actor: { name?: string; role?: string; type?: string },
): string {
  const who = actor.name?.trim() || (actor.type === "user" ? "User" : "LOOMA");
  const roleTag = actor.role?.trim() ? ` (${actor.role.trim()})` : "";
  return `[${who}${roleTag} via LOOMA]: ${message}`;
}

function stripLoomaKeyPrefix(summary: string): string {
  return summary.replace(/^\[[A-Z0-9_]+-\d+\]\s*/i, "").trim() || summary.trim();
}

function extractLogicalAgentHint(
  fields: Record<string, unknown> | undefined,
  config: RoomJiraStoredConfig | undefined,
): string | undefined {
  if (!fields) return undefined;
  if (config?.assigneeCustomFieldId) {
    const raw = fields[config.assigneeCustomFieldId];
    if (typeof raw === "string" && raw.trim()) {
      return raw.replace(/\s*\([^)]*\)\s*$/, "").trim();
    }
  }
  if (Array.isArray(fields.labels)) {
    for (const label of fields.labels) {
      if (typeof label === "string" && label.toLowerCase().startsWith("looma-agent:")) {
        return label.slice("looma-agent:".length).replace(/-/g, " ").trim();
      }
    }
  }
  return undefined;
}

export class JiraSyncService {
  private readonly store: WorkTaskStore;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly resolveRoomBot?: (roomId: string, hint: string) => ResolvedJiraBot | undefined;
  private readonly inflight = new Set<string>();
  private readonly createPromises = new Map<string, Promise<{ ok: boolean; task?: AgentTask; error?: string }>>();

  constructor(options: JiraSyncServiceOptions) {
    this.store = options.store;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.resolveRoomBot = options.resolveRoomBot;
  }

  private authHeaders(email: string, apiToken: string): Record<string, string> {
    const basic = Buffer.from(`${email}:${apiToken}`, "utf8").toString("base64");
    return {
      Authorization: `Basic ${basic}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    };
  }

  private requireCreds(roomId: string): { config: RoomJiraStoredConfig; apiToken: string } | { error: string } {
    const { config, apiToken } = this.store.getRoomJiraSecrets(roomId);
    if (!config || !config.enabled) return { error: "Jira integration is disabled for this room." };
    if (!config.baseUrl || !config.email || !apiToken || !config.projectKey) {
      return { error: "Jira configuration is incomplete (baseUrl, email, apiToken, and projectKey are required)." };
    }
    return { config, apiToken };
  }

  private targetJiraStatusName(config: RoomJiraStoredConfig, status: AgentTaskStatus): string {
    return config.statusMap[status]?.trim() || DEFAULT_STATUS_TO_JIRA[status];
  }

  private mapJiraStatusToLooma(config: RoomJiraStoredConfig, jiraStatusName: string): AgentTaskStatus | undefined {
    const target = jiraStatusName.trim().toLowerCase();
    for (const [loomaStatus, mappedName] of Object.entries(config.statusMap)) {
      if (mappedName && mappedName.trim().toLowerCase() === target) {
        return loomaStatus as AgentTaskStatus;
      }
    }
    for (const [loomaStatus, defaultName] of Object.entries(DEFAULT_STATUS_TO_JIRA)) {
      if (defaultName.toLowerCase() === target) {
        return loomaStatus as AgentTaskStatus;
      }
    }
    return guessLoomaStatus(target);
  }

  private async requestJson(
    config: RoomJiraStoredConfig,
    apiToken: string,
    path: string,
    init: RequestInit = {},
  ): Promise<{ ok: boolean; status: number; body: any; errorText?: string }> {
    const url = `${config.baseUrl}${path}`;
    const res = await this.fetchImpl(url, {
      ...init,
      headers: {
        ...this.authHeaders(config.email, apiToken),
        ...(init.headers as Record<string, string> | undefined),
      },
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text().catch(() => "");
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    if (!res.ok) {
      const detail =
        (body && Array.isArray(body.errorMessages) && body.errorMessages.join("; ")) ||
        (body && body.errors && JSON.stringify(body.errors)) ||
        text ||
        `HTTP ${res.status}`;
      return { ok: false, status: res.status, body, errorText: `Jira HTTP ${res.status}: ${detail}` };
    }
    return { ok: true, status: res.status, body };
  }

  private recordFailure(task: AgentTask, message: string): AgentTask {
    const updated = this.store.setJiraSyncState(
      task.id,
      {
        lastError: message,
      },
      undefined,
      `Jira sync error: ${message}`,
    );
    this.store.saveRoomJiraConfig(task.roomId, { lastError: message });
    return updated ?? task;
  }

  maybeAutoCreateIssue(taskId: string): void {
    const task = this.store.get(taskId);
    if (!task || task.jiraSync?.issueKey) return;
    const cfg = this.store.getRoomJiraConfig(task.roomId);
    if (!cfg.enabled || !cfg.autoSync) return;
    void this.createIssueForTask(task.id).catch((err) => {
      console.warn(`[work-tasks] Jira auto-create failed for ${task.key}:`, err instanceof Error ? err.message : err);
    });
  }

  async createIssueForTask(taskIdOrKey: string): Promise<{ ok: boolean; task?: AgentTask; error?: string }> {
    const initial = this.store.get(taskIdOrKey);
    if (!initial) return { ok: false, error: `Task "${taskIdOrKey}" not found.` };
    if (initial.jiraSync?.issueKey) return { ok: true, task: initial };
    const existing = this.createPromises.get(initial.id);
    if (existing) return existing;

    const promise = this.createIssueForTaskImpl(initial.id).finally(() => {
      this.createPromises.delete(initial.id);
    });
    this.createPromises.set(initial.id, promise);
    return promise;
  }

  private async createIssueForTaskImpl(taskId: string): Promise<{ ok: boolean; task?: AgentTask; error?: string }> {
    const task = this.store.get(taskId);
    if (!task) return { ok: false, error: `Task "${taskId}" not found.` };
    if (task.jiraSync?.issueKey) return { ok: true, task };
    const creds = this.requireCreds(task.roomId);
    if ("error" in creds) {
      this.recordFailure(task, creds.error);
      return { ok: false, task: this.store.get(task.id), error: creds.error };
    }
    const { config, apiToken } = creds;
    try {
      let parentTask = task.parentTaskId ? this.store.get(task.parentTaskId) : undefined;
      if (task.type === "subtask" && parentTask && parentTask.roomId === task.roomId) {
        const hasParentKey =
          parentTask.jiraSync?.issueKey ||
          parentTask.externalLinks?.find((l) => l.provider === "jira")?.key;
        if (!hasParentKey) {
          const parentCreated = await this.createIssueForTask(parentTask.id);
          if (parentCreated.ok && parentCreated.task) {
            parentTask = parentCreated.task;
          } else {
            parentTask = this.store.get(parentTask.id);
          }
        }
      }
      const parentJiraKey =
        parentTask?.jiraSync?.issueKey ||
        parentTask?.externalLinks?.find((l) => l.provider === "jira")?.key;
      const isJiraSubtask = task.type === "subtask" && Boolean(parentJiraKey);

      const fields: Record<string, unknown> = {
        project: { key: config.projectKey },
        summary: `[${task.key}] ${task.title}`,
        description: adfDocument(
          [
            task.description || task.title,
            "",
            `LOOMA Key: ${task.key}`,
            `Logical Assignee: ${task.assigneeName ?? "Unassigned"}${task.assigneeRole ? ` (${task.assigneeRole})` : ""}`,
          ].join("\n"),
        ),
        issuetype: {
          name: isJiraSubtask
            ? "Sub-task"
            : task.type === "bug"
              ? "Bug"
              : task.type === "epic"
                ? "Epic"
                : config.issueType || "Task",
        },
        ...(isJiraSubtask && parentJiraKey ? { parent: { key: parentJiraKey } } : {}),
        labels: logicalAgentLabels(task),
        priority: { name: PRIORITY_TO_JIRA[task.priority] },
      };
      if (config.assigneeCustomFieldId && (task.assigneeName || task.assigneeBotId)) {
        fields[config.assigneeCustomFieldId] = `${task.assigneeName ?? task.assigneeBotId}${task.assigneeRole ? ` (${task.assigneeRole})` : ""}`;
      }
      let created = await this.requestJson(config, apiToken, "/rest/api/3/issue", {
        method: "POST",
        body: JSON.stringify({ fields }),
      });
      // Team-managed Jira projects often name the subtask issue type "Subtask" instead of "Sub-task".
      if (!created.ok && created.status === 400 && isJiraSubtask) {
        created = await this.requestJson(config, apiToken, "/rest/api/3/issue", {
          method: "POST",
          body: JSON.stringify({ fields: { ...fields, issuetype: { name: "Subtask" } } }),
        });
      }
      if (!created.ok) {
        const updated = this.recordFailure(task, created.errorText!);
        return { ok: false, task: updated, error: created.errorText };
      }
      const issueKey = String(created.body?.key ?? "");
      const issueId = String(created.body?.id ?? "");
      if (!issueKey) {
        const msg = "Jira did not return an issue key.";
        return { ok: false, task: this.recordFailure(task, msg), error: msg };
      }
      const now = this.now();
      const url = `${config.baseUrl}/browse/${issueKey}`;
      const linked = this.store.setJiraSyncState(
        task.id,
        {
          issueKey,
          issueId,
          projectKey: config.projectKey,
          lastSyncedAt: now,
          lastError: undefined,
          lastSyncedFingerprint: taskSyncFingerprint(task),
          lastSyncDirection: "push",
        },
        { provider: "jira", key: issueKey, url },
        `Created Jira issue ${issueKey} for ${task.key}`,
      );
      this.store.saveRoomJiraConfig(task.roomId, { lastSyncedAt: now, lastError: "" });
      // Transition Jira issue if LOOMA task is already past default initial status
      if (linked && linked.status !== "backlog" && linked.status !== "todo") {
        await this.syncTaskToJira(linked.id);
      }
      return { ok: true, task: this.store.get(task.id) };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { ok: false, task: this.recordFailure(task, msg), error: msg };
    }
  }

  async linkIssue(taskIdOrKey: string, issueKey: string): Promise<{ ok: boolean; task?: AgentTask; error?: string }> {
    const task = this.store.get(taskIdOrKey);
    if (!task) return { ok: false, error: `Task "${taskIdOrKey}" not found.` };
    const normalizedKey = issueKey.trim().toUpperCase();
    if (!/^[A-Z0-9_]+-\d+$/.test(normalizedKey)) {
      return { ok: false, error: "Invalid Jira issue key format (expected e.g. PROJ-123)." };
    }
    const { config } = this.store.getRoomJiraSecrets(task.roomId);
    const baseUrl = config?.baseUrl || "https://jira.atlassian.net";
    const url = `${baseUrl}/browse/${normalizedKey}`;
    const now = this.now();
    const updated = this.store.setJiraSyncState(
      task.id,
      {
        issueKey: normalizedKey,
        projectKey: normalizedKey.split("-")[0],
        lastSyncedAt: now,
        lastError: undefined,
      },
      { provider: "jira", key: normalizedKey, url },
      `Linked Jira issue ${normalizedKey} to ${task.key}`,
    );
    return { ok: true, task: updated };
  }

  async syncTaskToJira(taskIdOrKey: string, commentMessage?: string, actor?: { name?: string; role?: string; type?: string }): Promise<{ ok: boolean; task?: AgentTask; error?: string }> {
    const task = this.store.get(taskIdOrKey);
    if (!task) return { ok: false, error: `Task "${taskIdOrKey}" not found.` };
    const issueKey = task.jiraSync?.issueKey || task.externalLinks?.find((l) => l.provider === "jira")?.key;
    if (!issueKey) return { ok: false, error: "Task is not linked to a Jira issue." };
    const creds = this.requireCreds(task.roomId);
    if ("error" in creds) {
      this.recordFailure(task, creds.error);
      return { ok: false, task: this.store.get(task.id), error: creds.error };
    }
    if (this.inflight.has(task.id)) return { ok: true, task };
    this.inflight.add(task.id);
    const { config, apiToken } = creds;
    try {
      const fingerprint = taskSyncFingerprint(task);
      const shouldPushFields = task.jiraSync?.lastSyncedFingerprint !== fingerprint;
      if (shouldPushFields) {
        const fields: Record<string, unknown> = {
          summary: `[${task.key}] ${task.title}`,
          labels: logicalAgentLabels(task),
          priority: { name: PRIORITY_TO_JIRA[task.priority] },
        };
        if (config.assigneeCustomFieldId && (task.assigneeName || task.assigneeBotId)) {
          fields[config.assigneeCustomFieldId] = `${task.assigneeName ?? task.assigneeBotId}${task.assigneeRole ? ` (${task.assigneeRole})` : ""}`;
        }
        const putRes = await this.requestJson(config, apiToken, `/rest/api/3/issue/${encodeURIComponent(issueKey)}`, {
          method: "PUT",
          body: JSON.stringify({ fields }),
        });
        if (!putRes.ok) {
          const updated = this.recordFailure(task, putRes.errorText!);
          return { ok: false, task: updated, error: putRes.errorText };
        }

        // Transition status on Jira if matching transition exists
        const trList = await this.requestJson(
          config,
          apiToken,
          `/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`,
        );
        if (trList.ok && Array.isArray(trList.body?.transitions)) {
          const wanted = this.targetJiraStatusName(config, task.status).toLowerCase();
          const match = trList.body.transitions.find(
            (t: { id?: string; name?: string; to?: { name?: string } }) =>
              t.name?.toLowerCase() === wanted || t.to?.name?.toLowerCase() === wanted,
          );
          if (match?.id) {
            await this.requestJson(
              config,
              apiToken,
              `/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`,
              { method: "POST", body: JSON.stringify({ transition: { id: match.id } }) },
            );
          }
        }
      }

      if (commentMessage?.trim()) {
        const attributed = formatJiraAttributedComment(commentMessage.trim(), actor ?? { name: task.assigneeName, role: task.assigneeRole, type: "agent" });
        const commentRes = await this.requestJson(
          config,
          apiToken,
          `/rest/api/3/issue/${encodeURIComponent(issueKey)}/comment`,
          { method: "POST", body: JSON.stringify({ body: adfDocument(attributed) }) },
        );
        if (!commentRes.ok) {
          const updated = this.recordFailure(task, commentRes.errorText!);
          return { ok: false, task: updated, error: commentRes.errorText };
        }
      }

      const now = this.now();
      const updated = this.store.setJiraSyncState(
        task.id,
        {
          issueKey,
          lastSyncedAt: now,
          lastError: undefined,
          lastSyncedFingerprint: fingerprint,
          lastSyncDirection: "push",
        },
        undefined,
        commentMessage?.trim() ? `Synced comment and status to ${issueKey}` : `Synced status (${task.status}) to ${issueKey}`,
      );
      this.store.saveRoomJiraConfig(task.roomId, { lastSyncedAt: now, lastError: "" });
      return { ok: true, task: updated };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { ok: false, task: this.recordFailure(task, msg), error: msg };
    } finally {
      this.inflight.delete(task.id);
    }
  }

  /**
   * Pulls latest status/priority/assignee and newly created Jira subtasks into LOOMA using only the API token.
   */
  async pullFromJira(taskIdOrKey: string): Promise<{
    ok: boolean;
    task?: AgentTask;
    createdSubtasks: AgentTask[];
    updatedSubtasks: AgentTask[];
    error?: string;
  }> {
    const task = this.store.get(taskIdOrKey);
    if (!task) return { ok: false, createdSubtasks: [], updatedSubtasks: [], error: `Task "${taskIdOrKey}" not found.` };
    const issueKey = task.jiraSync?.issueKey || task.externalLinks?.find((l) => l.provider === "jira")?.key;
    if (!issueKey) return { ok: false, createdSubtasks: [], updatedSubtasks: [], error: "Task is not linked to a Jira issue." };
    const creds = this.requireCreds(task.roomId);
    if ("error" in creds) {
      this.recordFailure(task, creds.error);
      return { ok: false, task: this.store.get(task.id), createdSubtasks: [], updatedSubtasks: [], error: creds.error };
    }
    const { config, apiToken } = creds;
    try {
      const fieldList = ["summary", "description", "status", "priority", "updated", "labels", "subtasks"];
      if (config.assigneeCustomFieldId) fieldList.push(config.assigneeCustomFieldId);
      const res = await this.requestJson(
        config,
        apiToken,
        `/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=${encodeURIComponent(fieldList.join(","))}`,
      );
      if (!res.ok) {
        const updated = this.recordFailure(task, res.errorText!);
        return { ok: false, task: updated, createdSubtasks: [], updatedSubtasks: [], error: res.errorText };
      }

      const fields = (res.body?.fields ?? {}) as Record<string, unknown>;
      this.applyRemoteFieldsToTask(task, issueKey, fields, config, { actorType: "system", actorName: "Jira Pull" });

      const createdSubtasks: AgentTask[] = [];
      const updatedSubtasks: AgentTask[] = [];
      const remoteSubtasks = Array.isArray(fields.subtasks)
        ? (fields.subtasks as Array<{ id?: string; key?: string; fields?: Record<string, unknown> }>)
        : [];

      for (const sub of remoteSubtasks) {
        if (!sub?.key) continue;
        let subFields = sub.fields ?? {};
        // Fetch full subtask fields to capture description, labels, and custom assignee field
        const subDetail = await this.requestJson(
          config,
          apiToken,
          `/rest/api/3/issue/${encodeURIComponent(sub.key)}?fields=${encodeURIComponent(fieldList.join(","))}`,
        );
        if (subDetail.ok && subDetail.body?.fields) {
          subFields = subDetail.body.fields as Record<string, unknown>;
        }
        const existingSub = this.store.findByJiraKey(sub.key);
        if (existingSub) {
          const syncedSub = this.applyRemoteFieldsToTask(existingSub, sub.key, subFields, config, {
            actorType: "system",
            actorName: "Jira Pull",
          });
          if (syncedSub) updatedSubtasks.push(syncedSub);
        } else {
          const imported = this.createSubtaskFromJiraIssue(task, sub.key, sub.id, subFields, config, {
            actorType: "system",
            actorName: "Jira Pull",
          });
          if (imported) createdSubtasks.push(imported);
        }
      }

      this.store.saveRoomJiraConfig(task.roomId, { lastSyncedAt: this.now(), lastError: "" });
      return {
        ok: true,
        task: this.store.get(task.id),
        createdSubtasks,
        updatedSubtasks,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { ok: false, task: this.recordFailure(task, msg), createdSubtasks: [], updatedSubtasks: [], error: msg };
    }
  }

  private createSubtaskFromJiraIssue(
    parentTask: AgentTask,
    issueKey: string,
    issueId: string | undefined,
    fields: Record<string, unknown>,
    config: RoomJiraStoredConfig | undefined,
    actor: WorkTaskActor,
  ): AgentTask | undefined {
    const rawSummary = typeof fields.summary === "string" ? fields.summary : issueKey;
    const title = stripLoomaKeyPrefix(rawSummary);
    const description = adfToPlainText(fields.description).trim() || undefined;
    const jiraStatus = (fields.status as { name?: string } | undefined)?.name;
    const mappedStatus = jiraStatus && config ? this.mapJiraStatusToLooma(config, jiraStatus) : undefined;
    const priorityName = (fields.priority as { name?: string } | undefined)?.name;
    const mappedPriority = priorityName ? JIRA_TO_LOOMA_PRIORITY[priorityName.toLowerCase()] : undefined;

    const agentHint = extractLogicalAgentHint(fields, config);
    const matchedBot = agentHint && this.resolveRoomBot ? this.resolveRoomBot(parentTask.roomId, agentHint) : undefined;

    const created = this.store.create(
      {
        roomId: parentTask.roomId,
        parentTaskId: parentTask.id,
        type: "subtask",
        title,
        ...(description ? { description } : {}),
        ...(mappedStatus ? { status: mappedStatus } : {}),
        ...(mappedPriority ? { priority: mappedPriority } : {}),
        ...(parentTask.coordinatorBotId ? { coordinatorBotId: parentTask.coordinatorBotId } : {}),
        ...(matchedBot
          ? { assigneeBotId: matchedBot.id, assigneeName: matchedBot.name, ...(matchedBot.title ? { assigneeRole: matchedBot.title } : {}) }
          : {}),
      },
      actor,
    );

    const baseUrl = config?.baseUrl || "https://jira.atlassian.net";
    const remoteUpdatedMs = typeof fields.updated === "string" ? Date.parse(fields.updated) : this.now();
    return this.store.setJiraSyncState(
      created.task.id,
      {
        issueKey,
        ...(issueId ? { issueId } : {}),
        projectKey: issueKey.split("-")[0],
        lastSyncedAt: this.now(),
        lastRemoteUpdatedAt: Number.isFinite(remoteUpdatedMs) ? remoteUpdatedMs : this.now(),
        lastSyncedFingerprint: taskSyncFingerprint(created.task),
        lastSyncDirection: "pull",
        lastError: undefined,
      },
      { provider: "jira", key: issueKey, url: `${baseUrl}/browse/${issueKey}` },
      `Imported Jira subtask ${issueKey} under ${parentTask.key}`,
    );
  }

  private applyRemoteFieldsToTask(
    snapshot: AgentTask,
    issueKey: string,
    fields: Record<string, unknown>,
    config: RoomJiraStoredConfig | undefined,
    actor: WorkTaskActor,
  ): AgentTask | undefined {
    // The task as it is now, not as it was when the request to Jira went out: its steps or status may have changed since.
    const task = this.store.get(snapshot.id);
    if (!task) return undefined;
    const jiraStatus = (fields.status as { name?: string } | undefined)?.name;
    const mappedStatus = jiraStatus && config ? this.mapJiraStatusToLooma(config, jiraStatus) : undefined;
    const priorityName = (fields.priority as { name?: string } | undefined)?.name;
    const nextPriority = priorityName ? JIRA_TO_LOOMA_PRIORITY[priorityName.toLowerCase()] : undefined;

    const agentHint = extractLogicalAgentHint(fields, config);
    const matchedBot = agentHint && this.resolveRoomBot ? this.resolveRoomBot(task.roomId, agentHint) : undefined;

    const stepRunning = Boolean(task.stages?.length && task.stageRunId && (task.status === "in-progress" || task.status === "in-review"));
    if (matchedBot && matchedBot.id !== task.assigneeBotId && stepRunning) {
      // A step being worked on keeps its agent: the owner stops the run in LOOMA first.
      this.store.addActivity(
        task.id,
        { type: "jira-synced", message: `Ignored Jira assignee ${matchedBot.name} from ${issueKey}: ${task.key}'s current step is being worked on` },
        actor,
      );
    } else if (matchedBot && matchedBot.id !== task.assigneeBotId) {
      this.store.assign(
        task.id,
        {
          assigneeBotId: matchedBot.id,
          assigneeName: matchedBot.name,
          ...(matchedBot.title ? { assigneeRole: matchedBot.title } : {}),
        },
        actor,
      );
    }

    if (nextPriority && nextPriority !== task.priority) {
      this.store.update(task.id, { priority: nextPriority }, actor);
    }

    const openSubtask = mappedStatus === "done" && mappedStatus !== task.status ? this.store.openStagedSubtask(task.id) : undefined;
    let refusedStatus: string | undefined;
    if (openSubtask) {
      // Done would be refused at the end, after the steps on the way had already moved the task (and lost a parent's
      // wait for its subtasks): nothing moves, and the refusal is kept as this sync's error.
      refusedStatus = `Ignored Jira status "${jiraStatus}" from ${issueKey}: ${task.key} has a subtask in steps, ${openSubtask.key}, that is not finished yet`;
      this.store.addActivity(task.id, { type: "jira-synced", message: refusedStatus }, actor);
    } else if (mappedStatus && mappedStatus !== task.status && task.stages?.length) {
      // A task in steps moves only by its runs and the owner's decisions in LOOMA, never by a Jira status.
      this.store.addActivity(
        task.id,
        { type: "jira-synced", message: `Ignored Jira status "${jiraStatus}" from ${issueKey}: ${task.key} is approved step by step in LOOMA` },
        actor,
      );
    } else if (mappedStatus && mappedStatus !== task.status) {
      const steps = workflowPath(task.status, mappedStatus);
      if (!steps) {
        this.store.addActivity(
          task.id,
          { type: "jira-synced", message: `Ignored Jira status "${jiraStatus}" from ${issueKey}: LOOMA cannot move "${task.status}" to "${mappedStatus}"` },
          actor,
        );
      } else {
        try {
          for (const step of steps) {
            this.store.transition(task.id, step, actor, {
              message: `Synced from Jira (${issueKey}: ${jiraStatus})`,
              activityType: "jira-synced",
            });
          }
        } catch (err) {
          this.store.addActivity(
            task.id,
            { type: "jira-synced", message: `Stopped syncing Jira status "${jiraStatus}" from ${issueKey}: ${err instanceof Error ? err.message : String(err)}` },
            actor,
          );
        }
      }
    }

    const refreshed = this.store.get(task.id);
    if (!refreshed) return undefined;
    const remoteUpdatedMs = typeof fields.updated === "string" ? Date.parse(fields.updated) : this.now();
    return this.store.setJiraSyncState(refreshed.id, {
      lastSyncedAt: this.now(),
      lastRemoteUpdatedAt: Number.isFinite(remoteUpdatedMs) ? remoteUpdatedMs : this.now(),
      lastSyncedFingerprint: taskSyncFingerprint(refreshed),
      lastSyncDirection: "pull",
      lastError: refusedStatus,
    });
  }

  /** Handles incoming Jira webhook events with loop detection, subtask import & stale-timestamp protection. */
  handleWebhook(payload: unknown): { handled: boolean; ignoredReason?: string; task?: AgentTask } {
    if (!payload || typeof payload !== "object") {
      return { handled: false, ignoredReason: "Invalid webhook payload" };
    }
    const body = payload as {
      issue?: {
        id?: string;
        key?: string;
        fields?: Record<string, unknown> & {
          summary?: string;
          description?: unknown;
          updated?: string;
          status?: { name?: string };
          priority?: { name?: string };
          parent?: { key?: string };
          labels?: string[];
        };
      };
      comment?: {
        body?: unknown;
        author?: { displayName?: string };
        updated?: string;
      };
      timestamp?: number;
    };
    const issueKey = body.issue?.key;
    if (!issueKey) return { handled: false, ignoredReason: "Missing issue.key" };

    const jiraActor: WorkTaskActor = {
      actorType: "system",
      actorName: body.comment?.author?.displayName ? `${body.comment.author.displayName} (Jira)` : "Jira",
    };

    const task = this.store.findByJiraKey(issueKey);
    if (!task) {
      // Auto-import a manually created Jira Sub-task when its parent issue is already linked in LOOMA.
      const parentKey = body.issue?.fields?.parent?.key;
      if (parentKey) {
        const parentTask = this.store.findByJiraKey(parentKey);
        if (parentTask) {
          const { config } = this.store.getRoomJiraSecrets(parentTask.roomId);
          const imported = this.createSubtaskFromJiraIssue(
            parentTask,
            issueKey,
            body.issue?.id,
            body.issue?.fields ?? {},
            config,
            jiraActor,
          );
          return { handled: Boolean(imported), task: imported };
        }
      }
      return { handled: false, ignoredReason: `No LOOMA task linked to ${issueKey}` };
    }

    const { config } = this.store.getRoomJiraSecrets(task.roomId);
    const remoteUpdatedMs = body.issue?.fields?.updated ? Date.parse(body.issue.fields.updated) : body.timestamp ?? 0;

    // Stale data guard: never let an older Jira timestamp overwrite newer LOOMA work.
    if (remoteUpdatedMs > 0 && remoteUpdatedMs <= Math.max(task.updatedAt, task.jiraSync?.lastRemoteUpdatedAt ?? 0)) {
      return { handled: false, ignoredReason: "Stale Jira update older than current LOOMA state" };
    }

    // Echo loop guard on comments authored by LOOMA itself
    if (body.comment) {
      const text = adfToPlainText(body.comment.body).trim();
      if (text && /via LOOMA\]:/.test(text)) {
        return { handled: false, ignoredReason: "Ignored LOOMA-originated comment echo" };
      }
      if (text) {
        this.store.addActivity(task.id, { type: "comment", message: text }, jiraActor);
      }
    }

    const fields = body.issue?.fields ?? {};
    const jiraStatus = fields.status?.name;
    const mappedStatus = jiraStatus && config ? this.mapJiraStatusToLooma(config, jiraStatus) : undefined;
    const nextPriority = fields.priority?.name
      ? JIRA_TO_LOOMA_PRIORITY[fields.priority.name.toLowerCase()]
      : undefined;
    const agentHint = extractLogicalAgentHint(fields, config);
    const matchedBot = agentHint && this.resolveRoomBot ? this.resolveRoomBot(task.roomId, agentHint) : undefined;

    const candidateFingerprint = taskSyncFingerprint({
      title: task.title,
      status: mappedStatus ?? task.status,
      priority: nextPriority ?? task.priority,
      assigneeName: matchedBot?.name ?? task.assigneeName,
      assigneeRole: matchedBot?.title ?? task.assigneeRole,
    });

    // Loop prevention: if resulting state equals the state LOOMA just pushed, skip re-applying status.
    if (
      task.jiraSync?.lastSyncedFingerprint === candidateFingerprint &&
      mappedStatus === task.status &&
      (!nextPriority || nextPriority === task.priority) &&
      (!matchedBot || matchedBot.id === task.assigneeBotId)
    ) {
      if (remoteUpdatedMs > 0) {
        this.store.setJiraSyncState(task.id, { lastRemoteUpdatedAt: remoteUpdatedMs, lastSyncDirection: "pull" });
      }
      return { handled: Boolean(body.comment), ignoredReason: body.comment ? undefined : "No state delta (echo prevented)", task: this.store.get(task.id) };
    }

    this.applyRemoteFieldsToTask(task, issueKey, fields, config, jiraActor);
    return { handled: true, task: this.store.get(task.id) };
  }
}

