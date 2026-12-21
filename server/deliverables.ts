// What a room's members produced, and the person's decision on each file.
//
// Sources, per room: each member's own folder (where a room member works when the room has no working folder,
// server/room-cwd.ts), the room's working folder, the folder of each work task's thread in the room, and the files
// members attached in the room's chat. A file is only ever reached by an opaque id that a scan maps back to a path
// inside one of those folders; the renderer never names a path.
import { createHash } from "node:crypto";
import { constants, lstatSync, statSync, mkdirSync, readdirSync, readFileSync, realpathSync, type Dirent } from "node:fs";
import { open, realpath, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { z } from "zod";

import type {
  AgentTask,
  DeliverableDecision,
  DeliverableItem,
  DeliverableKind,
  DeliverableReview,
  DeliverableSource,
  DeliverableStatus,
} from "../shared/work-tasks.ts";
import { writeFileAtomic } from "./atomic.ts";
import { messageFileDownloadName } from "./message-file.ts";
import { SECRET_FOLDER } from "./secret-folder.ts";

const IMAGE = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".avif"]);
const VIDEO = new Set([".mp4", ".webm", ".mov", ".m4v"]);
const AUDIO = new Set([".mp3", ".wav", ".ogg", ".oga", ".m4a", ".aac", ".flac", ".opus"]);
const OFFICE = new Set([".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt", ".ods", ".odp", ".rtf"]);
const TEXT = new Set([
  ".md", ".markdown", ".txt", ".csv", ".tsv", ".json", ".yaml", ".yml", ".xml", ".html", ".htm", ".css", ".scss",
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".java", ".kt", ".c", ".h", ".cpp", ".hpp", ".cs", ".go",
  ".rs", ".php", ".rb", ".swift", ".sql", ".sh", ".bat", ".ps1", ".ini", ".toml", ".log", ".vue", ".svelte", ".dart",
]);

/** A bot's own folder also holds its standing instructions, memory and skills: those are not deliverables, wherever
 * they turn up at the top of a scanned folder (a room's folder can be a member's own folder). */
const INTERNAL_TOP = new Set([
  "memory.md", "soul.md", "agents.md", "claude.md", "gemini.md", "memory", "skills", "inbox", ".mcp.json",
]);
/** Never walked anywhere: tooling, dependencies, version control and build output. */
const SKIPPED_DIRS = new Set([
  "node_modules", "__pycache__", "venv", "vendor", "dist", "build", "out", "target", "release", "coverage", "bin", "obj",
]);
/** Key and credential files are never listed, whatever folder they sit in. */
const SENSITIVE_NAME = /^(id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|credentials?(\.json)?|secrets?\.(json|ya?ml|toml|env)|.*\.(pem|key|pfx|p12|kdbx|keystore|jks))$/i;

export const DELIVERABLES_MAX_DEPTH = 4;
/** Shown per folder, newest first. */
export const DELIVERABLES_MAX_PER_SOURCE = 300;
/** Files looked at per folder; the newest of them are kept. A folder with more is marked as only partly scanned. */
export const DELIVERABLES_VISIT_PER_SOURCE = 5000;
/** Text shown inline is capped; bigger text files are downloads. */
export const DELIVERABLE_TEXT_MAX_BYTES = 1024 * 1024;

const samePath = (a: string, b: string): boolean => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
const inside = (root: string, path: string): boolean => {
  const [r, p] = process.platform === "win32" ? [root.toLowerCase(), path.toLowerCase()] : [root, path];
  return p === r || p.startsWith(r.endsWith(sep) ? r : r + sep);
};
/** Windows can name one folder two ways (C:\x and \\?\C:\x); comparisons use the plain form. */
export function stripExtendedPrefix(path: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return path;
  if (path.startsWith("\\\\?\\UNC\\")) return `\\\\${path.slice(8)}`;
  if (path.startsWith("\\\\?\\")) return path.slice(4);
  return path;
}
/** One way to resolve a path everywhere (scan, exclusions, opening): the operating system's own, in its plain form. */
const canonicalSync = (path: string): string => stripExtendedPrefix(realpathSync.native(path));
const canonical = async (path: string): Promise<string> => stripExtendedPrefix(await realpath(path));
const SECRET_SEGMENT = SECRET_FOLDER.toLowerCase();
/** The secret folder in any letter case: Windows does not tell them apart. */
const inSecret = (path: string): boolean => path.split(/[\\/]/).some((segment) => segment.toLowerCase() === SECRET_SEGMENT);

