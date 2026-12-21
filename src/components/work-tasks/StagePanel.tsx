// A task in steps: the owner approves the work of each step before the next one starts. This shows where the task
// stands, lets the owner write or change its steps, and carries the two decisions on a step that waits: approve it
// (the next step starts by itself) or send it back (the same step is done again with the owner's words).
import { useState } from "react";
import { Check, CircleDot, Circle, Pencil, RotateCcw } from "lucide-react";
import { t } from "@/lib/i18n";
import { MAX_TASK_STAGES, type AgentTask, type AgentTaskStage } from "../../../shared/work-tasks";
import { ApiError } from "@/state/api";
import { decideTaskStage } from "./work-tasks-api";

/** One step per line; "Title: what it should produce" gives a step its instructions. */
export function parseStagesText(text: string): AgentTaskStage[] {
  const stages: AgentTaskStage[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(":");
    const title = (colon > 0 ? trimmed.slice(0, colon) : trimmed).trim().slice(0, 120);
    const instructions = colon > 0 ? trimmed.slice(colon + 1).trim().slice(0, 2000) : "";
    if (!title) continue;
    stages.push({ title, ...(instructions ? { instructions } : {}) });
    if (stages.length >= MAX_TASK_STAGES) break;
  }
  return stages;
}

export function stagesToText(stages: readonly AgentTaskStage[] | undefined): string {
  return (stages ?? []).map((stage) => (stage.instructions ? `${stage.title}: ${stage.instructions}` : stage.title)).join("\n");
}

/** Says so when more steps are written than a task can have, instead of dropping the extra ones silently. */
export function StageCountWarning({ text }: { text: string }) {
  const written = text.split(/\r?\n/).filter((line) => line.trim()).length;
  if (written <= MAX_TASK_STAGES) return null;
  return <p className="text-[11px] text-warning">{t("workTasks.stage.tooMany", { max: MAX_TASK_STAGES, count: written })}</p>;
}

/** "Step 2/3 · waiting for you" for a card or a list line, or null for a task without steps. */
export function stageBadge(task: Pick<AgentTask, "stages" | "stageIndex" | "stageAwaitingReview" | "status">): { text: string; waiting: boolean } | null {
  if (!task.stages?.length) return null;
  const count = task.stages.length;
  const index = Math.min(Math.max(0, task.stageIndex ?? 0), count - 1);
  if (task.status === "done") return { text: t("workTasks.stage.allDone", { count }), waiting: false };
  const waiting = task.status === "in-review" && task.stageAwaitingReview === true;
  return { text: t(waiting ? "workTasks.stage.badgeWaiting" : "workTasks.stage.badge", { step: index + 1, count }), waiting };
}

