import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { WorkTaskStore, type WorkTaskActor } from "./work-tasks.ts";
import { dispatchWorkTaskRun, installParentTaskRollUp, type WorkTaskDispatcher } from "./work-tasks-runtime.ts";
import type { BotRecord, GroupRecord } from "./store.ts";

const tempDirs: string[] = [];
const owner: WorkTaskActor = { actorType: "user", actorName: "Owner" };

function createTempStore() {
  const dir = mkdtempSync(join(tmpdir(), "looma-wt-sub-"));
  tempDirs.push(dir);
  return new WorkTaskStore({ file: join(dir, "work-tasks.json") });
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const room = {
  id: "room-1",
  name: "Engineering",
  memberIds: ["dev-1", "qa-1"],
  defaultResponder: { kind: "member", botId: "dev-1" },
} as unknown as GroupRecord;
const otherRoom = { ...room, id: "room-2" } as unknown as GroupRecord;
const bots: Record<string, BotRecord> = {
  "dev-1": { id: "dev-1", name: "Coder", title: "Software Engineer" } as unknown as BotRecord,
  "qa-1": { id: "qa-1", name: "Quinn", title: "QA Reviewer" } as unknown as BotRecord,
};
const group = (id: string) => (id === "room-1" ? room : id === "room-2" ? otherRoom : undefined);
const botLookup = (id: string) => bots[id];

function recordingDispatcher() {
  const calls: Array<{ botId: string; onSettled?: (o: { ok: boolean; text: string }) => void }> = [];
  const dispatcher: WorkTaskDispatcher = {
    dispatchToBot: async (params) => {
      calls.push({ botId: params.botId, onSettled: params.onSettled });
      return { ok: true, threadId: `th-${calls.length}`, botId: params.botId };
    },
  };
  return { calls, dispatcher };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("work tasks: duplicate runs", () => {
  it("refuses to run a task that is already running or in review unless forced", async () => {
    const store = createTempStore();
    const { calls, dispatcher } = recordingDispatcher();
    const { task } = store.create({ roomId: "room-1", title: "Build API", assigneeBotId: "dev-1", assigneeName: "Coder" }, owner);
    const run = (force?: boolean) =>
      dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher, taskId: task.id, actor: owner, ...(force ? { force } : {}) });

    await run();
    expect(store.get(task.id)?.status).toBe("in-progress");
    await expect(run()).rejects.toThrow(/already running/);
    expect(calls).toHaveLength(1);

    store.transition(task.id, "in-review", { actorType: "agent", actorId: "dev-1", actorName: "Coder" });
    await expect(run()).rejects.toThrow(/waiting for QA review/);
    expect(calls).toHaveLength(1);

    await run(true);
    expect(calls).toHaveLength(2);
  });
});

describe("work tasks: parent roll-up", () => {
  it("moves the parent to In Review and sends it to QA once its last subtask finishes", async () => {
    const store = createTempStore();
    const { calls, dispatcher } = recordingDispatcher();
    const dispose = installParentTaskRollUp({ workTasks: store, group, botLookup, dispatcher });
    const { task: parent } = store.create({ roomId: "room-1", title: "Epic work", assigneeBotId: "dev-1", assigneeName: "Coder" }, owner);
    const { task: sub } = store.create(
      { roomId: "room-1", parentTaskId: parent.id, title: "Part A", assigneeBotId: "dev-1", assigneeName: "Coder" },
      owner,
    );
    store.transition(sub.id, "in-progress", owner);

    await dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher, taskId: parent.id, actor: owner });
    calls[0]!.onSettled?.({ ok: true, text: "parent part done" });
    expect(store.get(parent.id)?.status).toBe("in-progress");
    expect(store.get(parent.id)?.awaitingSubtasks).toBe(true);

    store.transition(sub.id, "in-review", owner);
    await flush();
    await flush();

    const rolled = store.get(parent.id);
    expect(rolled?.status).toBe("in-review");
    expect(rolled?.awaitingSubtasks).toBeUndefined();
    expect(calls.map((c) => c.botId)).toEqual(["dev-1", "qa-1"]);
    dispose();
  });

  it("leaves a parent alone while its own assignee is still working", async () => {
    const store = createTempStore();
    const { dispatcher } = recordingDispatcher();
    const dispose = installParentTaskRollUp({ workTasks: store, group, botLookup, dispatcher });
    const { task: parent } = store.create({ roomId: "room-1", title: "Epic work", assigneeBotId: "dev-1" }, owner);
    const { task: sub } = store.create({ roomId: "room-1", parentTaskId: parent.id, title: "Part A" }, owner);
    store.transition(parent.id, "todo", owner);
    store.transition(parent.id, "in-progress", owner);
    store.transition(sub.id, "todo", owner);
    store.transition(sub.id, "in-progress", owner);
    store.transition(sub.id, "in-review", owner);
    await flush();
    expect(store.get(parent.id)?.status).toBe("in-progress");
    dispose();
  });
});

describe("work tasks: parent links", () => {
  it("rejects missing, cross-room and cyclic parents without changing the task", () => {
    const store = createTempStore();
    const { task: a } = store.create({ roomId: "room-1", title: "A" }, owner);
    const { task: b } = store.create({ roomId: "room-1", parentTaskId: a.id, title: "B" }, owner);
    const { task: c } = store.create({ roomId: "room-1", parentTaskId: b.id, title: "C" }, owner);
    const { task: other } = store.create({ roomId: "room-2", title: "Other room" }, owner);

    expect(() => store.update(a.id, { title: "A2", parentTaskId: c.id }, owner)).toThrow(/cannot become its parent/);
    expect(store.get(a.id)?.title).toBe("A");
    expect(store.get(a.id)?.parentTaskId).toBeUndefined();
    expect(() => store.update(a.id, { parentTaskId: "missing" }, owner)).toThrow(/not found/);
    expect(() => store.update(a.id, { parentTaskId: other.id }, owner)).toThrow(/same room/);

    const moved = store.update(c.id, { parentTaskId: a.key }, owner);
    expect(moved.parentTaskId).toBe(a.id);
  });

  it("re-parents subtasks to the grandparent or makes them standalone when their parent is deleted", () => {
    const store = createTempStore();
    const { task: a } = store.create({ roomId: "room-1", title: "A" }, owner);
    const { task: b } = store.create({ roomId: "room-1", parentTaskId: a.id, title: "B" }, owner);
    const { task: c } = store.create({ roomId: "room-1", parentTaskId: b.id, title: "C" }, owner);

    store.delete(b.id, owner);
    expect(store.get(c.id)?.parentTaskId).toBe(a.id);

    store.delete(a.id, owner);
    const orphan = store.get(c.id);
    expect(orphan?.parentTaskId).toBeUndefined();
    expect(orphan?.type).toBe("task");
    expect(store.activities(c.id).some((act) => act.message.includes("standalone"))).toBe(true);
  });
});
