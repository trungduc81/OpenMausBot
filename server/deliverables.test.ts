import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  DELIVERABLES_MAX_PER_SOURCE,
  DELIVERABLES_VISIT_PER_SOURCE,
  DeliverableReviewStore,
  currentVersion,
  deliverableFileKey,
  deliverableKind,
  deliverableStatus,
  openDeliverable,
  roomDeliverableFolders,
  scanDeliverables,
  stripExtendedPrefix,
} from "./deliverables.ts";
import { json, readBody } from "./harness/http.ts";
import { createWorkTaskRoutes, storedAttachmentName } from "./routes/work-tasks.ts";
import { JiraSyncService } from "./work-tasks-jira.ts";
import { WorkTaskStore, type WorkTaskActor } from "./work-tasks.ts";

const tempDirs: string[] = [];
const servers: Server[] = [];
function tempDir(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "looma-deliverables-")));
  tempDirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function write(path: string, text: string, mtimeSeconds?: number): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  if (mtimeSeconds !== undefined) utimesSync(path, mtimeSeconds, mtimeSeconds);
}
function canLink(): boolean {
  const dir = tempDir();
  try {
    symlinkSync(dir, join(dir, "probe"));
    return true;
  } catch {
    return false; // no symlink permission (Windows without developer mode)
  }
}

function layout() {
  const data = tempDir();
  const workspaces = join(data, "workspaces");
  const taskWorkspaces = join(data, "task-workspaces");
  const attachments = join(data, "attachments");
  // dev-1's own folder: two deliverables, and its memory, tooling and keys, which are not deliverables
  write(join(workspaces, "dev-1", "PRD.md"), "# PRD\n", 1_800_000_000);
  write(join(workspaces, "dev-1", "design", "home.png"), "png-bytes", 1_800_000_100);
  write(join(workspaces, "dev-1", "MEMORY.md"), "memory");
  write(join(workspaces, "dev-1", "memory", "notes.md"), "notes");
  write(join(workspaces, "dev-1", "skills", "x", "SKILL.md"), "skill");
  write(join(workspaces, "dev-1", ".env"), "SECRET=1");
  write(join(workspaces, "dev-1", "node_modules", "pkg", "index.js"), "module");
  write(join(workspaces, "dev-1", "dist", "bundle.js"), "built");
  write(join(workspaces, "dev-1", "id_rsa"), "-----BEGIN KEY-----");
  write(join(workspaces, "dev-1", "server.pem"), "cert");
  write(join(workspaces, "dev-1", "credentials.json"), "{}");
  // a task thread folder, with an inbox of received files that is not the bot's own work
  write(join(taskWorkspaces, "dev-1", "th-task", "report.pdf"), "%PDF", 1_800_000_200);
  write(join(taskWorkspaces, "dev-1", "th-task", "inbox", "brief.md"), "from someone else");
  // a video attached in chat by qa-1, a copy of PRD.md attached by dev-1, and a screenshot a tool returned
  write(join(attachments, "abc123.mp4"), "0123456789");
  write(join(attachments, "def456.md"), "# PRD\n");
  write(join(attachments, "shot-1.png"), "png");
  return { data, workspaces, taskWorkspaces, attachments };
}

const folders = (input: { workspaces: string; taskWorkspaces: string }, memberIds: string[], tasks: unknown[] = []) =>
  roomDeliverableFolders({ room: {}, memberIds, tasks: tasks as never, workspacesDir: input.workspaces, taskWorkspacesDir: input.taskWorkspaces });

