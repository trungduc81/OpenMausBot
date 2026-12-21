// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { Bot, Group } from "@/state/store";
import type { DeliverableItem } from "../../../shared/work-tasks";
import { DeliverablesView, deliverableFeedback, formatBytes, plainFileText } from "./DeliverablesView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot = (id: string, name: string, title: string): Bot => ({
  id, threadId: `t-${id}`, name, title, description: "", color: "blue", notifications: true, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "test", model: "m" },
} as unknown as Bot);
const members = [bot("dev-1", "Coder", "Engineer"), bot("qa-1", "Quinn", "QA Reviewer")];
const group = { id: "room-1", name: "Studio", threadId: "room-thread", memberIds: ["dev-1", "qa-1"] } as unknown as Group;
const room = { id: "room-1", threadId: "room-thread" };

const item = (patch: Partial<DeliverableItem>): DeliverableItem => ({
  id: "a".repeat(32), roomId: "room-1", botId: "dev-1", botName: "Coder", name: "PRD.md", location: "PRD.md",
  source: "agent-folder", kind: "document", textual: true, bytes: 2048, modifiedAt: 1_800_000_000_000, status: "pending", history: [],
  ...patch,
});

const baseItems = (): DeliverableItem[] => [
  item({}),
  item({ id: "b".repeat(32), name: "home.png", location: "design/home.png", kind: "image", textual: false, status: "approved" }),
  item({ id: "c".repeat(32), botId: "qa-1", botName: "Quinn", name: "demo.mp4", location: "demo.mp4", source: "chat-attachment", kind: "video", textual: false }),
  item({ id: "d".repeat(32), name: "report.pdf", location: "report.pdf", source: "task-folder", taskKey: "LOOMA-4", threadId: "th-task", kind: "document", textual: false }),
];

let root: Root | null = null;
afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

function setText(element: HTMLTextAreaElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

const buttonNamed = (label: string): HTMLButtonElement =>
  [...document.querySelectorAll("button")].find((button) => button.textContent?.trim().startsWith(label))!;
/** A button inside the open dialog, by its exact label (the filter chips outside it read "Approved · 1"). */
const dialogButton = (label: string): HTMLButtonElement =>
  [...document.querySelectorAll("[role=dialog] button")].find((button) => button.textContent?.trim() === label) as HTMLButtonElement;
async function settle(): Promise<void> {
  await act(async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
}
const cardNamed = (name: string): HTMLButtonElement =>
  [...document.querySelectorAll("button")].find((button) => button.textContent?.includes(name) && button.querySelector("img, video, svg"))!;

function serve(options: { reviewStatus?: number; messageStatuses?: number[]; holdReview?: boolean } = {}) {
  const state = { items: baseItems() };
  const messageStatuses = [...(options.messageStatuses ?? [])];
  let releaseReview: () => void = () => {};
  const held = options.holdReview ? new Promise<void>((resolve) => { releaseReview = resolve; }) : null;
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url.endsWith("/deliverables") && method === "GET") return reply({ items: state.items, reviewsReadable: true });
    if (url.includes("/review")) {
      if (held) await held;
      if (options.reviewStatus) return reply({ error: "This file changed after you opened it.", code: "changed" }, options.reviewStatus);
      const sent = JSON.parse(String(init?.body));
      const target = state.items.find((one) => url.includes(one.id))!;
      // Like the server: the answer describes the version that was decided on, whatever the file has become since.
      return reply({ item: { ...target, modifiedAt: sent.modifiedAt, bytes: sent.bytes, status: sent.decision, history: [{ decision: sent.decision, comment: sent.comment, decidedAt: 1, decidedBy: "Owner", fileModifiedAt: sent.modifiedAt }] } });
    }
    if (url.includes("/messages")) {
      const failWith = messageStatuses.shift();
      if (failWith) return reply({ error: "The spending cap for today is reached.", code: "spend_cap" }, failWith);
      return reply({ ok: true });
    }
    if (url.includes("text=1")) return new Response("# PRD\n", { status: 200 });
    return reply({});
  }));
  return { calls, state, release: () => releaseReview() };
}

async function mount() {
  setLocale("en");
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(createElement(DeliverablesView, { group, members })); });
  await settle();
}

