// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { Bot, Group } from "@/state/store";
import type { AgentTask, DeliverableItem, StageGateView } from "../../../shared/work-tasks";
import { DeliverablesView } from "./DeliverablesView";
import { NewTaskModal } from "./NewTaskModal";
import { StageCountWarning, StagePanel, parseStagesText, stageBadge, stagesToText } from "./StagePanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const members = [{ id: "dev-1", threadId: "t-dev-1", name: "Coder", title: "Video Designer", description: "", color: "blue", messages: [] } as unknown as Bot];
const group = { id: "room-1", name: "Studio", threadId: "room-thread", memberIds: ["dev-1"] } as unknown as Group;

let root: Root | null = null;
afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});
async function settle(): Promise<void> {
  await act(async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
}
async function mount(element: ReturnType<typeof createElement>) {
  setLocale("en");
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(element); });
  await settle();
}
function setText(element: HTMLTextAreaElement | HTMLInputElement, value: string): void {
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}
const button = (label: string, within: ParentNode = document): HTMLButtonElement =>
  [...within.querySelectorAll("button")].find((one) => one.textContent?.trim().includes(label)) as HTMLButtonElement;

function serve(routes: Record<string, (body: any) => unknown>) {
  const calls: Array<{ url: string; method: string; body?: any }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    const key = Object.keys(routes).find((one) => url.includes(one));
    const answer = (key ? routes[key]!(body) : {}) as { status?: number; [field: string]: unknown };
    // A route may answer with an error: { status: 409, error, code }.
    const status = typeof answer?.status === "number" ? answer.status : 200;
    return new Response(JSON.stringify(answer), { status, headers: { "content-type": "application/json" } });
  }));
  return calls;
}

const task = (patch: Partial<AgentTask>): AgentTask => ({
  id: "task-1", key: "LOOMA-7", roomId: "room-1", type: "task", title: "Intro video", status: "in-review", priority: "medium",
  reporterType: "user", createdAt: 1, updatedAt: 1, assigneeBotId: "dev-1", assigneeName: "Coder",
  stages: [{ title: "Sketches", instructions: "rough frames" }, { title: "Detailed design" }, { title: "Final video" }], stageReviewId: "rv-1",
  stageIndex: 0, stageAwaitingReview: true,
  ...patch,
});

describe("writing steps", () => {
  it("reads one step per line, with instructions after the first colon", () => {
    const stages = parseStagesText("Phác thảo: khung hình thô: không màu\n\n  Thiết kế chi tiết  \n: no title");
    expect(stages).toEqual([{ title: "Phác thảo", instructions: "khung hình thô: không màu" }, { title: "Thiết kế chi tiết" }, { title: ": no title" }]);
    expect(stagesToText(stages.slice(0, 2))).toBe("Phác thảo: khung hình thô: không màu\nThiết kế chi tiết");
    expect(parseStagesText(Array.from({ length: 14 }, (_, i) => `S${i}`).join("\n"))).toHaveLength(10);
  });

  it("labels a card with its step, and says when the step waits for the owner", () => {
    setLocale("en");
    expect(stageBadge(task({}))).toEqual({ text: "Step 1/3 · waiting for you", waiting: true });
    expect(stageBadge(task({ status: "in-progress", stageIndex: 1, stageAwaitingReview: undefined }))).toEqual({ text: "Step 2/3", waiting: false });
    expect(stageBadge(task({ status: "done", stageIndex: 2 }))).toEqual({ text: "All 3 steps approved", waiting: false });
    expect(stageBadge(task({ stages: undefined }))).toBeNull();
  });

  it("sends the steps with a new task, and turns Auto-QA off for it", async () => {
    const calls = serve({ "/api/work-tasks": () => ({ task: task({ status: "todo" }), activities: [] }) });
    const onCreated = vi.fn();
    await mount(createElement(NewTaskModal, { roomId: "room-1", members, existingTasks: [], onClose: () => {}, onCreated }));
    const fields = [...document.querySelectorAll("input[type=text], textarea")] as Array<HTMLInputElement | HTMLTextAreaElement>;
    await act(async () => { setText(fields[0]!, "Intro video"); });
    const stepsBox = [...document.querySelectorAll("textarea")].find((one) => one.placeholder.startsWith("Sketches")) as HTMLTextAreaElement;
    await act(async () => { setText(stepsBox, "Sketches: rough frames\nDetailed design"); });
    const autoQa = [...document.querySelectorAll("input[type=checkbox]")].at(-1) as HTMLInputElement;
    expect(autoQa.disabled).toBe(true);
    expect(autoQa.checked).toBe(false);
    await act(async () => { (document.querySelector("form") as HTMLFormElement).requestSubmit(); });
    await settle();
    expect(calls.find((call) => call.method === "POST")!.body.stages).toEqual([{ title: "Sketches", instructions: "rough frames" }, { title: "Detailed design" }]);
    expect(onCreated).toHaveBeenCalled();
  });
});