/** What a scan never lists, checked again on the file a path really leads to when it is opened: a link inside a folder
 * must not reach a hidden file, a key, the bot's memory or the secret folder that the scan itself skipped. */
function refusedTarget(root: string, target: string): boolean {
  if (inSecret(target)) return true;
  const segments = relative(root, target).split(/[\\/]/).filter(Boolean);
  if (!segments.length) return true;
  if (segments.some((segment) => segment.startsWith(".") || SKIPPED_DIRS.has(segment.toLowerCase()))) return true;
  if (INTERNAL_TOP.has(segments[0]!.toLowerCase())) return true;
  return SENSITIVE_NAME.test(segments.at(-1)!);
}

export function deliverableKind(name: string): DeliverableKind {
  const ext = extname(name).toLowerCase();
  if (IMAGE.has(ext)) return "image";
  if (VIDEO.has(ext)) return "video";
  if (AUDIO.has(ext)) return "audio";
  if (OFFICE.has(ext) || TEXT.has(ext)) return "document";
  return "other";
}

export const isTextualDeliverable = (name: string): boolean => TEXT.has(extname(name).toLowerCase());

/** One file, whichever room shows it: decisions follow the file, not the room. */
export function deliverableFileKey(absPath: string): string {
  const normal = resolve(absPath);
  return createHash("sha256").update(process.platform === "win32" ? normal.toLowerCase() : normal).digest("hex").slice(0, 32);
}

export function deliverableId(roomId: string, absPath: string): string {
  return createHash("sha256").update(`${roomId}\0${deliverableFileKey(absPath)}`).digest("hex").slice(0, 32);
}

export interface DeliverableFolder {
  root: string;
  /** For a folder Looma manages (an agent's or a task's), the folder it must stay inside: a folder swapped for a link
   * or junction to somewhere else is not read. */
  parent?: string;
  source: Exclude<DeliverableSource, "chat-attachment">;
  /** Folders a scan of this one never enters: a room's folder must not reach into an agent's own folder, a task's
   * folder or Looma's data, where files belong to someone the room's checks know nothing about. */
  exclude?: readonly string[];
  botId?: string;
  taskId?: string;
  taskKey?: string;
  threadId?: string;
}

export interface DeliverableAttachment {
  /** The stored file. */
  absPath: string;
  /** What the bot called it. */
  name: string;
  botId?: string;
  at: number;
  /** The file in the bot's folder this copy was made from, when known. */
  origin?: string;
}

/** A file found by a scan, with where it may be opened from. */
export interface FoundDeliverable {
  absPath: string;
  /** The folder it was found in, as it resolved at scan time: opening refuses it if the folder now resolves elsewhere. */
  root: string;
  /** Folders it must never lead into, resolved at scan time (a room folder's managed and private folders). */
  excluded: readonly string[];
  fileKey: string;
  item: Omit<DeliverableItem, "status" | "history" | "botName">;
}

interface Walked { abs: string; rel: string; size: number; mtime: number }

/** At most this many unread places are named per folder; past that the folder counts as cut short. */
const PARTIAL_MAX = 100;

