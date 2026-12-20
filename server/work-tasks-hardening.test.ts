import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

import { canActorTransitionWorkTask, isQaBot, workflowPath } from "../shared/work-tasks.ts";
import { createJiraWebhookDoor } from "./routes/work-tasks.ts";
import { JiraSyncService, guessLoomaStatus } from "./work-tasks-jira.ts";
import { WorkTaskStore, normalizeJiraBaseUrl, type WorkTaskActor } from "./work-tasks.ts";

const tempDirs: string[] = [];
const owner: WorkTaskActor = { actorType: "user", actorName: "Owner" };

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "looma-wt-hard-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const jiraConfig = {
  enabled: true,
  baseUrl: "https://acme.atlassian.net",
  email: "bot@acme.com",
  apiToken: "secret-jira-token",
  projectKey: "PROJ",
  autoSync: false,
};

describe("Jira site URL and token", () => {
  it("accepts https and loopback http only", () => {
    expect(normalizeJiraBaseUrl(" https://acme.atlassian.net/ ")).toBe("https://acme.atlassian.net");
    expect(normalizeJiraBaseUrl("http://localhost:8080/jira/")).toBe("http://localhost:8080/jira");
    expect(normalizeJiraBaseUrl("")).toBe("");
    expect(() => normalizeJiraBaseUrl("http://acme.atlassian.net")).toThrow(/https/);
    expect(() => normalizeJiraBaseUrl("https://user:pw@acme.atlassian.net")).toThrow(/user name or password/);
    expect(() => normalizeJiraBaseUrl("acme.atlassian.net")).toThrow(/not a valid URL/);
  });

  it("forgets the API token when the Jira site or account changes without a new token", () => {
    const store = new WorkTaskStore({ file: join(tempDir(), "work-tasks.json") });
    store.saveRoomJiraConfig("room-1", jiraConfig);
    expect(store.getRoomJiraConfig("room-1").hasApiToken).toBe(true);

    store.saveRoomJiraConfig("room-1", { projectKey: "NEW" });
    expect(store.getRoomJiraConfig("room-1").hasApiToken).toBe(true);

    store.saveRoomJiraConfig("room-1", { baseUrl: "https://other.atlassian.net" });
    expect(store.getRoomJiraConfig("room-1").hasApiToken).toBe(false);

    store.saveRoomJiraConfig("room-1", { email: "new@acme.com", apiToken: "fresh-token" });
    expect(store.getRoomJiraSecrets("room-1").apiToken).toBe("fresh-token");
    expect(() => store.saveRoomJiraConfig("room-1", { baseUrl: "http://evil.example" })).toThrow(/https/);
    expect(store.getRoomJiraConfig("room-1").baseUrl).toBe("https://other.atlassian.net");
  });
});

describe("secret storage", () => {
  it("keeps tokens encrypted on disk and reads them back", () => {
    const dir = tempDir();
    const store = new WorkTaskStore({ file: join(dir, "work-tasks.json") });
    store.saveRoomJiraConfig("room-1", jiraConfig);
    store.saveTelegramConfig({ botToken: "123456:TELEGRAM_SECRET" });

    const onDisk = readFileSync(join(dir, "work-tasks-secrets.json.enc"));
    expect(onDisk.includes("secret-jira-token")).toBe(false);
    expect(onDisk.includes("TELEGRAM_SECRET")).toBe(false);
    expect(existsSync(join(dir, "work-tasks-key"))).toBe(true);

    const reopened = new WorkTaskStore({ file: join(dir, "work-tasks.json") });
    expect(reopened.getRoomJiraSecrets("room-1").apiToken).toBe("secret-jira-token");
    expect(reopened.getTelegramSecrets().botToken).toBe("123456:TELEGRAM_SECRET");
  });

  it("moves a plain-text secrets file into the encrypted one", () => {
    const dir = tempDir();
    const legacy = join(dir, "work-tasks-secrets.json");
    writeFileSync(legacy, JSON.stringify({ version: 1, tokens: { "room-1": "old-plain-token" } }));
    const store = new WorkTaskStore({ file: join(dir, "work-tasks.json") });
    expect(store.getRoomJiraSecrets("room-1").apiToken).toBe("old-plain-token");
    expect(existsSync(legacy)).toBe(false);
    expect(readFileSync(join(dir, "work-tasks-secrets.json.enc")).includes("old-plain-token")).toBe(false);
  });
});

function fakeRequest(method: string, body: string): IncomingMessage {
  return Object.assign(Readable.from([Buffer.from(body)]), { method, headers: {} }) as unknown as IncomingMessage;
}

function fakeResponse() {
  const out = { status: 0, body: "" };
  const res = {
    writeHead: (status: number) => {
      out.status = status;
      return res;
    },
    end: (text: string) => {
      out.body = text;
    },
  } as unknown as ServerResponse;
  return { res, out };
}

