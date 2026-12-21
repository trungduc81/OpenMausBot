import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  File as FileIcon,
  FileCode,
  FileSpreadsheet,
  FileText,
  Film,
  History,
  Image as ImageIcon,
  Layers,
  Music,
  Pencil,
  Play,
  Presentation,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { ApiError } from "@/state/api";
import { StageGateActions } from "./StagePanel";
import { randomUuid } from "@/lib/random-uuid";
import type { Bot, Group } from "@/state/store";
import type {
  DeliverableDecision,
  DeliverableItem,
  DeliverableKind,
  DeliverableStageRef,
  DeliverableStatus,
  StageGateView,
} from "../../../shared/work-tasks";
import { BotAvatar } from "../Avatar";
import { ChatMarkdown } from "../ChatMarkdown";
import {
  deliverableFileUrl,
  fetchRoomDeliverables,
  postBotThreadMessage,
  postRoomMessage,
  reviewDeliverable,
  type StageOutcome,
} from "./work-tasks-api";

const REFRESH_MS = 20_000;
const STATUS_ORDER: DeliverableStatus[] = ["pending", "revised", "changes_requested", "approved", "rejected"];
const KINDS: DeliverableKind[] = ["document", "image", "video", "audio", "other"];

const STATUS_STYLE: Record<DeliverableStatus, string> = {
  pending: "bg-accent/15 text-accent-text",
  revised: "bg-accent/15 text-accent-text",
  changes_requested: "bg-warning/15 text-warning",
  approved: "bg-success/15 text-success",
  rejected: "bg-danger/10 text-danger",
};

const statusLabel = (status: DeliverableStatus): string => t(`workTasks.deliv.status.${status}`);

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

const formatTime = (ms: number): string => (ms > 0 ? new Date(ms).toLocaleString() : "");

function sourceLabel(item: DeliverableItem): string {
  if (item.source === "task-folder") return t("workTasks.deliv.source.task", { key: item.taskKey ?? "" });
  return t(`workTasks.deliv.source.${item.source}`);
}

function KindIcon({ item, size }: { item: DeliverableItem; size: number }) {
  const ext = item.name.split(".").pop()?.toLowerCase() ?? "";
  if (item.kind === "image") return <ImageIcon size={size} />;
  if (item.kind === "video") return <Film size={size} />;
  if (item.kind === "audio") return <Music size={size} />;
  if (["xls", "xlsx", "csv", "tsv", "ods"].includes(ext)) return <FileSpreadsheet size={size} />;
  if (["ppt", "pptx", "odp"].includes(ext)) return <Presentation size={size} />;
  if (item.textual && !["md", "markdown", "txt"].includes(ext)) return <FileCode size={size} />;
  if (item.kind === "document") return <FileText size={size} />;
  return <FileIcon size={size} />;
}

function StatusBadge({ status, className }: { status: DeliverableStatus; className?: string }) {
  return (
    <span className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium", STATUS_STYLE[status], className)}>
      {statusLabel(status)}
    </span>
  );
}

/** Where the person's feedback on a file goes, so that the agent that can act on it reads it:
 * - a task folder's file: that task's own thread, where the agent works in that very folder;
 * - an agent's file: the room, mentioning the agent;
 * - a room-folder file (no known author): the room, where its usual responder picks it up. */
export type FeedbackTarget =
  | { kind: "room"; roomId: string; threadId: string; mentions?: string[] }
  | { kind: "thread"; botId: string; threadId: string };

/** Text taken from a file (its name, its folder) goes into a message sent with the person's authority: whatever the
 * agent named the file, it must not mention anyone or start a new line. */
export function plainFileText(text: string): string {
  // oxlint-disable-next-line no-control-regex -- a file's name must not break the line of a message sent as the person
  return text.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ").replace(/@/g, "\uFF20");
}

export function deliverableFeedback(
  item: DeliverableItem,
  decision: DeliverableDecision,
  comment: string,
  room: { id: string; threadId: string },
): { text: string; target: FeedbackTarget } | null {
  if (decision === "approved" && !comment) return null;
  const inTaskThread = item.source === "task-folder" && item.botId && item.threadId;
  const mentioned = !inTaskThread && item.botId && item.botName ? item.botId : undefined;
  const target: FeedbackTarget = inTaskThread
    ? { kind: "thread", botId: item.botId!, threadId: item.threadId! }
    : { kind: "room", roomId: room.id, threadId: room.threadId, ...(mentioned ? { mentions: [mentioned] } : {}) };
  // The mention names the agent by id as well, so two agents with the same name are never confused.
  const to = mentioned ? `@${item.botName} ` : "";
  const where = plainFileText(item.taskKey ? `${item.location} · ${item.taskKey}` : item.location);
  const params = { to, name: plainFileText(item.name), where, comment };
  const text = decision === "changes_requested"
    ? t(item.source === "chat-attachment" ? "workTasks.deliv.msg.changesAttachment" : "workTasks.deliv.msg.changes", params)
    : decision === "rejected"
      ? t(comment ? "workTasks.deliv.msg.rejectedWhy" : "workTasks.deliv.msg.rejected", params)
      : t("workTasks.deliv.msg.approved", params);
  return { text, target };
}

