import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { DeliverableReviewStore } from "./deliverables.ts";
import { json, readBody } from "./harness/http.ts";
import { createWorkTaskRoutes, handleInternalWorkTaskRoute } from "./routes/work-tasks.ts";
import type { BotRecord, GroupRecord } from "./store.ts";
import { isStagedTask, stageFiles, stageFolderName, stageVerdict } from "./work-task-stages.ts";
import { JiraSyncService } from "./work-tasks-jira.ts";
import {
  approveTaskStage,
  dispatchWorkTaskRun,
  installParentTaskRollUp,
  maybeRollUpParentTask,
  maybeTriggerAutoQaReview,
  reworkTaskStage,
  submitStageForReview,
  trackedRunCount,
  syncTaskOnRuntimePark,
  syncTaskOnRuntimeReport,
  syncTaskOnRuntimeStart,
  type WorkTaskDispatcher,
} from "./work-tasks-runtime.ts";
import { cleanStages, WorkTaskStore, type WorkTaskActor } from "./work-tasks.ts";

const tempDirs: string[] = [];
const servers: Server[] = [];
const owner: WorkTaskActor = { actorType: "user", actorName: "Owner" };
const coder: WorkTaskActor = { actorType: "agent", actorId: "dev-1", actorName: "Coder" };

function tempDir(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "looma-stages-")));
  tempDirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const room = {
  id: "room-1",
  name: "Studio",
  threadId: "room-thread",
  memberIds: ["dev-1", "qa-1"],
  defaultResponder: { kind: "member", botId: "dev-1" },
} as unknown as GroupRecord;
const bots: Record<string, BotRecord> = {
  "dev-1": { id: "dev-1", name: "Coder", title: "Video Designer" } as unknown as BotRecord,
  "qa-1": { id: "qa-1", name: "Quinn", title: "QA Reviewer" } as unknown as BotRecord,
};
const group = (id: string) => (id === "room-1" ? room : undefined);
const botLookup = (id: string) => bots[id];

function recordingDispatcher() {
  const calls: Array<{ botId: string; prompt: string; onSettled?: (o: { ok: boolean; text: string }) => void }> = [];
  const dispatcher: WorkTaskDispatcher = {
    dispatchToBot: async (params) => {
      calls.push({ botId: params.botId, prompt: params.prompt, onSettled: params.onSettled });
      return { ok: true, threadId: "th-video", botId: params.botId };
    },
  };
  return { calls, dispatcher };
}

const STEPS = [
  { title: "Phác thảo", instructions: "Các khung hình minh hoạ thô, chưa cần chi tiết" },
  { title: "Thiết kế chi tiết" },
  { title: "Hoàn thiện video" },
];

function stagedTask(store: WorkTaskStore, extra: Record<string, unknown> = {}) {
  return store.create({ roomId: "room-1", title: "Video giới thiệu", assigneeBotId: "dev-1", assigneeName: "Coder", stages: STEPS, ...extra }, owner).task;
}

describe("tasks in steps: the owner's gate between steps", () => {
  it("runs one step at a time, waits for the owner after each, and finishes only on the last approval", async () => {
    const store = new WorkTaskStore({ file: join(tempDir(), "work-tasks.json") });
    const { calls, dispatcher } = recordingDispatcher();
    const deps = { workTasks: store, group, botLookup, dispatcher };
    const task = stagedTask(store);
    expect(task).toMatchObject({ stageIndex: 0, status: "todo" });

    await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
    expect(calls[0]!.prompt).toContain("Do step 1 only: Phác thảo.");
    expect(calls[0]!.prompt).toContain("Các khung hình minh hoạ thô");
    expect(calls[0]!.prompt).toContain(`"${stageFolderName(task, 0)}"`);
    expect(calls[0]!.prompt).not.toContain(`move status to "in-review"`);
    const started = store.get(task.id)!.stageStartedAt;
    expect(started).toBeGreaterThan(0);

    // The step's run ends: the task waits for the owner; no QA bot is sent for.
    calls[0]!.onSettled?.({ ok: true, text: "Sketches done" });
    expect(store.get(task.id)).toMatchObject({ status: "in-review", stageAwaitingReview: true, needsUserAction: true });
    expect(store.get(task.id)!.needsUserReason).toContain("Step 1/3");
    expect(calls).toHaveLength(1);
    await expect(dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner })).rejects.toThrow(/waiting for your review/);
    // Not even a coordinator agent, which may otherwise finish tasks, can finish a task in steps.
    expect(() => store.transition(task.id, "done", { actorType: "agent", actorId: "lead", actorName: "Lead", isCoordinator: true })).toThrow(/approved step by step/);

    // Approved: the next step starts by itself, with a fresh start time.
    const first = await approveTaskStage({ ...deps, taskId: task.id, actor: owner });
    expect(first).toMatchObject({ outcome: "advanced", dispatched: true });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.prompt).toContain("Do step 2 only: Thiết kế chi tiết.");
    expect(calls[1]!.prompt).toContain("1. Phác thảo (approved)");
    expect(store.get(task.id)).toMatchObject({ status: "in-progress", stageIndex: 1, stageAwaitingReview: undefined });

    // Sent back: the same step again, with the owner's words, keeping its start time.
    calls[1]!.onSettled?.({ ok: true, text: "Design done" });
    const step2Start = store.get(task.id)!.stageStartedAt;
    await reworkTaskStage({ ...deps, taskId: task.id, actor: owner, feedback: "Logo nhỏ hơn" });
    expect(calls[2]!.prompt).toContain("Do step 2 only");
    expect(calls[2]!.prompt).toContain("The owner's feedback on this step");
    expect(calls[2]!.prompt).toContain("Logo nhỏ hơn");
    expect(store.get(task.id)).toMatchObject({ stageIndex: 1, stageStartedAt: step2Start, status: "in-progress" });

    calls[2]!.onSettled?.({ ok: true, text: "Design revised" });
    await approveTaskStage({ ...deps, taskId: task.id, actor: owner });
    calls[3]!.onSettled?.({ ok: true, text: "Video done" });
    const last = await approveTaskStage({ ...deps, taskId: task.id, actor: owner, note: "đẹp" });
    expect(last.outcome).toBe("done");
    expect(store.get(task.id)).toMatchObject({ status: "done", stageAwaitingReview: undefined, needsUserAction: false });
    expect(calls).toHaveLength(4);
    await expect(approveTaskStage({ ...deps, taskId: task.id, actor: owner })).rejects.toMatchObject({ status: 409 });
  });

  it("still waits for the owner when the agent moved the task to review itself, and never calls Auto-QA", async () => {
    const store = new WorkTaskStore({ file: join(tempDir(), "work-tasks.json") });
    const { calls, dispatcher } = recordingDispatcher();
    const task = stagedTask(store, { qaBotId: "qa-1" });
    await dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher, taskId: task.id, actor: owner });
    store.transition(task.id, "in-review", coder);
    expect(await maybeTriggerAutoQaReview({ workTasks: store, group, botLookup, dispatcher, taskId: task.id, force: true })).toMatchObject({ dispatched: false, reason: "reviewed_by_owner" });
    calls[0]!.onSettled?.({ ok: true, text: "done" });
    expect(store.get(task.id)).toMatchObject({ status: "in-review", stageAwaitingReview: true });
    expect(calls.map((call) => call.botId)).toEqual(["dev-1"]);
  });

  it("leaves the task for the owner, with the reason, when the next step cannot start", async () => {
    const store = new WorkTaskStore({ file: join(tempDir(), "work-tasks.json") });
    const { calls, dispatcher } = recordingDispatcher();
    const task = stagedTask(store, { budgetUsd: 0.01 });
    await dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher, taskId: task.id, actor: owner });
    store.recordUsage(task.id, { inputTokens: 1, outputTokens: 1, costUsd: 0.5 });
    calls[0]!.onSettled?.({ ok: true, text: "done" });
    const result = await approveTaskStage({ workTasks: store, group, botLookup, dispatcher, taskId: task.id, actor: owner });
    expect(result).toMatchObject({ outcome: "advanced", dispatched: false });
    expect(store.get(task.id)).toMatchObject({ stageIndex: 1, needsUserAction: true });
    expect(store.get(task.id)!.needsUserReason).toMatch(/could not start.*budget/i);
    expect(calls).toHaveLength(1);
  });

  it("keeps the owner's steps tidy, and changes them only while nothing runs or waits", async () => {
    expect(cleanStages([{ title: "  A  ", instructions: " x " }, { title: "" }, { nope: 1 }, "B"])).toEqual([{ title: "A", instructions: "x" }]);
    expect(cleanStages(Array.from({ length: 15 }, (_, i) => ({ title: `S${i}` })))).toHaveLength(10);
    const store = new WorkTaskStore({ file: join(tempDir(), "work-tasks.json") });
    const { calls, dispatcher } = recordingDispatcher();
    const task = stagedTask(store);
    await dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher, taskId: task.id, actor: owner });
    expect(() => store.update(task.id, { stages: [{ title: "Only" }] }, owner)).toThrow(/not running/);
    calls[0]!.onSettled?.({ ok: true, text: "done" });
    expect(() => store.update(task.id, { stages: [{ title: "Only" }] }, owner)).toThrow(/not running or in review/);
    await approveTaskStage({ workTasks: store, group, botLookup, dispatcher, taskId: task.id, actor: owner });
    store.transition(task.id, "blocked", owner);
    expect(() => store.update(task.id, { stages: [{ title: "Only" }] }, owner)).toThrow(/keep at least/);
    expect(store.update(task.id, { stages: [] }, owner)).toMatchObject({ stages: undefined, stageIndex: undefined, stageStartedAt: undefined });
    expect(isStagedTask(store.get(task.id))).toBe(false);
  });
});

