import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  computeRoomTaskOverview,
  DELIVERABLE_DECISIONS,
  type DeliverableDecision,
  type DeliverableItem,
  isQaBot,
  type AgentTask,
  type AgentTaskEvidenceType,
  type AgentTaskPriority,
  type AgentTaskStatus,
  type AgentTaskType,
  type TaskActivityType,
} from "../../shared/work-tasks.ts";
import { chiefLevel } from "../chief-level.ts";
import type { json as sendJson } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord, GroupRecord } from "../store.ts";
import type { JiraSyncService } from "../work-tasks-jira.ts";
import {
  dispatchWorkTaskRun,
  maybeTriggerAutoQaReview,
  maybeTriggerAutoRework,
  type WorkTaskDispatcher,
} from "../work-tasks-runtime.ts";
import type { TelegramBridgeService } from "../work-tasks-telegram.ts";
import { json as ingressJson, readRawBody, type IngressDoor } from "../webhook-ingress.ts";
import { parseAudioRange } from "../attachments.ts";
import {
  DELIVERABLE_TEXT_MAX_BYTES,
  currentVersion,
  deliverableStatus,
  openDeliverable,
  roomDeliverableFolders,
  scanDeliverables,
  type DeliverableAttachment,
  type DeliverableReviewStore,
  type FoundDeliverable,
} from "../deliverables.ts";
import { MESSAGE_FILE_DOWNLOAD_MAX_BYTES, messageFileDisposition, mimeFor } from "../message-file.ts";
import { WorkTaskError, type WorkTaskActor, type WorkTaskStore } from "../work-tasks.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

export interface WorkTaskRouteDeps {
  tasks: WorkTaskStore;
  jira: JiraSyncService;
  telegram?: TelegramBridgeService;
  dispatcher?: WorkTaskDispatcher;
  group: (id: string) => GroupRecord | undefined;
  groups: () => readonly GroupRecord[];
  groupByThread: (threadId: string) => GroupRecord | undefined;
  bot: (id: string) => BotRecord | undefined;
  visible: (auth: RequestAuth) => { everything: boolean; group: (id: string) => boolean; bot: (id: string) => boolean; thread?: (threadId: string) => boolean };
  actorName: (auth: RequestAuth) => string;
  /** Public base URL of the webhook receiver (`/hooks/...`), where Jira delivers its webhooks. */
  webhookBase?: () => string;
  /** What room members produced, and the person's decisions on it (server/deliverables.ts). */
  deliverables?: {
    reviews: DeliverableReviewStore;
    workspacesDir: string;
    taskWorkspacesDir: string;
    attachmentsDir: string;
    /** Looma's data folder: never read through a room's working folder. */
    dataDir?: string;
    messagesFor: (threadId: string) => ReadonlyArray<{
      role: string;
      at?: number;
      from?: { botId: string };
      attachments?: ReadonlyArray<{ kind: string; path: string; name?: string; source?: string; fromTool?: boolean }>;
    }>;
  };
}

const DELIVERABLES_PATH = /^\/api\/work-tasks\/rooms\/([\w-]+)\/deliverables(?:\/([a-f0-9]{32})\/(file|review))?$/;
/** The attachment store names files by their bytes: a hex-like stem and one extension, nothing else. */
const ATTACHMENT_URL = /^\/api\/attachments\/([A-Za-z0-9-]{1,128}\.[A-Za-z0-9]{1,10})$/;
const STORED_ATTACHMENT = /^[A-Za-z0-9-]{1,128}\.[A-Za-z0-9]{1,10}$/;

/** The stored file a chat attachment names: messages keep the absolute path of the copy in the attachments folder (an
 * older or relayed record can hold its URL). Anything else, or anything not directly in that folder, is not a file. */
export function storedAttachmentName(path: string, attachmentsDir: string): string | null {
  const fromUrl = ATTACHMENT_URL.exec(path)?.[1];
  if (fromUrl) return fromUrl;
  if (!isAbsolute(path)) return null;
  const name = basename(path);
  if (!STORED_ATTACHMENT.test(name)) return null;
  const parent = resolve(dirname(path));
  const folder = resolve(attachmentsDir);
  return (process.platform === "win32" ? parent.toLowerCase() === folder.toLowerCase() : parent === folder) ? name : null;
}
/** A scan is reused this long for opening files (a grid of thumbnails, a video's range requests) and for decisions. */
const DELIVERABLE_SCAN_REUSE_MS = 60_000;
/** The list itself is rescanned when its last scan is older than this. */
const DELIVERABLE_LIST_FRESH_MS = 2_000;

function roomAttachments(room: GroupRecord, attachmentsDir: string, messagesFor: NonNullable<WorkTaskRouteDeps["deliverables"]>["messagesFor"]): DeliverableAttachment[] {
  const found: DeliverableAttachment[] = [];
  const threads = new Set([room.threadId, ...(room.tasks ?? []).map((task) => task.threadId)]);
  for (const threadId of threads) {
    for (const message of messagesFor(threadId)) {
      if (message.role !== "bot" || !message.attachments?.length) continue;
      for (const attachment of message.attachments) {
        if (attachment.kind !== "image" && attachment.kind !== "file") continue;
        // A picture a tool returned while the bot worked (a screenshot, say) is not something it made.
        if (attachment.kind === "image" && attachment.fromTool) continue;
        const stored = storedAttachmentName(attachment.path, attachmentsDir);
        if (!stored) continue;
        found.push({
          absPath: join(attachmentsDir, stored),
          name: attachment.name || stored,
          ...(message.from?.botId ? { botId: message.from.botId } : {}),
          at: message.at ?? 0,
          ...(attachment.source ? { origin: attachment.source } : {}),
        });
      }
    }
  }
  return found;
}