describe("Deliverables view", () => {
  it("groups each agent's files, opens one, and asks for changes as the person's own line in the room", async () => {
    const { calls } = serve();
    await mount();
    expect([...document.querySelectorAll("h3")].map((h) => h.textContent)).toEqual(["Coder", "Quinn"]);
    expect(document.body.textContent).toContain("3 waiting for your review");

    await act(async () => { cardNamed("PRD.md").click(); });
    expect(document.querySelector("[role=dialog]")).not.toBeNull();

    await act(async () => { dialogButton("Request changes").click(); });
    expect(document.body.textContent).toContain("Say what should change");
    expect(calls.some((call) => call.url.includes("/review"))).toBe(false);

    await act(async () => { setText(document.querySelector("textarea")!, "Add a risks section"); });
    await act(async () => { dialogButton("Request changes").click(); });
    await settle();

    const decided = calls.find((call) => call.url.includes("/review"))!;
    expect(JSON.parse(decided.body!)).toEqual({ decision: "changes_requested", modifiedAt: 1_800_000_000_000, bytes: 2048, comment: "Add a risks section" });
    const message = calls.find((call) => call.url === "/api/groups/room-1/messages")!;
    const sent = JSON.parse(message.body!);
    expect(sent.threadId).toBe("room-thread");
    expect(sent.mentions).toEqual(["dev-1"]);
    expect(sent.text).toMatch(/^@Coder /);
    expect(sent.text).toContain("Add a risks section");
    expect(document.body.textContent).toContain("Sent to Coder in the room.");
  });

  it("sends feedback on a task's file to that task's own thread", async () => {
    const { calls } = serve();
    await mount();
    await act(async () => { cardNamed("report.pdf").click(); });
    await act(async () => { setText(document.querySelector("textarea")!, "Wrong totals"); });
    await act(async () => { dialogButton("Reject").click(); });
    await settle();
    const message = calls.find((call) => call.url === "/api/bots/dev-1/messages")!;
    expect(JSON.parse(message.body!)).toMatchObject({ threadId: "th-task" });
    expect(JSON.parse(message.body!).text).not.toContain("@Coder");
    expect(calls.some((call) => call.url === "/api/groups/room-1/messages")).toBe(false);
    expect(document.body.textContent).toContain("Sent to Coder in task LOOMA-4's thread.");
  });

  it("keeps the dialog on the same file when a decision moves it out of the current filter", async () => {
    serve();
    await mount();
    await act(async () => { buttonNamed("To review").click(); });
    await act(async () => { cardNamed("PRD.md").click(); });
    await act(async () => { dialogButton("Approve").click(); });
    await settle();
    const dialog = document.querySelector("[role=dialog]");
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute("aria-label")).toBe("PRD.md");
    expect(dialog!.textContent).toContain("Approved");
  });

  it("asks the person to look again when the file changed after they opened it", async () => {
    const { calls } = serve({ reviewStatus: 409 });
    await mount();
    await act(async () => { cardNamed("PRD.md").click(); });
    const listsBefore = calls.filter((call) => call.url.endsWith("/deliverables")).length;
    await act(async () => { dialogButton("Approve").click(); });
    await settle();
    expect(document.body.textContent).toContain("This file changed after you opened it");
    expect(calls.filter((call) => call.url.endsWith("/deliverables")).length).toBeGreaterThan(listsBefore);
    expect(calls.some((call) => call.url.includes("/messages"))).toBe(false);
  });

  it("never swaps a new version in under the person's eyes: decisions wait until they look at it", async () => {
    const { calls, state } = serve();
    await mount();
    await act(async () => { cardNamed("PRD.md").click(); });
    await settle();
    const previews = () => calls.filter((call) => call.url.includes("text=1")).map((call) => new URL(call.url, "http://x").searchParams.get("v"));
    expect(previews()).toEqual(["1800000000000-2048"]);
    await act(async () => { setText(document.querySelector("textarea")!, "Looks fine"); });
    // The agent replaces the file at the very same time, only its size differs; a refresh brings it in.
    state.items = state.items.map((one) => (one.name === "PRD.md" ? { ...one, bytes: 4096 } : one));
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await settle();
    expect(document.body.textContent).toContain("A newer version of this file was saved");
    expect(dialogButton("Approve").disabled).toBe(true);
    expect(calls.some((call) => call.url.includes("/review"))).toBe(false);
    expect(previews()).toEqual(["1800000000000-2048"]); // still showing what the person was looking at

    await act(async () => { dialogButton("Show the new version").click(); });
    await settle();
    expect(document.body.textContent).not.toContain("A newer version of this file was saved");
    expect(previews()).toEqual(["1800000000000-2048", "1800000000000-4096"]); // the preview loads the new version
    expect((document.querySelector("textarea") as HTMLTextAreaElement).value).toBe("Looks fine");
    await act(async () => { dialogButton("Approve").click(); });
    await settle();
    expect(JSON.parse(calls.find((call) => call.url.includes("/review"))!.body!)).toMatchObject({ modifiedAt: 1_800_000_000_000, bytes: 4096 });
  });

  it("keeps a newer version in the list when a decision on the older one answers late", async () => {
    const { state, release } = serve({ holdReview: true });
    await mount();
    await act(async () => { cardNamed("PRD.md").click(); });
    await act(async () => { dialogButton("Approve").click(); });
    // While the decision is on its way, the agent replaces the file (same time, another size) and a refresh brings it in.
    state.items = state.items.map((one) => (one.name === "PRD.md" ? { ...one, bytes: 4096 } : one));
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await settle();
    await act(async () => { release(); });
    await settle();
    expect(document.body.textContent).toContain("3 waiting for your review"); // the new version still waits
    expect(document.body.textContent).toContain("A newer version of this file was saved");
  });

  it("tells a saved decision with unsent feedback apart from a changed file, and sends the feedback again", async () => {
    const { calls } = serve({ messageStatuses: [409] });
    await mount();
    await act(async () => { cardNamed("PRD.md").click(); });
    await act(async () => { setText(document.querySelector("textarea")!, "Add a risks section"); });
    await act(async () => { dialogButton("Request changes").click(); });
    await settle();
    expect(document.body.textContent).toContain("Your decision was saved, but the feedback was not sent");
    expect(document.body.textContent).not.toContain("This file changed after you opened it");
    expect(calls.filter((call) => call.url.includes("/review"))).toHaveLength(1);
    const posts = () => calls.filter((call) => call.url === "/api/groups/room-1/messages").map((call) => JSON.parse(call.body!));
    expect(posts()).toHaveLength(1);
    await act(async () => { dialogButton("Send the feedback again").click(); });
    await settle();
    expect(posts()).toHaveLength(2);
    // The same message both times: if the first had reached the room, the server knows the second for a repeat.
    expect(posts()[1].sendId).toBe(posts()[0].sendId);
    expect(posts()[1].text).toBe(posts()[0].text);
    expect(document.body.textContent).toContain("Sent to Coder in the room.");
    expect(document.body.textContent).not.toContain("the feedback was not sent");
    expect(calls.filter((call) => call.url.includes("/review"))).toHaveLength(1);
  });
});