describe("tasks in steps: no way around the owner's gate", () => {
  const setup = (results: Array<{ ok: boolean; error?: string }> = []) => {
    const store = new WorkTaskStore({ file: join(tempDir(), "work-tasks.json") });
    const calls: Array<{ prompt: string; onSettled?: (o: { ok: boolean; text: string }) => void }> = [];
    const dispatcher: WorkTaskDispatcher = {
      dispatchToBot: async (params) => {
        calls.push({ prompt: params.prompt, onSettled: params.onSettled });
        const next = results.shift() ?? { ok: true };
        return next.ok ? { ok: true, threadId: "th-video", botId: params.botId } : { ok: false, error: next.error ?? "busy" };
      },
    };
    return { store, calls, deps: { workTasks: store, group, botLookup, dispatcher } };
  };

  it("keeps a parent waiting while a subtask in steps has steps left", () => {
    const { store } = setup();
    const parent = store.create({ roomId: "room-1", title: "Campaign", assigneeBotId: "dev-1" }, owner).task;
    const child = store.create({ roomId: "room-1", title: "Video", parentTaskId: parent.id, assigneeBotId: "dev-1", stages: STEPS }, owner).task;
    store.transition(child.id, "in-progress", owner);
    store.transition(child.id, "in-review", owner);
    expect(store.hasUnfinishedSubtasks(parent.id)).toBe(true);
    const plain = store.create({ roomId: "room-1", title: "Copy", parentTaskId: parent.id, assigneeBotId: "dev-1" }, owner).task;
    store.transition(plain.id, "in-progress", owner);
    store.transition(plain.id, "in-review", owner);
    store.transition(child.id, "cancelled", owner);
    expect(store.hasUnfinishedSubtasks(parent.id)).toBe(false);
  });

  it("is finished only by approving its last step: not by the owner's status menu, a Jira sync or force", async () => {
    const { store, calls, deps } = setup();
    const task = stagedTask(store);
    await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
    calls[0]!.onSettled?.({ ok: true, text: "done" });
    expect(() => store.transition(task.id, "done", owner)).toThrow(/approve its last step/);
    expect(() => store.transition(task.id, "done", { actorType: "system", actorName: "Jira" })).toThrow(/approve its last step/);
    await expect(dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner, force: true })).rejects.toThrow(/waiting for your review/);
    expect(calls).toHaveLength(1);
  });

  it("refuses a decision made for an earlier wait", async () => {
    const { store, calls, deps } = setup();
    const task = stagedTask(store);
    await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
    calls[0]!.onSettled?.({ ok: true, text: "done" });
    const firstWait = store.get(task.id)!.stageReviewId!;
    expect(firstWait).toBeTruthy();
    await reworkTaskStage({ ...deps, taskId: task.id, actor: owner, reviewId: firstWait, feedback: "again" });
    calls[1]!.onSettled?.({ ok: true, text: "redone" });
    const secondWait = store.get(task.id)!.stageReviewId!;
    expect(secondWait).not.toBe(firstWait);
    await expect(approveTaskStage({ ...deps, taskId: task.id, actor: owner, reviewId: firstWait })).rejects.toMatchObject({ status: 409 });
    expect(store.get(task.id)!.stageIndex).toBe(0);
    await approveTaskStage({ ...deps, taskId: task.id, actor: owner, reviewId: secondWait });
    expect(store.get(task.id)!.stageIndex).toBe(1);
  });

  it("never leaves the task In Progress when the agent cannot start, and keeps the owner's comments for the next run", async () => {
    const { store, calls, deps } = setup([{ ok: true }, { ok: false, error: "Coder is busy" }]);
    const task = stagedTask(store);
    await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
    calls[0]!.onSettled?.({ ok: true, text: "done" });
    const result = await reworkTaskStage({ ...deps, taskId: task.id, actor: owner, feedback: "Màu ấm hơn" });
    expect(result).toMatchObject({ dispatched: false, error: "Coder is busy" });
    expect(store.get(task.id)).toMatchObject({ status: "failed", needsUserAction: true, stageIndex: 0, stageFeedback: "Màu ấm hơn" });
    await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
    expect(calls[2]!.prompt).toContain("Màu ấm hơn");
    calls[2]!.onSettled?.({ ok: true, text: "redone" });
    expect(store.get(task.id)).toMatchObject({ status: "in-review", stageAwaitingReview: true, stageFeedback: undefined });
  });

  it("marks a step failed when its run fails after the agent moved it to review itself", async () => {
    const { store, calls, deps } = setup();
    const task = stagedTask(store);
    await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
    store.transition(task.id, "in-review", coder);
    calls[0]!.onSettled?.({ ok: false, text: "provider down" });
    expect(store.get(task.id)).toMatchObject({ status: "failed", needsUserAction: true, stageAwaitingReview: undefined });
  });

  it("ignores what an earlier run reports, once another run works on the step", async () => {
    const { store, calls, deps } = setup();
    const task = stagedTask(store);
    await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
    calls[0]!.onSettled?.({ ok: true, text: "done" });
    await reworkTaskStage({ ...deps, taskId: task.id, actor: owner, feedback: "again" });
    calls[0]!.onSettled?.({ ok: true, text: "late echo of the first run" });
    expect(store.get(task.id)).toMatchObject({ status: "in-progress", stageAwaitingReview: undefined });
    calls[0]!.onSettled?.({ ok: false, text: "late failure of the first run" });
    expect(store.get(task.id)!.status).toBe("in-progress");
  });

  it("ignores a run of a step that reports after the owner stopped it and removed the steps", async () => {
    const { store, calls, deps } = setup();
    const task = stagedTask(store);
    await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
    store.transition(task.id, "blocked", owner);
    store.update(task.id, { stages: [] }, owner);
    await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
    calls[0]!.onSettled?.({ ok: true, text: "the first run, late" });
    expect(store.get(task.id)!.status).toBe("in-progress");
    calls[0]!.onSettled?.({ ok: false, text: "the first run, late and failed" });
    expect(store.get(task.id)!.status).toBe("in-progress");
    calls[1]!.onSettled?.({ ok: true, text: "the plain run" });
    expect(store.get(task.id)!.status).toBe("in-review");
  });

  it("does not run a step that is being worked on a second time, even forced", async () => {
    const { store, calls, deps } = setup();
    const task = stagedTask(store);
    await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
    await expect(dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner, force: true })).rejects.toThrow(/working on its current step/);
    expect(calls).toHaveLength(1);
    store.transition(task.id, "blocked", owner);
    await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
    expect(calls).toHaveLength(2);
  });

  it("leaves a plain task running when a forced second run is refused by the agent", async () => {
    const { store, calls, deps } = setup([{ ok: true }, { ok: false, error: "thread_busy" }]);
    const task = store.create({ roomId: "room-1", title: "Copy", assigneeBotId: "dev-1" }, owner).task;
    await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
    const second = await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner, force: true });
    expect(second.ok).toBe(false);
    expect(store.get(task.id)).toMatchObject({ status: "in-progress", needsUserAction: false });
    calls[0]!.onSettled?.({ ok: true, text: "the first run" });
    expect(store.get(task.id)!.status).toBe("in-review");
  });

  it("keeps the agent of a step being worked on until the owner stops the run", async () => {
    const { store, calls, deps } = setup();
    const task = stagedTask(store);
    await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
    const other = { assigneeBotId: "qa-1", assigneeName: "QA" };
    expect(() => store.assign(task.id, other, owner)).toThrow(/move it to Blocked/);
    expect(() => store.update(task.id, { assigneeBotId: null }, owner)).toThrow(/move it to Blocked/);
    store.transition(task.id, "blocked", owner);
    expect(store.assign(task.id, other, owner)).toMatchObject({ assigneeBotId: "qa-1", stageRunId: undefined });
    calls[0]!.onSettled?.({ ok: true, text: "the old run" });
    expect(store.get(task.id)!.status).toBe("blocked");
  });

  it("refuses steps on a task in review, which would leave a wait nobody can decide", async () => {
    const { store, calls, deps } = setup();
    const plain = store.create({ roomId: "room-1", title: "Copy", assigneeBotId: "dev-1" }, owner).task;
    await dispatchWorkTaskRun({ ...deps, taskId: plain.id, actor: owner });
    calls[0]!.onSettled?.({ ok: true, text: "done" });
    expect(store.get(plain.id)!.status).toBe("in-review");
    expect(() => store.update(plain.id, { stages: STEPS }, owner)).toThrow(/Rework or Blocked/);
    // A step handed in by the agent while its run is still finishing cannot change either.
    const task = stagedTask(store);
    await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
    store.transition(task.id, "in-review", coder);
    expect(() => store.update(task.id, { stages: [STEPS[0]!, { title: "Khác" }] }, owner)).toThrow(/Rework or Blocked/);
  });

  it("finishes a parent in steps only once its subtasks are done", async () => {
    const { store, calls, deps } = setup();
    const parent = store.create({ roomId: "room-1", title: "Campaign", assigneeBotId: "dev-1", stages: [{ title: "Only step" }] }, owner).task;
    store.create({ roomId: "room-1", title: "Banner", parentTaskId: parent.id, assigneeBotId: "dev-1" }, owner);
    await dispatchWorkTaskRun({ ...deps, taskId: parent.id, actor: owner });
    store.transition(parent.id, "in-review", owner);
    submitStageForReview(store, undefined, store.get(parent.id) as never, owner);
    await expect(approveTaskStage({ ...deps, taskId: parent.id, actor: owner })).rejects.toThrow(/unfinished subtasks/);
    expect(store.get(parent.id)!.status).toBe("in-review");
    void calls;
  });

  it("drops the request to decide once the wait ends some other way", async () => {
    const { store, calls, deps } = setup();
    const task = stagedTask(store);
    await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
    calls[0]!.onSettled?.({ ok: true, text: "done" });
    expect(store.get(task.id)!.needsUserAction).toBe(true);
    store.transition(task.id, "cancelled", owner);
    expect(store.get(task.id)).toMatchObject({ needsUserAction: false, needsUserReason: undefined });
  });

  it("is created only at its beginning", () => {
    const { store } = setup();
    for (const status of ["done", "in-review", "in-progress", "rework"] as const) {
      expect(() => store.create({ roomId: "room-1", title: "Video", assigneeBotId: "dev-1", stages: STEPS, status }, owner)).toThrow(/starts in Backlog or To do/);
    }
    expect(store.create({ roomId: "room-1", title: "Video", stages: STEPS, status: "backlog" }, owner).task.status).toBe("backlog");
    expect(store.create({ roomId: "room-1", title: "Copy", status: "done" }, owner).task.status).toBe("done");
  });

  it("hands a parent's step in when its own new run ends, not when its last subtask finishes mid-run", async () => {
    const { store, calls, deps } = setup();
    const parent = store.create({ roomId: "room-1", title: "Campaign", assigneeBotId: "dev-1", stages: [{ title: "Plan" }, { title: "Ship" }] }, owner).task;
    const child = store.create({ roomId: "room-1", title: "Banner", parentTaskId: parent.id, assigneeBotId: "dev-1" }, owner).task;
    await dispatchWorkTaskRun({ ...deps, taskId: parent.id, actor: owner });
    calls[0]!.onSettled?.({ ok: true, text: "planned; waiting on the banner" });
    expect(store.get(parent.id)).toMatchObject({ status: "in-progress", awaitingSubtasks: true });
    // Running the parent again while it waits on its subtask is refused, even forced: a refused run would lose the wait.
    await expect(dispatchWorkTaskRun({ ...deps, taskId: parent.id, actor: owner, force: true })).rejects.toThrow(/waiting for its subtasks/);
    expect(store.get(parent.id)!.awaitingSubtasks).toBe(true);
    // Stopped first, it runs again as its own work.
    store.transition(parent.id, "blocked", owner);
    await dispatchWorkTaskRun({ ...deps, taskId: parent.id, actor: owner });
    expect(store.get(parent.id)!.awaitingSubtasks).toBeUndefined();
    store.transition(child.id, "in-progress", owner);
    store.transition(child.id, "in-review", owner);
    await maybeRollUpParentTask({ ...deps, childTaskId: child.id });
    expect(store.get(parent.id)!.status).toBe("in-progress");
    expect(store.get(parent.id)!.stageAwaitingReview).toBeUndefined();
    calls[1]!.onSettled?.({ ok: true, text: "plan finished" });
    expect(store.get(parent.id)).toMatchObject({ status: "in-review", stageAwaitingReview: true });
  });

  it("never hands in a parent's step for its subtasks while the parent's own run is going", async () => {
    const { store, deps } = setup();
    const parent = store.create({ roomId: "room-1", title: "Campaign", assigneeBotId: "dev-1", stages: [{ title: "Plan" }] }, owner).task;
    const child = store.create({ roomId: "room-1", title: "Banner", parentTaskId: parent.id, assigneeBotId: "dev-1" }, owner).task;
    await dispatchWorkTaskRun({ ...deps, taskId: parent.id, actor: owner });
    store.bindRuntime(parent.id, { awaitingSubtasks: true });
    store.transition(child.id, "in-progress", owner);
    store.transition(child.id, "in-review", owner);
    await maybeRollUpParentTask({ ...deps, childTaskId: child.id });
    expect(store.get(parent.id)!.status).toBe("in-progress");
  });

  it("keeps a subtask tied to its parent however the parent was named, and older key references too", () => {
    const { store } = setup();
    const parent = stagedTask(store);
    const child = store.create({ roomId: "room-1", title: "Phụ đề", parentTaskId: parent.key, assigneeBotId: "dev-1" }, owner).task;
    expect(child.parentTaskId).toBe(parent.id);
    expect(store.hasUnfinishedSubtasks(parent.id)).toBe(true);
    // A subtask saved by an older version, naming its parent by key.
    const file = join(tempDir(), "work-tasks.json");
    const older = new WorkTaskStore({ file });
    const p = older.create({ roomId: "room-1", title: "Video", stages: STEPS }, owner).task;
    const c = older.create({ roomId: "room-1", title: "Phụ đề", parentTaskId: p.id }, owner).task;
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.tasks.find((t: { id: string }) => t.id === c.id).parentTaskId = p.key;
    writeFileSync(file, JSON.stringify(saved));
    const reloaded = new WorkTaskStore({ file });
    expect(reloaded.hasUnfinishedSubtasks(p.id)).toBe(true);
    expect(reloaded.subtasks(p.id).map((t) => t.id)).toEqual([c.id]);
  });

  it("ties subtasks saved with their parent's key in any case to that parent, for every relationship", () => {
    const file = join(tempDir(), "work-tasks.json");
    const older = new WorkTaskStore({ file });
    const p = older.create({ roomId: "room-1", title: "Video", stages: STEPS }, owner).task;
    const c = older.create({ roomId: "room-1", title: "Phụ đề", parentTaskId: p.id }, owner).task;
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.tasks.find((t: { id: string }) => t.id === c.id).parentTaskId = `  ${p.key.toLowerCase()} `;
    writeFileSync(file, JSON.stringify(saved));
    const store = new WorkTaskStore({ file });
    expect(store.get(c.id)!.parentTaskId).toBe(p.id);
    expect(store.hasUnfinishedSubtasks(p.key)).toBe(true);
    expect(store.list({ roomId: "room-1", parentTaskId: p.key }).map((t) => t.id)).toEqual([c.id]);
    expect(() => store.update(p.id, { parentTaskId: c.id }, owner)).toThrow(/cannot become its parent/);
    store.delete(p.id, owner);
    expect(store.get(c.id)!.parentTaskId).toBeUndefined();
  });

  it("keeps a plain parent from Done while a subtask in steps has steps left", () => {
    const { store } = setup();
    const parent = store.create({ roomId: "room-1", title: "Campaign", assigneeBotId: "dev-1" }, owner).task;
    const child = store.create({ roomId: "room-1", title: "Video", parentTaskId: parent.id, assigneeBotId: "dev-1", stages: STEPS }, owner).task;
    store.transition(parent.id, "in-progress", owner);
    store.transition(parent.id, "in-review", owner);
    expect(() => store.transition(parent.id, "done", owner)).toThrow(/subtask in steps/);
    store.transition(child.id, "cancelled", owner);
    expect(store.transition(parent.id, "done", owner).status).toBe("done");
  });

  it("looks at a waiting parent again when its last open subtask is deleted or moved elsewhere", async () => {
    const { store, calls, deps } = setup();
    const off = installParentTaskRollUp(deps);
    try {
      for (const leave of ["delete", "move"] as const) {
        const parent = store.create({ roomId: "room-1", title: "Campaign", assigneeBotId: "dev-1", autoQa: false }, owner).task;
        const child = store.create({ roomId: "room-1", title: "Banner", parentTaskId: parent.id, assigneeBotId: "dev-1" }, owner).task;
        await dispatchWorkTaskRun({ ...deps, taskId: parent.id, actor: owner });
        calls.at(-1)!.onSettled?.({ ok: true, text: "my part is done" });
        expect(store.get(parent.id)).toMatchObject({ status: "in-progress", awaitingSubtasks: true });
        if (leave === "delete") store.delete(child.id, owner);
        else store.update(child.id, { parentTaskId: null }, owner);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(store.get(parent.id)!.status).toBe("in-review");
      }
    } finally {
      off();
    }
  });

  it("looks at a waiting parent again when its last subtask moves away together with a status change, refused or not", async () => {
    const { store, calls, deps } = setup();
    const off = installParentTaskRollUp(deps);
    try {
      for (const status of ["in-progress", "done"] as const) {
        const parent = store.create({ roomId: "room-1", title: "Campaign", assigneeBotId: "dev-1", autoQa: false }, owner).task;
        const other = store.create({ roomId: "room-1", title: "Other", assigneeBotId: "dev-1" }, owner).task;
        const child = store.create({ roomId: "room-1", title: "Banner", parentTaskId: parent.id, assigneeBotId: "dev-1" }, owner).task;
        await dispatchWorkTaskRun({ ...deps, taskId: parent.id, actor: owner });
        calls.at(-1)!.onSettled?.({ ok: true, text: "my part is done" });
        expect(store.get(parent.id)!.awaitingSubtasks).toBe(true);
        // "done" from To do is refused by the workflow, after the move was saved.
        try {
          store.update(child.id, { parentTaskId: other.id, status }, owner);
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(store.get(child.id)!.parentTaskId).toBe(other.id);
        expect(store.get(parent.id)!.status).toBe("in-review");
      }
    } finally {
      off();
    }
  });

  it("lets a plain run report only while no newer run counts, and never leaves a task In Progress with nothing running", async () => {
    // A runs; the owner stops it and runs B; A then reports: B is left alone.
    const { store, calls, deps } = setup();
    const task = store.create({ roomId: "room-1", title: "Copy", assigneeBotId: "dev-1", autoQa: false }, owner).task;
    await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
    store.transition(task.id, "blocked", owner);
    await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
    calls[0]!.onSettled?.({ ok: true, text: "A, late" });
    expect(store.get(task.id)!.status).toBe("in-progress");
    calls[0]!.onSettled?.({ ok: false, text: "A, late and failed" });
    expect(store.get(task.id)!.status).toBe("in-progress");
    calls[1]!.onSettled?.({ ok: true, text: "B" });
    expect(store.get(task.id)!.status).toBe("in-review");

    // A waits for the agent; a forced B starts; both are refused, in either order: the task does not stay In Progress.
    for (const order of [["a", "b"], ["b", "a"]] as const) {
      const plain = store.create({ roomId: "room-1", title: "Copy", assigneeBotId: "dev-1" }, owner).task;
      const answers: Record<string, (value: { ok: false; error: string }) => void> = {};
      const waiting = (name: string): WorkTaskDispatcher => ({ dispatchToBot: () => new Promise((resolve) => { answers[name] = resolve; }) });
      const a = dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher: waiting("a"), taskId: plain.id, actor: owner });
      await Promise.resolve();
      const b = dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher: waiting("b"), taskId: plain.id, actor: owner, force: true });
      await Promise.resolve();
      answers[order[0]]!({ ok: false, error: `${order[0]} refused` });
      await Promise.resolve();
      expect(store.get(plain.id)!.status).toBe("in-progress");
      answers[order[1]]!({ ok: false, error: `${order[1]} refused` });
      await Promise.all([a, b]);
      expect(store.get(plain.id)).toMatchObject({ status: "failed", needsUserAction: true });
    }
  });

  it("fails a step whose replacement run is refused, even while the stopped run is still going", async () => {
    for (const startPlain of [false, true]) {
      const { store, calls, deps } = setup([{ ok: true }, { ok: false, error: "busy" }]);
      const task = startPlain
        ? store.create({ roomId: "room-1", title: "Video", assigneeBotId: "dev-1" }, owner).task
        : stagedTask(store);
      await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
      store.transition(task.id, "blocked", owner);
      if (startPlain) store.update(task.id, { stages: STEPS }, owner);
      const b = await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
      expect(b.ok).toBe(false);
      expect(store.get(task.id)).toMatchObject({ status: "failed", needsUserAction: true });
      calls[0]!.onSettled?.({ ok: true, text: "the stopped run, late" });
      expect(store.get(task.id)!.status).toBe("failed");
    }
  });

  it("fails a plain replacement that is refused after the owner removed the steps of a run still going", async () => {
    for (const late of [{ ok: true }, { ok: false }]) {
      const { store, calls, deps } = setup([{ ok: true }, { ok: false, error: "busy" }]);
      const task = stagedTask(store);
      await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
      store.transition(task.id, "blocked", owner);
      store.update(task.id, { stages: [] }, owner);
      const b = await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
      expect(b.ok).toBe(false);
      expect(store.get(task.id)).toMatchObject({ status: "failed", needsUserAction: true });
      calls[0]!.onSettled?.({ ok: late.ok, text: "the stopped step run, late" });
      expect(store.get(task.id)!.status).toBe("failed");
    }
  });

  it("fails a refused retry even while a run replaced by a newer accepted one is still going", async () => {
    for (const late of [{ ok: true }, { ok: false }]) {
      const store = new WorkTaskStore({ file: join(tempDir(), "work-tasks.json") });
      const task = store.create({ roomId: "room-1", title: "Copy", assigneeBotId: "dev-1", autoQa: false }, owner).task;
      const settles: Array<(o: { ok: boolean; text: string }) => void> = [];
      const accepting: WorkTaskDispatcher = { dispatchToBot: async (params) => { settles.push(params.onSettled!); return { ok: true, threadId: "th", botId: "dev-1" }; } };
      await dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher: accepting, taskId: task.id, actor: owner });
      await dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher: accepting, taskId: task.id, actor: owner, force: true });
      settles[1]!({ ok: false, text: "B failed" });
      expect(store.get(task.id)!.status).toBe("failed");
      const c = await dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher: { dispatchToBot: async () => ({ ok: false, error: "busy" }) }, taskId: task.id, actor: owner });
      expect(c.ok).toBe(false);
      expect(store.get(task.id)!.status).toBe("failed");
      settles[0]!({ ok: late.ok, text: "A, replaced, late" });
      expect(store.get(task.id)!.status).toBe("failed");
    }
  });

  it("forgets a task's run bookkeeping once nothing can report about its runs any more", async () => {
    const store = new WorkTaskStore({ file: join(tempDir(), "work-tasks.json") });
    const before = trackedRunCount();
    let settle: ((o: { ok: boolean; text: string }) => void) | undefined;
    const accepting: WorkTaskDispatcher = { dispatchToBot: async (params) => { settle = params.onSettled; return { ok: true, threadId: "th", botId: "dev-1" }; } };
    const task = store.create({ roomId: "room-1", title: "Copy", assigneeBotId: "dev-1", autoQa: false }, owner).task;
    await dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher: accepting, taskId: task.id, actor: owner });
    expect(trackedRunCount()).toBe(before + 1);
    settle!({ ok: true, text: "done" });
    expect(trackedRunCount()).toBe(before);
    const refused = store.create({ roomId: "room-1", title: "Copy 2", assigneeBotId: "dev-1" }, owner).task;
    await dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher: { dispatchToBot: async () => ({ ok: false, error: "busy" }) }, taskId: refused.id, actor: owner });
    expect(trackedRunCount()).toBe(before);
  });

  it("keeps the conversation of the run the agent accepted when a forced attempt waiting behind it is refused", async () => {
    const store = new WorkTaskStore({ file: join(tempDir(), "work-tasks.json") });
    const task = store.create({ roomId: "room-1", title: "Copy", assigneeBotId: "dev-1" }, owner).task;
    let acceptA: (value: { ok: true; threadId: string; botId: string }) => void = () => {};
    let refuseB: (value: { ok: false; error: string }) => void = () => {};
    const a = dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher: { dispatchToBot: () => new Promise((resolve) => { acceptA = resolve; }) }, taskId: task.id, actor: owner });
    await Promise.resolve();
    const b = dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher: { dispatchToBot: () => new Promise((resolve) => { refuseB = resolve; }) }, taskId: task.id, actor: owner, force: true });
    await Promise.resolve();
    acceptA({ ok: true, threadId: "th-a", botId: "dev-1" });
    await a;
    refuseB({ ok: false, error: "thread_busy" });
    await b;
    expect(store.get(task.id)).toMatchObject({ threadId: "th-a", status: "in-progress" });
  });

  it("keeps a run's report when a forced attempt is still waiting for the agent, and lets it stand if that one is refused", async () => {
    for (const reported of [{ ok: true, status: "in-review" }, { ok: false, status: "failed" }] as const) {
      const store = new WorkTaskStore({ file: join(tempDir(), "work-tasks.json") });
      const task = store.create({ roomId: "room-1", title: "Copy", assigneeBotId: "dev-1", autoQa: false }, owner).task;
      let settleA: ((o: { ok: boolean; text: string }) => void) | undefined;
      const quickA: WorkTaskDispatcher = { dispatchToBot: async (params) => { settleA = params.onSettled; return { ok: true, threadId: "th-a", botId: "dev-1" }; } };
      await dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher: quickA, taskId: task.id, actor: owner });
      let refuseB: (value: { ok: false; error: string }) => void = () => {};
      const slowB: WorkTaskDispatcher = { dispatchToBot: () => new Promise((resolve) => { refuseB = resolve; }) };
      const b = dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher: slowB, taskId: task.id, actor: owner, force: true });
      await Promise.resolve();
      settleA!({ ok: reported.ok, text: "A" });
      refuseB({ ok: false, error: "thread_busy" });
      await b;
      expect(store.get(task.id)!.status).toBe(reported.status);
    }
  });

  it("never lets an older attempt's late refusal undo what a newer accepted run did", async () => {
    const store = new WorkTaskStore({ file: join(tempDir(), "work-tasks.json") });
    const parent = store.create({ roomId: "room-1", title: "Campaign", assigneeBotId: "dev-1", autoQa: false }, owner).task;
    store.create({ roomId: "room-1", title: "Banner", parentTaskId: parent.id, assigneeBotId: "dev-1" }, owner);
    let refuseA: (value: { ok: false; error: string }) => void = () => {};
    const slowA: WorkTaskDispatcher = { dispatchToBot: () => new Promise((resolve) => { refuseA = resolve; }) };
    const a = dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher: slowA, taskId: parent.id, actor: owner });
    await Promise.resolve();
    let settleB: ((o: { ok: boolean; text: string }) => void) | undefined;
    const quickB: WorkTaskDispatcher = { dispatchToBot: async (params) => { settleB = params.onSettled; return { ok: true, threadId: "th-b", botId: "dev-1" }; } };
    await dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher: quickB, taskId: parent.id, actor: owner, force: true });
    settleB!({ ok: true, text: "my part is done" });
    expect(store.get(parent.id)).toMatchObject({ status: "in-progress", awaitingSubtasks: true });
    refuseA({ ok: false, error: "late refusal" });
    await a;
    expect(store.get(parent.id)).toMatchObject({ status: "in-progress", awaitingSubtasks: true });
  });

  it("leaves a task that another kind of run is working on In Progress when a forced run is refused", async () => {
    const { store, deps } = setup([{ ok: false, error: "thread_busy" }]);
    const task = store.create({ roomId: "room-1", title: "Copy", assigneeBotId: "dev-1" }, owner).task;
    // Working through a coordinator's assignment, not through Run.
    store.transition(task.id, "in-progress", { actorType: "agent", actorName: "Lead", isCoordinator: true } as never);
    const forced = await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner, force: true });
    expect(forced.ok).toBe(false);
    expect(store.get(task.id)!.status).toBe("in-progress");
  });

  it("does not let a Jira Done move a parent part of the way while a subtask in steps is open", async () => {
    const store = new WorkTaskStore({ file: join(tempDir(), "work-tasks.json") });
    store.saveRoomJiraConfig("room-1", {
      enabled: true, baseUrl: "https://acme.atlassian.net", email: "bot@acme.com", apiToken: "t", projectKey: "PROJ", issueType: "Task", autoSync: false,
    });
    const parent = store.create({ roomId: "room-1", title: "Campaign", assigneeBotId: "dev-1", externalLinks: [{ provider: "jira", key: "PROJ-9", url: "https://acme.atlassian.net/browse/PROJ-9" }] } as never, owner).task;
    store.create({ roomId: "room-1", title: "Video", parentTaskId: parent.id, assigneeBotId: "dev-1", stages: STEPS }, owner);
    store.transition(parent.id, "in-progress", owner);
    store.bindRuntime(parent.id, { awaitingSubtasks: true });
    const fetchImpl = (async () => new Response(JSON.stringify({ key: "PROJ-9", fields: { status: { name: "Done" }, updated: new Date().toISOString() } }), { status: 200 })) as typeof fetch;
    await new JiraSyncService({ store, fetchImpl }).pullFromJira(parent.id);
    expect(store.get(parent.id)).toMatchObject({ status: "in-progress", awaitingSubtasks: true });
    expect(store.get(parent.id)!.jiraSync?.lastError).toMatch(/subtask in steps/);
  });

  it("never lets a dispatch that a newer one replaced change the task when it returns late", async () => {
    // A: settles while it owns the step, then the owner sends the step back (B starts) before A returns its thread.
    const store = new WorkTaskStore({ file: join(tempDir(), "work-tasks.json") });
    const task = stagedTask(store);
    let releaseA: (value: { ok: true; threadId: string; botId: string }) => void = () => {};
    let settleA: ((o: { ok: boolean; text: string }) => void) | undefined;
    const slowA: WorkTaskDispatcher = { dispatchToBot: (params) => { settleA = params.onSettled; return new Promise((resolve) => { releaseA = resolve; }); } };
    const pendingA = dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher: slowA, taskId: task.id, actor: owner });
    await Promise.resolve();
    settleA!({ ok: true, text: "sketches" });
    const quickB: WorkTaskDispatcher = { dispatchToBot: async () => ({ ok: true, threadId: "th-b", botId: "dev-1" }) };
    await reworkTaskStage({ workTasks: store, group, botLookup, dispatcher: quickB, taskId: task.id, actor: owner, feedback: "again" });
    expect(store.get(task.id)!.threadId).toBe("th-b");
    releaseA({ ok: true, threadId: "th-a", botId: "dev-1" });
    await pendingA;
    expect(store.get(task.id)!.threadId).toBe("th-b");

    // A plain run's late refusal after the owner stopped it, gave it steps and ran it again.
    const plain = store.create({ roomId: "room-1", title: "Copy", assigneeBotId: "dev-1" }, owner).task;
    let refuse: (value: { ok: false; error: string }) => void = () => {};
    const slowPlain: WorkTaskDispatcher = { dispatchToBot: () => new Promise((resolve) => { refuse = resolve; }) };
    const pendingPlain = dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher: slowPlain, taskId: plain.id, actor: owner });
    await Promise.resolve();
    store.transition(plain.id, "blocked", owner);
    store.update(plain.id, { stages: STEPS }, owner);
    await dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher: quickB, taskId: plain.id, actor: owner });
    const runningB = store.get(plain.id)!.stageRunId;
    refuse({ ok: false, error: "late refusal" });
    await pendingPlain;
    expect(store.get(plain.id)).toMatchObject({ status: "in-progress", stageRunId: runningB });
  });

  it("never lets a late successful dispatch take back the conversation of a newer run", async () => {
    const store = new WorkTaskStore({ file: join(tempDir(), "work-tasks.json") });
    let release: (value: { ok: true; threadId: string; botId: string }) => void = () => {};
    const slow: WorkTaskDispatcher = { dispatchToBot: () => new Promise((resolve) => { release = resolve; }) };
    const task = stagedTask(store);
    const pending = dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher: slow, taskId: task.id, actor: owner });
    await Promise.resolve();
    store.setStage(task.id, { stageRunId: "a-newer-run" });
    store.bindRuntime(task.id, { threadId: "th-new" });
    release({ ok: true, threadId: "th-old", botId: "dev-1" });
    await pending;
    expect(store.get(task.id)!.threadId).toBe("th-new");
  });

  it("treats a dispatcher that throws as a refusal, and never fails a run it does not own", async () => {
    const store = new WorkTaskStore({ file: join(tempDir(), "work-tasks.json") });
    const throwing: WorkTaskDispatcher = { dispatchToBot: async () => { throw new Error("could not save the thread"); } };
    const task = stagedTask(store);
    const result = await dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher: throwing, taskId: task.id, actor: owner });
    expect(result).toMatchObject({ ok: false, error: "could not save the thread" });
    expect(store.get(task.id)).toMatchObject({ status: "failed", needsUserAction: true, stageRunId: undefined });
    // A refusal that arrives after another run took the step over leaves that run alone.
    let release: (value: { ok: false; error: string }) => void = () => {};
    const slow: WorkTaskDispatcher = { dispatchToBot: () => new Promise((resolve) => { release = resolve; }) };
    const pending = dispatchWorkTaskRun({ workTasks: store, group, botLookup, dispatcher: slow, taskId: task.id, actor: owner });
    await Promise.resolve();
    store.setStage(task.id, { stageRunId: "a-newer-run" });
    release({ ok: false, error: "late refusal" });
    await pending;
    expect(store.get(task.id)).toMatchObject({ status: "in-progress", stageRunId: "a-newer-run" });
  });

  it("asks for a whole-step decision once the step changed agent mid-way", async () => {
    const { store, deps } = setup();
    const task = stagedTask(store);
    await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
    store.transition(task.id, "blocked", owner);
    expect(store.assign(task.id, { assigneeBotId: "qa-1", assigneeName: "Quinn" }, owner).stageSplit).toBe(true);
    await approveTaskStage({ ...deps, taskId: task.id, actor: owner }).catch(() => undefined);
    store.setStage(task.id, { stageIndex: 1, stageStartedAt: null });
    expect(store.get(task.id)!.stageSplit).toBeUndefined();
  });

  it("leaves the whole task as it was when a change of its steps is refused", async () => {
    const { store, calls, deps } = setup();
    const task = stagedTask(store);
    await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
    calls[0]!.onSettled?.({ ok: true, text: "done" });
    await approveTaskStage({ ...deps, taskId: task.id, actor: owner });
    store.transition(task.id, "blocked", owner);
    expect(() => store.update(task.id, { title: "Renamed", assigneeBotId: "qa-1", stages: [{ title: "Khác" }, { title: "B" }] }, owner)).toThrow(/already approved/);
    expect(store.get(task.id)).toMatchObject({ title: "Video giới thiệu", assigneeBotId: "dev-1" });
  });

  it("is never moved by its agent's own status changes through the internal API", async () => {
    const { store, calls, deps } = setup();
    const task = stagedTask(store);
    await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
    const answers: Array<{ status: number; body: any }> = [];
    const patch = (status: string) => handleInternalWorkTaskRoute({
      method: "PATCH", path: `/api/internal/work-tasks/${task.id}`, url: new URL("http://x"), res: {} as never,
      json: ((_res: unknown, code: number, body: unknown) => { answers.push({ status: code, body }); }) as never,
      bot: bots["dev-1"]!, threadId: "th-video", readBody: async () => ({ status }), tasks: store, jira: new JiraSyncService({ store }),
      group, groupByThread: () => room, groups: () => [room], botLookup,
    });
    for (const status of ["blocked", "in-review", "done"]) await patch(status);
    expect(answers.map((one) => one.status)).toEqual([409, 409, 409]);
    // A refused status change changes nothing else in the same request either.
    const combined = await handleInternalWorkTaskRoute({
      method: "PATCH", path: `/api/internal/work-tasks/${task.id}`, url: new URL("http://x"), res: {} as never,
      json: ((_res: unknown, code: number, body: unknown) => { answers.push({ status: code, body }); }) as never,
      bot: { ...bots["dev-1"]!, title: "Coordinator" } as never, threadId: "th-video", readBody: async () => ({ status: "blocked", assigneeBotId: "qa-1" }),
      tasks: store, jira: new JiraSyncService({ store }), group, groupByThread: () => room, groups: () => [room], botLookup,
    });
    void combined;
    expect(answers.at(-1)!.status).toBe(409);
    expect(store.get(task.id)!.assigneeBotId).toBe("dev-1");
    expect(answers[0]!.body.error).toMatch(/leave its status alone/);
    expect(store.get(task.id)!.status).toBe("in-progress");
    calls[0]!.onSettled?.({ ok: true, text: "done" });
    expect(store.get(task.id)!.stageAwaitingReview).toBe(true);
  });

  it("takes a Jira pull's status against the task as it is when the answer comes back", async () => {
    const store = new WorkTaskStore({ file: join(tempDir(), "work-tasks.json") });
    store.saveRoomJiraConfig("room-1", {
      enabled: true, baseUrl: "https://acme.atlassian.net", email: "bot@acme.com", apiToken: "t", projectKey: "PROJ", issueType: "Task", autoSync: false,
    });
    const task = store.create({ roomId: "room-1", title: "Video", assigneeBotId: "dev-1", externalLinks: [{ provider: "jira", key: "PROJ-7", url: "https://acme.atlassian.net/browse/PROJ-7" }] } as never, owner).task;
    const fetchImpl = (async () => {
      // While Jira answers, the owner gives the task its steps.
      store.update(task.id, { stages: STEPS }, owner);
      return new Response(JSON.stringify({ key: "PROJ-7", fields: { status: { name: "In Review" }, updated: new Date().toISOString() } }), { status: 200 });
    }) as typeof fetch;
    await new JiraSyncService({ store, fetchImpl }).pullFromJira(task.id);
    expect(store.get(task.id)!.status).toBe("todo");
  });

  it("is never moved by a coordinator's turn", () => {
    const { store } = setup();
    const task = store.create({ roomId: "room-1", title: "Video", assigneeBotId: "dev-1", stages: STEPS, assignmentId: "as-1" }, owner).task;
    const fakeStore = { bot: (id: string) => bots[id], group: () => room } as never;
    const node = { id: "as-1", botId: "dev-1", threadId: "th-x", status: "completed" } as never;
    syncTaskOnRuntimeStart({ workTasks: store, store: fakeStore, node, bot: bots["dev-1"]! });
    expect(store.get(task.id)!.status).toBe("todo");
    syncTaskOnRuntimePark({ workTasks: store, store: fakeStore, node, question: "Which colours?" });
    expect(store.get(task.id)!.status).toBe("todo");
    syncTaskOnRuntimeReport({ workTasks: store, store: fakeStore, child: node, hasActiveChildren: false });
    expect(store.get(task.id)!.status).toBe("todo");
  });

  it("keeps approved steps as they were, and the steps of a finished task", async () => {
    const { store, calls, deps } = setup();
    const task = stagedTask(store);
    await dispatchWorkTaskRun({ ...deps, taskId: task.id, actor: owner });
    calls[0]!.onSettled?.({ ok: true, text: "done" });
    await approveTaskStage({ ...deps, taskId: task.id, actor: owner });
    calls[1]!.onSettled?.({ ok: false, text: "stopped" });
    expect(() => store.update(task.id, { stages: [{ title: "Khác" }, { title: "B" }] }, owner)).toThrow(/already approved/);
    expect(store.update(task.id, { stages: [STEPS[0]!, { title: "Thiết kế lại" }] }, owner).stages).toHaveLength(2);
  });
});