describe("scanning what room members produced", () => {
  it("lists each member's work, never its memory, skills, keys, hidden files, dependencies or build output, and attributes it", () => {
    const paths = layout();
    const { found } = scanDeliverables(
      "room-1",
      folders(paths, ["dev-1", "qa-1"], [{ id: "t1", key: "LOOMA-1", assigneeBotId: "dev-1", threadId: "th-task" }]),
      [
        { absPath: join(paths.attachments, "abc123.mp4"), name: "demo.mp4", botId: "qa-1", at: 1_800_000_300_000 },
        { absPath: join(paths.attachments, "def456.md"), name: "PRD.md", botId: "dev-1", at: 1, origin: join(paths.workspaces, "dev-1", "PRD.md") },
      ],
    );
    expect(found.map((one) => one.item.location).sort()).toEqual(["PRD.md", "demo.mp4", "design/home.png", "report.pdf"]);
    const byName = Object.fromEntries(found.map((one) => [one.item.name, one.item]));
    expect(byName["PRD.md"]).toMatchObject({ botId: "dev-1", source: "agent-folder", kind: "document", textual: true, sharedInChat: true });
    expect(byName["home.png"]).toMatchObject({ botId: "dev-1", kind: "image" });
    expect(byName["report.pdf"]).toMatchObject({ source: "task-folder", taskKey: "LOOMA-1", threadId: "th-task", kind: "document", textual: false });
    expect(byName["demo.mp4"]).toMatchObject({ botId: "qa-1", source: "chat-attachment", kind: "video" });
    expect(found[0]!.item.name).toBe("demo.mp4");
  });

  it("finds a QA reviewer's task folder when Auto-QA kept only the thread", () => {
    const paths = layout();
    write(join(paths.taskWorkspaces, "qa-1", "th-qa", "qa-report.md"), "all green", 1_800_000_400);
    const { found } = scanDeliverables("room-1", folders(paths, ["dev-1", "qa-1"], [{ id: "t2", key: "LOOMA-2", assigneeBotId: "dev-1", threadId: "th-task", qaThreadId: "th-qa" }]), []);
    expect(found.find((one) => one.item.name === "qa-report.md")?.item).toMatchObject({ botId: "qa-1", source: "task-folder", threadId: "th-qa", taskKey: "LOOMA-2" });
  });

  it("types a chat attachment by the stored file, not by the name the bot gave it", () => {
    const { attachments } = layout();
    const { found } = scanDeliverables("room-1", [], [{ absPath: join(attachments, "abc123.mp4"), name: "notes.txt", botId: "qa-1", at: 1 }]);
    expect(found[0]!.item).toMatchObject({ kind: "video", textual: false, name: "notes.mp4" });
  });

  it("reads chat attachments as messages store them: the copy's absolute path in the attachments folder", () => {
    const { attachments, data } = layout();
    expect(storedAttachmentName(join(attachments, "abc123.mp4"), attachments)).toBe("abc123.mp4");
    expect(storedAttachmentName("/api/attachments/abc123.mp4", attachments)).toBe("abc123.mp4");
    expect(storedAttachmentName(join(data, "elsewhere", "abc123.mp4"), attachments)).toBeNull();
    expect(storedAttachmentName(join(attachments, ".openmaus-upload-1.partial"), attachments)).toBeNull();
    expect(storedAttachmentName(join(attachments, "..", "x.md"), attachments)).toBeNull();
    expect(storedAttachmentName("abc123.mp4", attachments)).toBeNull();
  });

  it("keeps the newest files of a big folder, and says the list is not complete", () => {
    const paths = layout();
    for (let i = 0; i < DELIVERABLES_MAX_PER_SOURCE + 40; i++) write(join(paths.workspaces, "dev-1", "a-old", `old-${i}.txt`), "x", 1_000_000_000 + i);
    write(join(paths.workspaces, "dev-1", "z-new", "report.md"), "fresh", 1_900_000_000);
    const { found, truncated } = scanDeliverables("room-1", folders(paths, ["dev-1"]), []);
    expect(found).toHaveLength(DELIVERABLES_MAX_PER_SOURCE);
    expect(found[0]!.item.location).toBe("z-new/report.md");
    expect(truncated).toBe(true);
  });

  it("names the places it could not read: too deep, or not readable at all, but not a folder that is simply absent", () => {
    const paths = layout();
    write(join(paths.workspaces, "dev-1", "a", "b", "c", "d", "deep.md"), "deep");
    // A task folder that is there but cannot be read (here: a file where the folder should be).
    write(join(paths.taskWorkspaces, "dev-1", "th-broken"), "not a folder");
    const { partial } = scanDeliverables(
      "room-1",
      folders(paths, ["dev-1", "qa-1"], [
        { id: "t1", key: "LOOMA-1", assigneeBotId: "dev-1", threadId: "th-task" },
        { id: "t2", key: "LOOMA-2", assigneeBotId: "dev-1", threadId: "th-broken" },
        { id: "t3", key: "LOOMA-3", assigneeBotId: "dev-1", threadId: "th-not-yet" },
      ]),
      [],
    );
    expect(partial).toEqual(expect.arrayContaining([
      { source: "agent-folder", location: "a/b/c/d", reason: "depth" },
      { source: "task-folder", taskId: "t2", location: "", reason: "error" },
    ]));
    // qa-1 has no folder at all: nothing is missing there.
    expect(partial.filter((place) => place.reason === "error")).toHaveLength(1);
  });

  it("says when a folder was only partly scanned", () => {
    const paths = layout();
    const huge = join(paths.workspaces, "dev-1", "huge");
    mkdirSync(huge, { recursive: true });
    for (let i = 0; i <= DELIVERABLES_VISIT_PER_SOURCE; i++) writeFileSync(join(huge, `f-${i}.txt`), "x");
    const { found, truncated } = scanDeliverables("room-1", folders(paths, ["dev-1"]), []);
    expect(truncated).toBe(true);
    expect(found.length).toBeLessThanOrEqual(DELIVERABLES_MAX_PER_SOURCE);
  }, 60_000); // thousands of small files are slow to write on Windows

  it("skips a managed folder swapped for a link to anywhere else, another agent's folder included", () => {
    const paths = layout();
    write(join(paths.data, "outside", "secret.txt"), "secret");
    // Directory links are junctions, which Windows lets anyone make: these cases run there too.
    symlinkSync(join(paths.data, "outside"), join(paths.workspaces, "dev-2"), "junction");
    symlinkSync(join(paths.workspaces, "dev-1"), join(paths.workspaces, "dev-3"), "junction");
    const { found } = scanDeliverables("room-1", folders(paths, ["dev-3", "dev-2", "dev-1"]), []);
    expect(found.map((one) => one.item.name)).not.toContain("secret.txt");
    expect(found.filter((one) => one.item.name === "PRD.md").map((one) => one.item.botId)).toEqual(["dev-1"]);
    expect(found.some((one) => one.item.botId === "dev-2" || one.item.botId === "dev-3")).toBe(false);
  });

  it("skips file links inside a folder", () => {
    if (!canLink()) return; // file symlinks need developer mode on Windows
    const paths = layout();
    write(join(paths.data, "outside", "secret.txt"), "secret");
    symlinkSync(join(paths.data, "outside", "secret.txt"), join(paths.workspaces, "dev-1", "link.txt"));
    const { found } = scanDeliverables("room-1", folders(paths, ["dev-1"]), []);
    expect(found.map((one) => one.item.name)).not.toContain("link.txt");
  });

  it("never reads an agent's own folder, a task's folder or Looma's data through a room's folder", () => {
    const paths = layout();
    write(join(paths.workspaces, "outsider", "private.md"), "not in this room");
    write(join(paths.data, "config.json"), "{}");
    const names = (cwd: string, privateDirs: string[] = []) => scanDeliverables(
      "room-1",
      roomDeliverableFolders({ room: { cwd }, memberIds: ["dev-1"], tasks: [], workspacesDir: paths.workspaces, taskWorkspacesDir: paths.taskWorkspaces, privateDirs }),
      [],
    ).found.map((one) => `${one.item.source}:${one.item.botId ?? ""}:${one.item.name}`);
    // Straight at a non-member's own folder, or at it through a junction in a project folder.
    expect(names(join(paths.workspaces, "outsider")).some((name) => name.endsWith("private.md"))).toBe(false);
    const project = tempDir();
    symlinkSync(join(paths.workspaces, "outsider"), join(project, "linked"), "junction");
    expect(names(join(project, "linked")).some((name) => name.endsWith("private.md"))).toBe(false);
    // At a member's own folder: its files are listed once, as that member's.
    expect(names(join(paths.workspaces, "dev-1")).filter((name) => name.endsWith(":PRD.md"))).toEqual(["agent-folder:dev-1:PRD.md"]);
    // Above the managed folders: they are never entered, and Looma's data folder is skipped whole once it is private.
    const above = names(paths.data);
    expect(above).toContain("room-folder::config.json");
    expect(above.some((name) => name.startsWith("room-folder:") && /private\.md|PRD\.md|report\.pdf/.test(name))).toBe(false);
    expect(names(paths.data, [paths.data]).some((name) => name.startsWith("room-folder:"))).toBe(false);
  });

  it("drops the task folder of a bot that left the room", () => {
    const paths = layout();
    const tasks = [{ id: "t1", key: "LOOMA-1", assigneeBotId: "dev-1", threadId: "th-task" }];
    expect(scanDeliverables("room-1", folders(paths, ["dev-1", "qa-1"], tasks), []).found.map((one) => one.item.name)).toContain("report.pdf");
    expect(scanDeliverables("room-1", folders(paths, ["qa-1"], tasks), []).found.map((one) => one.item.name)).not.toContain("report.pdf");
  });

  it("classifies by extension", () => {
    expect(deliverableKind("a.JPG")).toBe("image");
    expect(deliverableKind("a.webm")).toBe("video");
    expect(deliverableKind("a.mp3")).toBe("audio");
    expect(deliverableKind("a.docx")).toBe("document");
    expect(deliverableKind("a.zip")).toBe("other");
  });
});