function walk(
  root: string,
  skipTop: ReadonlySet<string>,
  excluded: readonly string[] = [],
): { files: Walked[]; truncated: boolean; partial: Array<{ location: string; reason: UnreadReason }> } {
  let kept: Walked[] = [];
  let visited = 0;
  let truncated = false;
  // Places inside the folder that could hold files but were not read (too deep, or unreadable), by relative path. A
  // place that is simply gone (removed while scanning) is not one.
  const partial: Array<{ location: string; reason: UnreadReason }> = [];
  const unread = (abs: string, reason: UnreadReason) => {
    if (partial.length >= PARTIAL_MAX) truncated = true;
    else partial.push({ location: relative(root, abs).split(sep).join("/"), reason });
  };
  const failed = (abs: string, error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") unread(abs, "error");
  };
  // Older files left out of a large folder make the list incomplete too: a step must not move on by itself then.
  const keepNewest = () => {
    kept.sort((a, b) => b.mtime - a.mtime);
    if (kept.length > DELIVERABLES_MAX_PER_SOURCE) {
      kept = kept.slice(0, DELIVERABLES_MAX_PER_SOURCE);
      truncated = true;
    }
  };
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  walking: while (stack.length) {
    const { dir, depth } = stack.pop()!;
    let entries: Dirent[];
    try {
      // A folder swapped for a link after it was queued is not followed: every queued path is canonical, so it must
      // still resolve to itself.
      if (depth > 0 && !samePath(canonicalSync(dir), dir)) continue;
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      // The folder itself too: a folder that cannot be read hides all of its files.
      failed(dir, error);
      continue;
    }
    for (const entry of entries) {
      const name = entry.name;
      if (name.startsWith(".") || entry.isSymbolicLink()) continue;
      if (depth === 0 && skipTop.has(name.toLowerCase())) continue;
      const abs = join(dir, name);
      if (entry.isDirectory()) {
        if (excluded.some((folder) => inside(folder, abs))) continue;
        if (SKIPPED_DIRS.has(name.toLowerCase())) continue;
        if (depth + 1 < DELIVERABLES_MAX_DEPTH) stack.push({ dir: abs, depth: depth + 1 });
        else unread(abs, "depth");
        continue;
      }
      if (!entry.isFile() || SENSITIVE_NAME.test(name)) continue;
      if (visited >= DELIVERABLES_VISIT_PER_SOURCE) {
        truncated = true;
        break walking;
      }
      visited += 1;
      try {
        const info = lstatSync(abs);
        if (!info.isFile()) continue;
        kept.push({ abs, rel: relative(root, abs).split(sep).join("/"), size: info.size, mtime: Math.floor(info.mtimeMs) });
      } catch (error) {
        failed(abs, error);
        continue;
      }
      if (kept.length >= DELIVERABLES_MAX_PER_SOURCE * 2) keepNewest();
    }
  }
  keepNewest();
  return { files: kept, truncated, partial };
}

export type UnreadReason = "depth" | "error";

/** A place in a scanned folder that was not read: a step whose files could be there does not move on by itself. */
export interface UnreadPlace {
  source: DeliverableSource;
  taskId?: string;
  /** Path inside the scanned folder, with "/" separators ("" is the folder itself). */
  location: string;
  /** Too deep to scan, or not readable (any error but the place being gone). */
  reason: UnreadReason;
}

/** Every deliverable in a room's folders and chat, newest first. A file attached in chat that came from a scanned
 * folder is listed once, at its folder, marked as shared in chat. */