/** The two decisions on a step that waits for the owner. */
export function StageGateActions({ taskId, reviewId, index, count, onDecided, onStale }: {
  taskId: string;
  /** The wait being decided on. */
  reviewId: string;
  /** The waiting step, 0-based. */
  index: number;
  count: number;
  onDecided: (message: string) => void;
  /** The step moved on before this decision (another window, a new run): the page looks again. */
  onStale?: () => void;
}) {
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const last = index === count - 1;

  const decide = async (action: "approve" | "send-back") => {
    setBusy(true);
    setError(null);
    try {
      const result = await decideTaskStage(taskId, action, reviewId, comment.trim() || undefined);
      setComment("");
      onDecided(
        action === "send-back"
          ? result.dispatched === false
            ? t("workTasks.stage.sentBackNotStarted", { step: index + 1, reason: result.error ?? "" })
            : t("workTasks.stage.sentBack", { step: index + 1 })
          : result.outcome === "done"
            ? t("workTasks.stage.finished")
            : result.dispatched === false
              ? t("workTasks.stage.approvedNotStarted", { step: index + 2, reason: result.error ?? "" })
              : t("workTasks.stage.approvedStarted", { step: index + 2 }),
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.body?.code === "stage-moved") {
        setError(t("workTasks.stage.moved"));
        onStale?.();
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2">
      <textarea
        value={comment}
        onChange={(event) => setComment(event.target.value)}
        rows={2}
        maxLength={4000}
        placeholder={t("workTasks.stage.commentPlaceholder")}
        className="w-full resize-none rounded-lg border border-hairline bg-inset px-3 py-1.5 text-[12px] text-ink placeholder:text-ink-tertiary"
      />
      {error && <p className="text-[12px] text-danger">{error}</p>}
      <div className="grid grid-cols-2 gap-2">
        <button type="button" disabled={busy} onClick={() => void decide("approve")} className="inline-flex items-center justify-center gap-1 rounded-lg bg-success px-2 py-1.5 text-[12px] font-medium text-white hover:opacity-90 disabled:opacity-50">
          <Check size={13} /> {last ? t("workTasks.stage.approveLast") : t("workTasks.stage.approve")}
        </button>
        <button type="button" disabled={busy} onClick={() => void decide("send-back")} className="inline-flex items-center justify-center gap-1 rounded-lg bg-warning px-2 py-1.5 text-[12px] font-medium text-white hover:opacity-90 disabled:opacity-50">
          <RotateCcw size={13} /> {t("workTasks.stage.sendBack")}
        </button>
      </div>
    </div>
  );
}

/** The steps of a task in its detail view: where it stands, the decision when one waits, and editing the steps. */
export function StagePanel({
  task,
  onChanged,
  onSaveStages,
  onOpenDeliverables,
}: {
  task: AgentTask;
  onChanged: () => void;
  /** Resolves to false when the steps were not saved (the reason is shown by the caller). */
  onSaveStages: (stages: AgentTaskStage[]) => Promise<boolean>;
  onOpenDeliverables?: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const stages = task.stages ?? [];
  const index = Math.min(Math.max(0, task.stageIndex ?? 0), Math.max(0, stages.length - 1));
  const waiting = task.status === "in-review" && task.stageAwaitingReview === true;
  // As the server allows: not while a run works on the step, not in review, not once done.
  const canEdit = task.status !== "in-progress" && task.status !== "in-review" && task.status !== "done" && !waiting && !task.stageRunId;

  return (
    <section className="space-y-2 rounded-xl border border-hairline bg-card p-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[12px] font-semibold uppercase tracking-wide text-ink-tertiary">{t("workTasks.stage.title")}</h3>
        {canEdit && !editing && (
          <button type="button" onClick={() => { setDraft(stagesToText(stages)); setEditing(true); }} className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-ink-secondary hover:bg-ink/[0.06]">
            <Pencil size={11} /> {stages.length ? t("workTasks.stage.edit") : t("workTasks.stage.add")}
          </button>
        )}
      </div>

      {editing ? (
        <div className="space-y-2">
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            rows={4}
            placeholder={t("workTasks.stage.placeholder")}
            className="w-full rounded-lg border border-hairline bg-inset px-3 py-1.5 text-[12px] text-ink"
          />
          <p className="text-[11px] text-ink-tertiary">{t("workTasks.stage.hint")}</p>
          <StageCountWarning text={draft} />
          {stages.length > 0 && index > 0 && <p className="text-[11px] text-ink-tertiary">{t("workTasks.stage.approvedLocked", { count: index })}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setEditing(false)} className="rounded-lg px-2.5 py-1 text-[12px] text-ink-secondary hover:bg-ink/[0.06]">{t("common.cancel")}</button>
            <button
              type="button"
              onClick={async () => {
                // A refused change keeps the editor open with what was written.
                if (await onSaveStages(parseStagesText(draft))) setEditing(false);
              }}
              className="rounded-lg bg-ink px-3 py-1 text-[12px] font-medium text-app hover:opacity-90"
            >
              {t("common.save")}
            </button>
          </div>
        </div>
      ) : stages.length === 0 ? (
        <p className="text-[12px] text-ink-tertiary">{t("workTasks.stage.none")}</p>
      ) : (
        <ol className="space-y-1">
          {stages.map((stage, i) => {
            const done = i < index || task.status === "done";
            const current = i === index && task.status !== "done";
            return (
              <li key={`${i}-${stage.title}`} className={`flex items-start gap-2 rounded-lg px-2 py-1 text-[12px] ${current ? "bg-accent/10" : ""}`}>
                {done ? <Check size={13} className="mt-0.5 shrink-0 text-success" /> : current ? <CircleDot size={13} className="mt-0.5 shrink-0 text-accent-text" /> : <Circle size={13} className="mt-0.5 shrink-0 text-ink-tertiary" />}
                <span className="min-w-0">
                  <span className={current ? "font-medium text-ink" : done ? "text-ink-secondary" : "text-ink-tertiary"}>{i + 1}. {stage.title}</span>
                  {current && <span className="ml-1.5 text-[11px] text-ink-tertiary">· {waiting ? t("workTasks.stage.waitingYou") : task.status === "in-progress" ? t("workTasks.stage.working") : t("workTasks.stage.notStarted")}</span>}
                  {stage.instructions && <span className="block text-[11px] text-ink-tertiary">{stage.instructions}</span>}
                </span>
              </li>
            );
          })}
        </ol>
      )}

      {waiting && (
        <div className="space-y-2 border-t border-hairline pt-2">
          <p className="text-[12px] text-ink-secondary">{t("workTasks.stage.waitingHint")}</p>
          {onOpenDeliverables && (
            <button type="button" onClick={onOpenDeliverables} className="text-[12px] font-medium text-accent-text hover:underline">
              {t("workTasks.stage.openFiles")}
            </button>
          )}
          <StageGateActions key={task.stageReviewId ?? ""} taskId={task.id} reviewId={task.stageReviewId ?? ""} index={index} count={stages.length} onDecided={(message) => { setNotice(message); onChanged(); }} onStale={onChanged} />
        </div>
      )}
      {notice && <p className="text-[12px] text-success">{notice}</p>}
    </section>
  );
}