describe("a step's files", () => {
  const task = { id: "t1", key: "LOOMA-7", stages: STEPS, stageIndex: 1, stageStartedAt: 1_000 } as never;
  const file = (location: string, extra: Record<string, unknown> = {}) => ({ item: { location, source: "room-folder", modifiedAt: 5, ...extra } as never });

  it("are the files in the step's folder, wherever it is, and what changed in the task's own folder since the step began", () => {
    const found = [
      file("LOOMA-7-stage-2/frame-1.png"),
      file("out/looma-7-stage-2/notes.md", { source: "agent-folder" }),
      file("LOOMA-7-stage-1/old.png"),
      file("LOOMA-7-stage-2.png"),
      file("draft.md", { source: "task-folder", taskId: "t1", modifiedAt: 2_000 }),
      file("older.md", { source: "task-folder", taskId: "t1", modifiedAt: 500 }),
      file("other.md", { source: "task-folder", taskId: "t2", modifiedAt: 2_000 }),
      file("LOOMA-7-stage-2/clip.mp4", { source: "chat-attachment" }),
      // In this task's own folder and changed during the step, but inside a step folder of its own: not this step's.
      file("LOOMA-7-stage-1/redo.png", { source: "task-folder", taskId: "t1", modifiedAt: 2_000 }),
      file("LOOMA-9-stage-1/theirs.png", { source: "task-folder", taskId: "t1", modifiedAt: 2_000 }),
      file("LOOMA-7-stage-2/LOOMA-9-stage-1/nested.png"),
    ];
    expect(stageFiles(task, found).map((one) => (one.item as { location: string }).location)).toEqual([
      "LOOMA-7-stage-2/frame-1.png", "out/looma-7-stage-2/notes.md", "draft.md",
    ]);
  });

  it("move the step on only once every one of them has a decision", () => {
    const one = (status: string, comment?: string) => ({ location: `${status}.png`, status, history: comment ? [{ decision: status, comment }] : [] }) as never;
    expect(stageVerdict([])).toEqual({ kind: "empty" });
    expect(stageVerdict([one("approved"), one("pending")])).toEqual({ kind: "waiting", waiting: 1 });
    expect(stageVerdict([one("approved"), one("revised")])).toEqual({ kind: "waiting", waiting: 1 });
    expect(stageVerdict([one("approved"), one("approved")])).toEqual({ kind: "approved", files: 2 });
    const back = stageVerdict([one("approved"), one("changes_requested", "Thêm màu"), one("rejected")]);
    expect(back.kind).toBe("send-back");
    expect((back as { feedback: string }).feedback).toBe("- changes_requested.png: changes requested - Thêm màu\n- rejected.png: rejected");
  });
});