export function scanDeliverables(
  roomId: string,
  folders: readonly DeliverableFolder[],
  attachments: readonly DeliverableAttachment[],
): { found: FoundDeliverable[]; truncated: boolean; partial: UnreadPlace[] } {
  const found = new Map<string, FoundDeliverable>();
  const seenRoots = new Set<string>();
  let truncated = false;
  const partial: UnreadPlace[] = [];
  // Agents' and tasks' own folders first: a file that is also under a room's folder is listed with its owner.
  const ordered = [...folders.filter((folder) => folder.source !== "room-folder"), ...folders.filter((folder) => folder.source === "room-folder")];
  for (const folder of ordered) {
    // The folder is read where it really is. A managed folder is read only where it is expected to be, under its parent
    // by its own name: a link to anywhere else, another agent's folder included, is not followed.
    let rootReal: string;
    try {
      rootReal = canonicalSync(folder.root);
      if (folder.parent) {
        const expected = join(canonicalSync(folder.parent), relative(folder.parent, folder.root));
        if (!samePath(rootReal, expected)) continue;
      }
    } catch (error) {
      // A folder that is not there yet is expected; one that is there but cannot be read hides its files.
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        partial.push({ source: folder.source, ...(folder.taskId ? { taskId: folder.taskId } : {}), location: "", reason: "error" });
      }
      continue;
    }
    const excluded = (folder.exclude ?? []).flatMap((path) => {
      try {
        return [canonicalSync(path)];
      } catch {
        return [];
      }
    });
    if (excluded.some((path) => inside(path, rootReal))) continue;
    const rootKey = deliverableFileKey(rootReal);
    if (seenRoots.has(rootKey)) continue;
    seenRoots.add(rootKey);
    const skipTop = folder.source === "task-folder" ? new Set([...INTERNAL_TOP, "skills", "inbox"]) : INTERNAL_TOP;
    const walked = walk(rootReal, skipTop, excluded);
    truncated ||= walked.truncated;
    for (const place of walked.partial) partial.push({ source: folder.source, ...(folder.taskId ? { taskId: folder.taskId } : {}), ...place });
    for (const file of walked.files) {
      const fileKey = deliverableFileKey(file.abs);
      if (found.has(fileKey)) continue;
      found.set(fileKey, {
        absPath: file.abs,
        root: rootReal,
        excluded,
        fileKey,
        item: {
          id: deliverableId(roomId, file.abs),
          roomId,
          ...(folder.botId ? { botId: folder.botId } : {}),
          name: basename(file.abs),
          location: file.rel,
          source: folder.source,
          ...(folder.taskId ? { taskId: folder.taskId } : {}),
          ...(folder.taskKey ? { taskKey: folder.taskKey } : {}),
          ...(folder.threadId ? { threadId: folder.threadId } : {}),
          kind: deliverableKind(file.abs),
          textual: isTextualDeliverable(file.abs),
          bytes: file.size,
          modifiedAt: file.mtime,
        },
      });
    }
  }
  for (const attachment of attachments) {
    const fromFolder = attachment.origin ? found.get(originKey(attachment.origin)) : undefined;
    if (fromFolder) {
      fromFolder.item.sharedInChat = true;
      continue;
    }
    // The stored file's own extension decides its type; the bot's name for it only labels it.
    const stored = basename(attachment.absPath);
    let absPath: string;
    let root: string;
    let size = 0;
    try {
      root = canonicalSync(dirname(attachment.absPath));
      absPath = join(root, stored);
      const info = lstatSync(absPath);
      if (!info.isFile()) continue;
      size = info.size;
    } catch {
      continue;
    }
    const fileKey = deliverableFileKey(absPath);
    if (found.has(fileKey)) continue;
    const name = messageFileDownloadName(attachment.name, stored);
    found.set(fileKey, {
      absPath,
      root,
      excluded: [],
      fileKey,
      item: {
        id: deliverableId(roomId, absPath),
        roomId,
        ...(attachment.botId ? { botId: attachment.botId } : {}),
        name,
        location: name,
        source: "chat-attachment",
        kind: deliverableKind(stored),
        textual: isTextualDeliverable(stored),
        bytes: size,
        modifiedAt: attachment.at,
        sharedInChat: true,
      },
    });
  }
  return { found: [...found.values()].sort((a, b) => b.item.modifiedAt - a.item.modifiedAt), truncated, partial };
}

/** The key of a file a chat attachment was copied from, where it really is (a scanned folder is keyed that way). */
function originKey(origin: string): string {
  try {
    return deliverableFileKey(canonicalSync(origin));
  } catch {
    return deliverableFileKey(origin);
  }
}

/** Decisions only stand for the version they were made on: a file saved again after its last decision, earlier or
 * later, bigger or smaller, waits for a new one. */
export function deliverableStatus(history: readonly DeliverableReview[], modifiedAt: number, bytes?: number): DeliverableStatus {
  const last = history.at(-1);
  if (!last) return "pending";
  if (modifiedAt !== last.fileModifiedAt) return "revised";
  if (bytes !== undefined && last.fileBytes !== undefined && bytes !== last.fileBytes) return "revised";
  return last.decision;
}

/** The version of the file now, or null when it is gone or now leads somewhere it may not (the same checks as opening
 * it). A chat attachment's time is when it was sent; it must still be there, at its size. */
export function currentVersion(hit: FoundDeliverable): { modifiedAt: number; bytes: number } | null {
  try {
    const real = canonicalSync(hit.absPath);
    if (!samePath(canonicalSync(hit.root), hit.root) || !inside(hit.root, real) || refusedTarget(hit.root, real)) return null;
    if (hit.excluded.some((folder) => inside(folder, real))) return null;
    const info = lstatSync(real);
    if (!info.isFile()) return null;
    return { modifiedAt: hit.item.source === "chat-attachment" ? hit.item.modifiedAt : Math.floor(info.mtimeMs), bytes: info.size };
  } catch {
    return null;
  }
}