describe("deciding on a step", () => {
  it("says so and looks again when the step moved on before a whole-step decision", async () => {
    serve({ "/stage": () => ({ status: 409, error: "No step of LOOMA-7 is waiting for review right now.", code: "stage-moved" }) });
    const onChanged = vi.fn();
    await mount(createElement(StagePanel, { task: task({}), onChanged, onSaveStages: async () => true }));
    await act(async () => { button("Approve step").click(); });
    await settle();
    expect(document.body.textContent).toContain("This step has moved on since you looked");
    expect(document.body.textContent).not.toContain("No step of LOOMA-7");
    expect(onChanged).toHaveBeenCalled();
  });

  it("offers no step editing while the task is in review", async () => {
    serve({});
    await mount(createElement(StagePanel, { task: task({ stageAwaitingReview: undefined, stageReviewId: undefined }), onChanged: () => {}, onSaveStages: async () => true }));
    expect(button("Edit steps")).toBeUndefined();
  });

  it("keeps the step editor open when the steps were not saved", async () => {
    serve({});
    const onSaveStages = vi.fn(async () => false);
    await mount(createElement(StagePanel, { task: task({ status: "blocked", stageAwaitingReview: undefined }), onChanged: () => {}, onSaveStages }));
    await act(async () => { button("Edit steps").click(); });
    await act(async () => { button("Save").click(); });
    await settle();
    expect(onSaveStages).toHaveBeenCalled();
    expect(document.querySelector("textarea")).not.toBeNull();
  });

  it("shows where the task stands and approves the waiting step from the task", async () => {
    const calls = serve({ "/stage": () => ({ task: task({ status: "in-progress", stageIndex: 1, stageAwaitingReview: undefined }), outcome: "advanced", dispatched: true }) });
    const onChanged = vi.fn();
    await mount(createElement(StagePanel, { task: task({}), onChanged, onSaveStages: async () => true }));
    expect(document.body.textContent).toContain("1. Sketches");
    expect(document.body.textContent).toContain("waiting for your review");
    await act(async () => { button("Approve step").click(); });
    await settle();
    expect(calls.at(-1)).toMatchObject({ url: "/api/work-tasks/task-1/stage", method: "POST", body: { action: "approve", reviewId: "rv-1" } });
    expect(document.body.textContent).toContain("the agent has started step 2");
    expect(onChanged).toHaveBeenCalled();
  });

  it("does not offer the decision while the step is still being worked on, and does not let steps change then", async () => {
    serve({});
    await mount(createElement(StagePanel, { task: task({ status: "in-progress", stageAwaitingReview: undefined }), onChanged: () => {}, onSaveStages: async () => true }));
    expect(button("Approve step")).toBeUndefined();
    expect(button("Edit steps")).toBeUndefined();
    expect(document.body.textContent).toContain("working");
  });
});