describe("the step gate over HTTP", () => {
  async function start() {
    const data = tempDir();
    const workspaces = join(data, "workspaces");
    const taskWorkspaces = join(data, "task-workspaces");
    mkdirSync(join(workspaces, "dev-1"), { recursive: true });
    const tasks = new WorkTaskStore({ file: join(data, "work-tasks.json") });
    const { calls, dispatcher } = recordingDispatcher();
    const viewer = { hiddenThreads: [] as string[] };
    // A server process: restart() starts another one over the same saved data (the routes keep nothing from before).
    const serve = async () => {
      const handler = createWorkTaskRoutes({
        tasks,
        jira: new JiraSyncService({ store: tasks }),
        dispatcher,
        group,
        groups: () => [room],
        groupByThread: () => room,
        bot: botLookup,
        visible: () => ({ everything: false, group: () => true, bot: () => true, thread: (id: string) => !viewer.hiddenThreads.includes(id) }),
        actorName: () => "Owner",
        deliverables: {
          reviews: new DeliverableReviewStore(join(data, "deliverable-reviews.json")),
          workspacesDir: workspaces,
          taskWorkspacesDir: taskWorkspaces,
          attachmentsDir: join(data, "attachments"),
          messagesFor: () => [],
        },
      });
      const server = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        void handler({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth: { kind: "loopback", scopes: [] } as never, json, readBody } as never);
      });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/work-tasks`;
    };
    let base = await serve();
    const restart = async () => {
      base = await serve();
    };
    const task = stagedTask(tasks);
    await dispatchWorkTaskRun({ workTasks: tasks, group, botLookup, dispatcher, taskId: task.id, actor: owner });
    // The agent saves the step's sketches in the step's folder inside its task folder, then its run ends.
    const folder = join(taskWorkspaces, "dev-1", "th-video", stageFolderName(task, 0));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "frame-1.png"), "png-1");
    writeFileSync(join(folder, "frame-2.png"), "png-2");
    calls[0]!.onSettled?.({ ok: true, text: "Sketches done" });
    const list = async () => (await (await fetch(`${base}/rooms/room-1/deliverables`)).json()) as { items: any[]; gates: any[] };
    const decide = (item: any, decision: string, comment?: string, reviewId: string | undefined = item.stage?.reviewId) =>
      fetch(`${base}/rooms/room-1/deliverables/${item.id}/review`, {
        method: "POST",
        body: JSON.stringify({ decision, modifiedAt: item.modifiedAt, bytes: item.bytes, ...(comment ? { comment } : {}), ...(reviewId ? { stageReviewId: reviewId } : {}) }),
      });
    // A whole-step decision names the wait it was made in, as the page shows it.
    const stage = async (body: object) => {
      const gate = (await list()).gates[0];
      return fetch(`${base}/${task.id}/stage`, { method: "POST", body: JSON.stringify({ reviewId: gate?.reviewId ?? "no-wait-shown", ...body }) });
    };
    return { tasks, task, calls, list, decide, stage, base, taskWorkspaces, data, viewer, restart };
  }

  it("lists the waiting step with its files, and starts the next step once every file is approved", async () => {
    const { tasks, task, calls, list, decide } = await start();
    const first = await list();
    expect(first.gates).toEqual([expect.objectContaining({ taskKey: task.key, index: 0, count: 3, title: "Phác thảo", files: 2, waiting: 2, approved: 0, complete: true })]);
    expect(first.gates[0].reviewId).toBe(tasks.get(task.id)!.stageReviewId);
    const frames = first.items.filter((item) => item.stage);
    expect(frames.map((item) => item.name).sort()).toEqual(["frame-1.png", "frame-2.png"]);
    expect(frames[0].stage).toMatchObject({ taskKey: task.key, index: 0 });

    const one = await (await decide(frames[0], "approved")).json() as any;
    expect(one.stage).toEqual({ taskKey: task.key, outcome: "waiting", waiting: 1 });
    expect(calls).toHaveLength(1);
    const two = await (await decide(frames[1], "approved")).json() as any;
    expect(two.stage).toMatchObject({ taskKey: task.key, outcome: "advanced" });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.prompt).toContain("Do step 2 only: Thiết kế chi tiết.");
    expect(tasks.get(task.id)).toMatchObject({ stageIndex: 1, status: "in-progress" });
    expect((await list()).gates).toEqual([]);
  });

  it("sends the step back with every comment once the owner has decided on all its files", async () => {
    const { tasks, task, calls, list, decide } = await start();
    const frames = (await list()).items.filter((item) => item.stage).sort((a, b) => a.name.localeCompare(b.name));
    await decide(frames[0], "changes_requested", "Nhân vật to hơn");
    expect(calls).toHaveLength(1); // one file still waits for a decision
    const last = await (await decide(frames[1], "approved")).json() as any;
    expect(last.stage).toMatchObject({ outcome: "sent-back" });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.prompt).toContain("Do step 1 only");
    expect(calls[1]!.prompt).toContain("frame-1.png: changes requested - Nhân vật to hơn");
    expect(calls[1]!.prompt).not.toContain("frame-2.png");
    expect(tasks.get(task.id)).toMatchObject({ stageIndex: 0, status: "in-progress" });
  });

  it("lets the owner approve or send back the whole step, even one without files", async () => {
    const { tasks, task, calls, stage } = await start();
    expect((await stage({ action: "send-back" })).status).toBe(400);
    expect((await stage({ action: "nope" })).status).toBe(400);
    const back = await stage({ action: "send-back", comment: "Làm lại tông màu" });
    expect(back.status).toBe(200);
    expect(calls[1]!.prompt).toContain("Làm lại tông màu");
    expect((await stage({ action: "approve" })).status).toBe(409); // nothing waits while the step runs again
    calls[1]!.onSettled?.({ ok: true, text: "again" });
    const ok = await (await stage({ action: "approve", comment: "ổn" })).json() as any;
    expect(ok).toMatchObject({ outcome: "advanced", dispatched: true });
    expect(tasks.get(task.id)!.stageIndex).toBe(1);
  });

  it("is not handed in by hand while its agent still works on it", async () => {
    const { task, calls, base, tasks } = await start();
    await fetch(`${base}/${task.id}/stage`, { method: "POST", body: JSON.stringify({ reviewId: tasks.get(task.id)!.stageReviewId, action: "send-back", comment: "again" }) });
    expect(tasks.get(task.id)!.stageRunId).toBeTruthy();
    const early = await fetch(`${base}/${task.id}`, { method: "PATCH", body: JSON.stringify({ status: "in-review" }) });
    expect(early.status).toBe(409);
    expect(tasks.get(task.id)).toMatchObject({ status: "in-progress", stageAwaitingReview: undefined });
    calls[1]!.onSettled?.({ ok: true, text: "again" });
    expect(tasks.get(task.id)!.stageAwaitingReview).toBe(true);
  });

  it("explains a step that cannot move on after every file is approved", async () => {
    const { tasks, task, list, decide, taskWorkspaces } = await start();
    // The last step waits, with its files, and a subtask is still open.
    tasks.setStage(task.id, { stageIndex: 2 });
    const folder = join(taskWorkspaces, "dev-1", "th-video", stageFolderName(task, 2));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "final-a.mp4"), "a");
    writeFileSync(join(folder, "final-b.mp4"), "b");
    tasks.create({ roomId: "room-1", title: "Subtitles", parentTaskId: task.id, assigneeBotId: "dev-1" }, owner);
    const frames = (await list()).items.filter((item) => item.stage);
    expect(frames.map((item) => item.name).sort()).toEqual(["final-a.mp4", "final-b.mp4"]);
    await decide(frames[0], "approved");
    const last = await (await decide(frames[1], "approved")).json() as any;
    expect(last.stage).toMatchObject({ outcome: "waiting", manual: true });
    expect(last.stage.error).toMatch(/unfinished subtasks/);
  });

  // Taking read access away with chmod only works on POSIX systems (on Windows it only sets the read-only flag). The
  // read-error handling itself is covered everywhere by the scan tests in deliverables.test.ts.
  const posixPermissions = process.platform !== "win32";

  it.skipIf(!posixPermissions)("asks for a whole-step decision when a folder could not be read", async () => {
    const { list, data } = await start();
    const locked = join(data, "workspaces", "dev-1", "locked");
    mkdirSync(locked, { recursive: true });
    chmodSync(locked, 0o000);
    try {
      expect((await list()).gates[0].complete).toBe(false);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it.skipIf(!posixPermissions)("asks for a whole-step decision when a task folder cannot even be reached", async () => {
    const { list, taskWorkspaces } = await start();
    const owned = join(taskWorkspaces, "dev-1");
    chmodSync(owned, 0o000);
    try {
      expect((await list()).gates[0]).toMatchObject({ complete: false, incomplete: "unreadable" });
    } finally {
      chmodSync(owned, 0o755);
    }
  });

  it("checks an owner's status change against the task as it is when the request has fully arrived", async () => {
    const { tasks, task, calls, base } = await start();
    // The step is sent back, then stopped by the owner: nothing runs when a slow request to put it in review starts...
    await fetch(`${base}/${task.id}/stage`, { method: "POST", body: JSON.stringify({ reviewId: tasks.get(task.id)!.stageReviewId, action: "send-back", comment: "again" }) });
    tasks.transition(task.id, "blocked", owner);
    expect(tasks.get(task.id)!.stageRunId).toBeUndefined();
    void calls;
    const { port } = new URL(base);
    const answer = new Promise<number>((resolve) => {
      const req = httpRequest({ host: "127.0.0.1", port, method: "PATCH", path: `/api/work-tasks/${task.id}`, headers: { "content-type": "application/json" } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.write('{"status":');
      // ...and the step starts running while the body is still on its way.
      setTimeout(() => {
        void dispatchWorkTaskRun({ workTasks: tasks, group, botLookup, dispatcher: { dispatchToBot: async () => ({ ok: true, threadId: "th-video", botId: "dev-1" }) }, taskId: task.id, actor: owner }).then(() => {
          req.end('"in-review"}');
        });
      }, 20);
    });
    expect(await answer).toBe(409);
    expect(tasks.get(task.id)).toMatchObject({ status: "in-progress" });
    expect(tasks.get(task.id)!.stageRunId).toBeTruthy();
  });

  it("settles a file decision against the room's folders as they are once the decision has fully arrived", async () => {
    const { tasks, task, list, decide, data, base } = await start();
    const frames = (await list()).items.filter((item) => item.stage).sort((a, b) => a.name.localeCompare(b.name));
    await decide(frames[0], "approved");
    const { port } = new URL(base);
    const answer = new Promise<any>((resolve) => {
      const req = httpRequest({ host: "127.0.0.1", port, method: "POST", path: `/api/work-tasks/rooms/room-1/deliverables/${frames[1].id}/review`, headers: { "content-type": "application/json" } }, (res) => {
        let text = "";
        res.on("data", (chunk) => { text += chunk; });
        res.on("end", () => resolve(JSON.parse(text)));
      });
      req.write(`{"decision":"approved","modifiedAt":${frames[1].modifiedAt},`);
      // While the decision is on its way, the room starts working in a project folder holding another file of the step.
      setTimeout(() => {
        const project = join(data, "project");
        mkdirSync(join(project, stageFolderName(task, 0)), { recursive: true });
        writeFileSync(join(project, stageFolderName(task, 0), "frame-3.png"), "png-3");
        room.cwd = project;
        req.end(`"bytes":${frames[1].bytes},"stageReviewId":"${frames[1].stage.reviewId}"}`);
      }, 20);
    });
    try {
      const result = await answer;
      expect(result.stage).toMatchObject({ outcome: "waiting", waiting: 1 });
      expect(tasks.get(task.id)).toMatchObject({ status: "in-review", stageIndex: 0 });
    } finally {
      delete (room as { cwd?: string }).cwd;
    }
  });

  it("recognises a step's folder only in the first levels of a folder, where the scan always reaches", async () => {
    const { list, data, task } = await start();
    const agent = join(data, "workspaces", "dev-1");
    const top = join(agent, stageFolderName(task, 0));
    mkdirSync(top, { recursive: true });
    writeFileSync(join(top, "preview.png"), "p");
    const deep = join(agent, "a", "b", "c", "d", stageFolderName(task, 0));
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, "final.png"), "f");
    const shown = await list();
    expect(shown.items.filter((item) => item.stage).map((item) => item.name).sort()).toEqual(["frame-1.png", "frame-2.png", "preview.png"]);
    expect(shown.gates[0]).toMatchObject({ files: 3, complete: true });
  });

  it("asks for a whole-step decision once the step's agent has left the room", async () => {
    const { list, tasks, task, calls } = await start();
    expect((await list()).gates[0].complete).toBe(true);
    const members = room.memberIds;
    room.memberIds = ["qa-1"];
    try {
      // The agent's folder is no longer scanned: its files are gone from the list, and the step does not move on.
      const shown = await list();
      expect(shown.gates[0]).toMatchObject({ complete: false, incomplete: "agent-left" });
      expect(calls).toHaveLength(1);
      expect(tasks.get(task.id)).toMatchObject({ status: "in-review", stageAwaitingReview: true });
    } finally {
      room.memberIds = members;
    }
  });

  it("asks for a whole-step decision once the step's agent was unassigned and then left the room", async () => {
    const { list, decide, tasks, task, calls, data } = await start();
    // One more file of the step in the room's own folder, which stays scanned.
    const project = join(data, "project");
    mkdirSync(join(project, stageFolderName(task, 0)), { recursive: true });
    writeFileSync(join(project, stageFolderName(task, 0), "preview.png"), "p");
    room.cwd = project;
    const members = room.memberIds;
    try {
      tasks.update(task.id, { assigneeBotId: null }, owner);
      room.memberIds = ["qa-1"];
      const shown = await list();
      expect(shown.gates[0]).toMatchObject({ files: 1, complete: false, incomplete: "reassigned" });
      const answer = await (await decide(shown.items.find((item) => item.name === "preview.png"), "approved")).json() as any;
      expect(answer.stage).toMatchObject({ outcome: "waiting", manual: true });
      expect(calls).toHaveLength(1);
      expect(tasks.get(task.id)).toMatchObject({ status: "in-review", stageAwaitingReview: true });
    } finally {
      room.memberIds = members;
      delete (room as { cwd?: string }).cwd;
    }
  });

  it("asks for a whole-step decision once a file of the wait is no longer found, decided on or only shown", async () => {
    for (const decided of [true, false]) {
      const { list, decide, tasks, task, calls, data, restart } = await start();
      // Another member contributes a file of the same step in its own folder.
      const theirs = join(data, "workspaces", "qa-1", stageFolderName(task, 0));
      mkdirSync(theirs, { recursive: true });
      writeFileSync(join(theirs, "extra.png"), "x");
      const shown = (await list()).items.filter((item) => item.stage);
      expect(shown.map((item) => item.name).sort()).toEqual(["extra.png", "frame-1.png", "frame-2.png"]);
      if (decided) {
        await decide(shown.find((item) => item.name === "extra.png"), "rejected", "Không dùng");
        // What was decided in the wait is remembered across a restart, too.
        await restart();
      }
      const members = room.memberIds;
      room.memberIds = ["dev-1"];
      try {
        const again = await list();
        expect(again.gates[0]).toMatchObject({ complete: false, incomplete: "missing" });
        const frames = again.items.filter((item) => item.stage);
        let last: any;
        for (const item of frames) last = await (await decide(item, "approved")).json();
        expect(last.stage).toMatchObject({ outcome: "waiting", manual: true });
        expect(calls).toHaveLength(1);
        expect(tasks.get(task.id)).toMatchObject({ status: "in-review", stageAwaitingReview: true });
      } finally {
        room.memberIds = members;
      }
    }
  });

  it("asks for a whole-step decision when a step folder holds more than the scan reads", async () => {
    const { list, data, task } = await start();
    const third = join(data, "workspaces", "dev-1", "x", "y", stageFolderName(task, 0), "more");
    mkdirSync(third, { recursive: true });
    writeFileSync(join(third, "hidden.png"), "h");
    expect((await list()).gates[0]).toMatchObject({ complete: false, incomplete: "unreadable" });
  });

  it("asks for a whole-step decision when the step changed agent mid-way", async () => {
    const { tasks, task, list } = await start();
    expect((await list()).gates[0].complete).toBe(true);
    tasks.setStage(task.id, { stageSplit: true });
    expect((await list()).gates[0].complete).toBe(false);
  });

  it("counts only the decisions made in the current wait", async () => {
    const { tasks, task, calls, list, decide, taskWorkspaces } = await start();
    const frames = (await list()).items.filter((item) => item.stage).sort((a, b) => a.name.localeCompare(b.name));
    await decide(frames[0], "rejected", "Sai nhân vật");
    await decide(frames[1], "approved");
    expect(calls).toHaveLength(2); // sent back
    // The agent redoes only frame-2; frame-1 stays as it was rejected.
    const redonePath = join(taskWorkspaces, "dev-1", "th-video", stageFolderName(task, 0), "frame-2.png");
    writeFileSync(redonePath, "png-2-new");
    calls[1]!.onSettled?.({ ok: true, text: "redone" });
    const again = await list();
    expect(again.gates[0]).toMatchObject({ files: 2, waiting: 2, sentBack: 0 });
    // The page shows the version on disk (the list may come from a scan a moment old).
    const onDisk = statSync(redonePath);
    const redone = { ...again.items.find((item) => item.name === "frame-2.png"), modifiedAt: Math.floor(onDisk.mtimeMs), bytes: onDisk.size };
    const answer = await (await decide(redone, "approved")).json() as any;
    expect(answer).toMatchObject({ item: { name: "frame-2.png" } });
    expect(answer.stage).toMatchObject({ outcome: "waiting", waiting: 1 });
    expect(calls).toHaveLength(2);
    expect(tasks.get(task.id)).toMatchObject({ status: "in-review", stageAwaitingReview: true });
    const kept = again.items.find((item) => item.name === "frame-1.png");
    const last = await (await decide(kept, "approved")).json() as any;
    expect(last.stage).toMatchObject({ outcome: "advanced" });
  });

  it("does not move a step on by itself when part of its folder could not be read", async () => {
    const { task, calls, list, decide, taskWorkspaces } = await start();
    const deep = join(taskWorkspaces, "dev-1", "th-video", stageFolderName(task, 0), "a", "b", "c");
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, "frame-3.png"), "png-3");
    const shown = await list();
    expect(shown.gates[0]).toMatchObject({ files: 2, complete: false });
    for (const item of shown.items.filter((one) => one.stage)) await decide(item, "approved");
    expect(calls).toHaveLength(1);
  });

  it("names a whole-step decision for an earlier wait as moved on", async () => {
    const { task, calls, base, list } = await start();
    const gate = (await list()).gates[0];
    await fetch(`${base}/${task.id}/stage`, { method: "POST", body: JSON.stringify({ reviewId: gate.reviewId, action: "send-back", comment: "again" }) });
    calls[1]!.onSettled?.({ ok: true, text: "redone" });
    const stale = await fetch(`${base}/${task.id}/stage`, { method: "POST", body: JSON.stringify({ reviewId: gate.reviewId, action: "approve" }) });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "stage-moved" });
  });

  it("refuses a file decision made in an earlier wait, or without knowing the file is in a step", async () => {
    const { calls, list, decide } = await start();
    const frames = (await list()).items.filter((item) => item.stage);
    const stale = await decide(frames[0], "approved", undefined, "an-earlier-wait");
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "stage-moved" });
    const blind = await decide(frames[0], "approved", undefined, "");
    expect(blind.status).toBe(409);
    expect(calls).toHaveLength(1);
    const ok = await (await decide(frames[0], "approved")).json() as any;
    expect(ok.item.stage).toMatchObject({ taskKey: frames[0].stage.taskKey, reviewId: frames[0].stage.reviewId });
  });

  it("does not move a step on by itself when not all of its files can be listed", async () => {
    const { tasks, task, calls, list, decide, viewer, data } = await start();
    // The room also works in a project folder, where one more frame of the step sits; the task's own folder holds two.
    room.cwd = join(data, "project");
    mkdirSync(join(data, "project", stageFolderName(task, 0)), { recursive: true });
    writeFileSync(join(data, "project", stageFolderName(task, 0), "frame-3.png"), "png-3");
    try {
      viewer.hiddenThreads = ["th-video"]; // this viewer cannot see the task's own conversation, nor its folder
      const shown = await list();
      expect(shown.gates[0]).toMatchObject({ files: 1, complete: false });
      const only = shown.items.find((item) => item.name === "frame-3.png");
      const answer = await (await decide(only, "approved")).json() as any;
      expect(answer.stage).toMatchObject({ outcome: "waiting", manual: true });
      expect(calls).toHaveLength(1);
      expect(tasks.get(task.id)).toMatchObject({ status: "in-review", stageAwaitingReview: true, stageIndex: 0 });
    } finally {
      delete (room as { cwd?: string }).cwd;
    }
  });

  it("reports when the next step could not start", async () => {
    const { tasks, task, calls, list, decide } = await start();
    tasks.update(task.id, { budgetUsd: 0.01 }, owner);
    tasks.recordUsage(task.id, { inputTokens: 1, outputTokens: 1, costUsd: 1 });
    const frames = (await list()).items.filter((item) => item.stage);
    await decide(frames[0], "approved");
    const last = await (await decide(frames[1], "approved")).json() as any;
    expect(last.stage).toMatchObject({ outcome: "advanced", dispatched: false });
    expect(last.stage.error).toMatch(/budget/);
    expect(calls).toHaveLength(1);
  });
});