/** What tells two versions of a file apart, in a preview's address and in a decision: its time and its size. */
const versionOf = (item: DeliverableItem): string => `${item.modifiedAt}-${item.bytes}`;

/** What a decision on a file of a waiting step did, in the owner's words. */
function stageOutcomeText(stage: DeliverableStageRef, moved: StageOutcome | undefined): string {
  const step = stage.index + 1;
  if (!moved) return t("workTasks.stage.decisionSaved");
  if (moved.outcome === "waiting" && moved.manual && moved.error) return t("workTasks.stage.cannotMove", { step, reason: moved.error });
  if (moved.outcome === "waiting" && moved.manual) return t("workTasks.stage.decideWhole", { step });
  if (moved.outcome === "waiting") return t("workTasks.stage.stillWaiting", { count: moved.waiting ?? 0, step });
  if (moved.outcome === "done") return t("workTasks.stage.finished");
  if (moved.dispatched === false) {
    return moved.outcome === "advanced"
      ? t("workTasks.stage.approvedNotStarted", { step: step + 1, reason: moved.error ?? "" })
      : t("workTasks.stage.sentBackNotStarted", { step, reason: moved.error ?? "" });
  }
  if (moved.outcome === "advanced") return t("workTasks.stage.approvedStarted", { step: step + 1 });
  return t("workTasks.stage.sentBack", { step });
}

function notifyLabel(item: DeliverableItem): string {
  if (item.source === "task-folder" && item.botName && item.threadId) return t("workTasks.deliv.notifyTask", { bot: item.botName, key: item.taskKey ?? "" });
  if (item.botName) return t("workTasks.deliv.notify", { bot: item.botName });
  return t("workTasks.deliv.notifyRoom");
}

function Thumbnail({ roomId, item }: { roomId: string; item: DeliverableItem }) {
  const url = deliverableFileUrl(roomId, item.id, { version: versionOf(item) });
  if (item.kind === "image") {
    return <img src={url} alt={item.name} loading="lazy" className="h-full w-full object-cover" />;
  }
  if (item.kind === "video") {
    return (
      <div className="relative h-full w-full bg-black">
        <video src={`${url}#t=0.5`} preload="metadata" muted playsInline className="h-full w-full object-cover opacity-90" />
        <span className="absolute inset-0 flex items-center justify-center">
          <span className="rounded-full bg-black/60 p-2 text-white"><Play size={16} /></span>
        </span>
      </div>
    );
  }
  const ext = item.name.includes(".") ? item.name.split(".").pop()!.toUpperCase() : "";
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-1 text-ink-tertiary">
      <KindIcon item={item} size={28} />
      {ext && <span className="text-[10px] font-semibold tracking-wide">{ext}</span>}
    </div>
  );
}

function DeliverableCard({ roomId, item, onOpen }: { roomId: string; item: DeliverableItem; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group flex flex-col overflow-hidden rounded-xl border border-hairline bg-card text-left transition-shadow hover:shadow-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
    >
      <div className="relative h-32 w-full overflow-hidden bg-inset">
        <Thumbnail roomId={roomId} item={item} />
        <StatusBadge status={item.status} className="absolute left-2 top-2 shadow-sm" />
      </div>
      <div className="flex min-w-0 flex-col gap-0.5 p-2.5">
        <span className="truncate text-[13px] font-medium text-ink" title={item.name}>{item.name}</span>
        {item.stage && (
          <span className="inline-flex w-fit items-center gap-1 rounded bg-accent/10 px-1.5 py-0.5 text-[10px] font-medium text-accent-text">
            <Layers size={10} /> {t("workTasks.stage.cardChip", { key: item.stage.taskKey, step: item.stage.index + 1 })}
          </span>
        )}
        <span className="truncate text-[11px] text-ink-tertiary" title={item.location}>{sourceLabel(item)} · {formatBytes(item.bytes)}</span>
        <span className="text-[11px] text-ink-tertiary">{formatTime(item.modifiedAt)}</span>
      </div>
    </button>
  );
}

function TextPreview({ url, markdown }: { url: string; markdown: boolean }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setText(null);
    setError(null);
    fetch(url, { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error(((await response.json().catch(() => null)) as { error?: string } | null)?.error ?? `HTTP ${response.status}`);
        setText(await response.text());
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      });
    return () => controller.abort();
  }, [url]);
  if (error) return <div className="p-6 text-[13px] text-danger">{error}</div>;
  if (text === null) return <div className="p-6 text-[13px] text-ink-tertiary">{t("workTasks.deliv.loading")}</div>;
  if (markdown) return <div className="prose max-w-none p-6 text-[14px] text-ink"><ChatMarkdown text={text} /></div>;
  return <pre className="whitespace-pre-wrap break-words p-6 font-mono text-[12px] leading-relaxed text-ink">{text}</pre>;
}