/** The room's folders, from the room record, its members and its work tasks. */
export function roomDeliverableFolders(input: {
  room: { cwd?: string; pinnedCwd?: string | null; tasks?: ReadonlyArray<{ pinnedCwd?: string | null }> };
  memberIds: readonly string[];
  tasks: readonly AgentTask[];
  workspacesDir: string;
  taskWorkspacesDir: string;
  /** More folders a room's folder must not reach into (Looma's data folder, its attachments). */
  privateDirs?: readonly string[];
  exists?: (path: string) => boolean;
}): DeliverableFolder[] {
  // A folder that cannot be checked (no permission on the way to it) is kept: the scan then says it could not read it,
  // instead of the folder silently not being there.
  const exists = input.exists ?? ((path: string) => {
    try {
      statSync(path);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      return code !== "ENOENT" && code !== "ENOTDIR";
    }
  });
  const members = new Set(input.memberIds);
  const folders: DeliverableFolder[] = [];
  const roomFolders = new Set<string>();
  for (const cwd of [input.room.cwd, input.room.pinnedCwd, ...(input.room.tasks ?? []).map((task) => task.pinnedCwd)]) {
    if (typeof cwd === "string" && cwd.trim()) roomFolders.add(cwd);
  }
  const exclude = [input.workspacesDir, input.taskWorkspacesDir, ...(input.privateDirs ?? [])];
  for (const root of roomFolders) folders.push({ root, source: "room-folder", exclude });
  const validId = (id: string | undefined): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);
  for (const botId of input.memberIds) {
    if (validId(botId)) folders.push({ root: join(input.workspacesDir, botId), parent: input.workspacesDir, source: "agent-folder", botId });
  }
  for (const task of input.tasks) {
    const threads: Array<[string | undefined, string | undefined]> = [[task.assigneeBotId, task.threadId], [task.qaBotId, task.qaThreadId]];
    for (const [named, threadId] of threads) {
      if (!validId(threadId)) continue;
      // A thread's folder sits under the bot that ran it. Auto-QA can pick its reviewer by role and keep only the
      // thread, and a task can be handed to someone else: the folder's owner is whichever current member has it. A bot
      // that left the room takes its folders with it.
      const owner = [named, ...input.memberIds].find((botId) => validId(botId) && members.has(botId) && exists(join(input.taskWorkspacesDir, botId, threadId)));
      if (!owner) continue;
      folders.push({
        root: join(input.taskWorkspacesDir, owner, threadId), parent: input.taskWorkspacesDir,
        source: "task-folder", botId: owner, taskId: task.id, taskKey: task.key, threadId,
      });
    }
  }
  return folders;
}

const reviewSchema = z.object({
  decision: z.enum(["approved", "rejected", "changes_requested"]),
  comment: z.string().max(4000).optional(),
  decidedAt: z.number().finite(),
  decidedBy: z.string().max(200),
  fileModifiedAt: z.number().finite(),
  fileBytes: z.number().finite().optional(),
  stageReviewId: z.string().max(64).optional(),
});

const fileSchema = z.object({
  version: z.literal(1),
  reviews: z.record(z.string(), z.object({ roomId: z.string(), history: z.array(reviewSchema).max(50) })),
});

type ReviewFile = z.infer<typeof fileSchema>;

export const DELIVERABLE_HISTORY_MAX = 20;

/** The person's decisions on deliverables, by file (deliverableFileKey). */
export class DeliverableReviewStore {
  private data: ReviewFile = { version: 1, reviews: {} };
  private ok = true;
  private readonly file: string;
  private readonly now: () => number;

  constructor(file: string, now: () => number = Date.now) {
    this.file = file;
    this.now = now;
    try {
      const parsed = fileSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
      if (parsed.success) this.data = parsed.data;
      else this.ok = false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.ok = false;
    }
  }

  /** False when the saved decisions could not be read: nothing is shown as decided, and nothing new is saved. */
  get readable(): boolean {
    return this.ok;
  }