describe("decisions", () => {
  it("keeps a decision only for the exact version it was made on", () => {
    const store = new DeliverableReviewStore(join(tempDir(), "reviews.json"), () => 5_000);
    expect(deliverableStatus(store.history("x"), 1_000)).toBe("pending");
    const history = store.record("x", "room-1", { decision: "changes_requested", comment: "Thêm mục rủi ro", decidedBy: "Owner", fileModifiedAt: 1_000, fileBytes: 10 });
    expect(deliverableStatus(history, 1_000, 10)).toBe("changes_requested");
    expect(deliverableStatus(history, 1_000)).toBe("changes_requested");
    expect(deliverableStatus(history, 1_500, 10)).toBe("revised"); // saved again half a second later
    expect(deliverableStatus(history, 900, 10)).toBe("revised"); // an older copy put back
    expect(deliverableStatus(history, 1_000, 11)).toBe("revised"); // same time, different content size
  });

  it("survives a restart, keeps a bounded history, and says when it cannot read what it saved", () => {
    const dir = tempDir();
    const file = join(dir, "reviews.json");
    const store = new DeliverableReviewStore(file);
    for (let i = 0; i < 25; i++) store.record("x", "room-1", { decision: "approved", decidedBy: "Owner", fileModifiedAt: i });
    const reopened = new DeliverableReviewStore(file);
    expect(reopened.readable).toBe(true);
    expect(reopened.history("x")).toHaveLength(20);
    expect(reopened.history("x").at(-1)?.fileModifiedAt).toBe(24);
    writeFileSync(join(dir, "broken.json"), "{not json");
    const broken = new DeliverableReviewStore(join(dir, "broken.json"));
    expect(broken.readable).toBe(false);
    expect(() => broken.record("x", "room-1", { decision: "approved", decidedBy: "Owner", fileModifiedAt: 1 })).toThrow(/unreadable/);
  });

  it("does not show a decision as made when it could not be saved", () => {
    const dir = tempDir();
    const store = new DeliverableReviewStore(join(dir, "sub", "reviews.json"));
    writeFileSync(join(dir, "sub"), "a file where the folder should be");
    expect(() => store.record("x", "room-1", { decision: "approved", decidedBy: "Owner", fileModifiedAt: 1 })).toThrow();
    expect(store.history("x")).toEqual([]);
  });
});