function Viewer({ roomId, item }: { roomId: string; item: DeliverableItem }) {
  const url = deliverableFileUrl(roomId, item.id, { version: versionOf(item) });
  const ext = item.name.split(".").pop()?.toLowerCase() ?? "";
  if (item.kind === "image") return <img src={url} alt={item.name} className="max-h-full max-w-full object-contain" />;
  if (item.kind === "video") return <video key={url} src={url} controls className="max-h-full max-w-full bg-black" />;
  if (item.kind === "audio") return <audio key={url} src={url} controls className="w-full max-w-lg" />;
  if (ext === "pdf") return <iframe key={url} src={url} title={item.name} className="h-full w-full border-0 bg-white" />;
  if (item.textual) {
    return (
      <div className="h-full w-full overflow-auto bg-card">
        <TextPreview url={deliverableFileUrl(roomId, item.id, { text: true, version: versionOf(item) })} markdown={ext === "md" || ext === "markdown"} />
      </div>
    );
  }
  return (
    <div className="flex flex-col items-center gap-3 p-8 text-center text-ink-secondary">
      <KindIcon item={item} size={48} />
      <p className="max-w-sm text-[13px]">{t("workTasks.deliv.noPreview")}</p>
      <a
        href={deliverableFileUrl(roomId, item.id, { download: true })}
        className="inline-flex items-center gap-1.5 rounded-lg bg-ink px-3 py-1.5 text-[13px] font-medium text-app hover:opacity-90"
      >
        <Download size={14} /> {t("workTasks.deliv.download")}
      </a>
    </div>
  );
}

/** Keys that belong to what has focus (a player's seek, a menu's choice, typing) are not file navigation. */
function ownsArrowKeys(target: EventTarget | null): boolean {
  return target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement || target instanceof HTMLSelectElement
    || target instanceof HTMLMediaElement || (target instanceof HTMLElement && target.isContentEditable);
}

/** One message, with one send id for every try: if a try reached the server but its answer was lost, trying again
 * is recognised as the same message instead of starting the agent twice. */
type OutgoingFeedback = { text: string; target: FeedbackTarget; sendId: string };

async function sendFeedback(feedback: OutgoingFeedback): Promise<void> {
  if (feedback.target.kind === "thread") await postBotThreadMessage(feedback.target.botId, feedback.target.threadId, feedback.text, feedback.sendId);
  else await postRoomMessage(feedback.target.roomId, feedback.target.threadId, feedback.text, feedback.target.mentions, feedback.sendId);
}

function sentLabel(item: DeliverableItem, target: FeedbackTarget): string {
  if (target.kind === "thread") return t("workTasks.deliv.sentToTask", { bot: item.botName ?? "", key: item.taskKey ?? "" });
  return item.botName ? t("workTasks.deliv.sentToAgent", { bot: item.botName }) : t("workTasks.deliv.sentToRoom");
}