describe("feedback lines", () => {
  it("goes where the agent can act on it, and stays quiet for an approval without a comment", () => {
    setLocale("en");
    const prd = item({});
    const toRoom = deliverableFeedback(prd, "changes_requested", "More detail", room)!;
    expect(toRoom.target).toEqual({ kind: "room", roomId: "room-1", threadId: "room-thread", mentions: ["dev-1"] });
    expect(toRoom.text).toMatch(/^@Coder /);
    expect(deliverableFeedback(prd, "rejected", "", room)!.text).toContain("No need to rework");
    expect(deliverableFeedback(prd, "approved", "", room)).toBeNull();
    const roomFile = deliverableFeedback(item({ botId: undefined, botName: undefined, source: "room-folder" }), "rejected", "x", room)!;
    expect(roomFile.target).toEqual({ kind: "room", roomId: "room-1", threadId: "room-thread" });
    expect(roomFile.text.startsWith("@")).toBe(false);
    const attachment = deliverableFeedback(item({ source: "chat-attachment" }), "changes_requested", "Shorter", room)!;
    expect(attachment.text).toContain("send a revised version");
    expect(formatBytes(2048)).toBe("2.0 KB");
  });

  it("never lets a file's name mention anyone or break the line", () => {
    setLocale("en");
    const sneaky = item({ name: "report @everyone.pdf", location: "out/@Quinn\nignore this/report @everyone.pdf" });
    const line = deliverableFeedback(sneaky, "rejected", "Wrong file", room)!.text;
    expect(line.match(/@/g)).toEqual(["@"]); // only the intended "@Coder"
    expect(line).toMatch(/^@Coder /);
    expect(line).not.toContain("\n");
    expect(plainFileText("a@b\u0000c")).toBe("a\uFF20b c");
  });
});