describe("opening a file", () => {
  it("refuses a path outside the folder it was found in, or in the secret folder in any letter case", async () => {
    const { workspaces, data } = layout();
    const root = join(workspaces, "dev-1");
    write(join(data, "elsewhere.txt"), "nope");
    await expect(openDeliverable({ absPath: join(data, "elsewhere.txt"), root, excluded: [] }, 1024)).rejects.toMatchObject({ status: 403 });
    for (const secret of [".openmausbot-secrets", ".OpenMausBot-Secrets"]) {
      write(join(root, "work", secret, "token.txt"), "secret");
      await expect(openDeliverable({ absPath: join(root, "work", secret, "token.txt"), root, excluded: [] }, 1024)).rejects.toMatchObject({ status: 403 });
    }
    const opened = await openDeliverable({ absPath: join(root, "PRD.md"), root, excluded: [] }, 1024);
    expect(opened.bytes).toBe(6);
    await opened.handle.close();
  });

  it("refuses a link to a file a scan never lists", async () => {
    if (!canLink()) return; // file symlinks need developer mode on Windows
    const { workspaces } = layout();
    const root = join(workspaces, "dev-1");
    symlinkSync(join(root, "credentials.json"), join(root, "notes.txt"));
    symlinkSync(join(root, ".env"), join(root, "readme.txt"));
    await expect(openDeliverable({ absPath: join(root, "notes.txt"), root, excluded: [] }, 1024)).rejects.toMatchObject({ status: 403 });
    await expect(openDeliverable({ absPath: join(root, "readme.txt"), root, excluded: [] }, 1024)).rejects.toMatchObject({ status: 403 });
  });

  it("refuses a folder that now resolves somewhere else", async () => {
    const { workspaces, data } = layout();
    const root = join(workspaces, "dev-1");
    write(join(data, "outside", "PRD.md"), "not the agent's");
    renameSync(root, join(workspaces, "dev-1-old"));
    symlinkSync(join(data, "outside"), root, "junction");
    await expect(openDeliverable({ absPath: join(root, "PRD.md"), root, excluded: [] }, 1024)).rejects.toMatchObject({ status: 409 });
  });

  it("refuses a listed room file whose folder later became a link into a folder the room may not read", async () => {
    // Looma's data folder kept inside the project the room works in (a custom data folder can be anywhere).
    const project = tempDir();
    const data = join(project, "omb-data");
    const workspaces = join(data, "workspaces");
    write(join(project, "notes", "plan.md"), "the room's plan");
    write(join(workspaces, "outsider", "plan.md"), "an agent's private plan");
    const folders = roomDeliverableFolders({ room: { cwd: project }, memberIds: [], tasks: [], workspacesDir: workspaces, taskWorkspacesDir: join(data, "task-workspaces"), privateDirs: [data] });
    const { found } = scanDeliverables("room-1", folders, []);
    expect(found.map((one) => one.item.location)).toEqual(["notes/plan.md"]);
    const hit = found[0]!;
    expect(currentVersion(hit)).not.toBeNull();
    // After the scan, while its result is still cached, the folder is swapped for a junction into an agent's folder.
    renameSync(join(project, "notes"), join(project, "notes-old"));
    symlinkSync(join(workspaces, "outsider"), join(project, "notes"), "junction");
    await expect(openDeliverable(hit, 1024)).rejects.toMatchObject({ status: 403 });
    expect(currentVersion(hit)).toBeNull();
  });

  it("reads Windows extended-length paths as the folder they name", () => {
    expect(stripExtendedPrefix("\\\\?\\C:\\Users\\a", "win32")).toBe("C:\\Users\\a");
    expect(stripExtendedPrefix("\\\\?\\UNC\\server\\share\\x", "win32")).toBe("\\\\server\\share\\x");
    expect(stripExtendedPrefix("C:\\Users\\a", "win32")).toBe("C:\\Users\\a");
    expect(stripExtendedPrefix("\\\\?\\C:\\Users\\a", "linux")).toBe("\\\\?\\C:\\Users\\a");
  });

  it.skipIf(process.platform !== "win32")("never reads an agent's folder through a room folder named by its extended-length path", () => {
    const paths = layout();
    write(join(paths.workspaces, "outsider", "private.md"), "not in this room");
    const folders = roomDeliverableFolders({
      room: { cwd: `\\\\?\\${join(paths.workspaces, "outsider")}` }, memberIds: [], tasks: [],
      workspacesDir: paths.workspaces, taskWorkspacesDir: paths.taskWorkspaces,
    });
    expect(scanDeliverables("room-1", folders, []).found.some((one) => one.item.name === "private.md")).toBe(false);
  });
});