function ReviewDialog({ group, members, items, index, newer, onIndex, onClose, onDecided, onStale, onShowNewer, onStageMoved }: {
  group: Group;
  members: Bot[];
  items: DeliverableItem[];
  index: number;
  /** A version of the shown file saved after it was opened. It is not swapped in by itself: the person decides on what
   * they looked at, and must look at the new version before deciding on it. */
  newer?: DeliverableItem;
  onIndex: (next: number) => void;
  onClose: () => void;
  onDecided: (item: DeliverableItem) => void;
  /** The file changed after it was opened: the list should be loaded again. */
  onStale: () => void;
  onShowNewer: () => void;
  /** A decision moved a waiting step on (next step, done, or sent back): the list should be loaded again. */
  onStageMoved: () => void;
}) {
  const item = items[index]!;
  const [comment, setComment] = useState("");
  const [notify, setNotify] = useState(true);
  const [busy, setBusy] = useState<DeliverableDecision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  /** Feedback whose decision was saved but whose message did not go out, to send again. */
  const [unsent, setUnsent] = useState<(OutgoingFeedback & { item: DeliverableItem }) | null>(null);
  const bot = item.botId ? members.find((member) => member.id === item.botId) : undefined;
  const commentRef = useRef<HTMLTextAreaElement>(null);
  const shownId = useRef(item.id);
  shownId.current = item.id;

  // Another file, or the same file in another wait of its step: a draft written for one is never sent for the other.
  // A new version of the file within the same wait keeps the draft.
  useEffect(() => {
    setComment("");
    setError(null);
    setSent(null);
    setUnsent(null);
  }, [item.id, item.stage?.reviewId]);
  // Looking at a new version of the same file keeps the draft comment, and clears what was said about the old one.
  const shownVersion = versionOf(item);
  useEffect(() => {
    setError(null);
  }, [shownVersion]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (ownsArrowKeys(event.target)) return;
      if (event.key === "Escape" && !busy) onClose();
      if (busy) return;
      if (event.key === "ArrowLeft" && index > 0) onIndex(index - 1);
      if (event.key === "ArrowRight" && index < items.length - 1) onIndex(index + 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, index, items.length, onClose, onIndex]);

  const decide = async (decision: DeliverableDecision) => {
    const text = comment.trim();
    if (decision === "changes_requested" && !text) {
      setError(t("workTasks.deliv.needComment"));
      commentRef.current?.focus();
      return;
    }
    const forId = item.id;
    const stillShown = () => shownId.current === forId;
    setBusy(decision);
    setError(null);
    setSent(null);
    setUnsent(null);
    try {
      let updated: DeliverableItem;
      let stageMoved: StageOutcome | undefined;
      try {
        ({ item: updated, stage: stageMoved } = await reviewDeliverable(group.id, item.id, decision, { modifiedAt: item.modifiedAt, bytes: item.bytes }, text || undefined, item.stage?.reviewId));
      } catch (err) {
        if (!stillShown()) return;
        // Only the server saying this very file moved on means "look again"; any other refusal is shown as it is.
        if (err instanceof ApiError && err.status === 409 && err.body?.code === "changed") {
          setError(t("workTasks.deliv.changedSinceOpened"));
          onStale();
        } else if (err instanceof ApiError && err.status === 409 && err.body?.code === "stage-moved") {
          setError(t("workTasks.stage.moved"));
          onStale();
        } else {
          setError(err instanceof Error ? err.message : String(err));
        }
        return;
      }
      onDecided(updated);
      // A file of a waiting step (as the page or the server knows it): the decision is gathered with the step's
      // others, the step moves on by itself, and nothing is ever sent to the agent from here.
      const stageRef = updated.stage ?? item.stage;
      if (stageRef || stageMoved) {
        if (stillShown()) {
          setSent(stageRef ? stageOutcomeText(stageRef, stageMoved) : t("workTasks.stage.decisionSaved"));
          setComment("");
        }
        // The step's counts change with every decision, and the list changes when the step moves on.
        onStageMoved();
        return;
      }
      const line = notify ? deliverableFeedback(updated, decision, text, group) : null;
      const feedback: OutgoingFeedback | null = line ? { ...line, sendId: randomUuid() } : null;
      if (feedback) {
        try {
          await sendFeedback(feedback);
        } catch (err) {
          // The decision stands; only the message is missing, and it can be sent again without deciding twice.
          if (stillShown()) {
            setError(t("workTasks.deliv.feedbackFailed", { error: err instanceof Error ? err.message : String(err) }));
            setUnsent({ ...feedback, item: updated });
          }
          return;
        }
        if (stillShown()) setSent(sentLabel(updated, feedback.target));
      }
      if (stillShown()) setComment("");
    } finally {
      setBusy(null);
    }
  };

  const resend = async () => {
    if (!unsent) return;
    const forId = item.id;
    setBusy("approved");
    setError(null);
    try {
      await sendFeedback(unsent);
      if (shownId.current !== forId) return;
      setSent(sentLabel(unsent.item, unsent.target));
      setUnsent(null);
      setComment("");
    } catch (err) {
      if (shownId.current === forId) setError(t("workTasks.deliv.feedbackFailed", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusy(null);
    }
  };

  const last = item.history.at(-1);
  return (
    <div className="fixed inset-0 z-50 flex items-stretch justify-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-label={item.name} onClick={() => !busy && onClose()}>
      <div className="flex w-full max-w-7xl overflow-hidden rounded-2xl bg-app shadow-2xl" onClick={(event) => event.stopPropagation()}>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center gap-2 border-b border-hairline px-4 py-2.5">
            <button type="button" disabled={index === 0 || busy !== null} onClick={() => onIndex(index - 1)} aria-label={t("workTasks.deliv.previous")} className="rounded-md p-1 text-ink-secondary hover:bg-ink/[0.06] disabled:opacity-30">
              <ChevronLeft size={18} />
            </button>
            <span className="text-[12px] text-ink-tertiary">{index + 1}/{items.length}</span>
            <button type="button" disabled={index >= items.length - 1 || busy !== null} onClick={() => onIndex(index + 1)} aria-label={t("workTasks.deliv.next")} className="rounded-md p-1 text-ink-secondary hover:bg-ink/[0.06] disabled:opacity-30">
              <ChevronRight size={18} />
            </button>
            <div className="min-w-0 flex-1">
              <div className="truncate text-[14px] font-medium text-ink">{item.name}</div>
              <div className="truncate text-[11px] text-ink-tertiary">{sourceLabel(item)} · {item.location}</div>
            </div>
            <a href={deliverableFileUrl(group.id, item.id, { download: true })} className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] text-ink-secondary hover:bg-ink/[0.06]">
              <Download size={14} /> {t("workTasks.deliv.download")}
            </a>
          </div>
          <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-inset">
            <Viewer roomId={group.id} item={item} />
          </div>
        </div>

        <aside className="flex w-[340px] shrink-0 flex-col border-l border-hairline bg-card">
          <div className="flex items-center justify-between border-b border-hairline px-4 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              {bot && <BotAvatar bot={bot} state="happy" size={22} animated={false} />}
              <span className="truncate text-[13px] font-medium text-ink">{item.botName ?? t("workTasks.deliv.wholeRoom")}</span>
            </div>
            <button type="button" disabled={busy !== null} onClick={onClose} aria-label={t("common.close")} className="rounded-md p-1 text-ink-secondary hover:bg-ink/[0.06] disabled:opacity-30">
              <X size={16} />
            </button>
          </div>

          <div className="flex-1 space-y-4 overflow-y-auto p-4 text-[12px]">
            <div className="flex items-center gap-2">
              <StatusBadge status={item.status} />
              {item.status === "revised" && last && (
                <span className="text-ink-tertiary">{t("workTasks.deliv.revisedAfter", { decision: statusLabel(last.decision) })}</span>
              )}
            </div>
            <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1 text-ink-secondary">
              <dt className="text-ink-tertiary">{t("workTasks.deliv.meta.source")}</dt>
              <dd>
                {sourceLabel(item)}
                {item.sharedInChat && item.source !== "chat-attachment" ? ` · ${t("workTasks.deliv.alsoInChat")}` : ""}
                {item.source === "agent-folder" && <span className="block text-[11px] text-ink-tertiary">{t("workTasks.deliv.sharedAcrossRooms")}</span>}
              </dd>
              <dt className="text-ink-tertiary">{t("workTasks.deliv.meta.location")}</dt><dd className="break-all">{item.location}</dd>
              <dt className="text-ink-tertiary">{t("workTasks.deliv.meta.size")}</dt><dd>{formatBytes(item.bytes)}</dd>
              <dt className="text-ink-tertiary">{t("workTasks.deliv.meta.modified")}</dt><dd>{formatTime(item.modifiedAt)}</dd>
            </dl>

            <div>
              <div className="mb-1.5 flex items-center gap-1.5 font-medium text-ink"><History size={13} /> {t("workTasks.deliv.history")}</div>
              {item.history.length === 0 ? (
                <p className="text-ink-tertiary">{t("workTasks.deliv.noHistory")}</p>
              ) : (
                <ol className="space-y-2">
                  {[...item.history].reverse().map((review) => (
                    <li key={`${review.decidedAt}-${review.decision}`} className="rounded-lg border border-hairline p-2">
                      <div className="flex items-center justify-between gap-2">
                        <StatusBadge status={review.decision} />
                        <span className="text-[10px] text-ink-tertiary">{formatTime(review.decidedAt)}</span>
                      </div>
                      {review.comment && <p className="mt-1 whitespace-pre-wrap text-ink">{review.comment}</p>}
                      <p className="mt-1 text-[10px] text-ink-tertiary">
                        {review.decidedBy}
                        {item.stage && review.stageReviewId !== item.stage.reviewId && <> · {t("workTasks.stage.earlierRound")}</>}
                      </p>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          </div>

          <div className="space-y-2 border-t border-hairline p-4">
            <textarea
              ref={commentRef}
              value={comment}
              onChange={(event) => setComment(event.target.value)}
              rows={3}
              maxLength={4000}
              placeholder={t("workTasks.deliv.commentPlaceholder")}
              className="w-full resize-none rounded-lg border border-hairline bg-inset px-3 py-2 text-[13px] text-ink placeholder:text-ink-tertiary"
            />
            {item.stage ? (
              <p className="flex items-start gap-1.5 rounded-lg border border-accent/30 bg-accent/10 px-3 py-2 text-[12px] text-ink">
                <Layers size={13} className="mt-0.5 shrink-0 text-accent-text" />
                <span>{t("workTasks.stage.fileNote", { key: item.stage.taskKey, step: item.stage.index + 1, count: item.stage.count, title: item.stage.title })}</span>
              </p>
            ) : (
              <label className="flex items-center gap-2 text-[12px] text-ink-secondary">
                <input type="checkbox" checked={notify} onChange={(event) => setNotify(event.target.checked)} />
                <span>{notifyLabel(item)}</span>
              </label>
            )}
            {newer && (
              <div className="space-y-1.5 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[12px] text-warning">
                <p className="flex items-start gap-1.5">
                  <AlertTriangle size={13} className="mt-0.5 shrink-0" />{" "}
                  {versionOf(newer) === versionOf(item) ? t("workTasks.stage.contextChanged") : t("workTasks.deliv.newerVersion")}
                </p>
                <button type="button" disabled={busy !== null} onClick={onShowNewer} className="rounded-md bg-warning px-2 py-1 font-medium text-white hover:opacity-90 disabled:opacity-50">
                  {t("workTasks.deliv.showNewer")}
                </button>
              </div>
            )}
            {error && <p className="text-[12px] text-danger">{error}</p>}
            {unsent && (
              <button type="button" disabled={busy !== null} onClick={() => void resend()} className="rounded-md border border-hairline px-2 py-1 text-[12px] text-ink hover:bg-ink/[0.06] disabled:opacity-50">
                {t("workTasks.deliv.resendFeedback")}
              </button>
            )}
            {sent && <p className="text-[12px] text-success">{sent}</p>}
            <div className="grid grid-cols-3 gap-2">
              <button type="button" disabled={busy !== null || newer !== undefined} onClick={() => void decide("approved")} className="inline-flex items-center justify-center gap-1 rounded-lg bg-success px-2 py-2 text-[12px] font-medium text-white hover:opacity-90 disabled:opacity-50">
                <Check size={14} /> {t("workTasks.deliv.approve")}
              </button>
              <button type="button" disabled={busy !== null || newer !== undefined} onClick={() => void decide("changes_requested")} className="inline-flex items-center justify-center gap-1 rounded-lg bg-warning px-2 py-2 text-[12px] font-medium text-white hover:opacity-90 disabled:opacity-50">
                <Pencil size={14} /> {t("workTasks.deliv.requestChanges")}
              </button>
              <button type="button" disabled={busy !== null || newer !== undefined} onClick={() => void decide("rejected")} className="inline-flex items-center justify-center gap-1 rounded-lg bg-danger px-2 py-2 text-[12px] font-medium text-white hover:opacity-90 disabled:opacity-50">
                <X size={14} /> {t("workTasks.deliv.reject")}
              </button>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}

export function DeliverablesView({ group, members }: { group: Group; members: Bot[] }) {
  const [items, setItems] = useState<DeliverableItem[]>([]);
  const [reviewsReadable, setReviewsReadable] = useState(true);
  const [truncated, setTruncated] = useState(false);
  const [gates, setGates] = useState<StageGateView[]>([]);
  /** Only the files of one waiting step (a task id), from the steps panel. */
  const [stageTask, setStageTask] = useState("");
  const [gateNotice, setGateNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<DeliverableStatus | "">("");
  const [kind, setKind] = useState<DeliverableKind | "">("");
  const [botId, setBotId] = useState("");
  const [query, setQuery] = useState("");
  /** While a file is open, the dialog walks the list as it was when it opened, so a decision or a refresh that moves a
   * file out of the current filter never closes it or jumps to another one. */
  const [dialog, setDialog] = useState<{ items: DeliverableItem[]; index: number; newer: Record<string, DeliverableItem> } | null>(null);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const res = await fetchRoomDeliverables(group.id);
      if (seq !== loadSeq.current) return;
      setItems(res.items);
      setReviewsReadable(res.reviewsReadable !== false);
      setTruncated(res.truncated === true);
      setGates(res.gates ?? []);
      // The filter is for one wait: once that wait is over, or its step has no files left, the filter goes, so the list
      // never stays empty with no way back.
      setStageTask((current) => (current && !(res.gates ?? []).some((gate) => gate.reviewId === current && gate.files > 0) ? "" : current));
      setError(null);
    } catch (err) {
      if (seq !== loadSeq.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [group.id]);

  useEffect(() => {
    setItems([]);
    setDialog(null);
    setLoading(true);
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => {
      loadSeq.current += 1;
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [load]);

  // A refresh updates the files the dialog shows and keeps the ones that left the list. A file saved again is not swapped
  // in under the person's eyes: it waits, announced, until they choose to look at it.
  useEffect(() => {
    setDialog((current) => {
      if (!current) return current;
      const fresh = new Map(items.map((one) => [one.id, one]));
      const newer: Record<string, DeliverableItem> = { ...current.newer };
      const next = current.items.map((one) => {
        const latest = fresh.get(one.id);
        if (!latest) return one;
        // A new version, or the same file now reviewed in another wait of its step (or in none): the person looks again
        // before deciding, and a draft comment written for the old one is not sent for the new one by accident.
        if (latest.modifiedAt !== one.modifiedAt || latest.bytes !== one.bytes || latest.stage?.reviewId !== one.stage?.reviewId) {
          newer[one.id] = latest;
          return one;
        }
        delete newer[one.id];
        return latest;
      });
      return { ...current, items: next, newer };
    });
  }, [items]);

  const counts = useMemo(() => {
    const byStatus = new Map<DeliverableStatus, number>();
    for (const item of items) byStatus.set(item.status, (byStatus.get(item.status) ?? 0) + 1);
    return byStatus;
  }, [items]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) =>
      (!status || item.status === status) &&
      (!kind || item.kind === kind) &&
      (!botId || (botId === "room" ? !item.botId : item.botId === botId)) &&
      (!stageTask || item.stage?.reviewId === stageTask) &&
      (!q || item.name.toLowerCase().includes(q) || item.location.toLowerCase().includes(q)),
    );
  }, [items, status, kind, botId, query, stageTask]);

  const sections = useMemo(() => {
    const order = [...members.map((member) => member.id), ""];
    const grouped = new Map<string, DeliverableItem[]>();
    for (const item of filtered) {
      const key = item.botId ?? "";
      grouped.set(key, [...(grouped.get(key) ?? []), item]);
    }
    return [...grouped.entries()].sort(([a], [b]) => {
      const ia = order.indexOf(a);
      const ib = order.indexOf(b);
      return (ia === -1 ? order.length : ia) - (ib === -1 ? order.length : ib);
    });
  }, [filtered, members]);

  const ordered = useMemo(() => sections.flatMap(([, list]) => list), [sections]);
  const awaiting = (counts.get("pending") ?? 0) + (counts.get("revised") ?? 0);
  const open = (id: string) => {
    const index = ordered.findIndex((item) => item.id === id);
    if (index >= 0) setDialog({ items: ordered, index, newer: {} });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="space-y-2 border-b border-hairline px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-medium text-ink">{t("workTasks.deliv.awaiting", { count: awaiting })}</span>
          <div className="flex flex-wrap gap-1">
            <button type="button" onClick={() => setStatus("")} aria-pressed={!status} className={cn("rounded-full px-2.5 py-1 text-[11px]", !status ? "bg-ink text-app" : "bg-control text-ink-secondary hover:text-ink")}>
              {t("workTasks.deliv.all")} · {items.length}
            </button>
            {STATUS_ORDER.map((one) => (
              <button key={one} type="button" onClick={() => setStatus(status === one ? "" : one)} aria-pressed={status === one} className={cn("rounded-full px-2.5 py-1 text-[11px]", status === one ? "bg-ink text-app" : cn(STATUS_STYLE[one], "hover:opacity-80"))}>
                {statusLabel(one)} · {counts.get(one) ?? 0}
              </button>
            ))}
          </div>
          <div className="ml-auto flex items-center gap-2">
            <label className="flex items-center gap-1.5 rounded-lg border border-hairline bg-inset px-2 py-1">
              <Search size={13} className="text-ink-tertiary" />
              <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("workTasks.deliv.search")} className="w-40 bg-transparent text-[12px] text-ink outline-none placeholder:text-ink-tertiary" />
            </label>
            <button type="button" onClick={() => void load()} aria-label={t("workTasks.deliv.refresh")} className="rounded-lg p-1.5 text-ink-secondary hover:bg-ink/[0.06]">
              <RefreshCw size={14} />
            </button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <select value={botId} onChange={(event) => setBotId(event.target.value)} aria-label={t("workTasks.deliv.agent")} className="rounded-lg border border-hairline bg-inset px-2 py-1 text-[12px] text-ink">
            <option value="">{t("workTasks.deliv.allAgents")}</option>
            {members.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}
            <option value="room">{t("workTasks.deliv.wholeRoom")}</option>
          </select>
          <button type="button" onClick={() => setKind("")} aria-pressed={!kind} className={cn("rounded-md px-2 py-1 text-[11px]", !kind ? "bg-ink text-app" : "text-ink-secondary hover:text-ink")}>{t("workTasks.deliv.allKinds")}</button>
          {KINDS.map((one) => (
            <button key={one} type="button" onClick={() => setKind(kind === one ? "" : one)} aria-pressed={kind === one} className={cn("rounded-md px-2 py-1 text-[11px]", kind === one ? "bg-ink text-app" : "text-ink-secondary hover:text-ink")}>
              {t(`workTasks.deliv.kind.${one}`)}
            </button>
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto p-4">
        {gateNotice && <div className="rounded-lg border border-success/30 bg-success/10 px-3 py-2 text-[12px] text-success">{gateNotice}</div>}
        {gates.length > 0 && (
          <section className="space-y-2 rounded-xl border border-warning/30 bg-warning/5 p-3">
            <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-ink"><Layers size={14} className="text-warning" /> {t("workTasks.stage.gatesTitle", { count: gates.length })}</h3>
            {gates.map((gate) => (
              <div key={gate.taskId} className="space-y-2 rounded-lg border border-hairline bg-card p-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate text-[13px] font-medium text-ink">{gate.taskKey} · {gate.taskTitle}</div>
                    <div className="text-[12px] text-ink-secondary">{t("workTasks.stage.gateLine", { step: gate.index + 1, count: gate.count, title: gate.title })}</div>
                    <div className="text-[11px] text-ink-tertiary">
                      {gate.files === 0
                        ? t("workTasks.stage.gateNoFiles")
                        : t("workTasks.stage.gateProgress", { files: gate.files, approved: gate.approved, waiting: gate.waiting, sentBack: gate.sentBack })}
                    </div>
                    {!gate.complete && (
                      <div className="text-[11px] text-warning">
                        {t(gate.incomplete ? `workTasks.stage.incomplete.${gate.incomplete}` : "workTasks.stage.gateIncomplete")}
                      </div>
                    )}
                  </div>
                  {(gate.files > 0 || stageTask === gate.reviewId) && (
                    <button type="button" onClick={() => setStageTask((current) => (current === gate.reviewId ? "" : gate.reviewId))} className={`rounded-lg border px-2 py-1 text-[12px] ${stageTask === gate.reviewId ? "border-accent bg-accent/15 text-accent-text" : "border-hairline text-ink-secondary hover:bg-ink/[0.06]"}`}>
                      {stageTask === gate.reviewId ? t("workTasks.stage.showAll") : t("workTasks.stage.showStepFiles")}
                    </button>
                  )}
                </div>
                <StageGateActions
                  // One wait, one draft: a comment written for this wait is never sent in a later one.
                  key={gate.reviewId}
                  taskId={gate.taskId}
                  reviewId={gate.reviewId}
                  index={gate.index}
                  count={gate.count}
                  onDecided={(message) => {
                    setGateNotice(message);
                    setStageTask("");
                    void load();
                  }}
                  onStale={() => void load()}
                />
              </div>
            ))}
          </section>
        )}
        {truncated && (
          <div className="flex items-start gap-2 rounded-lg border border-hairline bg-inset px-3 py-2 text-[12px] text-ink-secondary">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" /> <span>{t("workTasks.deliv.truncated")}</span>
          </div>
        )}
        {!reviewsReadable && (
          <div className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[12px] text-warning">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" /> <span>{t("workTasks.deliv.reviewsUnreadable")}</span>
          </div>
        )}
        {error && <div className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12px] text-danger">{error}</div>}
        {loading && items.length === 0 && <p className="text-[13px] text-ink-tertiary">{t("workTasks.deliv.loading")}</p>}
        {!loading && filtered.length === 0 && !error && (
          <div className="mx-auto max-w-md py-16 text-center text-[13px] text-ink-secondary">
            <p className="font-medium text-ink">{items.length === 0 ? t("workTasks.deliv.emptyTitle") : t("workTasks.deliv.noMatch")}</p>
            {items.length === 0 && <p className="mt-1">{t("workTasks.deliv.emptyHint")}</p>}
          </div>
        )}
        {sections.map(([key, list]) => {
          const bot = key ? members.find((member) => member.id === key) : undefined;
          const waiting = list.filter((item) => item.status === "pending" || item.status === "revised").length;
          return (
            <section key={key || "room"}>
              <div className="mb-2 flex items-center gap-2">
                {bot && <BotAvatar bot={bot} state="happy" size={20} animated={false} />}
                <h3 className="text-[13px] font-semibold text-ink">{bot?.name ?? list[0]?.botName ?? t("workTasks.deliv.wholeRoom")}</h3>
                {bot?.title && <span className="text-[11px] text-ink-tertiary">{bot.title}</span>}
                <span className="text-[11px] text-ink-tertiary">· {t("workTasks.deliv.sectionCount", { count: list.length, waiting })}</span>
              </div>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-3">
                {list.map((item) => <DeliverableCard key={item.id} roomId={group.id} item={item} onOpen={() => open(item.id)} />)}
              </div>
            </section>
          );
        })}
      </div>

      {dialog && dialog.items[dialog.index] && (
        <ReviewDialog
          group={group}
          members={members}
          items={dialog.items}
          index={dialog.index}
          newer={dialog.newer[dialog.items[dialog.index]!.id]}
          onIndex={(next) => setDialog((current) => (current ? { ...current, index: next } : current))}
          onClose={() => setDialog(null)}
          onDecided={(updated) => {
            // The list may already hold a newer version than the one decided on (a later time or another size); that one stays.
            setItems((prev) => prev.map((one) => (one.id === updated.id && versionOf(one) === versionOf(updated) ? updated : one)));
            setDialog((current) => current && { ...current, items: current.items.map((one) => (one.id === updated.id ? updated : one)) });
          }}
          onStale={() => void load()}
          onStageMoved={() => void load()}
          onShowNewer={() => setDialog((current) => {
            if (!current) return current;
            const id = current.items[current.index]?.id;
            const latest = id ? current.newer[id] : undefined;
            if (!id || !latest) return current;
            const { [id]: _shown, ...rest } = current.newer;
            return { ...current, items: current.items.map((one) => (one.id === id ? latest : one)), newer: rest };
          })}
        />
      )}
    </div>
  );
}