async function serveDeliverable(req: IncomingMessage, res: ServerResponse, url: URL, hit: FoundDeliverable): Promise<void> {
  const asText = url.searchParams.get("text") === "1";
  const download = url.searchParams.get("download") === "1";
  const fail = (status: number, error: string) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(JSON.stringify({ error }));
  };
  if (asText && !hit.item.textual) return fail(415, "This file cannot be shown as text.");
  // Media streams in ranges, so its size is no reason to refuse it.
  const media = hit.item.kind === "video" || hit.item.kind === "audio";
  let opened: Awaited<ReturnType<typeof openDeliverable>>;
  try {
    opened = await openDeliverable(hit, asText ? DELIVERABLE_TEXT_MAX_BYTES : media ? Number.MAX_SAFE_INTEGER : MESSAGE_FILE_DOWNLOAD_MAX_BYTES);
  } catch (error) {
    const status = (error as { status?: number }).status ?? 500;
    return fail(status, error instanceof Error ? error.message : String(error));
  }
  const rawRange = Array.isArray(req.headers.range) ? req.headers.range[0] : req.headers.range;
  const range = media && !asText ? parseAudioRange(rawRange, opened.bytes) : { kind: "none" as const };
  if (range.kind === "unsatisfiable") {
    await opened.handle.close();
    res.writeHead(416, { "content-range": `bytes */${opened.bytes}`, "cache-control": "private, no-store", "x-content-type-options": "nosniff" });
    res.end();
    return;
  }
  const [start, end] = range.kind === "range" ? [range.start, range.end] : [0, Math.max(0, opened.bytes - 1)];
  const type = asText
    ? "text/plain; charset=utf-8"
    : hit.item.name.toLowerCase().endsWith(".svg") ? "image/svg+xml" : mimeFor(hit.item.name);
  res.writeHead(range.kind === "range" ? 206 : 200, {
    "content-type": type,
    "content-length": String(opened.bytes === 0 ? 0 : end - start + 1),
    ...(range.kind === "range" ? { "content-range": `bytes ${start}-${end}/${opened.bytes}` } : {}),
    ...(media ? { "accept-ranges": "bytes" } : {}),
    "content-disposition": download ? messageFileDisposition(hit.item.name) : messageFileDisposition(hit.item.name, "inline"),
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
    // A sandboxed document cannot host Chromium's PDF viewer, and a PDF runs no script in this origin.
    ...(type === "application/pdf" ? {} : { "content-security-policy": "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'" }),
  });
  if (opened.bytes === 0) {
    await opened.handle.close();
    res.end();
    return;
  }
  const stream = opened.handle.createReadStream({ start, end, autoClose: true });
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}

const JIRA_WEBHOOK_PATH = /^\/hooks\/jira\/([^/]+)$/;

/** Jira Cloud webhooks arrive on the webhook receiver; the secret in the address is their only credential. */
export function createJiraWebhookDoor(deps: { tasks: WorkTaskStore; jira: JiraSyncService }): IngressDoor {
  return async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const match = url.pathname.match(JIRA_WEBHOOK_PATH);
    if (!match) return false;
    if (req.method !== "POST") {
      ingressJson(res, 405, { error: "Webhooks accept POST requests" });
      return true;
    }
    let secret = "";
    try {
      secret = decodeURIComponent(match[1]!);
    } catch {}
    if (!deps.tasks.jiraWebhookSecretMatches(secret)) {
      ingressJson(res, 401, { error: "Invalid webhook URL or secret" });
      return true;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(await readRawBody(req));
    } catch (error) {
      const status = (error as { status?: number }).status === 413 ? 413 : 400;
      ingressJson(res, status, { error: status === 413 ? "Payload too large" : "Expected a JSON body" });
      return true;
    }
    const result = deps.jira.handleWebhook(payload);
    ingressJson(res, 200, {
      handled: result.handled,
      ...(result.ignoredReason ? { ignoredReason: result.ignoredReason } : {}),
      ...(result.task ? { taskKey: result.task.key } : {}),
    });
    return true;
  };
}

function isRoomCoordinatorBot(
  bot: BotRecord,
  room: GroupRecord | undefined,
  task?: Pick<AgentTask, "coordinatorBotId"> | null,
): boolean {
  if (task?.coordinatorBotId && task.coordinatorBotId === bot.id) return true;
  if (chiefLevel(bot)) return true;
  if (room && room.defaultResponder.kind === "member" && room.defaultResponder.botId === bot.id) return true;
  return false;
}

function defaultCoordinatorForRoom(room: GroupRecord | undefined, botLookup: (id: string) => BotRecord | undefined): string | undefined {
  if (!room) return undefined;
  if (room.defaultResponder.kind === "member" && room.defaultResponder.botId) {
    return room.defaultResponder.botId;
  }
  for (const id of room.memberIds) {
    const member = botLookup(id);
    if (member && chiefLevel(member)) return member.id;
  }
  return room.memberIds[0];
}

function maybeTriggerJiraAutoSync(
  tasks: WorkTaskStore,
  jira: JiraSyncService,
  task: AgentTask | undefined,
  comment?: { message: string; actor: { name?: string; role?: string; type?: string } },
): void {
  if (!task) return;
  const cfg = tasks.getRoomJiraConfig(task.roomId);
  if (!cfg.enabled || !cfg.autoSync) return;
  if (!task.jiraSync?.issueKey) {
    jira.maybeAutoCreateIssue(task.id);
    return;
  }
  void jira.syncTaskToJira(task.id, comment?.message, comment?.actor).catch((err) => {
    console.warn(`[work-tasks] Jira auto-sync failed for ${task.key}:`, err instanceof Error ? err.message : err);
  });
}