describe("Jira webhook receiver", () => {
  it("only accepts deliveries carrying the current secret", async () => {
    const store = new WorkTaskStore({ file: join(tempDir(), "work-tasks.json") });
    store.saveRoomJiraConfig("room-1", jiraConfig);
    const jira = new JiraSyncService({ store });
    const door = createJiraWebhookDoor({ tasks: store, jira });
    const secret = store.jiraWebhookSecret();
    const deliver = async (path: string, method = "POST", body = JSON.stringify({ issue: { key: "PROJ-1" } })) => {
      const { res, out } = fakeResponse();
      const handled = await door(fakeRequest(method, body), res, new URL(path, "http://localhost"));
      return { handled, ...out };
    };

    expect((await deliver("/hooks/wh_other/abc")).handled).toBe(false);
    expect((await deliver("/hooks/jira/wrong")).status).toBe(401);
    expect((await deliver(`/hooks/jira/${secret}`, "GET")).status).toBe(405);
    expect((await deliver(`/hooks/jira/${secret}`, "POST", "not json")).status).toBe(400);
    const ok = await deliver(`/hooks/jira/${secret}`);
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body).handled).toBe(false);

    const rotated = store.rotateJiraWebhookSecret();
    expect(rotated).not.toBe(secret);
    expect((await deliver(`/hooks/jira/${secret}`)).status).toBe(401);
    expect((await deliver(`/hooks/jira/${rotated}`)).status).toBe(200);
  });
});

describe("Jira status mapping", () => {
  it("reads common Jira status names and leaves negated ones unmapped", () => {
    expect(guessLoomaStatus("In Progress")).toBe("in-progress");
    expect(guessLoomaStatus("Ready for QA")).toBe("in-review");
    expect(guessLoomaStatus("Code Review")).toBe("in-review");
    expect(guessLoomaStatus("Done")).toBe("done");
    expect(guessLoomaStatus("To Do")).toBe("todo");
    expect(guessLoomaStatus("Selected for Development")).toBe("todo");
    expect(guessLoomaStatus("Not Done")).toBeUndefined();
    expect(guessLoomaStatus("Won't Do")).toBeUndefined();
    expect(guessLoomaStatus("Unresolved")).toBeUndefined();
  });

  it("finds a chain of allowed steps without passing through Failed or Cancelled", () => {
    expect(workflowPath("todo", "done")).toEqual(["in-progress", "in-review", "done"]);
    expect(workflowPath("backlog", "in-review")).toEqual(["todo", "in-progress", "in-review"]);
    const reopen = workflowPath("done", "todo");
    expect(reopen?.at(-1)).toBe("todo");
    expect(reopen).not.toContain("cancelled");
    expect(workflowPath("todo", "todo")).toEqual([]);
  });

  it("walks a task through every step when Jira jumps ahead", () => {
    let clock = 1_700_000_000_000;
    const store = new WorkTaskStore({ file: join(tempDir(), "work-tasks.json"), now: () => (clock += 1000) });
    store.saveRoomJiraConfig("room-1", jiraConfig);
    const jira = new JiraSyncService({ store, now: () => clock });
    const { task } = store.create({ roomId: "room-1", title: "Ship it" }, owner);
    store.setJiraSyncState(task.id, { issueKey: "PROJ-7" });

    const result = jira.handleWebhook({
      issue: { key: "PROJ-7", fields: { updated: new Date(clock + 60_000).toISOString(), status: { name: "Done" } } },
    });
    expect(result.handled).toBe(true);
    expect(store.get(task.id)?.status).toBe("done");
    const steps = store.activities(task.id).filter((a) => a.type === "jira-synced" && a.toStatus).map((a) => a.toStatus);
    expect(steps).toEqual(["todo", "in-progress", "in-review", "done"]);
  });
});

describe("QA reviewers", () => {
  it("recognises QA by role, not by name, and honours the chosen QA bot", () => {
    expect(isQaBot({ id: "a", name: "Tester UI", title: "Frontend Engineer" })).toBe(false);
    expect(isQaBot({ id: "b", name: "Quinn", title: "QA Reviewer" })).toBe(true);
    expect(isQaBot({ id: "b", name: "Quinn", title: "QA Reviewer" }, { qaBotId: "c" })).toBe(false);
    expect(isQaBot({ id: "c", name: "Cara", title: "Designer" }, { qaBotId: "c" })).toBe(true);
  });

  it("does not let a QA bot approve work it was assigned", () => {
    const ownWork = canActorTransitionWorkTask({ actorType: "agent", isQa: true, isAssignee: true }, "in-review", "done");
    expect(ownWork.ok).toBe(false);
    const other = canActorTransitionWorkTask({ actorType: "agent", isQa: true, isAssignee: false }, "in-review", "done");
    expect(other.ok).toBe(true);
  });

  it("lets only the chosen QA bot review a task that has one", () => {
    const store = new WorkTaskStore({ file: join(tempDir(), "work-tasks.json") });
    const { task } = store.create({ roomId: "room-1", title: "Review me", assigneeBotId: "dev", qaBotId: "qa-chosen" }, owner);
    store.transition(task.id, "todo", owner);
    store.transition(task.id, "in-progress", owner);
    store.transition(task.id, "in-review", owner);
    expect(() =>
      store.transition(task.id, "done", { actorType: "agent", actorId: "qa-other", actorName: "Other QA", isQa: true }),
    ).toThrow(/Only QA or Coordinator/);
    expect(store.transition(task.id, "done", { actorType: "agent", actorId: "qa-chosen", actorName: "Chosen QA" }).status).toBe("done");
  });
});
