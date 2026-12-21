// Tasks in steps: the owner approves the work of each step before the next one starts (a rough storyboard is approved
// before the detailed design begins). With steps, the owner's review takes the place of Auto-QA, and only the owner
// finishes the task, by approving its last step.
//
// A step's files are what the agent saved in the step's own folder (`<KEY>-stage-<n>`, in the first levels of any folder
// Deliverables scans) and what changed in the task's own folder since the step began. The step waits for the owner once its run ends; when the
// owner has decided on every one of its files, it moves on by itself: all approved, the next step starts; anything sent
// back or rejected, the same step is done again with all the owner's comments.
import type { AgentTask, AgentTaskStage, DeliverableItem } from "../shared/work-tasks.ts";
import { DELIVERABLES_MAX_DEPTH } from "./deliverables.ts";

export type StagedTask = AgentTask & { stages: AgentTaskStage[] };

export function isStagedTask(task: AgentTask | undefined): task is StagedTask {
  return Boolean(task?.stages?.length);
}

export function currentStage(task: StagedTask): { index: number; stage: AgentTaskStage; count: number; last: boolean } {
  const count = task.stages.length;
  const index = Math.min(Math.max(0, task.stageIndex ?? 0), count - 1);
  return { index, stage: task.stages[index]!, count, last: index === count - 1 };
}

/** The folder, inside its working folder, where the agent saves one step's work. */
export function stageFolderName(task: Pick<AgentTask, "key">, index: number): string {
  return `${task.key}-stage-${index + 1}`;
}

/** What the agent is told about the steps, in the run of the current one. */
export function stagePromptLines(task: StagedTask): string[] {
  const { index, stage, count } = currentStage(task);
  const folder = stageFolderName(task, index);
  return [
    "",
    `This task runs in ${count} steps. The owner reviews the work of each step before the next one starts:`,
    ...task.stages.map((one, i) => `${i + 1}. ${one.title}${i < index ? " (approved)" : i === index ? "  <- current step" : ""}`),
    "",
    `Do step ${index + 1} only: ${stage.title}.`,
    ...(stage.instructions ? [stage.instructions] : []),
    "",
    `Save every file this step produces in a folder named "${folder}" inside your current working folder (create it).`,
    "Do not start later steps. When this step is done, stop and summarise what you made: the owner reviews your files",
    `and you will be told when to continue. Do not change the status of ${task.key} yourself.`,
  ];
}

type StageFileFields = Pick<DeliverableItem, "location" | "source" | "taskId" | "modifiedAt">;

/** A step's folder, any task's, any step: `<KEY>-stage-<n>`. */
const STEP_FOLDER = /^[a-z][a-z0-9]*-\d+-stage-\d+$/i;

/** How deep in a scanned folder a step's folder is recognised (0 = at its top). The scan always reads these levels and
 * the files right inside them, so a step folder there is never hidden by the scan's depth limit; anything deeper that the
 * scan could not read is reported, and a place named like the step's folder makes the step wait for a whole-step
 * decision. */
export const STEP_FOLDER_MAX_INDEX = DELIVERABLES_MAX_DEPTH - 2;

/** The files of the task's current step among everything a room's scan found. A file belongs to at most one step of
 * one task: one inside a step's folder belongs to that step only (the innermost such folder decides); one outside any
 * step's folder belongs to the current step only if it sits in this task's own folder and changed since the step began. */
export function stageFiles<T extends { item: StageFileFields }>(task: StagedTask, found: readonly T[]): T[] {
  const folder = stageFolderName(task, currentStage(task).index).toLowerCase();
  const since = task.stageStartedAt;
  return found.filter(({ item }) => {
    if (item.source === "chat-attachment") return false;
    const stepFolders = item.location.toLowerCase().split("/").slice(0, -1).slice(0, STEP_FOLDER_MAX_INDEX + 1).filter((segment) => STEP_FOLDER.test(segment));
    if (stepFolders.length) return stepFolders.at(-1) === folder;
    return item.source === "task-folder" && item.taskId === task.id && since !== undefined && item.modifiedAt >= since;
  });
}

export type StageVerdict =
  | { kind: "empty" }
  | { kind: "waiting"; waiting: number }
  | { kind: "approved"; files: number }
  | { kind: "send-back"; feedback: string };

const DECISION_WORDS: Record<string, string> = { changes_requested: "changes requested", rejected: "rejected", approved: "approved" };

/** The owner's comments on a step's files, as the agent reads them when it does the step again. */
export function stageFeedback(items: readonly Pick<DeliverableItem, "location" | "status" | "history">[]): string {
  return items
    .map((item) => {
      const last = item.history.at(-1);
      const word = DECISION_WORDS[last?.decision ?? ""] ?? item.status;
      return `- ${item.location}: ${word}${last?.comment ? ` - ${last.comment}` : ""}`;
    })
    .join("\n");
}

/** Where a step stands once the owner has looked at its files: still waiting while any file waits for a decision. */
export function stageVerdict(items: readonly Pick<DeliverableItem, "location" | "status" | "history">[]): StageVerdict {
  if (!items.length) return { kind: "empty" };
  const waiting = items.filter((item) => item.status === "pending" || item.status === "revised").length;
  if (waiting) return { kind: "waiting", waiting };
  const sentBack = items.filter((item) => item.status !== "approved");
  if (!sentBack.length) return { kind: "approved", files: items.length };
  return { kind: "send-back", feedback: stageFeedback(sentBack) };
}