describe("a waiting step in Deliverables", () => {
  const ref = { taskId: "task-1", taskKey: "LOOMA-7", reviewId: "rv-1", index: 0, count: 3, title: "Sketches" };
  const file = (id: string, name: string, stage = true): DeliverableItem => ({
    id: id.repeat(32), roomId: "room-1", botId: "dev-1", botName: "Coder", name, location: `LOOMA-7-stage-1/${name}`, source: "task-folder",
    taskId: "task-1", taskKey: "LOOMA-7", threadId: "th", kind: "image", textual: false, bytes: 10, modifiedAt: 1_800_000_000_000, status: "pending", history: [],
    ...(stage ? { stage: ref } : {}),
  });
  const gate: StageGateView = { ...ref, taskTitle: "Intro video", files: 2, approved: 0, waiting: 2, sentBack: 0, complete: true };

  it("lists the waiting step, filters to its files, and gathers file decisions instead of messaging the agent", async () => {
    const items = [file("a", "frame-1.png"), file("b", "frame-2.png"), { ...file("c", "notes.md", false), location: "notes.md", kind: "document" as const, textual: true }];
    const calls = serve({
      "/deliverables/": (body) => ({ item: { ...items[0]!, status: body.decision }, stage: { taskKey: "LOOMA-7", outcome: "waiting", waiting: 1 } }),
      "/deliverables": () => ({ items, gates: [gate], reviewsReadable: true }),
    });
    await mount(createElement(DeliverablesView, { group, members }));
    expect(document.body.textContent).toContain("Steps waiting for your review (1)");
    expect(document.body.textContent).toContain("Step 1/3: Sketches");
    expect(document.body.textContent).toContain("2 files: 0 approved, 2 to review, 0 sent back");
    await act(async () => { button("Show only this step's files").click(); });
    expect(document.body.textContent).not.toContain("notes.md");
    expect(document.body.textContent).toContain("frame-2.png");

    const card = [...document.querySelectorAll("button")].find((one) => one.textContent?.includes("frame-1.png") && one.querySelector("img")) as HTMLButtonElement;
    await act(async () => { card.click(); });
    const dialog = document.querySelector("[role=dialog]")!;
    expect(dialog.textContent).toContain("belongs to step 1/3");
    expect(dialog.querySelector("input[type=checkbox]")).toBeNull();
    const approve = [...dialog.querySelectorAll("button")].find((one) => one.textContent?.trim() === "Approve") as HTMLButtonElement;
    await act(async () => { approve.click(); });
    await settle();
    expect(calls.some((call) => call.url.includes("/messages"))).toBe(false);
    expect(calls.find((call) => call.url.includes("/deliverables/") && call.method === "POST")!.body).toMatchObject({ decision: "approved", stageReviewId: "rv-1" });
    expect(dialog.textContent).toContain("1 more file(s) of step 1 wait for your decision");
  });

  it("reloads the list once a decision moves the step on", async () => {
    const items = [file("a", "frame-1.png")];
    const calls = serve({
      "/deliverables/": (body) => ({ item: { ...items[0]!, status: body.decision }, stage: { taskKey: "LOOMA-7", outcome: "advanced" } }),
      "/deliverables": () => ({ items, gates: [{ ...gate, files: 1, waiting: 1 }], reviewsReadable: true }),
    });
    await mount(createElement(DeliverablesView, { group, members }));
    const lists = () => calls.filter((call) => call.url.endsWith("/deliverables")).length;
    const before = lists();
    const card = [...document.querySelectorAll("button")].find((one) => one.textContent?.includes("frame-1.png") && one.querySelector("img")) as HTMLButtonElement;
    await act(async () => { card.click(); });
    const approve = [...document.querySelector("[role=dialog]")!.querySelectorAll("button")].find((one) => one.textContent?.trim() === "Approve") as HTMLButtonElement;
    await act(async () => { approve.click(); });
    await settle();
    expect(document.body.textContent).toContain("Approved: the agent has started step 2.");
    expect(lists()).toBeGreaterThan(before);
  });

  it("decides on the whole step from the panel", async () => {
    const calls = serve({
      "/stage": () => ({ task: {}, outcome: "advanced", dispatched: true }),
      "/deliverables": () => ({ items: [], gates: [{ ...gate, files: 0, waiting: 0 }], reviewsReadable: true }),
    });
    await mount(createElement(DeliverablesView, { group, members }));
    expect(document.body.textContent).toContain("No files were found for this step");
    const box = [...document.querySelectorAll("textarea")].at(-1) as HTMLTextAreaElement;
    await act(async () => { setText(box, "Màu ấm hơn"); });
    await act(async () => { button("Send the step back").click(); });
    await settle();
    expect(calls.find((call) => call.url.endsWith("/stage"))!.body).toEqual({ action: "send-back", reviewId: "rv-1", comment: "Màu ấm hơn" });
    expect(document.body.textContent).toContain("Step 1 was sent back");
  });

  const openAndApprove = async () => {
    const card = [...document.querySelectorAll("button")].find((one) => one.textContent?.includes("frame-1.png") && one.querySelector("img")) as HTMLButtonElement;
    await act(async () => { card.click(); });
    const dialog = document.querySelector("[role=dialog]")!;
    const approve = [...dialog.querySelectorAll("button")].find((one) => one.textContent?.trim() === "Approve") as HTMLButtonElement;
    await act(async () => { approve.click(); });
    await settle();
    return dialog;
  };

  it("says so when the step moved on before the decision, and never messages the agent", async () => {
    const items = [file("a", "frame-1.png")];
    const calls = serve({
      "/deliverables/": () => ({ status: 409, error: "moved", code: "stage-moved" }),
      "/deliverables": () => ({ items, gates: [gate], reviewsReadable: true }),
    });
    await mount(createElement(DeliverablesView, { group, members }));
    const lists = () => calls.filter((call) => call.url.endsWith("/deliverables")).length;
    const before = lists();
    const dialog = await openAndApprove();
    expect(dialog.textContent).toContain("This step has moved on since you looked");
    expect(lists()).toBeGreaterThan(before);
    expect(calls.some((call) => call.url.includes("/messages"))).toBe(false);
  });

  it("asks for a decision on the whole step when not all of its files are listed, and says when the agent could not start", async () => {
    let answer: unknown = { taskKey: "LOOMA-7", outcome: "waiting", waiting: 0, manual: true };
    const items = [file("a", "frame-1.png")];
    serve({
      "/deliverables/": (body) => ({ item: { ...items[0]!, status: body.decision }, stage: answer }),
      "/deliverables": () => ({ items, gates: [{ ...gate, files: 1, waiting: 1, complete: false }], reviewsReadable: true }),
    });
    await mount(createElement(DeliverablesView, { group, members }));
    expect(document.body.textContent).toContain("Some files of this step may not be listed");
    let dialog = await openAndApprove();
    expect(dialog.textContent).toContain("decide on the whole step");
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    answer = { taskKey: "LOOMA-7", outcome: "advanced", dispatched: false, error: "Coder is busy" };
    dialog = await openAndApprove();
    expect(document.body.textContent).toContain("could not start: Coder is busy");
  });

  it("drops the step filter once the step has no files left, and asks to look again when a file's wait changes", async () => {
    let gates = [gate];
    let items = [file("a", "frame-1.png"), { ...file("c", "notes.md", false), location: "notes.md", kind: "document" as const, textual: true }];
    serve({ "/deliverables": () => ({ items, gates, reviewsReadable: true }) });
    await mount(createElement(DeliverablesView, { group, members }));
    const card = [...document.querySelectorAll("button")].find((one) => one.textContent?.includes("frame-1.png") && one.querySelector("img")) as HTMLButtonElement;
    await act(async () => { card.click(); });
    // The same version of the file, now in a new wait of its step.
    items = [{ ...items[0]!, stage: { ...ref, reviewId: "rv-2" } }, items[1]!];
    gates = [{ ...gate, reviewId: "rv-2" }];
    await act(async () => { (document.querySelector("button[aria-label=Refresh]") as HTMLButtonElement).click(); });
    await settle();
    const dialog = document.querySelector("[role=dialog]")!;
    expect(dialog.textContent).toContain("reviewed in a new round of its step");
    const approve = [...dialog.querySelectorAll("button")].find((one) => one.textContent?.trim() === "Approve") as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });

    await act(async () => { button("Show only this step's files").click(); });
    expect(document.body.textContent).not.toContain("notes.md");
    gates = [{ ...gate, reviewId: "rv-2", files: 0, waiting: 0 }];
    items = [items[1]!];
    await act(async () => { (document.querySelector("button[aria-label=Refresh]") as HTMLButtonElement).click(); });
    await settle();
    expect(document.body.textContent).toContain("notes.md");
  });

  it("never carries a comment written for one wait into the next", async () => {
    let gates = [gate];
    serve({ "/deliverables": () => ({ items: [], gates, reviewsReadable: true }) });
    await mount(createElement(DeliverablesView, { group, members }));
    const box = () => [...document.querySelectorAll("textarea")].at(-1) as HTMLTextAreaElement;
    await act(async () => { setText(box(), "Màu ấm hơn"); });
    gates = [{ ...gate, reviewId: "rv-2", index: 1, title: "Detailed design" }];
    await act(async () => { (document.querySelector("button[aria-label=Refresh]") as HTMLButtonElement).click(); });
    await settle();
    expect(box().value).toBe("");
  });

  it("drops a file's draft comment when the file moves to a new round of its step", async () => {
    let items = [file("a", "frame-1.png")];
    serve({ "/deliverables": () => ({ items, gates: [gate], reviewsReadable: true }) });
    await mount(createElement(DeliverablesView, { group, members }));
    const card = [...document.querySelectorAll("button")].find((one) => one.textContent?.includes("frame-1.png") && one.querySelector("img")) as HTMLButtonElement;
    await act(async () => { card.click(); });
    const dialog = document.querySelector("[role=dialog]")!;
    const box = dialog.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => { setText(box, "Nhân vật to hơn"); });
    items = [{ ...items[0]!, stage: { ...ref, reviewId: "rv-2" } }];
    await act(async () => { (document.querySelector("button[aria-label=Refresh]") as HTMLButtonElement).click(); });
    await settle();
    await act(async () => { button("Show the new version", dialog).click(); });
    expect((dialog.querySelector("textarea") as HTMLTextAreaElement).value).toBe("");
  });

  it("marks decisions made in an earlier round of the step", async () => {
    const earlier = { decision: "rejected" as const, comment: "Sai nhân vật", decidedAt: 1, decidedBy: "Owner", fileModifiedAt: 1, stageReviewId: "rv-0" };
    const items = [{ ...file("a", "frame-1.png"), history: [earlier] }];
    serve({ "/deliverables": () => ({ items, gates: [{ ...gate, files: 1, waiting: 1 }], reviewsReadable: true }) });
    await mount(createElement(DeliverablesView, { group, members }));
    const card = [...document.querySelectorAll("button")].find((one) => one.textContent?.includes("frame-1.png") && one.querySelector("img")) as HTMLButtonElement;
    await act(async () => { card.click(); });
    expect(document.querySelector("[role=dialog]")!.textContent).toContain("earlier round");
  });

  it("drops the step filter once the step no longer waits", async () => {
    let gates = [gate];
    const items = [file("a", "frame-1.png"), { ...file("c", "notes.md", false), location: "notes.md", kind: "document" as const, textual: true }];
    serve({ "/deliverables": () => ({ items, gates, reviewsReadable: true }) });
    await mount(createElement(DeliverablesView, { group, members }));
    await act(async () => { button("Show only this step's files").click(); });
    expect(document.body.textContent).not.toContain("notes.md");
    gates = [];
    await act(async () => { (document.querySelector("button[aria-label=Refresh]") as HTMLButtonElement).click(); });
    await settle();
    expect(document.body.textContent).toContain("notes.md");
  });
});

describe("writing steps", () => {
  it("warns when more steps are written than a task can have", async () => {
    const text = Array.from({ length: 12 }, (_, i) => `Step ${i + 1}`).join("\n");
    await mount(createElement(StageCountWarning, { text: "a\nb" }));
    expect(document.body.textContent).not.toContain("at most");
    await mount(createElement(StageCountWarning, { text }));
    expect(document.body.textContent).toContain("at most 10 steps: you wrote 12");
  });
});