export function createWorkTaskRoutes(deps: WorkTaskRouteDeps): RouteHandler {
  const { tasks, jira, telegram, dispatcher, group, groups, bot, visible, actorName } = deps;

  // Scans are synchronous: one per room is reused for a moment instead of one per thumbnail or range request.
  /** Scans by room, reused while the room's folders, members and task threads stay the same. Who may see a file is
   * checked on every request, outside this shared cache. */
  const deliverableScans = new Map<string, { at: number; fingerprint: string; found: FoundDeliverable[]; truncated: boolean }>();

  return async ({ req, res, url, path, method, auth, json, readBody }: RouteContext) => {
    if (!path.startsWith("/api/work-tasks")) return PASS;
    const seen = visible(auth);
    const userActor: WorkTaskActor = {
      actorType: "user",
      actorId: auth.kind === "session" ? auth.session.id : "owner",
      actorName: actorName(auth),
    };

    try {
      // Jira inbound webhook receiver (public/token-optional or signed endpoint)
      if (path === "/api/work-tasks/jira/webhook" && method === "POST") {
        const body = await readBody(req);
        const result = jira.handleWebhook(body);
        return json(res, 200, result);
      }

      if (path === "/api/work-tasks/jira/webhook-url" && (method === "GET" || method === "POST")) {
        const secret = method === "POST" ? tasks.rotateJiraWebhookSecret() : tasks.jiraWebhookSecret();
        const base = (deps.webhookBase?.() ?? "").replace(/\/+$/, "");
        return json(res, 200, {
          url: `${base}/hooks/jira/${encodeURIComponent(secret)}`,
          publicReachable: base.startsWith("https://"),
        });
      }

      // Telegram Bridge Config & Connection Test
      if (path === "/api/work-tasks/telegram/config" && method === "GET") {
        return json(res, 200, { config: tasks.getTelegramConfig() });
      }

      if (path === "/api/work-tasks/telegram/config" && method === "PUT") {
        const body = (await readBody(req)) as Record<string, unknown> | null;
        if (!body || typeof body !== "object") return json(res, 400, { error: "Expected JSON body" });
        const saved = tasks.saveTelegramConfig({
          ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
          ...(Array.isArray(body.allowedChatIds) ? { allowedChatIds: body.allowedChatIds.map(String) } : {}),
          ...(typeof body.notifyOnBlocked === "boolean" ? { notifyOnBlocked: body.notifyOnBlocked } : {}),
          ...(typeof body.notifyOnBudgetExceeded === "boolean" ? { notifyOnBudgetExceeded: body.notifyOnBudgetExceeded } : {}),
          ...(typeof body.notifyOnDone === "boolean" ? { notifyOnDone: body.notifyOnDone } : {}),
          ...(typeof body.notifyOnRework === "boolean" ? { notifyOnRework: body.notifyOnRework } : {}),
          ...(typeof body.allowRemoteActions === "boolean" ? { allowRemoteActions: body.allowRemoteActions } : {}),
          ...(body.botToken === null || typeof body.botToken === "string" ? { botToken: body.botToken } : {}),
        });
        telegram?.reload();
        return json(res, 200, { config: saved });
      }

      if (path === "/api/work-tasks/telegram/test" && method === "POST") {
        if (!telegram) return json(res, 503, { ok: false, error: "Telegram bridge service is not available." });
        const result = await telegram.testConnection();
        return json(res, result.ok ? 200 : 502, { ...result, config: tasks.getTelegramConfig() });
      }

      // Telegram Bridge Control Plane
      if (path === "/api/work-tasks/telegram/query" && method === "GET") {
        const cmd = url.searchParams.get("cmd") ?? "/status";
        const roomId = url.searchParams.get("roomId") ?? undefined;
        if (roomId && !seen.group(roomId)) return json(res, 404, { error: "no such room" });
        const visibleRooms = groups()
          .filter((g) => !g.dm && seen.group(g.id))
          .map((g) => ({ id: g.id, name: g.name }));
        return json(res, 200, tasks.formatTelegramCommand(cmd, visibleRooms, roomId));
      }

      if (path === "/api/work-tasks/telegram/command" && method === "POST") {
        const body = (await readBody(req)) as { command?: unknown; text?: unknown; roomId?: unknown } | null;
        const cmd = typeof body?.command === "string" ? body.command : typeof body?.text === "string" ? body.text : "/status";
        const roomId = typeof body?.roomId === "string" && body.roomId ? body.roomId : undefined;
        if (roomId && !seen.group(roomId)) return json(res, 404, { error: "no such room" });
        const visibleRooms = groups()
          .filter((g) => !g.dm && seen.group(g.id))
          .map((g) => ({ id: g.id, name: g.name }));
        return json(res, 200, tasks.formatTelegramCommand(cmd, visibleRooms, roomId));
      }

      // Per-room Execution Timeline
      const timelineMatch = path.match(/^\/api\/work-tasks\/rooms\/([\w-]+)\/timeline$/);
      if (timelineMatch && method === "GET") {
        const roomId = timelineMatch[1]!;
        const room = group(roomId);
        if (!room || !seen.group(roomId)) return json(res, 404, { error: "no such room" });
        const limitRaw = Number(url.searchParams.get("limit") ?? 150);
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, Math.floor(limitRaw)) : 150;
        const events = tasks.listRoomTimeline(roomId, limit);
        const allRoomTasks = tasks.list({ roomId });
        const members = room.memberIds
          .map((id) => bot(id))
          .filter((b): b is BotRecord => Boolean(b))
          .map((b) => ({ id: b.id, name: b.name, ...(b.title ? { title: b.title } : {}), busy: Boolean(b.busy) }));
        return json(res, 200, { events, overview: computeRoomTaskOverview(allRoomTasks, members) });
      }

      // What room members produced: list, open, decide
      const deliverablesMatch = path.match(DELIVERABLES_PATH);
      if (deliverablesMatch && deps.deliverables) {
        const roomId = deliverablesMatch[1]!;
        const room = group(roomId);
        if (!room || !seen.group(roomId)) return json(res, 404, { error: "no such room" });
        const { reviews, workspacesDir, taskWorkspacesDir, attachmentsDir, dataDir, messagesFor } = deps.deliverables;
        const folders = roomDeliverableFolders({
          room, memberIds: room.memberIds, tasks: tasks.list({ roomId }), workspacesDir, taskWorkspacesDir,
          privateDirs: [attachmentsDir, ...(dataDir ? [dataDir] : [])],
        });
        // Any change to where the room's files come from (a member leaves, a folder or a task's thread changes) makes
        // the cached scan stale at once, whatever its age.
        const fingerprint = JSON.stringify([
          room.threadId,
          (room.tasks ?? []).map((task) => task.threadId),
          folders.map((folder) => [folder.source, folder.root, folder.botId ?? "", folder.threadId ?? "", folder.taskId ?? "", folder.taskKey ?? ""]),
        ]);
        const scan = (maxAgeMs: number): { found: FoundDeliverable[]; truncated: boolean } => {
          const cached = deliverableScans.get(roomId);
          if (cached && cached.fingerprint === fingerprint && Date.now() - cached.at <= maxAgeMs) return cached;
          const fresh = scanDeliverables(roomId, folders, roomAttachments(room, attachmentsDir, messagesFor));
          deliverableScans.set(roomId, { at: Date.now(), fingerprint, ...fresh });
          return fresh;
        };
        // What this viewer may see: on a Team Cloud another person's conversation is hidden even from an admin.
        const canSee = (hit: FoundDeliverable): boolean =>
          (!hit.item.botId || seen.bot(hit.item.botId)) && (!hit.item.threadId || !seen.thread || seen.thread(hit.item.threadId));
        const toItem = (hit: FoundDeliverable): DeliverableItem => {
          const history = reviews.history(hit.fileKey);
          const name = hit.item.botId ? bot(hit.item.botId)?.name : undefined;
          return { ...hit.item, ...(name ? { botName: name } : {}), history, status: deliverableStatus(history, hit.item.modifiedAt, hit.item.bytes) };
        };
        const [, , id, sub] = deliverablesMatch;
        if (!id) {
          if (method !== "GET") return json(res, 405, { error: "method not allowed" });
          const listed = scan(DELIVERABLE_LIST_FRESH_MS);
          return json(res, 200, { items: listed.found.filter(canSee).map(toItem), reviewsReadable: reviews.readable, truncated: listed.truncated });
        }
        const lookup = (maxAgeMs: number) => scan(maxAgeMs).found.find((one) => one.item.id === id);
        const found = lookup(DELIVERABLE_SCAN_REUSE_MS) ?? lookup(0);
        const hit = found && canSee(found) ? found : undefined;
        if (!hit) return json(res, 404, { error: "This file is no longer there." });
        if (sub === "file" && method === "GET") {
          await serveDeliverable(req, res, url, hit);
          return;
        }
        if (sub === "review" && method === "POST") {
          const body = (await readBody(req)) as { decision?: unknown; comment?: unknown; modifiedAt?: unknown; bytes?: unknown } | null;
          const decision = body?.decision;
          if (typeof decision !== "string" || !DELIVERABLE_DECISIONS.includes(decision as DeliverableDecision)) {
            return json(res, 400, { error: "decision must be approved, rejected or changes_requested" });
          }
          const comment = typeof body?.comment === "string" ? body.comment.trim() : "";
          if (decision === "changes_requested" && !comment) {
            return json(res, 400, { error: "Say what should change." });
          }
          // A decision is on the version the person looked at: if the file moved on since, they must look again.
          const seenAt = body?.modifiedAt;
          const seenBytes = body?.bytes;
          if (typeof seenAt !== "number" || !Number.isFinite(seenAt) || typeof seenBytes !== "number" || !Number.isFinite(seenBytes)) {
            return json(res, 400, { error: "modifiedAt and bytes (the version you reviewed) are required" });
          }
          const now = currentVersion(hit);
          if (now === null) return json(res, 404, { error: "This file is no longer there." });
          if (now.modifiedAt !== seenAt || now.bytes !== seenBytes) {
            deliverableScans.delete(roomId);
            return json(res, 409, { error: "This file changed after you opened it. Look at the new version first.", code: "changed" });
          }
          try {
            reviews.record(hit.fileKey, roomId, {
              decision: decision as DeliverableDecision,
              ...(comment ? { comment } : {}),
              decidedBy: actorName(auth),
              fileModifiedAt: now.modifiedAt,
              fileBytes: now.bytes,
            });
          } catch (error) {
            console.error("[deliverables] a decision could not be saved:", error);
            return json(res, 500, {
              error: reviews.readable
                ? "The decision could not be saved. Nothing was changed; try again."
                : "Your saved decisions could not be read, so new ones are not saved.",
            });
          }
          deliverableScans.delete(roomId);
          // The answer describes the version that was decided on, which a reused scan may not have seen yet.
          return json(res, 200, { item: toItem({ ...hit, item: { ...hit.item, modifiedAt: now.modifiedAt, bytes: now.bytes } }) });
        }
        return json(res, 405, { error: "method not allowed" });
      }

      // Per-room Jira config
      const jiraMatch = path.match(/^\/api\/work-tasks\/rooms\/([\w-]+)\/jira$/);
      if (jiraMatch) {
        const roomId = jiraMatch[1]!;
        if (!group(roomId) || !seen.group(roomId)) return json(res, 404, { error: "no such room" });
        if (method === "GET") {
          return json(res, 200, { config: tasks.getRoomJiraConfig(roomId) });
        }
        if (method === "PUT") {
          const body = (await readBody(req)) as Record<string, unknown> | null;
          if (!body || typeof body !== "object") return json(res, 400, { error: "Expected JSON body" });
          const saved = tasks.saveRoomJiraConfig(roomId, {
            ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
            ...(typeof body.baseUrl === "string" ? { baseUrl: body.baseUrl } : {}),
            ...(typeof body.email === "string" ? { email: body.email } : {}),
            ...(typeof body.projectKey === "string" ? { projectKey: body.projectKey } : {}),
            ...(typeof body.issueType === "string" ? { issueType: body.issueType } : {}),
            ...(typeof body.assigneeCustomFieldId === "string" ? { assigneeCustomFieldId: body.assigneeCustomFieldId } : {}),
            ...(body.statusMap && typeof body.statusMap === "object" && !Array.isArray(body.statusMap)
              ? { statusMap: body.statusMap as Partial<Record<AgentTaskStatus, string>> }
              : {}),
            ...(typeof body.autoSync === "boolean" ? { autoSync: body.autoSync } : {}),
            ...(body.apiToken === null || typeof body.apiToken === "string" ? { apiToken: body.apiToken } : {}),
          });
          return json(res, 200, { config: saved });
        }
      }

      // Collection routes
      if (path === "/api/work-tasks" && method === "GET") {
        const roomId = url.searchParams.get("roomId") ?? undefined;
        if (roomId && (!group(roomId) || !seen.group(roomId))) {
          return json(res, 404, { error: "no such room" });
        }
        const statusParam = url.searchParams.get("status") as AgentTaskStatus | null;
        const typeParam = url.searchParams.get("type") as AgentTaskType | null;
        const priorityParam = url.searchParams.get("priority") as AgentTaskPriority | null;
        const list = tasks
          .list({
            ...(roomId ? { roomId } : {}),
            ...(url.searchParams.get("assigneeBotId") ? { assigneeBotId: url.searchParams.get("assigneeBotId")! } : {}),
            ...(url.searchParams.get("assigneeRole") ? { assigneeRole: url.searchParams.get("assigneeRole")! } : {}),
            ...(statusParam ? { status: statusParam } : {}),
            ...(typeParam ? { type: typeParam } : {}),
            ...(priorityParam ? { priority: priorityParam } : {}),
            ...(url.searchParams.get("parentTaskId") ? { parentTaskId: url.searchParams.get("parentTaskId")! } : {}),
            ...(url.searchParams.get("q") ? { q: url.searchParams.get("q")! } : {}),
            ...(url.searchParams.get("needsUserAction") === "true" ? { needsUserAction: true } : {}),
            ...(url.searchParams.get("overdue") === "true" ? { overdue: true } : {}),
          })
          .filter((t) => seen.group(t.roomId));

        let overview = undefined;
        if (roomId) {
          const room = group(roomId)!;
          const allRoomTasks = tasks.list({ roomId });
          const members = room.memberIds
            .map((id) => bot(id))
            .filter((b): b is BotRecord => Boolean(b))
            .map((b) => ({
              id: b.id,
              name: b.name,
              ...(b.title ? { title: b.title } : {}),
              busy: Boolean(b.busy),
            }));
          overview = computeRoomTaskOverview(allRoomTasks, members);
        }
        return json(res, 200, { tasks: list, ...(overview ? { overview } : {}) });
      }

      if (path === "/api/work-tasks" && method === "POST") {
        const body = (await readBody(req)) as Record<string, unknown> | null;
        if (!body || typeof body !== "object") return json(res, 400, { error: "Expected JSON body" });
        const roomId = typeof body.roomId === "string" ? body.roomId : "";
        const room = group(roomId);
        if (!room || !seen.group(roomId)) return json(res, 404, { error: "no such room" });

        const assigneeId = typeof body.assigneeBotId === "string" && body.assigneeBotId ? body.assigneeBotId : undefined;
        const assigneeBot = assigneeId ? bot(assigneeId) : undefined;
        const coordinatorBotId =
          typeof body.coordinatorBotId === "string" && body.coordinatorBotId
            ? body.coordinatorBotId
            : defaultCoordinatorForRoom(room, bot);

        const created = tasks.create(
          {
            roomId,
            ...(typeof body.parentTaskId === "string" && body.parentTaskId ? { parentTaskId: body.parentTaskId } : {}),
            ...(typeof body.type === "string" ? { type: body.type as AgentTaskType } : {}),
            title: String(body.title ?? ""),
            ...(typeof body.description === "string" ? { description: body.description } : {}),
            ...(typeof body.status === "string" ? { status: body.status as AgentTaskStatus } : {}),
            ...(typeof body.priority === "string" ? { priority: body.priority as AgentTaskPriority } : {}),
            ...(coordinatorBotId ? { coordinatorBotId } : {}),
            ...(assigneeId ? { assigneeBotId: assigneeId } : {}),
            assigneeName: typeof body.assigneeName === "string" ? body.assigneeName : assigneeBot?.name,
            assigneeRole: typeof body.assigneeRole === "string" ? body.assigneeRole : assigneeBot?.title,
            ...(typeof body.qaBotId === "string" && body.qaBotId ? { qaBotId: body.qaBotId } : {}),
            ...(typeof body.autoQa === "boolean" ? { autoQa: body.autoQa } : {}),
            ...(typeof body.budgetUsd === "number" && Number.isFinite(body.budgetUsd) && body.budgetUsd > 0
              ? { budgetUsd: body.budgetUsd }
              : {}),
            ...(Array.isArray(body.acceptanceCriteria) ? { acceptanceCriteria: body.acceptanceCriteria.map(String) } : {}),
            ...(Array.isArray(body.labels) ? { labels: body.labels.map(String) } : {}),
            ...(typeof body.dueAt === "number" ? { dueAt: body.dueAt } : {}),
            ...(typeof body.estimate === "number" ? { estimate: body.estimate } : {}),
            ...(typeof body.threadId === "string" ? { threadId: body.threadId } : {}),
            ...(typeof body.assignmentId === "string" ? { assignmentId: body.assignmentId } : {}),
            ...(Array.isArray(body.dependencies) ? { dependencies: body.dependencies.map(String) } : {}),
            ...(Array.isArray(body.blockedBy) ? { blockedBy: body.blockedBy.map(String) } : {}),
          },
          userActor,
        );
        jira.maybeAutoCreateIssue(created.task.id);
        return json(res, 201, created);
      }

      // Single task routes
      const taskMatch = path.match(/^\/api\/work-tasks\/([\w-]+)(?:\/(run|qa|comments|evidence|jira\/create|jira\/link|jira\/sync|jira\/pull))?$/);
      if (!taskMatch) return PASS;
      const idOrKey = taskMatch[1]!;
      const sub = taskMatch[2];
      const existing = tasks.get(idOrKey);
      if (!existing || !seen.group(existing.roomId)) {
        return json(res, 404, { error: "Task not found" });
      }

      if (!sub && method === "GET") {
        return json(res, 200, {
          task: existing,
          subtasks: tasks.subtasks(existing.id),
          activities: tasks.activities(existing.id),
        });
      }

      if (!sub && method === "PATCH") {
        const body = (await readBody(req)) as Record<string, unknown> | null;
        if (!body || typeof body !== "object") return json(res, 400, { error: "Expected JSON body" });
        const nextAssigneeId = body.assigneeBotId === null
          ? null
          : typeof body.assigneeBotId === "string"
            ? body.assigneeBotId
            : undefined;
        const nextBot = typeof nextAssigneeId === "string" ? bot(nextAssigneeId) : undefined;
        const updated = tasks.update(
          existing.id,
          {
            ...(typeof body.title === "string" ? { title: body.title } : {}),
            ...(typeof body.description === "string" ? { description: body.description } : {}),
            ...(typeof body.type === "string" ? { type: body.type as AgentTaskType } : {}),
            ...(typeof body.status === "string" ? { status: body.status as AgentTaskStatus } : {}),
            ...(typeof body.statusNote === "string" ? { statusNote: body.statusNote } : {}),
            ...(typeof body.priority === "string" ? { priority: body.priority as AgentTaskPriority } : {}),
            ...(body.parentTaskId === null || typeof body.parentTaskId === "string"
              ? { parentTaskId: body.parentTaskId }
              : {}),
            ...(body.coordinatorBotId === null || typeof body.coordinatorBotId === "string"
              ? { coordinatorBotId: body.coordinatorBotId }
              : {}),
            ...(nextAssigneeId !== undefined
              ? {
                  assigneeBotId: nextAssigneeId,
                  assigneeName: typeof body.assigneeName === "string" ? body.assigneeName : nextBot?.name ?? null,
                  assigneeRole: typeof body.assigneeRole === "string" ? body.assigneeRole : nextBot?.title ?? null,
                }
              : {}),
            ...(body.qaBotId === null || typeof body.qaBotId === "string" ? { qaBotId: body.qaBotId } : {}),
            ...(typeof body.autoQa === "boolean" ? { autoQa: body.autoQa } : {}),
            ...(body.budgetUsd === null || typeof body.budgetUsd === "number" ? { budgetUsd: body.budgetUsd } : {}),
            ...(Array.isArray(body.acceptanceCriteria) ? { acceptanceCriteria: body.acceptanceCriteria.map(String) } : {}),
            ...(Array.isArray(body.labels) ? { labels: body.labels.map(String) } : {}),
            ...(body.dueAt === null || typeof body.dueAt === "number" ? { dueAt: body.dueAt } : {}),
            ...(body.estimate === null || typeof body.estimate === "number" ? { estimate: body.estimate } : {}),
            ...(Array.isArray(body.dependencies) ? { dependencies: body.dependencies.map(String) } : {}),
            ...(Array.isArray(body.blockedBy) ? { blockedBy: body.blockedBy.map(String) } : {}),
            ...(typeof body.needsUserAction === "boolean" ? { needsUserAction: body.needsUserAction } : {}),
            ...(body.needsUserReason === null || typeof body.needsUserReason === "string"
              ? { needsUserReason: body.needsUserReason }
              : {}),
          },
          userActor,
        );
        maybeTriggerJiraAutoSync(tasks, jira, updated);
        if (dispatcher && updated.status !== existing.status) {
          if (updated.status === "in-review") {
            void maybeTriggerAutoQaReview({
              workTasks: tasks,
              jira,
              group,
              botLookup: bot,
              dispatcher,
              taskId: updated.id,
            });
          } else if (updated.status === "rework" && existing.status === "in-review") {
            void maybeTriggerAutoRework({
              workTasks: tasks,
              jira,
              group,
              botLookup: bot,
              dispatcher,
              taskId: updated.id,
              reason: typeof body.statusNote === "string" ? body.statusNote : undefined,
            });
          }
        }
        return json(res, 200, { task: updated });
      }

      if (sub === "run" && method === "POST") {
        if (!dispatcher) return json(res, 503, { error: "Task runtime dispatcher is not available." });
        const body = (await readBody(req).catch(() => null)) as Record<string, unknown> | null;
        const result = await dispatchWorkTaskRun({
          workTasks: tasks,
          jira,
          group,
          botLookup: bot,
          dispatcher,
          taskId: existing.id,
          actor: userActor,
          ...(typeof body?.botId === "string" && body.botId ? { botIdOverride: body.botId } : {}),
          ...(typeof body?.prompt === "string" && body.prompt ? { extraPrompt: body.prompt } : {}),
          ...(body?.force === true ? { force: true } : {}),
        });
        return json(res, result.ok ? 200 : 409, result);
      }

      if (sub === "qa" && method === "POST") {
        if (!dispatcher) return json(res, 503, { error: "Task runtime dispatcher is not available." });
        const result = await maybeTriggerAutoQaReview({
          workTasks: tasks,
          jira,
          group,
          botLookup: bot,
          dispatcher,
          taskId: existing.id,
          force: true,
        });
        return json(res, result.dispatched ? 200 : 409, result);
      }

      if (!sub && method === "DELETE") {
        tasks.delete(existing.id, userActor);
        return json(res, 200, { ok: true });
      }

      if (sub === "comments" && method === "POST") {
        const body = (await readBody(req)) as Record<string, unknown> | null;
        const message = typeof body?.message === "string" ? body.message : "";
        const type = typeof body?.type === "string" ? (body.type as TaskActivityType) : "comment";
        const updated = tasks.addActivity(existing.id, { type, message }, userActor);
        maybeTriggerJiraAutoSync(tasks, jira, updated, {
          message,
          actor: { name: userActor.actorName, type: "user" },
        });
        return json(res, 201, { task: updated, activities: tasks.activities(existing.id) });
      }

      if (sub === "evidence" && method === "POST") {
        const body = (await readBody(req)) as Record<string, unknown> | null;
        const type = typeof body?.type === "string" ? (body.type as AgentTaskEvidenceType) : "message";
        const label = typeof body?.label === "string" ? body.label : "";
        const value = typeof body?.value === "string" ? body.value : "";
        const updated = tasks.addEvidence(existing.id, { type, label, value }, userActor);
        return json(res, 201, { task: updated, activities: tasks.activities(existing.id) });
      }

      if (sub === "jira/create" && method === "POST") {
        const out = await jira.createIssueForTask(existing.id);
        return json(res, out.ok ? 201 : 502, out);
      }

      if (sub === "jira/link" && method === "POST") {
        const body = (await readBody(req)) as Record<string, unknown> | null;
        const issueKey = typeof body?.issueKey === "string" ? body.issueKey : "";
        const out = await jira.linkIssue(existing.id, issueKey);
        return json(res, out.ok ? 200 : 400, out);
      }

      if (sub === "jira/sync" && method === "POST") {
        const out = await jira.syncTaskToJira(existing.id);
        return json(res, out.ok ? 200 : 502, out);
      }

      if (sub === "jira/pull" && method === "POST") {
        const out = await jira.pullFromJira(existing.id);
        return json(res, out.ok ? 200 : 502, out);
      }

      return PASS;
    } catch (error) {
      if (error instanceof WorkTaskError) {
        return json(res, error.status, { error: error.message });
      }
      throw error;
    }
  };
}