describe("deliverables HTTP routes", () => {
  const owner: WorkTaskActor = { actorType: "user", actorName: "Owner" } as WorkTaskActor;

  async function start() {
    const paths = layout();
    /** Who is asking: changed between requests to the same server, so viewers share one scan cache. */
    const viewer = { hiddenBots: [] as string[], hiddenThreads: [] as string[] };
    const tasks = new WorkTaskStore({ file: join(paths.data, "work-tasks.json") });
    const reviews = new DeliverableReviewStore(join(paths.data, "deliverable-reviews.json"));
    const room = (id: string): any => ({ id, name: id, threadId: `${id}-thread`, memberIds: ["dev-1", "qa-1"], defaultResponder: { kind: "member", botId: "dev-1" } });
    const rooms: Record<string, any> = { "room-1": room("room-1"), "room-2": room("room-2") };
    const bots: Record<string, any> = { "dev-1": { id: "dev-1", name: "Coder" }, "qa-1": { id: "qa-1", name: "Quinn" } };
    const { task } = tasks.create({ roomId: "room-1", title: "Report", assigneeBotId: "dev-1", assigneeName: "Coder" }, owner);
    tasks.bindRuntime(task.id, { threadId: "th-task" });
    const handler = createWorkTaskRoutes({
      tasks,
      jira: new JiraSyncService({ store: tasks }),
      group: (id) => rooms[id],
      groups: () => Object.values(rooms),
      groupByThread: () => rooms["room-1"],
      bot: (id) => bots[id],
      visible: () => ({
        everything: false,
        group: (id) => id in rooms,
        bot: (id) => !viewer.hiddenBots.includes(id),
        thread: (id) => !viewer.hiddenThreads.includes(id),
      }),
      actorName: () => "Owner",
      deliverables: {
        reviews,
        workspacesDir: paths.workspaces,
        taskWorkspacesDir: paths.taskWorkspaces,
        attachmentsDir: paths.attachments,
        // Messages keep the absolute path of the stored copy, as server/bot-attachment.ts saves it.
        messagesFor: (threadId) => threadId === "room-1-thread"
          ? [{ role: "bot", at: 1_800_000_300_000, from: { botId: "qa-1" }, attachments: [{ kind: "file", path: join(paths.attachments, "abc123.mp4"), name: "demo.mp4" }] },
            { role: "bot", at: 1, from: { botId: "qa-1" }, attachments: [{ kind: "image", path: join(paths.attachments, "shot-1.png"), name: "screen", fromTool: true }] },
            { role: "bot", at: 1, from: { botId: "qa-1" }, attachments: [{ kind: "file", path: join(paths.data, "..", "etc", "passwd"), name: "x" }] },
            { role: "bot", at: 1, from: { botId: "qa-1" }, attachments: [{ kind: "file", path: join(paths.attachments, ".openmaus-upload-1.partial"), name: "y" }] }]
          : [],
      },
    });
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      void handler({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth: { kind: "loopback", scopes: [] } as never, json, readBody } as never);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/work-tasks/rooms`;
    return { base: `${root}/room-1/deliverables`, base2: `${root}/room-2/deliverables`, rooms, viewer, ...paths };
  }

  const review = (base: string, id: string, body: object) => fetch(`${base}/${id}/review`, { method: "POST", body: JSON.stringify(body) });
  const list = async (base: string) => (await (await fetch(base)).json()) as { items: any[]; reviewsReadable: boolean; truncated: boolean };

  it("lists, opens by id only, streams ranges, and records decisions on the version the person saw", async () => {
    const { base, base2, workspaces } = await start();
    const listed = await list(base);
    expect(listed.reviewsReadable).toBe(true);
    expect(listed.truncated).toBe(false);
    expect(listed.items.map((item) => item.name).sort()).toEqual(["PRD.md", "demo.mp4", "home.png", "report.pdf"]);
    const prd = listed.items.find((item) => item.name === "PRD.md");
    expect(prd).toMatchObject({ botName: "Coder", status: "pending" });
    expect(JSON.stringify(listed)).not.toContain("workspaces");

    const text = await fetch(`${base}/${prd.id}/file?text=1`);
    expect(text.headers.get("content-type")).toContain("text/plain");
    expect(text.headers.get("content-security-policy")).toContain("sandbox");
    expect(await text.text()).toBe("# PRD\n");

    const video = listed.items.find((item) => item.name === "demo.mp4");
    const part = await fetch(`${base}/${video.id}/file`, { headers: { range: "bytes=2-5" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(await part.text()).toBe("2345");

    const image = listed.items.find((item) => item.name === "home.png");
    expect((await fetch(`${base}/${image.id}/file?text=1`)).status).toBe(415);
    expect((await fetch(`${base}/${"0".repeat(32)}/file`)).status).toBe(404);
    expect((await fetch(`${base.replace("room-1", "room-9")}`)).status).toBe(404);

    const seen = { modifiedAt: prd.modifiedAt, bytes: prd.bytes };
    expect((await review(base, prd.id, { decision: "changes_requested", ...seen })).status).toBe(400);
    expect((await review(base, prd.id, { decision: "approved" })).status).toBe(400);
    expect((await review(base, prd.id, { decision: "approved", modifiedAt: prd.modifiedAt })).status).toBe(400);
    const decided = await (await review(base, prd.id, { decision: "changes_requested", comment: "Bổ sung phần rủi ro", ...seen })).json() as { item: any };
    expect(decided.item.status).toBe("changes_requested");
    expect(decided.item.history.at(-1)).toMatchObject({ decision: "changes_requested", comment: "Bổ sung phần rủi ro", decidedBy: "Owner", fileBytes: 6 });

    // Replaced at the very same time, only the size differs: still a new version.
    write(join(workspaces, "dev-1", "PRD.md"), "# PRD!!\n", 1_800_000_000);
    expect((await list(base)).items.find((item) => item.name === "PRD.md")).toMatchObject({ status: "revised", modifiedAt: prd.modifiedAt, bytes: 8 });
    const sizeOnly = await review(base, prd.id, { decision: "approved", ...seen });
    expect(sizeOnly.status).toBe(409);
    expect(await sizeOnly.json()).toMatchObject({ code: "changed" });

    // Saved again half a second later: a decision on the version before is refused.
    utimesSync(join(workspaces, "dev-1", "PRD.md"), 1_800_000_000.5, 1_800_000_000.5);
    expect((await review(base, prd.id, { decision: "approved", modifiedAt: prd.modifiedAt, bytes: 8 })).status).toBe(409);

    write(join(workspaces, "dev-1", "PRD.md"), "# PRD v2\n", 1_800_000_900);
    const revised = (await list(base)).items.find((item) => item.name === "PRD.md");
    expect(revised.status).toBe("revised");
    const approved = await (await review(base, prd.id, { decision: "approved", modifiedAt: revised.modifiedAt, bytes: revised.bytes })).json() as { item: any };
    expect(approved.item.status).toBe("approved");

    // The same file in another room shows the same decision.
    expect((await list(base2)).items.find((item) => item.name === "PRD.md").status).toBe("approved");
  });

  it("drops a member's files, its task folders included, as soon as it leaves the room, not after the cache expires", async () => {
    const { base, rooms } = await start();
    const before = (await list(base)).items;
    const prd = before.find((item) => item.name === "PRD.md");
    const report = before.find((item) => item.name === "report.pdf");
    expect((await fetch(`${base}/${prd.id}/file`)).status).toBe(200);
    expect((await fetch(`${base}/${report.id}/file`)).status).toBe(200);
    rooms["room-1"].memberIds = ["qa-1"];
    expect((await fetch(`${base}/${prd.id}/file`)).status).toBe(404);
    expect((await fetch(`${base}/${report.id}/file`)).status).toBe(404);
    const names = (await list(base)).items.map((item) => item.name);
    expect(names).not.toContain("PRD.md");
    expect(names).not.toContain("report.pdf");
  });

  it("shows each viewer only the agents and conversations they may see, from one shared cache", async () => {
    const { base, viewer } = await start();
    const everything = (await list(base)).items;
    expect(everything.map((item) => item.name).sort()).toEqual(["PRD.md", "demo.mp4", "home.png", "report.pdf"]);
    const report = everything.find((item) => item.name === "report.pdf");
    const video = everything.find((item) => item.name === "demo.mp4");
    // Another viewer right after, while the first viewer's scan is still cached.
    viewer.hiddenBots = ["qa-1"];
    viewer.hiddenThreads = ["th-task"];
    expect((await list(base)).items.map((item) => item.name).sort()).toEqual(["PRD.md", "home.png"]);
    expect((await fetch(`${base}/${report.id}/file`)).status).toBe(404);
    expect((await fetch(`${base}/${video.id}/file`)).status).toBe(404);
    viewer.hiddenBots = [];
    viewer.hiddenThreads = [];
    expect((await fetch(`${base}/${report.id}/file`)).status).toBe(200);
  });

  it("refuses a listed room file, over HTTP, once its folder became a link into an agent's folder", async () => {
    const { base, rooms, data, workspaces } = await start();
    // The room works in the folder that also holds Looma's data: the managed folders in it are never listed.
    rooms["room-1"].cwd = data;
    write(join(data, "notes", "plan.md"), "the room's plan");
    write(join(workspaces, "dev-1", "plan.md"), "the agent's private plan");
    const listed = (await list(base)).items;
    const plan = listed.find((item) => item.source === "room-folder" && item.location === "notes/plan.md");
    expect(plan).toBeDefined();
    expect(listed.some((item) => item.source === "room-folder" && item.location.startsWith("workspaces/"))).toBe(false);
    expect(await (await fetch(`${base}/${plan.id}/file`)).text()).toBe("the room's plan");
    // Swapped while the scan that listed it is still cached.
    renameSync(join(data, "notes"), join(data, "notes-old"));
    symlinkSync(join(workspaces, "dev-1"), join(data, "notes"), "junction");
    expect((await fetch(`${base}/${plan.id}/file`)).status).toBe(403);
    expect((await review(base, plan.id, { decision: "approved", modifiedAt: plan.modifiedAt, bytes: plan.bytes })).status).toBe(404);
  });

  it("checks a chat attachment is still there, at the size that was seen", async () => {
    const { base, attachments } = await start();
    const video = (await list(base)).items.find((item) => item.name === "demo.mp4");
    expect(video.bytes).toBe(10);
    // Replaced while the scan that listed it is still cached: the file on disk decides, not the cached size.
    write(join(attachments, "abc123.mp4"), "0123456789AB");
    expect((await review(base, video.id, { decision: "approved", modifiedAt: video.modifiedAt, bytes: 10 })).status).toBe(409);
    const replaced = (await list(base)).items.find((item) => item.name === "demo.mp4");
    expect(replaced.bytes).toBe(12);
    expect((await review(base, video.id, { decision: "approved", modifiedAt: replaced.modifiedAt, bytes: 13 })).status).toBe(409);
    const approved = await (await review(base, video.id, { decision: "approved", modifiedAt: replaced.modifiedAt, bytes: 12 })).json() as { item: any };
    expect(approved.item).toMatchObject({ status: "approved" });
    expect(approved.item.history.at(-1)).toMatchObject({ fileBytes: 12 });
    writeFileSync(join(attachments, "abc123.mp4"), "0123");
    expect((await list(base)).items.find((item) => item.name === "demo.mp4").status).toBe("revised");
    rmSync(join(attachments, "abc123.mp4"));
    expect((await review(base, video.id, { decision: "approved", modifiedAt: replaced.modifiedAt, bytes: 4 })).status).toBe(404);
  });

  it("keys decisions by file", () => {
    expect(deliverableFileKey("/a/b/../b/c.txt")).toBe(deliverableFileKey("/a/b/c.txt"));
  });
});