  history(fileKey: string): DeliverableReview[] {
    return structuredClone(this.data.reviews[fileKey]?.history ?? []);
  }

  /** The files (by deliverableFileKey) with a decision made in the given wait of a step. */
  decidedIn(stageReviewId: string): string[] {
    if (!stageReviewId) return [];
    return Object.entries(this.data.reviews)
      .filter(([, entry]) => entry.history.some((review) => review.stageReviewId === stageReviewId))
      .map(([fileKey]) => fileKey);
  }

  record(
    fileKey: string,
    roomId: string,
    input: { decision: DeliverableDecision; comment?: string; decidedBy: string; fileModifiedAt: number; fileBytes?: number; stageReviewId?: string },
  ): DeliverableReview[] {
    if (!this.ok) throw Object.assign(new Error("Saved deliverable reviews are unreadable; nothing was changed."), { status: 500 });
    const comment = input.comment?.trim().slice(0, 4000);
    const review: DeliverableReview = {
      decision: input.decision,
      ...(comment ? { comment } : {}),
      decidedAt: this.now(),
      decidedBy: input.decidedBy.slice(0, 200),
      fileModifiedAt: input.fileModifiedAt,
      ...(input.fileBytes !== undefined ? { fileBytes: input.fileBytes } : {}),
      ...(input.stageReviewId ? { stageReviewId: input.stageReviewId.slice(0, 64) } : {}),
    };
    const existing = this.data.reviews[fileKey];
    const history = [...(existing?.history ?? []), review].slice(-DELIVERABLE_HISTORY_MAX);
    // Saved first, kept second: a decision that could not be written is not shown as made.
    const next: ReviewFile = { ...this.data, reviews: { ...this.data.reviews, [fileKey]: { roomId, history } } };
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileAtomic(this.file, JSON.stringify(next, null, 2), { mode: 0o600 });
    this.data = next;
    return structuredClone(history);
  }
}

/** Opens a scanned file for reading. `root` is the folder as the scan resolved it: if it now resolves elsewhere (swapped
 * for a link or junction), nothing is opened. The file is canonicalised before and after opening, checked again for what
 * a scan never lists, and the handle compared with the path, so a link never leads outside the folder or to a skipped file. */
export async function openDeliverable(
  target: { absPath: string; root: string; excluded: readonly string[] },
  maxBytes: number,
): Promise<{ handle: FileHandle; bytes: number }> {
  const { absPath, root, excluded } = target;
  const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
  const leadsIntoExcluded = (path: string) => excluded.some((folder) => inside(folder, path));
  let canonicalRoot: string;
  let before: string;
  try {
    canonicalRoot = await canonical(root);
    before = await canonical(resolve(absPath));
  } catch {
    throw fail(404, "This file is no longer there.");
  }
  if (!samePath(canonicalRoot, root)) throw fail(409, "The folder this file was found in has moved. Refresh the list.");
  if (!inside(canonicalRoot, before)) throw fail(403, "This file is outside the folder it was found in.");
  if (refusedTarget(canonicalRoot, before) || leadsIntoExcluded(before)) throw fail(403, "This file cannot be opened here.");
  const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
  // A file swapped for a pipe after the scan must not hold a thread waiting on a writer.
  const nonBlock = typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
  let handle: FileHandle | undefined;
  try {
    handle = await open(before, constants.O_RDONLY | noFollow | nonBlock);
    const opened = await handle.stat();
    if (!opened.isFile()) throw fail(400, "This is not a regular file.");
    if (opened.size > maxBytes) throw fail(413, "This file is too large to open here.");
    const after = await canonical(resolve(absPath));
    const again = await stat(after);
    if (!inside(canonicalRoot, after) || refusedTarget(canonicalRoot, after) || leadsIntoExcluded(after)) throw fail(403, "This file cannot be opened here.");
    if (again.dev !== opened.dev || again.ino !== opened.ino) throw fail(409, "This file changed while it was being opened.");
    return { handle, bytes: opened.size };
  } catch (error) {
    await handle?.close().catch(() => undefined);
    if (error && typeof error === "object" && "status" in error) throw error;
    throw fail(404, "This file is no longer there.");
  }
}