export interface InternalWorkTaskContext {
  method: string;
  path: string;
  url: URL;
  res: ServerResponse;
  json: typeof sendJson;
  bot: BotRecord;
  threadId: string;
  readBody: () => Promise<unknown>;
  tasks: WorkTaskStore;
  jira: JiraSyncService;
  dispatcher?: WorkTaskDispatcher;
  group: (id: string) => GroupRecord | undefined;
  groupByThread: (threadId: string) => GroupRecord | undefined;
  groups: () => readonly GroupRecord[];
  botLookup: (id: string) => BotRecord | undefined;
}

/**
 * Internal agent endpoints (`/api/internal/work-tasks*`).
 * Security invariant: Actor identity (`actorId`, `actorName`, `actorRole`) is ALWAYS resolved from
 * the authenticated `internalCapability` (`ctx.bot`, `ctx.threadId`), never from body parameters.
 */
export async function handleInternalWorkTaskRoute(ctx: InternalWorkTaskContext): Promise<typeof PASS | void> {
  const { method, path, url, res, json, bot, threadId, readBody, tasks, jira, dispatcher, group, groupByThread, groups, botLookup } = ctx;
  if (!path.startsWith("/api/internal/work-tasks")) return PASS;

  const sourceRoom = groupByThread(threadId);
  const memberRooms = groups().filter((g) => !g.dm && g.memberIds.includes(bot.id));

  const resolveActorFor = (room: GroupRecord | undefined, task?: AgentTask | null): WorkTaskActor => {
    const isCoordinator = isRoomCoordinatorBot(bot, room, task);
    const isQa = isQaBot(bot, task);
    const actorRole = bot.title?.trim() || (isCoordinator ? "Coordinator" : isQa ? "QA" : "Worker");
    return {
      actorType: "agent",
      actorId: bot.id,
      actorName: bot.name,
      actorRole,
      isCoordinator,
      isQa,
    };
  };

  try {
    if (path === "/api/internal/work-tasks" && method === "GET") {
      const requestedRoomId = url.searchParams.get("roomId") ?? sourceRoom?.id;
      const room = requestedRoomId ? group(requestedRoomId) : undefined;
      if (requestedRoomId && (!room || (!room.memberIds.includes(bot.id) && !chiefLevel(bot)))) {
        return json(res, 403, { error: "You can only inspect work tasks in rooms you belong to." });
      }
      const allowedRoomIds = new Set(memberRooms.map((r) => r.id));
      const status = url.searchParams.get("status") as AgentTaskStatus | null;
      const assigneeBotId = url.searchParams.get("assigneeBotId") ?? undefined;
      const list = tasks
        .list({
          ...(requestedRoomId ? { roomId: requestedRoomId } : {}),
          ...(status ? { status } : {}),
          ...(assigneeBotId ? { assigneeBotId } : {}),
        })
        .filter((t) => chiefLevel(bot) || allowedRoomIds.has(t.roomId) || t.assigneeBotId === bot.id);
      return json(res, 200, { tasks: list });
    }

    if (path === "/api/internal/work-tasks" && method === "POST") {
      const body = (await readBody()) as Record<string, unknown> | null;
      if (!body || typeof body !== "object") return json(res, 400, { error: "Expected JSON body" });
      const roomId = typeof body.roomId === "string" && body.roomId ? body.roomId : sourceRoom?.id ?? memberRooms[0]?.id ?? "";
      const room = group(roomId);
      if (!room) return json(res, 400, { error: "roomId is required when creating a task outside a room." });
      if (!room.memberIds.includes(bot.id) && !chiefLevel(bot)) {
        return json(res, 403, { error: "You are not a member of that room." });
      }

      const assigneeId = typeof body.assigneeBotId === "string" && body.assigneeBotId ? body.assigneeBotId : undefined;
      const assigneeBot = assigneeId ? botLookup(assigneeId) : undefined;
      if (assigneeId && !assigneeBot) return json(res, 400, { error: `Unknown assignee bot "${assigneeId}".` });

      const actor = resolveActorFor(room, null);
      const created = tasks.create(
        {
          roomId: room.id,
          ...(typeof body.parentTaskId === "string" && body.parentTaskId ? { parentTaskId: body.parentTaskId } : {}),
          ...(typeof body.type === "string" ? { type: body.type as AgentTaskType } : {}),
          title: String(body.title ?? ""),
          ...(typeof body.description === "string" ? { description: body.description } : {}),
          ...(typeof body.priority === "string" ? { priority: body.priority as AgentTaskPriority } : {}),
          coordinatorBotId: isRoomCoordinatorBot(bot, room) ? bot.id : defaultCoordinatorForRoom(room, botLookup),
          ...(assigneeId ? { assigneeBotId: assigneeId } : {}),
          ...(assigneeBot ? { assigneeName: assigneeBot.name, assigneeRole: typeof body.assigneeRole === "string" ? body.assigneeRole : assigneeBot.title } : {}),
          ...(typeof body.qaBotId === "string" ? { qaBotId: body.qaBotId } : {}),
          ...(Array.isArray(body.acceptanceCriteria) ? { acceptanceCriteria: body.acceptanceCriteria.map(String) } : {}),
          ...(Array.isArray(body.labels) ? { labels: body.labels.map(String) } : {}),
          ...(typeof body.dueAt === "number" ? { dueAt: body.dueAt } : {}),
          ...(Array.isArray(body.dependencies) ? { dependencies: body.dependencies.map(String) } : {}),
        },
        actor,
      );
      jira.maybeAutoCreateIssue(created.task.id);
      return json(res, 201, created);
    }

    const detailMatch = path.match(/^\/api\/internal\/work-tasks\/([\w-]+)$/);
    if (detailMatch && method === "GET") {
      const task = tasks.get(detailMatch[1]!);
      if (!task) return json(res, 404, { error: "Task not found" });
      const room = group(task.roomId);
      if (!chiefLevel(bot) && task.assigneeBotId !== bot.id && !room?.memberIds.includes(bot.id)) {
        return json(res, 403, { error: "Access denied for this task." });
      }
      return json(res, 200, {
        task,
        subtasks: tasks.subtasks(task.id),
        activities: tasks.activities(task.id),
      });
    }

    if (detailMatch && method === "PATCH") {
      const task = tasks.get(detailMatch[1]!);
      if (!task) return json(res, 404, { error: "Task not found" });
      const room = group(task.roomId);
      if (!chiefLevel(bot) && task.assigneeBotId !== bot.id && !room?.memberIds.includes(bot.id)) {
        return json(res, 403, { error: "Access denied for this task." });
      }
      const actor = resolveActorFor(room, task);
      const body = (await readBody()) as Record<string, unknown> | null;
      if (!body || typeof body !== "object") return json(res, 400, { error: "Expected JSON body" });

      let latest = task;

      if (typeof body.assigneeBotId === "string" && body.assigneeBotId && body.assigneeBotId !== latest.assigneeBotId) {
        const nextAssignee = botLookup(body.assigneeBotId);
        if (!nextAssignee) return json(res, 400, { error: `Unknown assignee bot "${body.assigneeBotId}".` });
        latest = tasks.assign(
          latest.id,
          {
            assigneeBotId: nextAssignee.id,
            assigneeName: nextAssignee.name,
            assigneeRole: typeof body.assigneeRole === "string" ? body.assigneeRole : nextAssignee.title,
          },
          actor,
        );
      }

      if (typeof body.status === "string" && body.status !== latest.status) {
        const nextStatus = body.status as AgentTaskStatus;
        if ((nextStatus === "in-review" || nextStatus === "done") && tasks.hasUnfinishedSubtasks(latest.id)) {
          return json(res, 409, {
            error: "Cannot move task to review/done while child subtasks are still in progress.",
          });
        }
        const prevStatus = latest.status;
        const statusNote = typeof body.statusNote === "string" ? body.statusNote : typeof body.comment === "string" ? body.comment : undefined;
        latest = tasks.transition(latest.id, nextStatus, actor, {
          message: statusNote,
        });
        maybeTriggerJiraAutoSync(tasks, jira, latest);
        if (dispatcher) {
          if (nextStatus === "in-review") {
            void maybeTriggerAutoQaReview({
              workTasks: tasks,
              jira,
              group,
              botLookup,
              dispatcher,
              taskId: latest.id,
              workerSummary: statusNote,
            });
          } else if (nextStatus === "rework" && prevStatus === "in-review") {
            void maybeTriggerAutoRework({
              workTasks: tasks,
              jira,
              group,
              botLookup,
              dispatcher,
              taskId: latest.id,
              reason: statusNote,
            });
          }
        }
      }

      if (typeof body.progress === "string" && body.progress.trim()) {
        latest = tasks.addActivity(latest.id, { type: "progress", message: body.progress }, actor);
      }

      if (typeof body.comment === "string" && body.comment.trim() && body.status === undefined) {
        latest = tasks.addActivity(latest.id, { type: "comment", message: body.comment }, actor);
        maybeTriggerJiraAutoSync(tasks, jira, latest, {
          message: body.comment,
          actor: { name: actor.actorName, role: actor.actorRole, type: "agent" },
        });
      }

      if (body.evidence && typeof body.evidence === "object") {
        const ev = body.evidence as Record<string, unknown>;
        latest = tasks.addEvidence(
          latest.id,
          {
            type: (typeof ev.type === "string" ? ev.type : "message") as AgentTaskEvidenceType,
            label: String(ev.label ?? "Evidence"),
            value: String(ev.value ?? ""),
          },
          actor,
        );
      }

      return json(res, 200, { task: latest, activities: tasks.activities(latest.id) });
    }

    return PASS;
  } catch (error) {
    if (error instanceof WorkTaskError) {
      return json(res, error.status, { error: error.message });
    }
    throw error;
  }
}

