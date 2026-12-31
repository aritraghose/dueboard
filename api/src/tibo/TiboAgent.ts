/// <reference types="@cloudflare/workers-types" />

import { Agent, type Connection, type ConnectionContext, getAgentByName, type WSMessage } from "agents";
import { asSchema, generateText, isStepCount, type ModelMessage, streamText, type ToolSet, tool } from "ai";
import { z } from "zod";
import type { AgentEnv } from "../AgentWorker.ts";
import { AI_MODELS, modelForFamily } from "../domain/core/ai-models.ts";
import { RELAY_UNITS_PER_SIDE } from "../domain/relays/relay-constants.ts";
import { AI_UNITS_PER_CHARGE_MAX, AI_UNITS_PER_MESSAGE } from "../domain/usage/usage-constants.ts";
import {
  type DomainBinding,
  type DomainResult,
  type RelayJson,
  type RelayResult,
  relayClient,
  type TiboEventJson,
  type TiboProactiveContext,
  tiboClient,
  usageClient,
} from "../domain-client.ts";
import { JOB_SCHEDULER_NAME, type JobScheduler } from "../jobs/JobScheduler.ts";
import { proactiveRegistrationOf } from "../jobs/scheduler-rules.ts";
import { createJobEnvelope, type JobPayloads, type ProactiveCheckInJobResult } from "../jobs/types.ts";
import { MAX_CHAT_MESSAGE_LENGTH } from "../limits.ts";
import { type AiModel, hearsAudio, languageModel, logModelUsage, modelOptions, readsPdfs } from "../models.ts";
import { IMAGE_SHAPES, type ImageReference, type ImageShape, museImage } from "../muse-image.ts";
import { checkOutgoing, classify, confirmsPerson, type DecisionRunner, decisionRunner } from "../safety.ts";
import {
  type DomainCall,
  failedReceipt,
  MAX_TOOL_STEPS,
  type PendingAction,
  PendingActions,
  receiptFor,
  recoveredReceipt,
  TurnLedger,
} from "./actions.ts";
import { type Activity, ActivityLog } from "./activity.ts";
import { memoryRunDetail, thinkingDetail, toolLabel } from "./activity-rules.ts";
import {
  cleanFileName,
  serveHeaders,
  spokenBody,
  TIBO_STORAGE_MAX_BYTES,
  TIBO_UPLOADS_PER_DAY,
  TURN_FILE_MAX_BYTES,
  TURN_FILE_TEXT_MAX_LENGTH,
} from "./attachment-rules.ts";
import { AttachmentStore, fileContent } from "./attachments.ts";
import { BUBBLE_DELIMITER, BubbleSplitter, reactionLine, reactionOf, typingDelayMs } from "./bubbles.ts";
import { Call, type CallPayload, CallRefused, type CallSetup } from "./call.ts";
import {
  CALL_START,
  callLength,
  callMessages,
  callSeconds,
  joinSpelled,
  namesPerson,
  pastDate,
  pastDateAnswer,
  type ScriptMark,
  soundsLikeNo,
  spokenDates,
} from "./call-rules.ts";
import {
  buildTurnContext,
  type ContextSection,
  formatNow,
  RECENT_STEP,
  RECENT_WINDOW,
  recentWindowStart,
  type TurnContext,
  waitingLast,
  withFiles,
} from "./context.ts";
import { dayIn } from "./dates.ts";
import { devSeedThread } from "./dev-seed.ts";
import {
  IMAGE_REFUSAL_TEXT,
  IMAGE_UNITS,
  imageFileName,
  imageRef,
  imageRefusal,
  parseImageRef,
} from "./image-rules.ts";
import {
  canResume,
  journaled,
  MAX_RESUMES,
  type OpenTurn,
  type Said,
  type SavedBubble,
  type ToolRow,
  TurnJournal,
  type TurnLog,
} from "./journal.ts";
import {
  memoryCheckout as checkoutMemoryStore,
  memoryCommit as commitMemoryStore,
  type MemoryCheckoutInput,
  type MemoryCheckoutResult,
  type MemoryCommitDelta,
  type MemoryCommitResult,
  type MemoryJobTrigger,
  type MemoryMarkEmbeddedInput,
  type MemoryRow,
  MemoryStore,
  memoryMarkEmbedded as markMemoryStoreEmbedded,
  memoryReleaseLease as releaseMemoryStoreLease,
} from "./memory.ts";
import { handleMemoriesRequest } from "./memory-routes.ts";
import {
  cancelLegacyMemoryAlarms,
  estimateTokens,
  needsConsolidation,
  nextTurnMemoryJob,
  shouldEnqueueMemoryRun,
} from "./memory-rules.ts";
import { CALL_PERSONA, PERSONA } from "./persona.ts";
import { type CheckInOutcome, ProactiveStore } from "./proactive.ts";
import {
  type CheckInFocus,
  cancelLegacyProactiveAlarms,
  checkInFocus,
  checkInSection,
  type GateInput,
  gate,
  PROACTIVE_KINDS,
  type ProactiveKind,
  parsePlanFingerprint,
  planFingerprint,
  resolveLocalGate,
  type SkipReason,
  slotStillPlanned,
  slotTime,
  syncTiboUnread,
  triggerLine,
} from "./proactive-rules.ts";
import {
  callBody,
  TIBO_ACTIVITY_PAGE,
  TIBO_ACTIVITY_PATH,
  TIBO_FILE_MAX_BYTES,
  TIBO_FILES_PATH,
  TIBO_HISTORY_PAGE,
  TIBO_MAX_ATTACHMENTS,
  TIBO_MAX_BUBBLES,
  TIBO_MEDIA_LIMIT,
  TIBO_MEMORIES_PATH,
  TIBO_OLDER_PAGE,
  TIBO_VOICE_HEADER,
  type TiboAttachment,
  type TiboCallEnd,
  type TiboClientFrame,
  type TiboConfirm,
  type TiboMessage,
  type TiboReceipt,
  type TiboServerFrame,
  type TiboUpload,
} from "./protocol.ts";
import {
  attachmentSafetyInput,
  checkIncomingMessages,
  forget,
  MemoryRefs,
  memoriesSection,
  type RecallContext,
  recallMemories,
  remember,
  searchConversation,
  storySection,
} from "./recall.ts";
import {
  blockedAnswerEventBody,
  blockedAnswerLine,
  blockedMessageLine,
  cardOf,
  deliveryFallback,
  deliverySection,
  expiredLine,
  outcomeEventBody,
  outcomeFallback,
  outcomeSection,
  ownWords,
  RelayCards,
  receivedEventBody,
  relayListView,
  relayRetryDelay,
  relaySource,
  sentEventBody,
  withoutAnswer,
} from "./relays.ts";
import { MAX_PENDING_REMINDERS, REMINDER_LATE_MS, ReminderStore, reminderInstant, reminderWhen } from "./reminders.ts";
import { todaySnapshot } from "./snapshot.ts";
import { HELD_FOR_MESSAGE, Steers } from "./steering.ts";
import { retryCost, STREAM_RETRIES, streamRetryDelay } from "./stream-rules.ts";
import { type MessageMeta, Thread } from "./thread.ts";
import { type RelayTools, tiboTools } from "./tools.ts";
import type { DayJson, SessionJson } from "./views.ts";
import { transcribeVoice, twice } from "./voice.ts";

const ERROR_BUBBLES = {
  model: "Okay, my brain just blue-screened. Nothing got sent, nothing got charged. Try me again in a sec?",
  rateLimit: "Whoa, you're typing faster than I can think, and I think FAST. Give me a minute, then hit me again.",
} as const;

const QUIET_BUBBLES = {
  done: "Done!",
  held: "Just need your go-ahead on this one.",
  cutShort: "My brain cut out halfway, but this part went through. Check it before you ask me again.",
  stopped: "Stopped. This part had already gone through, though.",
  brokeOff: "My brain cut out partway through that one. Ask me again and I'll pick it back up.",
  capped: "That's as much as I can do in one go. Want me to keep going?",
} as const;

const NOT_MADE = "A restart stopped this before it was done.";
const NOT_SURE = "Couldn't reach the app, so I can't tell if this went through. Check before asking again.";

const FRAME_BUDGET = 60;
const FRAME_WINDOW_MS = 10_000;

const MAX_CLIENT_ID_LENGTH = 64;

/** How long the model may send nothing. Tools get longer, since a picture alone can take 150 s. */
const MODEL_STALL_MS = 120_000;
const TOOL_STALL_MS = 300_000;

const MEMORY_JOB_DELAY_S = 60;

const CALL_CHARGE_MESSAGES = AI_UNITS_PER_CHARGE_MAX / AI_UNITS_PER_MESSAGE;

const RELAY_TURN_WINDOW = 12;
const RELAY_TURN_RETRY_S = 10;

interface RelayTurn {
  readonly relayId: string;
  readonly kind: "deliver" | "outcome" | "expired";
}

interface ConfirmPayload {
  readonly actionId: string;
  readonly before: readonly TiboReceipt[];
}

interface RelayRetry {
  readonly relayId: string;
  readonly attempt: number;
}

type DevCrashPoint =
  | "before-change"
  | "after-change"
  | "step"
  | "bubble"
  | "drop-tool"
  | "drop-text"
  | `stop-${"before-change" | "after-change" | "bubble"}`
  | `${string}:always`;

interface CheckInTrigger {
  readonly id: string;
  readonly kind: ProactiveKind;
  readonly day: string;
  readonly at: number;
}

export class TiboAgent extends Agent<AgentEnv> {
  private threadStore: Thread | undefined;
  private actionStore: PendingActions | undefined;
  private memoryStore: MemoryStore | undefined;
  private proactiveStore: ProactiveStore | undefined;
  private reminderStore: ReminderStore | undefined;
  private relayCardStore: RelayCards | undefined;
  private attachmentStore: AttachmentStore | undefined;
  private activityStore: ActivityLog | undefined;
  private journalStore: TurnJournal | undefined;
  private frameCounts = new Map<string, { windowStart: number; count: number }>();
  /** The reply to the user that's being worked on, which they can stop. */
  private replying: {
    readonly log: TurnLog;
    readonly stop: AbortController;
    /** Set once the reply has read the thread. Until then a new message is simply read with the rest. */
    steers?: Steers;
  } | null = null;
  /** The call the user is on. There's one at a time, next to whatever goes on in the chat. */
  private call: Call | null = null;
  private running = false;
  private owed = false;

  private get thread() {
    if (!this.threadStore) {
      this.threadStore = new Thread(this.ctx.storage.sql);
      this.threadStore.migrate();
    }
    return this.threadStore;
  }

  private get actions() {
    if (!this.actionStore) {
      this.actionStore = new PendingActions(this.ctx.storage.sql);
      this.actionStore.migrate();
    }
    return this.actionStore;
  }

  private get memory() {
    if (!this.memoryStore) {
      this.memoryStore = new MemoryStore(this.ctx.storage.sql);
      this.memoryStore.migrate();
    }
    return this.memoryStore;
  }

  private get proactive() {
    if (!this.proactiveStore) {
      this.proactiveStore = new ProactiveStore(this.ctx.storage.sql);
      this.proactiveStore.migrate();
    }
    return this.proactiveStore;
  }

  private get reminders() {
    if (!this.reminderStore) {
      this.reminderStore = new ReminderStore(this.ctx.storage.sql);
      this.reminderStore.migrate();
    }
    return this.reminderStore;
  }

  private get cards() {
    if (!this.relayCardStore) {
      this.relayCardStore = new RelayCards(this.ctx.storage.sql);
      this.relayCardStore.migrate();
    }
    return this.relayCardStore;
  }

  private get files() {
    if (!this.attachmentStore) {
      this.attachmentStore = new AttachmentStore(this.ctx.storage.sql, this.env.TIBO_FILES, this.name);
      this.attachmentStore.migrate();
    }
    return this.attachmentStore;
  }

  private get activity() {
    if (!this.activityStore) {
      this.activityStore = new ActivityLog(this.ctx.storage.sql, (activity) =>
        this.send({ type: "activity", activity }),
      );
      this.activityStore.migrate();
    }
    return this.activityStore;
  }

  private get journal() {
    if (!this.journalStore) {
      this.journalStore = new TurnJournal(this.ctx.storage.sql);
      this.journalStore.migrate();
    }
    return this.journalStore;
  }

  private get dev() {
    return this.env.TIBO_DEV === "true";
  }

  private jobScheduler(): DurableObjectStub<JobScheduler> {
    const ns = this.env.JobScheduler as unknown as DurableObjectNamespace<JobScheduler>;
    return ns.get(ns.idFromName(JOB_SCHEDULER_NAME));
  }

  async onStart() {
    void this.thread;
    void this.actions;
    void this.memory;
    void this.reminders;
    void this.cards;
    void this.files;
    this.activity.interruptRunning();
    const cutOff = this.journal.cutOff();
    if (this.proactive.getNumber("answered_seq") === null) this.markAnswered(this.thread.lastUserSeq());
    // Nothing runs yet, so a turn still open was cut off by a restart. It's picked up where it stopped.
    if (cutOff.length > 0) {
      void this.exclusive(() => this.recover(cutOff)).catch((error: unknown) =>
        console.error("Picking up after a restart failed", error),
      );
    } else this.setUnanswered(true);
    this.activity.prune(Date.now());
    this.proactive.prune(Date.now());
    void this.files
      .pruneOrphans(Date.now())
      .catch((error: unknown) => console.error("Pruning unsent files failed", error));
    // Cancel leftover runMemoryJobs DO alarms once now that memory runs live on JobsQueue.
    await cancelLegacyMemoryAlarms(this, {
      get: () => this.memory.get("memory_alarms_migrated"),
      set: (value) => this.memory.set("memory_alarms_migrated", value),
    }).catch((error: unknown) => console.error("Cancelling legacy memory alarms failed", error));
    // Cancel leftover per-user proactive alarms once now that check-ins run on JobScheduler.
    await cancelLegacyProactiveAlarms(this, {
      get: () => this.proactive.get("proactive_alarms_migrated"),
      set: (value) => this.proactive.set("proactive_alarms_migrated", value),
    }).catch((error: unknown) => console.error("Cancelling legacy proactive alarms failed", error));
    // Register active opted-in users from cached settings without waking Neon.
    void this.syncProactiveFromCache().catch((error: unknown) =>
      console.error("Registering proactive schedule on start failed", error),
    );
  }

  validateStateChange(_next: unknown, source: Connection | "server") {
    if (source !== "server") throw new Error("Read-only");
  }

  onConnect(connection: Connection, _ctx: ConnectionContext) {
    const now = Date.now();
    this.proactive.set("last_seen_at", now);
    let readSeq = this.proactive.getNumber("read_seq");
    if (readSeq === null) {
      readSeq = this.thread.lastSeq();
      this.proactive.set("read_seq", readSeq);
    }
    const { messages, hasMore } = this.thread.latest(TIBO_HISTORY_PAGE);
    const unread = this.thread.tiboAfter(readSeq);
    this.sendTo(connection, {
      type: "history",
      messages,
      hasMore,
      unread,
      activity: this.activity.running(),
    });
    if (!unread) this.syncUnread(false);
    if (this.proactive.get("proactive_plan") === null) {
      void this.syncProactiveRegistration().catch((error: unknown) =>
        console.error("Syncing check-in registration failed", error),
      );
    } else {
      void this.syncProactiveFromCache(now).catch((error: unknown) =>
        console.error("Refreshing check-in registration failed", error),
      );
    }
  }

  onMessage(connection: Connection, raw: WSMessage) {
    if (typeof raw !== "string") {
      if (this.call?.isWith(connection)) this.call.sound(raw);
      return;
    }
    const allowed = this.allowFrame(connection.id);
    const frame = parseFrame(raw);
    if (!frame) return;
    if (!allowed) {
      if (frame.type === "send") {
        this.refuse(connection, frame.clientId, "You're sending messages too fast. Wait a few seconds and try again.");
      }
      return;
    }

    if (frame.type === "loadOlder") {
      const { messages, hasMore } = this.thread.before(frame.beforeId, TIBO_OLDER_PAGE);
      this.sendTo(connection, { type: "older", messages, hasMore });
      return;
    }

    if (frame.type === "confirm") {
      void this.answerPending(frame.actionId, frame.approve).catch((error: unknown) => {
        console.error("Answering a held action failed", error);
        this.sendTo(connection, { type: "error", message: "That didn't go through. Please try again." });
      });
      return;
    }

    if (frame.type === "read") {
      this.proactive.set("read_seq", this.thread.lastSeq());
      this.send({ type: "read" });
      this.syncUnread(false);
      return;
    }

    if (frame.type === "react") {
      if (frame.emoji !== null && reactionOf(reactionLine(frame.emoji)) === null) return;
      const message = this.thread.react(frame.messageId, "tibo", frame.emoji);
      if (message) this.send({ type: "reaction", messageId: message.id, emoji: frame.emoji });
      return;
    }

    if (frame.type === "retry") {
      if (this.hasUnanswered()) this.requestTurn();
      return;
    }

    if (frame.type === "stop") {
      this.stopReply();
      return;
    }

    if (frame.type === "callStart") {
      this.startCall(connection, frame.callId);
      return;
    }

    if (frame.type === "callResume") {
      if (this.call?.id === frame.callId && !this.call.over) this.call.rejoin(connection);
      else this.sendTo(connection, { type: "call", callId: frame.callId, event: { kind: "ended", end: "lost" } });
      return;
    }

    if (frame.type === "callEnd") {
      if (this.call?.id === frame.callId) this.call.finish("you");
      return;
    }

    // The app sends a message again when its connection dropped before it heard back.
    const known = this.thread.findSent(frame.clientId);
    if (known) {
      this.sendTo(connection, { type: "bubble", message: known });
      return;
    }
    const text = frame.text.trim();
    const unsent = this.files.unsent(frame.attachments ?? []);
    if (!text && unsent.length === 0) {
      this.refuse(connection, frame.clientId, "That file isn't available any more. Please attach it again.");
      return;
    }
    if (text.length > MAX_CHAT_MESSAGE_LENGTH) {
      this.refuse(connection, frame.clientId, `Messages can be up to ${MAX_CHAT_MESSAGE_LENGTH} characters.`);
      return;
    }
    const replyTo = frame.replyTo ? this.thread.quote(frame.replyTo) : null;
    const messageId = crypto.randomUUID();
    const attachments: TiboAttachment[] =
      unsent.length > 0
        ? this.files.claim(
            unsent.map((file) => file.id),
            messageId,
          )
        : [];
    const message = this.thread.add({
      id: messageId,
      role: "user",
      body: spokenBody(text, this.files.transcripts(attachments)),
      meta: {
        clientId: frame.clientId,
        ...(replyTo ? { replyTo } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      },
    });
    this.send({ type: "bubble", message });
    this.proactive.set("last_seen_at", Date.now());
    this.answer(message);
  }

  /** Tells the sender a message wasn't saved, so it doesn't stay on "Sending…". */
  private refuse(connection: Connection, clientId: string, message: string) {
    this.sendTo(connection, { type: "error", message, clientId });
  }

  onClose(connection: Connection) {
    this.frameCounts.delete(connection.id);
    if (this.call?.isWith(connection)) this.call.left();
    const remaining = [...this.getConnections()].filter((other) => other.id !== connection.id);
    if (remaining.length === 0 && this.hasUnread()) this.syncUnread(true);
  }

  private allowFrame(connectionId: string) {
    const now = Date.now();
    const current = this.frameCounts.get(connectionId);
    if (!current || now - current.windowStart >= FRAME_WINDOW_MS) {
      this.frameCounts.set(connectionId, { windowStart: now, count: 1 });
      return true;
    }
    current.count += 1;
    return current.count <= FRAME_BUDGET;
  }

  async wipe() {
    this.call?.finish("lost");
    await this.call?.done;
    for (const connection of this.getConnections()) connection.close(4000, "Account deleted");
    await this.jobScheduler()
      .unregisterProactiveUser(this.name)
      .catch((error: unknown) => console.error("Unregistering wiped proactive user failed", error));
    await this.jobScheduler()
      .unregisterMemoryUser(this.name)
      .catch((error: unknown) => console.error("Unregistering wiped memory user failed", error));
    await this.deleteAllVectors();
    await this.files.deleteAll();
    await this.destroy();
  }

  private async deleteAllVectors() {
    const ids = this.memory.allVectorIds();
    for (let start = 0; start < ids.length; start += 500) {
      await this.env.MEMORY.deleteByIds(ids.slice(start, start + 500));
    }
  }

  async onRequest(request: Request): Promise<Response> {
    const [, , , , ...rest] = new URL(request.url).pathname.split("/");
    const route = rest.map(decodeURIComponent);

    if (route[0] === TIBO_MEMORIES_PATH) {
      const response = await handleMemoriesRequest(route, request, {
        env: this.env,
        userId: this.name,
        store: this.memory,
        thread: this.thread,
        enqueueMemoryRun: (delaySeconds, trigger, extra) => this.enqueueMemoryRun(delaySeconds, trigger, extra),
        syncMemorySchedule: (now) => this.syncMemorySchedule(now),
        unregisterMemoryUser: () => this.jobScheduler().unregisterMemoryUser(this.name),
      });
      if (response) return response;
    }
    if (route[0] === TIBO_FILES_PATH && route.length === 1 && request.method === "POST") return this.upload(request);
    if (route[0] === TIBO_FILES_PATH && route.length === 1 && request.method === "GET") {
      return Response.json({ files: this.files.sent(TIBO_MEDIA_LIMIT) });
    }
    if (route[0] === TIBO_ACTIVITY_PATH && route.length === 1 && request.method === "GET") {
      const before = Number(new URL(request.url).searchParams.get("before"));
      return Response.json(
        this.activity.page(Number.isFinite(before) && before > 0 ? before : Date.now() + 1, TIBO_ACTIVITY_PAGE),
      );
    }
    if (route[0] === TIBO_FILES_PATH && route.length === 2 && (request.method === "GET" || request.method === "HEAD")) {
      return this.serveFile(route[1]!, new URL(request.url).searchParams.has("download"), request.method === "HEAD");
    }
    if (route[0] === "dev" && this.dev) return this.devRoute(route[1], request);
    return new Response("Not found", { status: 404 });
  }

  private async upload(request: Request): Promise<Response> {
    const answer = (body: TiboUpload, status = 200) => Response.json(body, { status });
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.byteLength === 0) return answer({ ok: false, error: "empty" }, 400);
    if (bytes.byteLength > TIBO_FILE_MAX_BYTES) return answer({ ok: false, error: "too_large" }, 413);
    const now = Date.now();
    await this.files.pruneOrphans(now).catch((error: unknown) => console.error("Pruning unsent files failed", error));
    const usage = this.files.usage(now - 24 * 60 * 60 * 1000);
    if (usage.uploads >= TIBO_UPLOADS_PER_DAY) return answer({ ok: false, error: "daily_limit" }, 429);
    if (usage.bytes + bytes.byteLength > TIBO_STORAGE_MAX_BYTES)
      return answer({ ok: false, error: "storage_full" }, 507);
    try {
      const attachment = await this.files.create(
        cleanFileName(request.headers.get("x-file-name")),
        bytes,
        (name, file) => this.readDocument(name, file),
        request.headers.has(TIBO_VOICE_HEADER)
          ? (sound) => twice(() => transcribeVoice(this.env, this.name, sound))
          : null,
      );
      return answer({ ok: true, attachment });
    } catch (error) {
      console.error("Storing a file failed", error);
      return answer({ ok: false, error: "failed" }, 500);
    }
  }

  private async readDocument(name: string, bytes: Uint8Array<ArrayBuffer>): Promise<string | null> {
    const activity = this.activity.start({ kind: "file", label: `Reading ${name}` });
    try {
      const result = await this.env.AI.toMarkdown(
        { name, blob: new Blob([bytes]) },
        { conversionOptions: { pdf: { metadata: false, images: { convert: false } } } },
      );
      activity.end(result.format === "error" ? "failed" : "done");
      return result.format === "error" ? null : result.data;
    } catch (error) {
      console.error("Reading a document failed", error);
      activity.end("failed");
      return null;
    }
  }

  private async serveFile(id: string, download: boolean, head: boolean): Promise<Response> {
    const stored = id.length <= 64 ? this.files.get(id) : null;
    if (!stored) return new Response("Not found", { status: 404 });
    const object = head ? null : await this.files.object(id);
    if (!head && !object) return new Response("Not found", { status: 404 });
    return new Response(object?.body ?? null, { headers: serveHeaders(stored.attachment, download) });
  }

  /** The messages a turn sees, from a start that stays put between turns (see RECENT_STEP). */
  private recentWindow() {
    return this.thread.after(recentWindowStart(this.thread.lastSeq()), RECENT_WINDOW + RECENT_STEP);
  }

  private async devRoute(action: string | undefined, request: Request): Promise<Response> {
    if (action === "seed" && request.method === "POST") {
      await this.deleteAllVectors();
      this.thread.clear();
      this.memory.clear();
      const seeded = devSeedThread();
      for (const message of seeded) {
        this.thread.add({
          role: message.role,
          body: message.body,
          createdAt: message.createdAt,
          ...(message.role === "tibo" ? { turnId: message.turnId, meta: { model: modelForFamily(null) } } : {}),
        });
      }
      this.markAnswered(this.thread.lastUserSeq());
      await this.enqueueMemoryRun(1, "manual");
      return Response.json({ inserted: seeded.length });
    }
    if (action === "model-probe" && request.method === "POST") return this.devModelProbe(request);
    if (action === "image" && request.method === "POST") return this.devImage(request);
    if (action === "check-in" && request.method === "POST") return this.devCheckIn(request);
    if (action === "check-ins" && request.method === "GET") return this.devCheckIns();
    if (action === "sync" && request.method === "POST") {
      await this.syncProactiveRegistration();
      return Response.json({
        plan: JSON.parse(this.proactive.get("proactive_plan") ?? "null"),
        scheduled: await this.jobScheduler().getProactiveUser(this.name),
      });
    }
    if (action === "relay-expire" && request.method === "POST") {
      const relayId = new URL(request.url).searchParams.get("id") ?? "";
      const result = await relayClient(this.env.DOMAIN, this.name).expireNow(relayId);
      return Response.json(result, { status: result.ok ? 200 : 404 });
    }
    if (action === "peer") return this.devPeer(request);
    if (action === "relays" && request.method === "GET") {
      const result = await relayClient(this.env.DOMAIN, this.name).list();
      return Response.json(result);
    }
    if (action === "memory-jobs" && request.method === "POST") {
      await this.enqueueMemoryRun(0, "manual");
      return Response.json({ scheduled: true });
    }
    if (action === "memory" && request.method === "GET") {
      const index = await this.env.MEMORY.describe().catch((error: unknown) => {
        console.error("Describing the memory index failed", error);
        return null;
      });
      return Response.json({
        stats: this.memory.stats(),
        vectorsInIndex: index ? { count: index.vectorCount, processedUpTo: index.processedUpToDatetime } : null,
        running: this.memory.hasActiveLease(),
        summaries: (["year", "month", "day"] as const).map((level) => ({
          level,
          latest: this.memory.latestSummaries(level, 50).map(({ periodStart, text }) => ({ periodStart, text })),
        })),
        memories: this.memory.listActive(200),
        superseded: this.ctx.storage.sql
          .exec(`SELECT id, text, superseded_by FROM memories WHERE status = 'superseded'`)
          .toArray(),
      });
    }
    return new Response("Not found", { status: 404 });
  }

  private async devModelProbe(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const picked = url.searchParams.get("model") ?? modelForFamily(null);
    if (!(AI_MODELS as readonly string[]).includes(picked)) {
      return Response.json({ error: `model is one of ${AI_MODELS.join(", ")}` }, { status: 400 });
    }
    const model = picked as AiModel;
    const question =
      url.searchParams.get("q") ??
      "what should I focus on this afternoon? I have a report due friday and haven't gone to the gym in a week";
    const fileId = url.searchParams.get("file");
    const stored = fileId ? this.files.get(fileId) : null;
    const bytes = fileId ? await this.files.bytes(fileId) : null;
    if (fileId && (!stored || !bytes)) return Response.json({ error: "No such file" }, { status: 404 });
    const toolCalls: unknown[] = [];
    const tools: ToolSet = url.searchParams.has("tools")
      ? {
          current_time: tool({
            description: "Returns the current time as an ISO string. Call it before answering anything about time.",
            inputSchema: z.object({}),
            execute: async () => new Date().toISOString(),
          }),
        }
      : {};
    const started = Date.now();
    let firstTextMs: number | null = null;
    let text = "";
    let reasoning = "";
    const steps: unknown[] = [];
    try {
      if (url.searchParams.has("once")) {
        const once = await generateText({
          model: languageModel(this.env, model, this.name, "memory"),
          system: "Answer in one short sentence.",
          prompt: question,
          providerOptions: modelOptions(model, "memory"),
          abortSignal: AbortSignal.timeout(120_000),
        });
        return Response.json({ model, ms: Date.now() - started, usage: once.usage, text: once.text });
      }
      const result = streamText({
        model: languageModel(this.env, model, this.name),
        system: PERSONA,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: question },
              ...(stored && bytes
                ? [
                    {
                      type: "file" as const,
                      data: bytes,
                      mediaType: stored.attachment.mediaType,
                      filename: stored.attachment.name,
                    },
                  ]
                : []),
            ],
          },
        ],
        tools,
        stopWhen: isStepCount(4),
        providerOptions: modelOptions(model, "reply"),
        abortSignal: AbortSignal.timeout(120_000),
      });
      for await (const part of result.fullStream) {
        if (part.type === "error") throw part.error;
        if (part.type === "text-delta") {
          firstTextMs ??= Date.now() - started;
          text += part.text;
        }
        if (part.type === "reasoning-delta") reasoning += part.text;
        if (part.type === "tool-call") toolCalls.push({ name: part.toolName, input: part.input });
        if (part.type === "finish-step") steps.push({ finishReason: part.finishReason, usage: part.usage });
      }
      return Response.json({
        model,
        ms: Date.now() - started,
        firstTextMs,
        steps,
        toolCalls,
        reasoning: reasoning || null,
        text,
        warnings: await result.warnings,
      });
    } catch (error) {
      const failure = error as Error & { responseBody?: string; requestBodyValues?: unknown };
      return Response.json(
        { model, error: failure.message, responseBody: failure.responseBody, steps, toolCalls, text },
        { status: 502 },
      );
    }
  }

  private async devImage(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const prompt =
      url.searchParams.get("prompt") ?? "a small orange cat napping in a sunbeam on a wooden desk, soft watercolor";
    const shape = (url.searchParams.get("shape") ?? "square") as ImageShape;
    const from = url.searchParams.get("from");
    const stored = from ? this.files.get(from) : null;
    const bytes = from ? await this.files.bytes(from) : null;
    if (from && (!stored || !bytes)) return Response.json({ error: "No such file" }, { status: 404 });
    const result = await museImage(this.env, this.name, {
      prompt,
      shape: IMAGE_SHAPES.includes(shape) ? shape : "square",
      references: stored && bytes ? [{ mediaType: stored.attachment.mediaType, bytes }] : [],
    });
    if (!result.ok) return Response.json(result, { status: 502 });
    return new Response(result.bytes, { headers: { "content-type": result.mediaType, "x-ms": String(result.ms) } });
  }

  private async devCheckIn(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const kind = url.searchParams.get("kind") as ProactiveKind | null;
    if (!kind || !PROACTIVE_KINDS.includes(kind)) {
      return Response.json({ error: `kind is one of ${PROACTIVE_KINDS.join(", ")}` }, { status: 400 });
    }
    const bypass = new Set((url.searchParams.get("bypass") ?? "").split(",").filter(Boolean)) as Set<
      SkipReason | "all"
    >;
    const context = await tiboClient(this.env.DOMAIN).proactive(this.name);
    const now = Date.now();
    const day = dayIn(context.timeZone, new Date(now));
    const outcome = await this.checkIn({ id: `dev:${kind}:${now}`, kind, day, at: now }, context, bypass);
    return Response.json({ outcome, sentToday: this.proactive.sentOn(day) });
  }

  private async devPeer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const userId = url.searchParams.get("user") ?? "";
    if (!userId || userId === this.name)
      return Response.json({ error: "user is another account's id" }, { status: 400 });
    const peer = await getAgentByName(this.env.TiboAgent as unknown as DurableObjectNamespace<TiboAgent>, userId);
    if (request.method === "GET") return Response.json(await peer.devThread());
    const what = url.searchParams.get("do");
    if (what === "say") return Response.json(await peer.devSay(url.searchParams.get("text") ?? ""));
    if (what === "confirm") return Response.json(await peer.devConfirm(url.searchParams.get("approve") === "true"));
    if (what === "crash") {
      const at = url.searchParams.get("at") as DevCrashPoint | null;
      return Response.json(await peer.devCrash(at));
    }
    if (what === "stop") return Response.json(await peer.devStop());
    return Response.json({ error: "do is say, confirm, crash or stop" }, { status: 400 });
  }

  async devThread() {
    if (!this.dev) throw new Error("Development only");
    return {
      messages: this.thread.latest(20).messages.map(({ role, body, relay, confirm, receipts, unanswered }) => ({
        role,
        body,
        relay,
        confirm,
        receipts,
        unanswered,
      })),
      open: this.journal.cutOff(),
      pending: this.actions.current(Date.now()),
      usage: await usageClient(this.env.DOMAIN)
        .get(this.name)
        .catch(() => null),
    };
  }

  async devSay(text: string) {
    if (!this.dev) throw new Error("Development only");
    const message = this.thread.add({
      role: "user",
      body: text.slice(0, MAX_CHAT_MESSAGE_LENGTH),
      meta: { clientId: crypto.randomUUID() },
    });
    this.send({ type: "bubble", message });
    this.answer(message);
    return { ok: true };
  }

  devStop() {
    if (!this.dev) throw new Error("Development only");
    this.stopReply();
    return { ok: true };
  }

  /** Development only: restarts this agent, drops the model or stops the reply, once, when a turn gets to `point`. */
  devCrash(point: DevCrashPoint | null) {
    if (!this.dev) throw new Error("Development only");
    if (point) this.proactive.set("dev_crash", point);
    else this.proactive.clear("dev_crash");
    return { ok: true, at: point };
  }

  private async devCrashAt(point: DevCrashPoint) {
    const at = this.proactive.get("dev_crash");
    if (at === `stop-${point}`) {
      this.proactive.clear("dev_crash");
      this.stopReply();
      return;
    }
    if (at !== point && at !== `${point}:always`) return;
    if (at === point) this.proactive.clear("dev_crash");
    console.log("Tibo crashes on purpose at", point);
    await this.ctx.storage.sync();
    this.ctx.abort("Crashed on purpose");
    await new Promise(() => {});
  }

  /** Development only: loses the model once, after its first tool answer or its first bubble. */
  private devDropAt(part: string, emitted: number) {
    const at = this.proactive.get("dev_crash");
    const drops =
      (at?.startsWith("drop-tool") && part === "tool-result") ||
      (at?.startsWith("drop-text") && part === "text-delta" && emitted > 0);
    if (!drops) return;
    if (!at?.endsWith(":always")) this.proactive.clear("dev_crash");
    throw new TypeError("Dropped on purpose");
  }

  private devDomain(): DomainBinding {
    const { DOMAIN } = this.env;
    const run: DomainBinding["run"] = async (userId, rpc, payload, key) => {
      if (key) await this.devCrashAt("before-change");
      const result = await DOMAIN.run(userId, rpc, payload, key);
      if (key) await this.devCrashAt("after-change");
      return result;
    };
    return { run } as DomainBinding;
  }

  async devConfirm(approve: boolean) {
    if (!this.dev) throw new Error("Development only");
    const pending = this.actions.current(Date.now());
    if (!pending) return { error: "Nothing is waiting." };
    return this.answerPending(pending.id, approve);
  }

  private async devCheckIns(): Promise<Response> {
    const lastSeenAt = this.proactive.getNumber("last_seen_at");
    const lastMessageAt = this.thread.lastMessageAt();
    const scheduler = this.jobScheduler();
    return Response.json({
      plan: JSON.parse(this.proactive.get("proactive_plan") ?? "null"),
      scheduled: await scheduler.getProactiveUser(this.name).catch(() => null),
      schedulerStatus: await scheduler.getStatus().catch(() => null),
      log: this.proactive.recent(30),
      lastSeenAt: lastSeenAt === null ? null : new Date(lastSeenAt).toISOString(),
      lastMessageAt: lastMessageAt === null ? null : new Date(lastMessageAt).toISOString(),
      readSeq: this.proactive.getNumber("read_seq"),
      lastSeq: this.thread.lastSeq(),
      reminders: this.reminders.pending(),
      usage: await usageClient(this.env.DOMAIN)
        .get(this.name)
        .catch(() => null),
    });
  }

  memoryCheckout(input: MemoryCheckoutInput): MemoryCheckoutResult {
    return checkoutMemoryStore({ store: this.memory, thread: this.thread, files: this.files }, input);
  }

  memoryFetchActive(ids: readonly string[], now = Date.now()): MemoryRow[] {
    return this.memory.activeMemories(ids, now);
  }

  memoryCommit(leaseId: string, delta: MemoryCommitDelta): MemoryCommitResult {
    const result = commitMemoryStore({ store: this.memory, files: this.files, thread: this.thread }, leaseId, delta);
    if (result.ok) {
      for (const message of result.transcribed) this.send({ type: "updated", message });
      const memoriesChanged = result.upsertMemories.length;
      const filesNoted = (delta.fileNotes ?? []).filter(
        (entry) => !entry.skip && (entry.result !== null || entry.transcript),
      ).length;
      const summariesWritten = (delta.summaries ?? []).length;
      const detail = memoryRunDetail({
        memories: memoriesChanged,
        files: filesNoted,
        summaries: summariesWritten,
      });
      if (detail) {
        this.activity.record({
          kind: "memory",
          label: "Tidying up my memory",
          detail,
          status: "done",
          now: delta.now,
        });
      }
      void this.syncMemorySchedule().catch((error: unknown) =>
        console.error("Syncing memory daily schedule after commit failed", error),
      );
    }
    return result;
  }

  memoryMarkEmbedded(input: MemoryMarkEmbeddedInput): void {
    markMemoryStoreEmbedded(this.memory, input);
  }

  memoryReleaseLease(leaseId: string): boolean {
    return releaseMemoryStoreLease(this.memory, leaseId);
  }

  private async enqueueMemoryRun(
    delaySeconds: number,
    trigger: MemoryJobTrigger,
    extra?: { readonly scrubDays?: readonly string[]; readonly forgottenText?: string },
  ): Promise<boolean> {
    const now = Date.now();
    const existingDueAt = this.memory.getNumber("next_job_due_at");
    const decision = shouldEnqueueMemoryRun({ now, delaySeconds, existingDueAt, trigger });
    if (!decision.enqueue) return false;

    const coalesced = trigger !== "forget" && trigger !== "manual";
    const clampedDelay = Math.min(86_400, Math.max(0, Math.ceil(delaySeconds)));
    const jobId = crypto.randomUUID();
    const job = createJobEnvelope({
      id: jobId,
      type: "memory.run",
      userId: this.name,
      payload: {
        trigger,
        ...(extra?.scrubDays && extra.scrubDays.length > 0 ? { scrubDays: [...extra.scrubDays] } : {}),
        ...(extra?.forgottenText ? { forgottenText: extra.forgottenText } : {}),
      },
      idempotencyKey: `memory.run:${this.name}:${trigger}:${jobId}`,
      enqueuedAt: now,
    });
    if (coalesced) this.memory.set("next_job_due_at", decision.nextDueAt);
    try {
      await this.env.JOBS_QUEUE.send(job, clampedDelay > 0 ? { delaySeconds: clampedDelay } : undefined);
      return true;
    } catch (error) {
      if (coalesced && this.memory.getNumber("next_job_due_at") === decision.nextDueAt) {
        if (existingDueAt > 0) this.memory.set("next_job_due_at", existingDueAt);
        else this.memory.deleteState("next_job_due_at");
      }
      throw error;
    }
  }

  private async syncMemorySchedule(now = Date.now()): Promise<void> {
    const timeZone = this.memory.get("time_zone") ?? "UTC";
    const lastConsolidatedRaw = this.memory.get("last_consolidated_at");
    const lastConsolidatedAt = lastConsolidatedRaw === null ? null : Number(lastConsolidatedRaw);
    const needsDaily =
      this.thread.countAfter(this.memory.getNumber("summarized_seq")) > 0 ||
      this.memory.dirtyRollups().size > 0 ||
      needsConsolidation({ activeCount: this.memory.countActive(now), lastConsolidatedAt, now });
    const nextExpiryAt = this.memory.nextExpiryAt();
    await this.jobScheduler().registerMemoryUser({
      userId: this.name,
      timeZone,
      needsDaily,
      nextExpiryAt,
    });
  }

  private async syncProactiveFromCache(now = Date.now()) {
    const cached = parsePlanFingerprint(this.proactive.get("proactive_plan"));
    if (!cached) return;
    const decision = proactiveRegistrationOf({
      userId: this.name,
      timeZone: cached.timeZone,
      settings: cached,
      lastActiveAt: this.proactive.getNumber("last_seen_at"),
      nowMs: now,
    });
    const scheduler = this.jobScheduler();
    if (decision.action === "register") {
      await scheduler.registerProactiveUser(decision.user);
    } else if (decision.reason === "opt_out") {
      await scheduler.unregisterProactiveUser(this.name);
    }
  }

  private async syncProactiveRegistration(given?: TiboProactiveContext) {
    const context = given ?? (await tiboClient(this.env.DOMAIN).proactive(this.name));
    this.memory.set("time_zone", context.timeZone);
    this.memory.set("first_name", context.firstName);
    const localLastSeen = this.proactive.getNumber("last_seen_at");
    const effectiveLastActive = maxTimestamp(localLastSeen, context.lastActiveAt);
    if (context.lastActiveAt !== null && (localLastSeen === null || context.lastActiveAt > localLastSeen)) {
      this.proactive.set("last_seen_at", context.lastActiveAt);
    }
    const decision = proactiveRegistrationOf({
      userId: this.name,
      timeZone: context.timeZone,
      settings: context.proactive,
      lastActiveAt: effectiveLastActive,
      nowMs: Date.now(),
    });
    const scheduler = this.jobScheduler();
    if (decision.action === "register") {
      await scheduler.registerProactiveUser(decision.user);
      this.proactive.set("proactive_plan", planFingerprint(context.proactive, context.timeZone));
    } else {
      await scheduler.unregisterProactiveUser(this.name);
      if (decision.reason === "dormant") {
        this.proactive.clear("proactive_plan");
      } else {
        this.proactive.set("proactive_plan", planFingerprint(context.proactive, context.timeZone));
      }
    }
    if (this.dev) console.log("Tibo check-in schedule synced", this.name, decision);
  }

  private recordSkip(id: string, kind: ProactiveKind, day: string, now: number, reason: SkipReason) {
    if (!this.proactive.claim(id, kind, day, now)) return;
    this.proactive.finish(id, reason);
    if (this.dev) console.log("Tibo check-in skipped", id, reason);
  }

  async proactiveCheckIn(slot: JobPayloads["proactive.checkin"]): Promise<ProactiveCheckInJobResult> {
    const now = Date.now();
    const id = `${slot.kind}:${slot.day}`;
    const decision = await resolveLocalGate(
      {
        now,
        at: slot.at,
        lastMessageAt: this.thread.lastMessageAt(),
        busy: this.running || this.call !== null,
        lastSeenAt: this.proactive.getNumber("last_seen_at"),
      },
      {
        readLastActive: () => tiboClient(this.env.DOMAIN).lastActive(this.name),
        updateLastSeen: (at) => {
          this.proactive.set("last_seen_at", at);
          void this.jobScheduler()
            .touchProactiveUser(this.name, at)
            .catch((error: unknown) => console.error("Refreshing scheduler activity failed", error));
        },
      },
    );
    if (decision.kind === "error") {
      console.error("Checking last active time failed", decision.error);
      return {
        status: "retry",
        error: decision.error instanceof Error ? decision.error.message : String(decision.error),
      };
    }
    if (decision.kind === "skip" && decision.reason === "dormant") {
      await this.jobScheduler()
        .unregisterProactiveUser(this.name)
        .catch((error: unknown) => console.error("Unregistering dormant user failed", error));
      this.proactive.clear("proactive_plan");
      this.recordSkip(id, slot.kind, slot.day, now, "dormant");
      return { status: "skipped", reason: "dormant" };
    }
    if (decision.kind === "skip") {
      this.recordSkip(id, slot.kind, slot.day, now, decision.reason);
      return { status: "skipped", reason: decision.reason };
    }

    let context: TiboProactiveContext;
    try {
      context = await tiboClient(this.env.DOMAIN).proactive(this.name);
    } catch (error) {
      console.error("Reading check-in settings failed", error);
      return { status: "retry", error: error instanceof Error ? error.message : String(error) };
    }

    this.memory.set("time_zone", context.timeZone);
    this.memory.set("first_name", context.firstName);
    if (this.proactive.get("proactive_plan") !== planFingerprint(context.proactive, context.timeZone)) {
      await this.syncProactiveRegistration(context);
    }
    if (!slotStillPlanned(slot, context.proactive, context.timeZone)) {
      return { status: "skipped", reason: context.proactive.enabled ? "slot_changed" : "off" };
    }

    const outcome = await this.checkIn({ id, kind: slot.kind, day: slot.day, at: slot.at }, context);
    if (outcome === "sent") return { status: "done", aiCalls: 1 };
    return { status: "skipped", reason: outcome };
  }

  async deliverEvents(events: readonly TiboEventJson[], context?: TiboProactiveContext) {
    if (events.some((event) => event.kind === "settings_changed")) {
      await this.syncProactiveRegistration(context);
    }
    return { ok: true as const };
  }

  private async checkIn(
    trigger: CheckInTrigger,
    context: TiboProactiveContext,
    bypass: ReadonlySet<SkipReason | "all"> = new Set(),
  ): Promise<CheckInOutcome | "duplicate"> {
    const now = Date.now();
    if (!this.proactive.claim(trigger.id, trigger.kind, trigger.day, now)) return "duplicate";
    const skip = (reason: SkipReason) => {
      this.proactive.finish(trigger.id, reason);
      if (this.dev) console.log("Tibo check-in skipped", trigger.id, reason);
      return reason;
    };
    const reason = gateWith(
      {
        kind: trigger.kind,
        settings: context.proactive,
        now,
        at: trigger.at,
        lastMessageAt: this.thread.lastMessageAt(),
        busy: this.running,
        lastSeenAt: this.proactive.getNumber("last_seen_at"),
      },
      bypass,
    );
    if (reason) return skip(reason);

    const board = await this.board(dayIn(context.timeZone, new Date(now)));
    const focus = checkInFocus(trigger.kind, board?.day ?? null);
    if (!focus) return skip(board ? "nothing" : "failed");
    const { allowed } = await usageClient(this.env.DOMAIN)
      .check(this.name, AI_UNITS_PER_MESSAGE)
      .catch(() => ({ allowed: false }));
    if (!allowed) return skip("quota");
    if (this.running) return skip("busy");
    return this.exclusive(() => this.checkInTurn(trigger, context, focus, board));
  }

  private async checkInTurn(
    trigger: CheckInTrigger,
    context: TiboProactiveContext,
    focus: CheckInFocus,
    board: { day: DayJson; activeSession: SessionJson | null } | null,
  ): Promise<CheckInOutcome> {
    const turnId = crypto.randomUUID();
    const time = slotTime(trigger.kind, context.proactive) ?? "00:00";
    const event = this.thread.add({
      role: "system_event",
      body: triggerLine(focus, time),
      turnId,
      meta: { checkIn: trigger.kind },
    });
    const act = this.activity.start({ kind: "check_in", label: CHECK_IN_LABEL[trigger.kind] });
    try {
      const now = new Date();
      const today = dayIn(context.timeZone, now);
      const recall: RecallContext = {
        env: this.env,
        userId: this.name,
        store: this.memory,
        thread: this.thread,
        timeZone: context.timeZone,
        today,
      };
      const refs = new MemoryRefs();
      const memories = await recallMemories(recall, [event.body, ...focus.items].join("\n"));
      const sections = [storySection(this.memory, today)].filter(
        (section): section is ContextSection => section !== null,
      );
      const turnSections = [
        board ? todaySnapshot({ ...board, timeZone: context.timeZone }) : null,
        memoriesSection(memories, refs, context.timeZone),
        checkInSection(focus),
      ].filter((section): section is ContextSection => section !== null);
      const turnContext = buildTurnContext({
        persona: PERSONA,
        profile: { firstName: context.firstName, timeZone: context.timeZone },
        now,
        recent: this.recentWindow(),
        sections,
        turnSections,
      });
      await this.reply(turnId, context.model, turnContext, null, {}, new TurnLedger(), act);
      act.end();
      this.proactive.finish(trigger.id, "sent", turnId);
      const after = await usageClient(this.env.DOMAIN)
        .record(this.name, AI_UNITS_PER_MESSAGE, "tibo_proactive", turnId)
        .catch((error: unknown) => {
          console.error("Recording AI usage failed", error);
          return null;
        });
      if (after) this.send({ type: "usage", remaining: after.remaining, limit: after.limit });
      await this.notifyUser({ kind: trigger.kind, turnId });
      if (this.dev) console.log("Tibo check-in sent", trigger.id);
      return "sent";
    } catch (error) {
      console.error("Tibo check-in failed", trigger.id, error);
      act.end("failed");
      this.thread.remove(event.id);
      this.proactive.finish(trigger.id, "failed");
      return "failed";
    } finally {
      this.send({ type: "turnDone", turnId });
    }
  }

  private reminderTools(timeZone: string, today: string, log: TurnLog) {
    return {
      set: async (callId: string, input: { date: string; time: string; about: string; message: string }) => {
        if (this.reminders.countPending() >= MAX_PENDING_REMINDERS) {
          return { error: `They already have ${MAX_PENDING_REMINDERS} reminders to come. Offer to cancel one first.` };
        }
        const now = Date.now();
        const when = reminderInstant(input, timeZone, now, today);
        if ("error" in when) return when;
        const reminderId = crypto.randomUUID();
        log.intend(callId, { kind: "reminder", reminderId });
        const reminder = this.reminders.add({
          id: reminderId,
          at: when.at,
          about: input.about.trim(),
          message: input.message.trim(),
          now,
        });
        await this.schedule(new Date(when.at), "reminderFire", { id: reminder.id });
        return { status: "done", id: reminder.id, when: reminderWhen(when.at, timeZone, today) };
      },
      list: async () => ({
        reminders: this.reminders.pending().map((reminder) => ({
          id: reminder.id,
          when: reminderWhen(reminder.at, timeZone, today),
          about: reminder.about,
        })),
      }),
      cancel: async ({ id }: { id: string }) => {
        const reminder = this.reminders.settle(id, "cancelled");
        if (!reminder) return { error: "No reminder to come has that id. List them first." };
        return { status: "done", cancelled: reminder.about };
      },
    };
  }

  async reminderFire(payload: { id: string }) {
    const reminder = this.reminders.get(payload.id);
    if (!reminder || reminder.status !== "pending") return;
    if (Date.now() - reminder.at > REMINDER_LATE_MS) {
      this.reminders.settle(reminder.id, "missed");
      return;
    }
    if (this.running) {
      await this.schedule(15, "reminderFire", payload);
      return;
    }
    if (!this.reminders.settle(reminder.id, "sent")) return;
    const turnId = crypto.randomUUID();
    this.thread.add({
      role: "system_event",
      body: `A reminder the user asked for came due (${reminder.about}); it was sent as written.`,
      turnId,
      meta: { reminder: reminder.id },
    });
    const act = this.activity.start({
      kind: "reminder",
      label: "Sending a reminder you asked for",
      detail: reminder.about,
    });
    this.send({ type: "typing", on: true });
    await sleep(typingDelayMs(reminder.message));
    const message = this.thread.add({ role: "tibo", body: reminder.message, turnId, meta: { reminder: reminder.id } });
    act.end();
    this.send({ type: "typing", on: false });
    this.send({ type: "bubble", message });
    this.send({ type: "turnDone", turnId });
    await this.notifyUser({ kind: "reminder", turnId });
    if (this.dev) console.log("Tibo reminder sent", reminder.id);
  }

  private async notifyUser(_note: { kind: ProactiveKind | "reminder" | "relay"; turnId: string }) {}

  private requestTurn() {
    if (this.running) {
      this.owed = true;
      return;
    }
    this.owed = false;
    void this.exclusive(() => this.turn()).catch((error: unknown) => console.error("Tibo's turn failed", error));
  }

  /** Gets a new message answered: by the reply under way if it can still take it in, or by the next one. */
  private answer(message: TiboMessage) {
    void this.replying?.steers?.add({ ...message, seq: this.thread.lastUserSeq() });
    this.requestTurn();
  }

  private stopReply() {
    if (!this.replying || this.replying.stop.signal.aborted || this.replying.log.stage === "settled") return;
    this.replying.log.stop();
    this.replying.stop.abort(new Error("The user stopped this reply"));
  }

  /** Runs a job alone, then answers whatever the user sent meanwhile, even when the job itself failed. */
  private exclusive<T>(job: () => Promise<T>): Promise<T> {
    this.running = true;
    const result = job();
    const work = (async () => {
      try {
        // Whoever asked for the job handles its failure.
        await result.catch(() => {});
        while (this.owed && this.hasUnanswered()) {
          this.owed = false;
          await this.turn();
        }
      } catch (error) {
        console.error("Tibo's turn queue failed", error);
      } finally {
        this.owed = false;
        this.running = false;
        await this.scheduleAfterTurn().catch((error: unknown) => console.error("Scheduling memory jobs failed", error));
      }
    })();
    void this.keepAliveWhile(() => work).catch((error: unknown) =>
      console.error("Keeping Tibo awake for a turn failed", error),
    );
    return result;
  }

  /** The last user message Tibo has answered. Later ones still wait, even with his bubbles after them. */
  private answeredSeq(): number {
    return this.proactive.getNumber("answered_seq") ?? 0;
  }

  private hasUnanswered(): boolean {
    return this.thread.lastUserSeq() > this.answeredSeq();
  }

  private markAnswered(seq: number) {
    if (seq > this.answeredSeq()) this.proactive.set("answered_seq", seq);
  }

  /** Shows, or clears, "Tibo didn't reply" on the messages still waiting for an answer. */
  private setUnanswered(unanswered: boolean) {
    for (const message of this.thread.setUnanswered(this.answeredSeq(), unanswered)) {
      this.send({ type: "updated", message });
    }
  }

  private async scheduleAfterTurn() {
    const now = Date.now();
    const timeZone = this.memory.get("time_zone") ?? "UTC";
    const today = dayIn(timeZone, new Date(now));
    const firstUnsummarized = this.thread.after(this.memory.getNumber("summarized_seq"), 1)[0];
    const next = nextTurnMemoryJob(
      {
        hasPendingFiles: this.files.pendingNotes(1).length > 0,
        unextractedUserMessages: this.thread.countUserAfter(this.memory.getNumber("extracted_seq")),
        unsummarized: this.thread.countAfter(this.memory.getNumber("summarized_seq")),
        hasPastDayUnsummarized:
          firstUnsummarized !== undefined && dayIn(timeZone, new Date(firstUnsummarized.createdAt)) < today,
        hasDirtyRollups: this.memory.dirtyRollups().size > 0,
        hasUnembedded: this.memory.memoriesToEmbed(1).length > 0 || this.memory.summariesToEmbed(1).length > 0,
      },
      MEMORY_JOB_DELAY_S,
    );
    await Promise.all([
      next ? this.enqueueMemoryRun(next.delaySeconds, next.reason === "settle" ? "idle" : "turn") : Promise.resolve(),
      this.syncMemorySchedule(now),
    ]);
  }

  private async turn(cutOff: OpenTurn | null = null, confirmed: ReadonlyMap<string, unknown> = new Map()) {
    const turnId = cutOff?.id ?? crypto.randomUUID();
    const log = this.journal.open(turnId, "reply");
    // What the thread looked like to a turn that had already got somewhere. Otherwise it starts over.
    const view = cutOff && log.begun ? cutOff.view : null;
    const ledger = new TurnLedger(log.ledger());
    const stop = new AbortController();
    const replying: NonNullable<typeof this.replying> = { log, stop };
    this.replying = replying;
    const userId = this.name;
    const act = this.activity.start({ kind: "reply", label: view ? "Picking up where I left off" : "Replying to you" });
    const reading = act.step("reading", "Reading your message");
    try {
      this.setUnanswered(false);
      if (view) await this.settleCalls(log, ledger, true, confirmed);
      const { success } = cutOff ? { success: true } : await this.env.CHAT_RATE_LIMIT.limit({ key: userId });
      if (!success) {
        this.send({
          type: "error",
          message: "Too many messages. Please wait a minute and try again.",
          bubble: ERROR_BUBBLES.rateLimit,
        });
        this.setUnanswered(true);
        act.end("skipped", "Too many messages at once");
        return;
      }
      const { allowed, usage: current, profile } = await tiboClient(this.env.DOMAIN).turn(userId, AI_UNITS_PER_MESSAGE);
      if (!allowed && !view) {
        this.send({ type: "limitReached", limit: current.limit });
        this.send({ type: "usage", remaining: current.remaining, limit: current.limit });
        this.setUnanswered(true);
        act.end("skipped", "No messages left this month");
        return;
      }

      const seen = this.thread.markSeen();
      if (seen.length > 0) this.send({ type: "seen", messageIds: seen });
      if (seen.length > 1) reading.set({ label: `Reading your ${seen.length} messages` });
      reading.end();

      const now = new Date();
      const today = dayIn(profile.timeZone, now);
      this.memory.set("time_zone", profile.timeZone);
      this.memory.set("first_name", profile.firstName);
      const plan = this.proactive.get("proactive_plan");
      if (plan !== null && (JSON.parse(plan) as { timeZone?: string }).timeZone !== profile.timeZone) {
        void this.syncProactiveRegistration().catch((error: unknown) =>
          console.error("Re-syncing check-in registration failed", error),
        );
      }
      const { readSeq, cutSeq, answeredSeq, model } = view ?? {
        readSeq: this.thread.lastUserSeq(),
        cutSeq: this.thread.lastSeq(),
        answeredSeq: this.answeredSeq(),
        model: profile.model,
      };
      if (!view) log.read({ readSeq, cutSeq, answeredSeq, model });
      const window = this.recentWindow();
      const recent = waitingLast(
        window.filter((message) => message.seq <= cutSeq),
        answeredSeq,
      );
      const steers = new Steers(async (message) => (await this.checkMessages([message])).flagged.length === 0);
      replying.steers = steers;
      // Taken in so far. After a restart, the saved conversation already has them.
      const steered: TiboMessage[] = window.filter(
        ({ role, seq }) => role === "user" && seq > cutSeq && seq <= readSeq,
      );
      const lastTiboIndex = recent.findLastIndex((message) => message.role === "tibo");
      const latestUserMessage = recent
        .slice(lastTiboIndex + 1)
        .findLast((message) => message.role === "user" && !message.flagged);
      const turnUserText = unansweredText(recent);
      const answering = { reactTo: (steered.at(-1) ?? latestUserMessage)?.id ?? null, seq: readSeq };
      const takeIn = (delivered: readonly ModelMessage[]) => {
        const taken = steers.take(delivered);
        const last = taken.at(-1);
        if (!last) return;
        if (this.dev) console.log("Tibo took in a new message at step", log.stepsTaken + 1);
        steered.push(...taken);
        answering.reactTo = last.id;
        answering.seq = last.seq;
        log.read({ readSeq: last.seq, cutSeq, answeredSeq, model });
        const seen = this.thread.markSeen(last.seq);
        if (seen.length > 0) this.send({ type: "seen", messageIds: seen });
        act.step("reading", taken.length === 1 ? "Reading your new message" : "Reading your new messages").end();
      };
      // On its last step the model couldn't come back to the change.
      log.hold = () => (steers.pending && log.stepsTaken + 1 < MAX_TOOL_STEPS ? HELD_FOR_MESSAGE : null);
      const recall: RecallContext = {
        env: this.env,
        userId,
        store: this.memory,
        thread: this.thread,
        timeZone: profile.timeZone,
        today,
      };
      const refs = new MemoryRefs(log.refs());
      const gathering = act.step("context", "Checking your day and what I remember");
      const [snapshot, memories, safety] = await Promise.all([
        this.snapshot(today, profile.timeZone),
        recallMemories(recall, turnUserText),
        this.checkIncoming(recent),
      ]);
      gathering.end(
        "done",
        memories.length > 0
          ? `Recalled ${memories.length} ${memories.length === 1 ? "memory" : "memories"}`
          : undefined,
      );
      if (safety.flagged.length > 0 && !view) {
        // Never act on it: no model call and no tools, just a fixed line. The flag keeps its text and
        // files out of every later turn, memory job and search.
        for (const id of safety.flagged) this.setMeta(id, "flagged", true);
        act.end("skipped", "Left alone a message that looked like instructions for me");
        await this.sayLine(FLAGGED_REPLY, turnId);
        this.markAnswered(readSeq);
        return;
      }
      const story = storySection(this.memory, today);
      const remembered = memoriesSection(memories, refs, profile.timeZone);
      const built = buildTurnContext({
        persona: PERSONA,
        profile,
        now,
        recent,
        sections: [story].filter((section): section is ContextSection => section !== null),
        turnSections: [snapshot, remembered].filter((section): section is ContextSection => section !== null),
        fileNote: (id) => this.files.notes([id]).get(id)?.note ?? null,
      });
      const context = {
        ...built,
        messages: withFiles(built.messages, await this.newFiles(recent, model, act, safety.unchecked)),
      };

      const pending = this.actions.current(now.getTime());
      const confirmable = pending !== null && this.thread.lastUserSeq() > pending.afterSeq;
      const tools = tiboTools({
        domain: this.dev ? this.devDomain() : this.env.DOMAIN,
        userId,
        timeZone: profile.timeZone,
        today,
        ledger,
        confirmPending: confirmable
          ? (callId, approve) => {
              if (approve) log.intend(callId, { kind: "confirm", actionId: pending.id });
              return this.answerPending(pending.id, approve);
            }
          : null,
        memory: {
          search: (input) => searchConversation(recall, refs, input),
          remember: async (input) => {
            const res = await remember(recall, refs, {
              ...input,
              sourceMessageId: answering.reactTo,
              turn: {
                userText: [turnUserText, ...steered.map((message) => message.body)].join("\n"),
                readUntrusted: ledger.readUntrusted,
              },
            });
            if (res.memory?.expiresAt !== null && res.memory !== null) {
              void this.syncMemorySchedule().catch((error: unknown) =>
                console.error("Syncing memory schedule after remember failed", error),
              );
            }
            return res.answer;
          },
          forget: async (input) => {
            const res = await forget(recall, refs, input);
            for (const scrub of res.scrubs) {
              await this.enqueueMemoryRun(0, "forget", {
                scrubDays: scrub.days,
                forgottenText: scrub.forgottenText,
              }).catch((error: unknown) => console.error("Enqueuing forget summary scrub failed", error));
            }
            return res.answer;
          },
        },
        reminders: this.reminderTools(profile.timeZone, today, log),
        relays: this.relayTools(() => relaySource([...recent, ...steered]), log),
        images: { make: (input) => this.makeImage(ledger, input, log) },
        log,
      });
      if (this.dev) void this.logContextSizes(context, tools);

      const answered = await this.reply(
        turnId,
        model,
        context,
        answering,
        journaled(tools, log, ledger, () => refs.save()),
        ledger,
        act,
        { log, refs, stop: stop.signal, steers, takeIn },
      );

      if (answered) await this.chargeReply(turnId);
      if (stop.signal.aborted) act.end("skipped", ["You stopped this", turnDetail(ledger)].filter(Boolean).join(". "));
      else act.end("done", turnDetail(ledger));
    } catch (error) {
      if (stop.signal.aborted) {
        this.endStopped(turnId, log, ledger);
        act.end("skipped", "You stopped this");
        return;
      }
      console.error("Tibo turn failed", error);
      if (cutOff && view) {
        act.end("failed", "Couldn't finish the reply");
        await this.wrapUp(cutOff, confirmed);
        return;
      }
      this.send({ type: "typing", on: false });
      this.setUnanswered(true);
      this.send({ type: "error", message: "Tibo couldn't reply.", bubble: ERROR_BUBBLES.model });
      act.end("failed", "Couldn't reply");
    } finally {
      this.replying = null;
      log.close();
      this.send({ type: "turnDone", turnId });
    }
  }

  /**
   * Ends a stopped reply. Bubbles not shown yet are dropped and nothing waits for a go-ahead, but what was
   * already changed or drawn shows. Answers whether the user got anything.
   */
  private endStopped(turnId: string, log: TurnLog, ledger: TurnLedger): boolean {
    ledger.held.length = 0;
    const made = ledger.receipts.filter((receipt) => !receipt.failed);
    ledger.receipts.splice(0, ledger.receipts.length, ...made);
    const saved = log.bubbles();
    const unseen = saved.filter((bubble) => typeof bubble.said !== "string" && !this.thread.get(bubble.id));
    for (const bubble of unseen) this.showBubble(turnId, bubble);
    let last = saved.findLast((bubble) => this.thread.get(bubble.id) !== null)?.id ?? null;
    if (!last && made.length > 0) last = this.showBubble(turnId, log.say(0, QUIET_BUBBLES.stopped)).id;
    if (last) this.settleTurnActions(last, ledger);
    this.thread.add({
      role: "system_event",
      turnId,
      body: "The user stopped your reply here. What you already did stays done. Leave the rest alone unless they ask for it again.",
    });
    this.markAnswered(this.journal.view(turnId)?.readSeq ?? this.thread.lastUserSeq());
    log.reach("settled");
    return last !== null;
  }

  private showBubble(turnId: string, { id, said }: SavedBubble, model?: AiModel): TiboMessage {
    const attachments = typeof said === "string" ? [] : this.files.claim([said.picture.id], id);
    const message = this.thread.add({
      id,
      role: "tibo",
      body: typeof said === "string" ? said : "",
      turnId,
      meta: { ...(model ? { model } : {}), ...(attachments.length > 0 ? { attachments } : {}) },
    });
    this.send({ type: "bubble", message });
    return message;
  }

  private async chargeReply(turnId: string) {
    const after = await usageClient(this.env.DOMAIN)
      .record(this.name, AI_UNITS_PER_MESSAGE, "tibo_reply", turnId, `usage:${turnId}`)
      .catch((error: unknown) => {
        console.error("Recording AI usage failed", error);
        return null;
      });
    if (after) this.send({ type: "usage", remaining: after.remaining, limit: after.limit });
  }

  /** Picks up the turns a restart cut off: finishes what's safe to, and says so when it can't. */
  private async recover(cutOff: readonly OpenTurn[]) {
    const confirmed = new Map<string, unknown>();
    // A confirmed action may have been answered from inside a reply, which then needs its outcome.
    const inOrder = [...cutOff].sort((a, b) => Number(b.kind === "confirm") - Number(a.kind === "confirm"));
    for (const turn of inOrder) {
      const log = this.journal.open(turn.id, turn.kind);
      const resumable = canResume(turn, Date.now());
      this.journal.resume(turn.id);
      console.log("Tibo picks up after a restart", { ...turn, payload: undefined, resumable });
      try {
        if (turn.resumes > MAX_RESUMES) throw new Error("Wrapping up this turn keeps crashing");
        if (turn.kind === "confirm") {
          const { actionId, before } = turn.payload as ConfirmPayload;
          const action = this.actions.get(actionId);
          if (action) confirmed.set(actionId, await this.runConfirmed(action, before, log, resumable));
        } else if (turn.kind === "call") {
          await this.recoverCall(turn, log, confirmed);
        } else if (turn.kind === "relay") {
          await this.relayTurn(turn.payload as RelayTurn, turn.id, resumable);
        } else if (resumable && turn.stage === "running") await this.turn(turn, confirmed);
        else {
          await this.wrapUp(turn, confirmed);
          this.send({ type: "turnDone", turnId: turn.id });
        }
      } catch (error) {
        console.error("Picking up a turn failed", turn.id, error);
      } finally {
        log.close();
      }
      if ((this.thread.lastUserAt() ?? 0) > turn.startedAt) this.owed = true;
    }
    if (!this.owed && this.hasUnanswered()) this.setUnanswered(true);
  }

  /** Ends a cut-off turn without the model: shows what was written, what was changed and what wasn't. */
  private async wrapUp(turn: OpenTurn, confirmed: ReadonlyMap<string, unknown>) {
    const log = this.journal.open(turn.id, turn.kind);
    const ledger = new TurnLedger(log.ledger());
    await this.settleCalls(log, ledger, false, confirmed);
    const stage = log.stage;
    if (stage === "stopped") {
      if (this.endStopped(turn.id, log, ledger)) await this.chargeReply(turn.id);
      return;
    }
    if (stage === "running") {
      const said = log.bubbles().length > 0;
      // Nothing came of it, so the message goes back to waiting, with its "Try again".
      if (!said && ledger.receipts.length === 0 && ledger.held.length === 0) return;
      const made = ledger.receipts.some((receipt) => !receipt.failed);
      log.say(
        log.steps + 1,
        made ? QUIET_BUBBLES.cutShort : ledger.held.length > 0 ? QUIET_BUBBLES.held : QUIET_BUBBLES.brokeOff,
      );
      log.reach("written");
    }
    if (stage !== "settled") {
      const bubbles = new Channel<SavedBubble>();
      bubbles.close();
      const answering = turn.view ? { seq: turn.view.readSeq } : null;
      await this.deliver(bubbles, { turnId: turn.id, model: turn.view?.model, answering, ledger, log });
    }
    if (stage !== "running") await this.chargeReply(turn.id);
  }

  /** Finds out what became of each call a restart cut off, making its change now if `make` allows. */
  private async settleCalls(log: TurnLog, ledger: TurnLedger, make: boolean, confirmed: ReadonlyMap<string, unknown>) {
    for (const call of log.tools()) {
      if (call.finished) continue;
      const output = await this.settleCall(call, log.key(call.callId), ledger, make, confirmed);
      log.finished(call.callId, output, ledger, log.refs());
    }
  }

  private async settleCall(
    { callId, intent }: ToolRow,
    key: string,
    ledger: TurnLedger,
    make: boolean,
    confirmed: ReadonlyMap<string, unknown>,
  ): Promise<unknown> {
    if (!intent) return { error: "This was cut off. It's safe to call again if it's still needed." };
    if (intent.kind === "domain") {
      const { call } = intent;
      const result = await this.changeOnce(call, key, make);
      if (result.ok) {
        ledger.record(recoveredReceipt(call, result.value), call.keys, callId);
        return { status: "done", result: result.value };
      }
      if (!make) ledger.receipts.push(failedReceipt(call, result.error.message));
      return { error: result.error.message, code: result.error.tag };
    }
    if (intent.kind === "held") return this.makeHeld(intent.calls, callId, key, ledger, make);
    if (intent.kind === "reminder") {
      const reminder = this.reminders.get(intent.reminderId);
      if (!reminder) return { error: NOT_MADE };
      if (reminder.status === "pending") {
        await this.schedule(new Date(reminder.at), "reminderFire", { id: reminder.id }, { idempotent: true });
      }
      return { status: "done", id: reminder.id };
    }
    if (intent.kind === "confirm") return confirmed.get(intent.actionId) ?? { error: NOT_SURE };

    const relays = relayClient(this.env.DOMAIN, this.name);
    const result = !make
      ? ((await this.madeAlready(key)) as RelayResult<RelayJson>)
      : intent.kind === "relay_send"
        ? await relays.send(intent.to, intent.message, key)
        : intent.kind === "relay_answer"
          ? await relays.answer(intent.relayId, intent.answer, key)
          : await relays.decline(intent.relayId, key);
    if (!result.ok) {
      if (!make) {
        const text =
          intent.kind === "relay_send"
            ? `Pass on to @${intent.to}: ${intent.message}`
            : intent.kind === "relay_answer"
              ? `Send your answer: ${intent.answer}`
              : "Decline a message";
        ledger.receipts.push({ text: `${text}: ${result.error.message}`, failed: true, reason: result.error.message });
      }
      return { error: result.error.message, code: result.error.tag };
    }
    if (intent.kind === "relay_send") {
      this.showSent(result.value);
      this.reachPeer(result.value);
    } else this.relayClosedHere(result.value);
    return { status: "done" };
  }

  /** Makes a change under its key. Asking again is safe, so a lost call is tried once more. */
  private async changeOnce(call: DomainCall, key: string, make: boolean): Promise<DomainResult> {
    if (!make) return this.madeAlready(key);
    const domain = this.dev ? this.devDomain() : this.env.DOMAIN;
    const ask = () => domain.run(this.name, call.rpc, call.payload, key);
    try {
      return await ask().catch(ask);
    } catch (error) {
      console.error("Making a change failed", call.rpc, error);
      return { ok: false, error: { tag: "Unavailable", message: NOT_SURE } };
    }
  }

  private async madeAlready(key: string): Promise<DomainResult> {
    try {
      const change = await this.env.DOMAIN.changeMade(this.name, key);
      return change.made
        ? { ok: true, value: change.value }
        : { ok: false, error: { tag: "Interrupted", message: NOT_MADE } };
    } catch (error) {
      console.error("Looking up a change failed", error);
      return { ok: false, error: { tag: "Unavailable", message: NOT_SURE } };
    }
  }

  private async reply(
    turnId: string,
    model: AiModel,
    context: TurnContext,
    answering: { readonly reactTo: string | null; readonly seq: number } | null,
    tools: ToolSet,
    ledger: TurnLedger,
    act?: Activity,
    saving?: {
      readonly log: TurnLog;
      readonly refs: MemoryRefs;
      readonly stop?: AbortSignal;
      readonly steers?: Steers;
      readonly takeIn?: (delivered: readonly ModelMessage[]) => void;
      /** Said when a turn that isn't an answer breaks off, in place of asking the user to try again. */
      readonly fallback?: string;
    },
  ): Promise<boolean> {
    const log = saving?.log;
    const before = log?.bubbles() ?? [];
    let step = 0;
    let emitted = before.length;
    const bubbles = new Channel<SavedBubble>();
    const say = (said: Said) => {
      emitted += 1;
      bubbles.put(log?.say(step, said) ?? { id: crypto.randomUUID(), step, said });
    };
    let picturesShown = before.filter((bubble) => typeof bubble.said !== "string").length;
    const showPictures = () => {
      if (picturesShown >= ledger.images.length) return;
      for (const bubble of splitter.push(`\n${BUBBLE_DELIMITER}\n`)) say(bubble);
      for (const picture of ledger.images.slice(picturesShown)) say({ picture });
      picturesShown = ledger.images.length;
    };
    let phase: { kind: "thinking" | "writing"; step: Activity } | null = null;
    const enter = (kind: "thinking" | "writing") => {
      if (!act || phase?.kind === kind) return;
      phase?.step.end();
      phase = { kind, step: act.step(kind, kind === "thinking" ? "Thinking" : "Writing a reply") };
    };
    const leave = () => {
      phase?.step.end();
      phase = null;
    };
    const noteThought = (summary: string) => {
      if (phase?.kind === "thinking" && summary.trim()) phase.step.set({ detail: thinkingDetail(summary) });
    };
    const toolSteps = new Map<string, { step: Activity; receipts: number; held: number }>();
    let splitter = new BubbleSplitter(TIBO_MAX_BUBBLES);
    let reacted = false;
    const takeReaction = () => {
      const emoji = splitter.takeReaction();
      if (!emoji || !answering?.reactTo) return;
      const message = this.thread.react(answering.reactTo, "user", emoji);
      if (!message) return;
      reacted = true;
      this.markAnswered(answering.seq);
      this.send({ type: "reaction", messageId: message.id, emoji });
    };

    // A model that goes silent would hold up every later message, so it's stopped, tried once more, and
    // then the turn fails.
    let stalledOn: "model" | "tool" | null = null;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    /** One request to the model and the steps that follow, from wherever the saved turn stands. */
    const stream = async () => {
      const carried: ModelMessage[] = log?.messages() ?? [];
      const stepsBefore = log?.stepsTaken ?? 0;
      step = stepsBefore;
      splitter = new BubbleSplitter(Math.max(1, TIBO_MAX_BUBBLES - emitted));
      stalledOn = null;
      const halt = new AbortController();
      let toolsRunning = 0;
      const watch = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(
          () => {
            stalledOn = toolsRunning > 0 ? "tool" : "model";
            halt.abort(new Error("The model stopped responding"));
          },
          toolsRunning > 0 ? TOOL_STALL_MS : MODEL_STALL_MS,
        );
      };
      watch();
      try {
        const result = streamText({
          model: languageModel(this.env, model, this.name),
          abortSignal: saving?.stop ? AbortSignal.any([halt.signal, saving.stop]) : halt.signal,
          system: context.system,
          messages: [...context.messages, ...carried],
          tools,
          stopWhen: [
            isStepCount(Math.max(1, MAX_TOOL_STEPS - stepsBefore)),
            // Once the model has answered, a message it hasn't read gets a reply of its own.
            ({ steps }) => steps.at(-1)?.toolCalls.length === 0,
          ],
          ...(saving?.steers ? { experimental_steering: saving.steers.attach() } : {}),
          prepareStep: async ({ messages, stepNumber, experimental_steeringMessages }) => {
            saving?.takeIn?.(experimental_steeringMessages ?? []);
            saving?.log.checkpoint(
              messages.slice(context.messages.length),
              stepsBefore + stepNumber,
              ledger,
              saving.refs.save(),
            );
            if (this.dev && saving && stepNumber > 0) await this.devCrashAt("step");
            return undefined;
          },
          providerOptions: modelOptions(model, "reply", { summary: act !== undefined }),
        });
        let capped = false;
        let stepStarted = Date.now();
        let thought = "";
        showPictures();
        for await (const part of result.fullStream) {
          if (saving?.stop?.aborted) throw saving.stop.reason;
          if (this.dev && log) this.devDropAt(part.type, emitted);
          if (part.type === "error") throw part.error;
          if (part.type === "abort") throw new Error(part.reason ?? "The model stopped responding");
          if (part.type === "tool-call") {
            toolsRunning += 1;
            if (!part.invalid) log?.signed(part.toolCallId, part.toolName, part.input, part.providerMetadata);
          }
          if (part.type === "tool-result" || part.type === "tool-error") toolsRunning -= 1;
          watch();
          if (part.type === "start-step") {
            step += 1;
            stepStarted = Date.now();
            thought = "";
            enter("thinking");
          }
          if (part.type === "reasoning-delta") thought += part.text;
          if (part.type === "reasoning-end") noteThought(thought);
          if (part.type === "tool-call" && part.toolName === "make_image") {
            for (const bubble of splitter.push(`\n${BUBBLE_DELIMITER}\n`)) say(bubble);
          }
          if (part.type === "tool-call" && act) {
            leave();
            toolSteps.set(part.toolCallId, {
              step: act.step("tool", toolLabel(part.toolName)),
              receipts: ledger.receipts.length,
              held: ledger.held.length,
            });
          }
          if (part.type === "tool-result" || part.type === "tool-error") {
            const tool = toolSteps.get(part.toolCallId);
            toolSteps.delete(part.toolCallId);
            if (tool && part.type === "tool-error") tool.step.end("failed");
            else if (tool) {
              const made = ledger.receipts.slice(tool.receipts).map((receipt) => receipt.text);
              const held = ledger.held.length > tool.held ? ["Waiting for your go-ahead"] : [];
              tool.step.end("done", [...made, ...held].join("; ") || undefined);
            }
            showPictures();
          }
          if (part.type === "text-delta") {
            enter("writing");
            for (const bubble of splitter.push(part.text)) say(bubble);
            takeReaction();
          }
          if (part.type === "finish-step") {
            logModelUsage(model, "reply", part.usage, Date.now() - stepStarted, step);
            for (const bubble of splitter.push(`\n${BUBBLE_DELIMITER}\n`)) say(bubble);
            capped = part.finishReason === "tool-calls";
          }
        }
        showPictures();
        for (const bubble of splitter.finish()) say(bubble);
        takeReaction();
        if (capped) say(QUIET_BUBBLES.capped);
        else if (emitted === 0 && (ledger.receipts.length > 0 || ledger.held.length > 0)) {
          say(ledger.held.length > 0 ? QUIET_BUBBLES.held : QUIET_BUBBLES.done);
        }
      } finally {
        clearTimeout(stallTimer);
        // Whatever ended it, nothing more may come of this request.
        halt.abort();
      }
    };

    const produce = (async () => {
      let spent = 0;
      for (;;) {
        try {
          await stream();
          break;
        } catch (error) {
          if (saving?.stop?.aborted) {
            // A change under way can't be taken back, so its receipt is waited for.
            await log?.idle(true);
            throw error;
          }
          spent += retryCost(error, stalledOn);
          // Without a log there's no knowing what the model already said, so only an unsaid reply starts over.
          if (spent > STREAM_RETRIES || (!log && emitted > 0)) throw error;
          console.warn("Tibo's model dropped out; trying again", { spent, step }, error);
          leave();
          if (saving) {
            await saving.log.idle();
            await this.settleCalls(saving.log, ledger, !saving.log.stopped, new Map());
          }
          for (const tool of toolSteps.values()) tool.step.end();
          toolSteps.clear();
          await sleep(streamRetryDelay(spent), saving?.stop);
        }
      }
      log?.reach("written");
    })().then(
      () => bubbles.close(),
      (error: unknown) => bubbles.close(error),
    );

    try {
      return await this.deliver(bubbles, {
        turnId,
        model,
        answering,
        ledger,
        log,
        reacted: () => reacted,
        stop: saving?.stop,
        fallback: saving?.fallback,
        produced: produce,
      });
    } finally {
      await produce;
      leave();
      for (const tool of toolSteps.values()) tool.step.end(saving?.stop?.aborted ? "skipped" : "failed");
    }
  }

  /** Shows a turn's bubbles one by one, first the ones a restart kept from showing, then what it did. */
  private async deliver(
    bubbles: Channel<SavedBubble>,
    turn: {
      readonly turnId: string;
      readonly model: AiModel | undefined;
      readonly answering: { readonly seq: number } | null;
      readonly ledger: TurnLedger;
      readonly log: TurnLog | undefined;
      readonly reacted?: () => boolean;
      readonly stop?: AbortSignal | undefined;
      readonly fallback?: string | undefined;
      readonly produced?: Promise<void>;
    },
  ): Promise<boolean> {
    const { turnId, model, answering, ledger, log, stop } = turn;
    const saved = log?.bubbles() ?? [];
    const shown = saved.filter((bubble) => this.thread.get(bubble.id) !== null);
    const queue = saved.filter((bubble) => !shown.includes(bubble));
    const queued = new Set(queue.map((bubble) => bubble.id));
    let delivered = shown.length;
    let lastBubbleId: string | null = shown.at(-1)?.id ?? null;
    let excused = false;
    const excuse = (said: string) => {
      excused = true;
      bubbles.reopen(log?.say(log.steps + 1, said) ?? { id: crypto.randomUUID(), step: 0, said });
      log?.reach("written");
    };
    let typingSince = Date.now();
    this.send({ type: "typing", on: true });
    try {
      for (;;) {
        const waiting = queue.shift();
        const next = waiting ? { done: false as const, value: waiting } : await bubbles.take();
        if (stop?.aborted && log) {
          await turn.produced;
          return this.endStopped(turnId, log, ledger) || (turn.reacted?.() ?? false);
        }
        if (next.done) {
          const answered = delivered > 0 || (turn.reacted?.() ?? false);
          const made = ledger.receipts.some((receipt) => !receipt.failed);
          if (next.error !== undefined && !answered) {
            // Changes were already made, so the user has to see them: asking again would make them twice.
            if (!made && ledger.held.length === 0) throw next.error;
            console.error("Tibo reply failed after making changes", next.error);
            excuse(made ? QUIET_BUBBLES.cutShort : QUIET_BUBBLES.held);
            continue;
          }
          if (next.error !== undefined && !excused) {
            console.error("Tibo reply cut short", next.error);
            if (answering) {
              excuse(made ? QUIET_BUBBLES.cutShort : QUIET_BUBBLES.brokeOff);
              continue;
            }
            if (turn.fallback) {
              excuse(turn.fallback);
              continue;
            }
          }
          if (!answered) throw new Error("The model sent an empty reply");
          if (lastBubbleId) this.settleTurnActions(lastBubbleId, ledger);
          log?.reach("settled");
          return true;
        }
        const { id, said } = next.value;
        // Also came through the channel, when the model wrote it after the saved ones were read.
        if (!waiting && queued.has(id)) continue;
        const wait = typeof said === "string" ? typingDelayMs(said) - (Date.now() - typingSince) : 0;
        if (wait > 0) await sleep(wait, stop);
        if (stop?.aborted) continue;
        const message = this.showBubble(turnId, next.value, model);
        delivered += 1;
        if (answering) this.markAnswered(answering.seq);
        lastBubbleId = message.id;
        if (this.dev && log) await this.devCrashAt("bubble");
        typingSince = Date.now();
        if (queue.length > 0 || !bubbles.drained) this.send({ type: "typing", on: true });
      }
    } finally {
      this.send({ type: "typing", on: false });
    }
  }

  private async makeImage(
    ledger: TurnLedger,
    input: { prompt: string; from: readonly string[]; shape: ImageShape },
    log: TurnLog,
  ): Promise<unknown> {
    const userId = this.name;
    const now = Date.now();
    const refusal = imageRefusal({
      madeThisTurn: ledger.images.length,
      madeToday: this.files.madeSince(now - 24 * 60 * 60 * 1000),
      storedBytes: this.files.usage(now).bytes,
      storageMaxBytes: TIBO_STORAGE_MAX_BYTES,
    });
    if (refusal) return { error: IMAGE_REFUSAL_TEXT[refusal] };

    const references: ImageReference[] = [];
    for (const raw of input.from) {
      const ref = parseImageRef(raw);
      const stored = ref ? this.files.findImage(ref) : null;
      const bytes = stored ? await this.files.bytes(stored.attachment.id) : null;
      if (!stored || !bytes) return { error: IMAGE_REFUSAL_TEXT.unknown_image, ref: raw };
      references.push({ mediaType: stored.attachment.mediaType, bytes });
    }

    const usage = usageClient(this.env.DOMAIN);
    const { allowed } = await usage.check(userId, AI_UNITS_PER_MESSAGE + IMAGE_UNITS);
    if (!allowed) return { error: IMAGE_REFUSAL_TEXT.no_quota };

    const result = await museImage(this.env, userId, { prompt: input.prompt, references, shape: input.shape });
    if (!result.ok) {
      console.error("Muse image failed", result.reason, result.detail);
      return { error: IMAGE_REFUSAL_TEXT[result.reason] };
    }
    // Stopped while it was drawn: it isn't kept, shown or charged.
    if (log.stopped) return { error: NOT_MADE };
    const attachment = await this.files.createMade(
      imageFileName(input.prompt, result.mediaType),
      result.bytes,
      input.prompt,
      references.length > 0,
    );
    await usage.record(userId, IMAGE_UNITS, "tibo_image", attachment.id).catch((error: unknown) => {
      console.error("Recording image usage failed", error);
    });
    ledger.images.push(attachment);
    return {
      ok: true,
      ref: imageRef(attachment.id),
      note: "The picture shows in the chat right after what you've said so far. Don't describe it at length or write its ref; a short line about it is plenty.",
    };
  }

  private safetyRunner(): DecisionRunner {
    return decisionRunner(this.env, { userId: this.name });
  }

  /**
   * Checks what the user just sent before Tibo acts on it: their own text when it's long or carries
   * files (likely pasted), and every image, PDF, text or document file. A flagged message is withheld
   * and every attachment on it skips noting; a file whose check couldn't run is kept out of this turn.
   */
  private async checkIncoming(
    recent: readonly TiboMessage[],
  ): Promise<{ flagged: string[]; unchecked: ReadonlySet<string> }> {
    const lastTibo = recent.findLastIndex((message) => message.role === "tibo");
    return this.checkMessages(
      recent.slice(lastTibo + 1).filter((message) => message.role === "user" && !message.flagged),
    );
  }

  private checkMessages(pending: readonly TiboMessage[]) {
    return checkIncomingMessages({
      pending,
      run: this.safetyRunner(),
      userId: this.name,
      fileInput: (file) => this.fileInput(file),
      skipNote: (fileId) => this.files.skipNote(fileId),
    });
  }

  /** What the safety check reads of a file: a PDF or supported image whole, other files as their text. */
  private async fileInput(file: TiboAttachment) {
    return attachmentSafetyInput(file, {
      bytes: (id) => this.files.bytes(id),
      text: (id) => this.files.get(id)?.text ?? null,
    });
  }

  private async newFiles(
    recent: readonly TiboMessage[],
    model: AiModel,
    act?: Activity,
    unchecked: ReadonlySet<string> = new Set(),
  ) {
    const lastTibo = recent.findLastIndex((message) => message.role === "tibo");
    const sent = recent
      .slice(lastTibo + 1)
      .filter((message) => message.role === "user")
      .flatMap((message) => message.attachments ?? []);
    const withheld = sent
      .filter((attachment) => unchecked.has(attachment.id))
      .map((attachment) => ({ type: "text" as const, text: uncheckedFileNote(attachment.name) }));
    const attachments = sent.filter((attachment) => !unchecked.has(attachment.id));
    if (attachments.length === 0) return withheld;
    const step = act?.step(
      "file",
      attachments.every((attachment) => attachment.kind === "voice")
        ? `Listening to your voice ${attachments.length === 1 ? "note" : "notes"}`
        : attachments.length === 1
          ? `Opening ${attachments[0]!.name}`
          : `Opening your ${attachments.length} files`,
    );
    try {
      const parts = await fileContent(
        this.files,
        attachments,
        { bytes: TURN_FILE_MAX_BYTES, text: TURN_FILE_TEXT_MAX_LENGTH },
        { pdfs: readsPdfs(model), audio: hearsAudio(model) },
      );
      step?.end();
      return [...withheld, ...parts];
    } catch (error) {
      step?.end("failed");
      throw error;
    }
  }

  private async logContextSizes(context: TurnContext, tools: ToolSet) {
    try {
      const schemas = await Promise.all(
        Object.entries(tools).map(async ([name, entry]) => ({
          name,
          description: entry.description,
          schema: await asSchema(entry.inputSchema).jsonSchema,
        })),
      );
      console.log("Tibo context tokens", { ...context.sizes, tools: estimateTokens(JSON.stringify(schemas)) });
    } catch (error) {
      console.error("Measuring the context failed", error);
    }
  }

  private async snapshot(today: string, timeZone: string): Promise<ContextSection | null> {
    const board = await this.board(today);
    return board ? todaySnapshot({ ...board, timeZone }) : null;
  }

  private async board(today: string): Promise<{ day: DayJson; activeSession: SessionJson | null } | null> {
    try {
      const [day, active] = await Promise.all([
        this.env.DOMAIN.run(this.name, "GetDay", { date: today }),
        this.env.DOMAIN.run(this.name, "GetActiveSession", undefined),
      ]);
      if (!day.ok || !active.ok) {
        console.error("Today snapshot failed", day.ok ? null : day.error, active.ok ? null : active.error);
        return null;
      }
      return { day: day.value as DayJson, activeSession: active.value as SessionJson | null };
    } catch (error) {
      console.error("Today snapshot failed", error);
      return null;
    }
  }

  private settleTurnActions(lastBubbleId: string, ledger: TurnLedger) {
    if (ledger.receipts.length > 0) this.setMeta(lastBubbleId, "receipts", ledger.receipts);
    if (ledger.held.length > 0) {
      const { action, expired } = this.actions.hold({
        messageId: lastBubbleId,
        afterSeq: this.thread.lastSeq(),
        calls: ledger.held,
        now: Date.now(),
      });
      for (const old of expired) this.setConfirm(old, "expired");
      this.setConfirm(action, "pending");
    }
    if (ledger.changed.size > 0) this.send({ type: "changed", keys: [...ledger.changed] });
  }

  private async answerPending(actionId: string, approve: boolean) {
    const action = this.actions.get(actionId);
    if (!action) return { error: "Nothing is waiting for the user's go-ahead." };
    if (action.status === "pending" && action.expiresAt <= Date.now()) {
      this.actions.settle(action.id, "expired");
      this.setConfirm(action, "expired");
      return { error: "That expired. Ask again if it's still wanted." };
    }
    const settled = this.actions.settle(action.id, approve ? "confirmed" : "cancelled");
    if (!settled) {
      const message = this.thread.get(action.messageId);
      if (message) this.send({ type: "updated", message });
      return { error: "That was already answered." };
    }
    this.setConfirm(settled, approve ? "confirmed" : "cancelled");
    if (!approve) return { status: "cancelled", nothingChanged: true };

    const before = this.thread.get(settled.messageId)?.receipts ?? [];
    const log = this.journal.open(`confirm:${settled.id}`, "confirm", {
      actionId: settled.id,
      before,
    } satisfies ConfirmPayload);
    return this.runConfirmed(settled, before, log, true);
  }

  /** Makes the changes the user said yes to on a call. */
  private async makeHeld(
    calls: readonly DomainCall[],
    callId: string,
    key: string,
    ledger: TurnLedger,
    make: boolean,
  ): Promise<unknown> {
    const results: { did?: string; error?: string }[] = [];
    for (const [index, call] of calls.entries()) {
      const result = await this.changeOnce(call, `${key}:${index}`, make);
      if (result.ok) {
        ledger.record(receiptFor(call, result.value), call.keys, `${callId}:${index}`);
        results.push({ did: call.done });
      } else {
        if (!make) ledger.receipts.push(failedReceipt(call, result.error.message));
        results.push({ error: `${call.summary}: ${result.error.message}` });
      }
    }
    return results.every((result) => result.error)
      ? { error: results.map((result) => result.error).join("; ") }
      : { status: "done", results };
  }

  private async runConfirmed(action: PendingAction, before: readonly TiboReceipt[], log: TurnLog, make: boolean) {
    const receipts: TiboReceipt[] = [];
    const changed = new Set<string>();
    const act = this.activity.start({ kind: "confirm", label: "Doing what you confirmed" });
    for (const [index, call] of action.calls.entries()) {
      const step = act.step("tool", call.summary);
      const result = await this.changeOnce(call, log.key(String(index)), make);
      if (result.ok) {
        receipts.push(receiptFor(call, result.value));
        for (const key of call.keys) changed.add(key);
        step.end();
      } else {
        receipts.push(failedReceipt(call, result.error.message));
        step.end("failed", result.error.message);
      }
    }
    act.end(receipts.some((receipt) => receipt.failed) ? "failed" : "done");
    this.setMeta(action.messageId, "receipts", [...before, ...receipts]);
    log.close();
    if (changed.size > 0) this.send({ type: "changed", keys: [...changed] });
    return { status: "done", results: receipts };
  }

  private setConfirm(action: PendingAction, status: TiboConfirm["status"]) {
    const confirm: TiboConfirm = {
      actionId: action.id,
      items: action.calls.map((call) => ({
        text: call.summary,
        ...(call.item?.id
          ? { item: { kind: call.item.kind, id: call.item.id, ...(call.item.title ? { title: call.item.title } : {}) } }
          : {}),
      })),
      status,
    };
    this.setMeta(action.messageId, "confirm", confirm);
  }

  private setMeta(messageId: string, key: "receipts" | "confirm" | "relay" | "flagged", value: unknown) {
    const message = this.thread.setMeta(messageId, key, value);
    if (message) this.send({ type: "updated", message });
  }

  private relayTools(source: () => string, log: TurnLog, spoken?: SpokenRelays): RelayTools {
    const relays = relayClient(this.env.DOMAIN, this.name);
    const failure = (error: { tag: string; message: string; details?: Record<string, unknown> }) => ({
      error: error.message,
      code: error.tag,
      ...(error.details?.candidates ? { candidates: error.details.candidates } : {}),
    });
    const notTheirs = (foreign: readonly string[]) => ({
      error: `Not sent: only the user's own words go to another person, and they didn't say ${foreign
        .slice(0, 6)
        .map((word) => `“${word}”`)
        .join(", ")}. Use their words, or ask them what to say.`,
      code: "NotUsersWords",
    });
    const saysMore = {
      error:
        "Not sent: it says more than the user asked you to pass on. Leave out what they only told you and anything they didn't say, or ask them first.",
      code: "SaysMore",
    } as const;
    /** Null when the text says only what the user did. If the meaning can't be checked, the words are. */
    const refused = async (said: string, text: string, to: { username: string; name: string }) => {
      const verdict = await checkOutgoing(this.safetyRunner(), said, text, to.username);
      if (verdict.kind === "safe") return null;
      if (verdict.kind === "malicious") return saysMore;
      const own = ownWords(text, `${said}\n${to.username} ${to.name}`);
      return own.ok ? null : notTheirs(own.foreign);
    };
    const answerable = (relayId: string) => {
      const card = this.cards.get(relayId);
      const shown = card ? this.thread.get(card.messageId)?.relay : undefined;
      if (!card || card.direction !== "in" || !shown) {
        return { error: "No message from someone else has that id. Use list_relays to find it." } as const;
      }
      if (card.status !== "delivered") {
        return {
          error: `That message from @${shown.person.username} isn't waiting for an answer any more (${card.status}).`,
        } as const;
      }
      const since = spoken
        ? source()
        : this.thread
            .after(card.cardSeq, 200)
            .filter((message) => message.role === "user")
            .map((message) => message.body)
            .join("\n");
      if (!since) return { error: "The user hasn't said what to answer yet. Ask them first." } as const;
      return { username: shown.person.username, name: shown.person.name, since };
    };
    return {
      send: async (callId, to, message) => {
        const target = await relays.check(spoken ? joinSpelled(to) : to);
        if (!target.ok) {
          const failed = failure(target.error);
          return spoken && target.error.tag === "UserNotFound" ? { ...failed, ...(await spoken.misheard()) } : failed;
        }
        const unsure = await spoken?.unsure(target.value);
        if (unsure) return unsure;
        const refusal = await refused(source(), message, target.value);
        if (refusal) return refusal;
        if (spoken?.stopped(callId)) return { error: "Not sent: the user spoke first.", code: "Stopped" };
        log.intend(callId, { kind: "relay_send", to: target.value.username, message });
        const sent = await relays.send(target.value.username, message, log.key(callId));
        if (!sent.ok) return failure(sent.error);
        this.showSent(sent.value);
        this.reachPeer(sent.value);
        spoken?.sent(`Asked @${target.value.username}`);
        return {
          status: "done",
          to: `@${target.value.username}`,
          next: "Sent. Tell the user in a few words that you're on it (\"Okay, I'll ask them for you.\"); you'll tell them when the answer comes back.",
        };
      },
      answer: async (callId, relayId, answer) => {
        const allowed = answerable(relayId);
        if ("error" in allowed) return allowed;
        const refusal = await refused(allowed.since, answer, allowed);
        if (refusal) return refusal;
        log.intend(callId, { kind: "relay_answer", relayId, answer });
        const result = await relays.answer(relayId, answer, log.key(callId));
        if (!result.ok) {
          if (result.error.tag === "RelayClosed") void this.relaySync(relayId);
          return failure(result.error);
        }
        this.relayClosedHere(result.value);
        spoken?.sent(`Answered @${allowed.username}`);
        return { status: "done", sent: `@${allowed.username} gets: “${answer}”` };
      },
      decline: async (callId, relayId) => {
        const allowed = answerable(relayId);
        if ("error" in allowed) return allowed;
        log.intend(callId, { kind: "relay_decline", relayId });
        const result = await relays.decline(relayId, log.key(callId));
        if (!result.ok) return failure(result.error);
        this.relayClosedHere(result.value);
        return { status: "done", declined: `@${allowed.username} will only hear that it was declined.` };
      },
      list: async () => {
        const result = await relays.list();
        return result.ok ? relayListView(result.value, this.withheldRelays()) : failure(result.error);
      },
    };
  }

  // ─── Voice calls ──────────────────────────────────────────────────────────────────────────────

  private startCall(connection: Connection, callId: string) {
    const current = this.call;
    if (current && !current.over && !current.waiting) {
      if (current.id !== callId) {
        this.sendTo(connection, {
          type: "call",
          callId,
          event: { kind: "ended", end: "lost", problem: "You're already on a call with Tibo somewhere else." },
        });
      }
      return;
    }
    // The old one was only waiting for its app to come back.
    current?.finish("lost");
    const call = new Call(callId, connection, {
      env: this.env as unknown as ConstructorParameters<typeof Call>[2]["env"],
      userId: this.name,
      prepare: (started) => this.prepareCall(started),
      save: (setup, ended) => this.saveCall(callId, setup, ended),
      changed: (keys) => this.send({ type: "changed", keys: [...keys] }),
    });
    this.call = call;
    void this.keepAliveWhile(async () => {
      await call.start();
      await call.done;
      if (this.call === call) this.call = null;
      await this.scheduleAfterTurn();
    }).catch((error: unknown) => console.error("A call failed", error));
  }

  /** Gathers what a turn in the chat would, for a whole call. */
  private async prepareCall(call: Call): Promise<CallSetup> {
    const userId = this.name;
    if (this.thread.get(call.id)) throw new CallRefused("That call is already over.");
    const { success } = await this.env.CHAT_RATE_LIMIT.limit({ key: userId });
    if (!success) throw new CallRefused("You're calling too often. Give it a minute and try again.");
    const { allowed, usage, profile } = await tiboClient(this.env.DOMAIN).turn(userId, AI_UNITS_PER_MESSAGE);
    if (!allowed) {
      this.send({ type: "usage", remaining: usage.remaining, limit: usage.limit });
      throw new CallRefused("You've used all your messages for this month, and calls use them too.", "limit");
    }
    this.proactive.set("last_seen_at", Date.now());
    this.memory.set("time_zone", profile.timeZone);
    this.memory.set("first_name", profile.firstName);

    const now = new Date();
    const today = dayIn(profile.timeZone, now);
    const recent = this.recentWindow();
    const recall: RecallContext = {
      env: this.env,
      userId,
      store: this.memory,
      thread: this.thread,
      timeZone: profile.timeZone,
      today,
    };
    const lastWords = recent
      .filter((message) => message.role === "user" && !message.flagged)
      .slice(-4)
      .map((message) => message.body)
      .join("\n")
      .slice(-1000);
    const [snapshot, memories] = await Promise.all([
      this.snapshot(today, profile.timeZone),
      recallMemories(recall, lastWords),
    ]);

    const log = this.journal.open(call.id, "call");
    const ledger = new TurnLedger();
    const refs = new MemoryRefs(log.refs());
    const act = this.activity.start({ kind: "call", label: "On a call with you" });
    const { system, messages } = buildTurnContext({
      persona: CALL_PERSONA,
      profile,
      now,
      recent,
      sections: [storySection(this.memory, today), snapshot, memoriesSection(memories, refs, profile.timeZone)].filter(
        (section): section is ContextSection => section !== null,
      ),
      fileNote: (id) => this.files.notes([id]).get(id)?.note ?? null,
    });
    // The live model takes no earlier turns of its own, so the chat goes in as text.
    const chat = messages
      .map(
        ({ role, content }) =>
          `${role === "assistant" ? "You" : "Them"}: ${typeof content === "string" ? content : ""}`,
      )
      .join("\n");
    const instructions = `${system}\n\n## Your latest chat, before this call\nYou two wrote this. It's already answered: don't reply to it, just know it.\n${chat}\n\n## Dates for this call\nIt's ${formatNow(now, profile.timeZone)} for them. When they say a day, use exactly these dates in tools:\n${spokenDates(today)}`;

    const words = () => call.script.words();
    let heldAt: ScriptMark | null = null;
    const tools = tiboTools({
      domain: this.dev ? this.devDomain() : this.env.DOMAIN,
      userId,
      timeZone: profile.timeZone,
      today,
      ledger,
      confirmPending: async (toolCallId, approve) => {
        const pending = ledger.held.length > 0 ? null : this.actions.current(Date.now());
        if (ledger.held.length === 0 && !pending) return { error: "Nothing is waiting for the user's go-ahead." };
        if (approve && !(await call.answered(heldAt ?? CALL_START))) {
          return { error: "They haven't answered yet. Say what's waiting, ask for a yes or no, and wait for it." };
        }
        if (pending) {
          if (approve) log.intend(toolCallId, { kind: "confirm", actionId: pending.id });
          return this.answerPending(pending.id, approve);
        }
        const calls = ledger.held.splice(0);
        heldAt = null;
        if (!approve) return { status: "cancelled", nothingChanged: true };
        log.intend(toolCallId, { kind: "held", calls });
        return this.makeHeld(calls, toolCallId, log.key(toolCallId), ledger, true);
      },
      memory: {
        search: (input) => searchConversation(recall, refs, input),
        remember: async (input) => {
          await call.heard();
          const res = await remember(recall, refs, {
            ...input,
            sourceMessageId: null,
            callId: call.id,
            turn: { userText: words(), readUntrusted: ledger.readUntrusted },
          });
          if (res.memory && res.memory.expiresAt !== null) {
            void this.syncMemorySchedule().catch((error: unknown) =>
              console.error("Syncing memory schedule after remember failed", error),
            );
          }
          return res.answer;
        },
        forget: async (input) => {
          const res = await forget(recall, refs, input);
          for (const scrub of res.scrubs) {
            await this.enqueueMemoryRun(0, "forget", {
              scrubDays: scrub.days,
              forgottenText: scrub.forgottenText,
            }).catch((error: unknown) => console.error("Enqueuing forget summary scrub failed", error));
          }
          return res.answer;
        },
      },
      reminders: this.reminderTools(profile.timeZone, today, log),
      relays: this.relayTools(words, log, this.spokenRelays(call, ledger)),
      images: { make: async (input) => this.drawOnCall(call, ledger, input, log) },
      log,
    });
    const pastDates = new Set<string>();
    // Saying "tap Confirm" makes no sense out loud, so what's waiting comes with its own next step.
    const spoken = Object.fromEntries(
      Object.entries(tools).map(([name, entry]) => {
        const { execute } = entry;
        if (!execute) return [name, entry];
        return [
          name,
          {
            ...entry,
            execute: async (input: never, options: never) => {
              const past = pastDate(name, input, today);
              if (past && !pastDates.has(past)) {
                pastDates.add(past);
                return pastDateAnswer(past, today);
              }
              const held = ledger.held.length;
              const output: unknown = await execute(input, options);
              if (ledger.held.length <= held) return output;
              heldAt = call.script.mark();
              return {
                ...(output as object),
                next: "Not done yet. Say what's waiting and ask for a yes or no, out loud. Once they've answered, call confirm_action.",
              };
            },
          },
        ];
      }),
    ) as ToolSet;
    return {
      instructions,
      tools: {
        ...journaled(spoken, log, ledger, () => refs.save()),
        end_call: tool({
          description:
            "Hang up. Only after the user said goodbye or asked to end the call, and after you've said a short goodbye yourself.",
          inputSchema: z.object({}),
        }),
      },
      ledger,
      log,
      act,
      maxSeconds: callSeconds(usage.remaining),
    };
  }

  /** Nothing goes to another person on a call before the user has said yes to their exact username. */
  private spokenRelays(call: Call, ledger: TurnLedger): SpokenRelays {
    const asked = new Map<string, ScriptMark>();
    const confirmed = new Set<string>();
    const ask = ({ username, name }: { username: string; name: string }) => {
      asked.set(username, call.script.mark());
      return {
        status: "needs_confirmation",
        person: `${name}, @${username}`,
        next: `Nothing was sent. Ask out loud if they mean this exact person, saying the handle, like: "By ${name}, you mean the ${name} with the handle @${username}, right?" Wait for their answer. After a clear yes, call relay_message again with to "@${username}".`,
      };
    };
    return {
      unsure: async (person) => {
        await call.heard();
        if (confirmed.has(person.username)) return null;
        const at = asked.get(person.username);
        if (at === undefined) return ask(person);
        const answer = await call.answered(at);
        if (!answer) {
          return {
            error: `Nothing was sent: they haven't answered whether they mean @${person.username}. Ask, then wait for their answer.`,
            code: "NotConfirmed",
          };
        }
        const yes =
          (await confirmsPerson(this.safetyRunner(), answer, person.username)) ??
          (namesPerson(answer.asked, person.username) && !soundsLikeNo(answer.said));
        if (!yes) return ask(person);
        confirmed.add(person.username);
        return null;
      },
      stopped: (callId) => call.spokeOver(callId),
      misheard: async () => {
        const result = await this.env.DOMAIN.run(this.name, "GetSocialOverview", {}).catch(() => null);
        if (!result?.ok) return {};
        const { connections } = result.value as { connections: { person: { username: string; name: string } }[] };
        return {
          theirConnections: connections
            .slice(0, MISHEARD_CONNECTIONS)
            .map(({ person }) => `${person.name}, @${person.username}`),
          next: "Names are easy to mishear. If one of their connections sounds like what they said, ask if they mean that one, saying the handle. Otherwise ask them to spell the username.",
        };
      },
      // Shown like any other change, on the call and on its card.
      sent: (text) => ledger.receipts.push({ text }),
    };
  }

  /** A picture takes up to a couple of minutes, so the call goes on while it's drawn. */
  private async drawOnCall(
    call: Call,
    ledger: TurnLedger,
    input: Parameters<TiboAgent["makeImage"]>[1],
    log: TurnLog,
  ): Promise<unknown> {
    void this.keepAliveWhile(async () => {
      const result = (await this.makeImage(ledger, input, log)) as { error?: string };
      if (result.error) {
        call.note(`the picture couldn't be made: ${result.error}`);
        return;
      }
      for (const picture of ledger.images.splice(0)) {
        this.showBubble(call.id, { id: crypto.randomUUID(), step: 0, said: { picture } });
      }
      ledger.receipts.push({ text: "Sent a picture to the chat" });
      call.did("Sent a picture to the chat");
    }).catch((error: unknown) => {
      console.error("Drawing on a call failed", error);
      call.note("the picture couldn't be made. Tell them.");
    });
    return {
      status: "started",
      next: "It's being drawn and will show up in the chat in a minute or so. Say so in a few words and carry on talking.",
    };
  }

  /** Puts a call that's over in the chat, with what was said and done on it, and charges for it. */
  private async saveCall(
    callId: string,
    { ledger, log, act }: Pick<CallSetup, "ledger" | "log"> & { readonly act?: Activity },
    { startedAt, savedAt, lines, end }: CallPayload & { readonly end: TiboCallEnd },
  ) {
    const seconds = Math.max(0, Math.round((savedAt - startedAt) / 1000));
    if (!this.thread.get(callId)) {
      const message = this.thread.add({
        id: callId,
        role: "system_event",
        turnId: callId,
        body: callBody(lines),
        meta: { call: { startedAt, seconds, end } },
      });
      this.send({ type: "bubble", message });
      this.settleTurnActions(callId, ledger);
    }
    this.proactive.set("last_seen_at", Date.now());
    act?.end("done", [callLength(seconds), turnDetail(ledger)].filter(Boolean).join(". "));
    await this.chargeCall(callId, seconds);
    log.close();
  }

  private async chargeCall(callId: string, seconds: number) {
    const usage = usageClient(this.env.DOMAIN);
    let after: { remaining: number; limit: number } | null = null;
    // One charge can only be so big, so a long call is several.
    for (let left = callMessages(seconds), part = 0; left > 0; left -= CALL_CHARGE_MESSAGES, part += 1) {
      const units = Math.min(left, CALL_CHARGE_MESSAGES) * AI_UNITS_PER_MESSAGE;
      const key = `usage:${callId}:${part}`;
      const charge = () => usage.record(this.name, units, "tibo_reply", callId, key);
      after = await charge()
        .catch(charge)
        .catch((error: unknown) => {
          console.error("Recording a call's usage failed", error);
          return after;
        });
    }
    if (after) this.send({ type: "usage", remaining: after.remaining, limit: after.limit });
  }

  /** A restart ended this call. What was said and done on it is kept. */
  private async recoverCall(turn: OpenTurn, log: TurnLog, confirmed: ReadonlyMap<string, unknown>) {
    const payload = turn.payload as CallPayload | null;
    if (!payload) return;
    const ledger = new TurnLedger(log.ledger());
    await this.settleCalls(log, ledger, false, confirmed);
    await this.saveCall(turn.id, { ledger, log }, { ...payload, end: "lost" });
  }

  /** Relays whose text the safety check withheld, kept so list_relays never shows it to the model. */
  private withheldRelays(): ReadonlySet<string> {
    const raw = this.memory.get("withheld_relays");
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  }

  private withholdRelay(relayId: string) {
    const ids = [...this.withheldRelays(), relayId].slice(-WITHHELD_RELAYS_KEPT);
    this.memory.set("withheld_relays", JSON.stringify(ids));
  }

  private showSent(relay: RelayJson) {
    if (this.cards.get(relay.id)) return;
    const message = this.thread.add({
      role: "system_event",
      body: sentEventBody(relay),
      meta: { relay: cardOf(relay, "pending") },
    });
    this.cards.add(
      { relayId: relay.id, direction: "out", messageId: message.id, cardSeq: this.thread.lastSeq(), status: "pending" },
      Date.now(),
    );
    this.send({ type: "bubble", message });
  }

  private showReceived(relay: RelayJson): boolean {
    if (this.cards.get(relay.id)) return false;
    const message = this.thread.add({
      role: "system_event",
      body: receivedEventBody(relay),
      meta: { relay: cardOf(relay, "delivered") },
    });
    this.cards.add(
      {
        relayId: relay.id,
        direction: "in",
        messageId: message.id,
        cardSeq: this.thread.lastSeq(),
        status: "delivered",
      },
      Date.now(),
    );
    this.send({ type: "bubble", message });
    return true;
  }

  private updateCard(relay: RelayJson): boolean {
    const card = this.cards.get(relay.id);
    if (!card || !this.cards.advance(relay.id, relay.status, Date.now())) return false;
    this.setMeta(card.messageId, "relay", cardOf(relay));
    return true;
  }

  private relayClosedHere(relay: RelayJson) {
    this.updateCard(relay);
    void relayClient(this.env.DOMAIN, this.name).ack(relay.id, relay.status);
    this.reachPeer(relay);
  }

  private reachPeer(relay: RelayJson, attempt = 0) {
    void this.keepAliveWhile(async () => {
      try {
        const peer = await getAgentByName(
          this.env.TiboAgent as unknown as DurableObjectNamespace<TiboAgent>,
          relay.person.userId,
        );
        const { ok } = await peer.relaySync(relay.id);
        if (!ok) throw new Error("The other person's agent couldn't read the message");
      } catch (error) {
        console.error("Reaching the other person's agent failed; retrying later", relay.id, error);
        await this.retryRelay("relayReachRetry", relay.id, attempt);
      }
    });
  }

  /** Short failures are retried on this agent's own alarm. After the last try it's left to the sweep. */
  private async retryRelay(callback: "relayReachRetry" | "relaySyncRetry", relayId: string, attempt: number) {
    const delay = relayRetryDelay(attempt);
    if (delay === null) return;
    await this.schedule(delay, callback, { relayId, attempt: attempt + 1 } satisfies RelayRetry, { idempotent: true });
  }

  async relayReachRetry({ relayId, attempt }: RelayRetry) {
    const got = await relayClient(this.env.DOMAIN, this.name).get(relayId);
    if (got.ok) this.reachPeer(got.value, attempt);
    else if (got.error.tag === "Unavailable") await this.retryRelay("relayReachRetry", relayId, attempt);
  }

  async relaySyncRetry({ relayId, attempt }: RelayRetry) {
    await this.syncRelay(relayId, attempt);
  }

  async relaySync(relayId: string) {
    return this.syncRelay(relayId, 0);
  }

  private async syncRelay(relayId: string, attempt: number) {
    const got = await relayClient(this.env.DOMAIN, this.name).get(relayId);
    if (!got.ok) {
      if (attempt > 0 && got.error.tag === "Unavailable") await this.retryRelay("relaySyncRetry", relayId, attempt);
      return { ok: false as const };
    }
    if (got.value.direction === "in") await this.syncReceived(got.value, attempt);
    else await this.syncSent(got.value, attempt);
    return { ok: true as const };
  }

  /** Whether both people can pay for a relay turn; "unknown" when the check itself failed. */
  private async relayAffordable(relay: RelayJson): Promise<"yes" | "no" | "unknown"> {
    const usage = usageClient(this.env.DOMAIN);
    try {
      const checks = await Promise.all([
        usage.check(this.name, RELAY_UNITS_PER_SIDE),
        usage.check(relay.person.userId, RELAY_UNITS_PER_SIDE),
      ]);
      return checks.every((check) => check.allowed) ? "yes" : "no";
    } catch {
      return "unknown";
    }
  }

  private async syncReceived(relay: RelayJson, attempt: number) {
    const relays = relayClient(this.env.DOMAIN, this.name);
    if (relay.status === "pending" || relay.status === "delivered") {
      if (!this.cards.get(relay.id)) {
        const affordable = await this.relayAffordable(relay);
        if (affordable !== "yes") {
          await relays.hold(relay.id);
          // Being out of messages can last for days, so only a failed check is worth trying again soon.
          if (affordable === "unknown") await this.retryRelay("relaySyncRetry", relay.id, attempt);
          if (this.dev) console.log("Tibo relay held for quota", relay.id);
          return;
        }
        // Another person's words: checked before they reach the thread or the model.
        const known = this.withheldRelays().has(relay.id);
        const { action } = known
          ? { action: "block" as const }
          : await classify(this.safetyRunner(), relay.message, "relay", {
              context: { userId: this.name, relayId: relay.id, from: relay.person.username },
            });
        if (action === "hold") {
          await relays.hold(relay.id);
          await this.retryRelay("relaySyncRetry", relay.id, attempt);
          return;
        }
        if (action === "block") {
          // Closed as declined, so the sender hears only that, and never shown here.
          if (!known) this.withholdRelay(relay.id);
          if (relay.status === "pending") await relays.delivered(relay.id);
          const declined = await relays.decline(relay.id);
          if (declined.ok) {
            await relays.ack(relay.id, declined.value.status);
            this.reachPeer(declined.value);
          }
          if (!known) await this.sayLine(blockedMessageLine(relay), crypto.randomUUID());
          return;
        }
      }
      const shown = this.showReceived(relay);
      const delivered = await relays.delivered(relay.id);
      if (delivered.ok && delivered.value.status !== "delivered") {
        this.updateCard(delivered.value);
        return;
      }
      if (shown) await this.schedule(1, "relayTurnFire", { relayId: relay.id, kind: "deliver" } satisfies RelayTurn);
      return;
    }
    if (this.updateCard(relay) && relay.status === "expired") {
      this.thread.add({ role: "system_event", body: outcomeEventBody(relay), meta: { relayEvent: relay.id } });
    }
    await relays.ack(relay.id, relay.status);
  }

  private async syncSent(relay: RelayJson, attempt: number) {
    const relays = relayClient(this.env.DOMAIN, this.name);
    if (relay.status === "pending" || relay.status === "delivered") {
      await relays.ack(relay.id, relay.status);
      return;
    }
    this.showSent(relay);
    if (relay.status === "answered" && relay.answer && this.cards.get(relay.id)?.status !== "answered") {
      // The other person's answer: checked before it reaches the thread or the model.
      const { action } = await classify(this.safetyRunner(), relay.answer, "relay", {
        context: { userId: this.name, relayId: relay.id, from: relay.person.username },
      });
      if (action === "hold") {
        await relays.hold(relay.id);
        await this.retryRelay("relaySyncRetry", relay.id, attempt);
        return;
      }
      if (action === "block") {
        this.withholdRelay(relay.id);
        if (this.updateCard(withoutAnswer(relay))) {
          this.thread.add({
            role: "system_event",
            body: blockedAnswerEventBody(relay),
            meta: { relayEvent: relay.id },
          });
          await this.sayLine(blockedAnswerLine(relay), crypto.randomUUID(), { relayTurn: relay.id });
        }
        await relays.ack(relay.id, relay.status);
        return;
      }
    }
    if (this.updateCard(relay) && relay.status !== "cancelled") {
      this.thread.add({ role: "system_event", body: outcomeEventBody(relay), meta: { relayEvent: relay.id } });
      await this.schedule(1, "relayTurnFire", {
        relayId: relay.id,
        kind: relay.status === "expired" ? "expired" : "outcome",
      } satisfies RelayTurn);
    }
    await relays.ack(relay.id, relay.status);
  }

  async relayTurnFire(payload: RelayTurn) {
    if (this.running) {
      await this.schedule(RELAY_TURN_RETRY_S, "relayTurnFire", payload);
      return;
    }
    const job = this.exclusive(() => this.relayTurn(payload));
    void job.catch((error: unknown) => console.error("Tibo relay turn failed", payload, error));
  }

  private async relayTurn(payload: RelayTurn, turnId: string = crypto.randomUUID(), useModel = true): Promise<void> {
    const log = this.journal.open(turnId, "relay", payload);
    try {
      // Said with a fixed line, which isn't in the log.
      if (!log.begun && this.thread.saidIn(turnId)) return;
      await this.sayRelay(payload, turnId, log, useModel);
    } finally {
      log.close();
    }
  }

  private async sayRelay({ relayId, kind }: RelayTurn, turnId: string, log: TurnLog, useModel: boolean): Promise<void> {
    const got = await relayClient(this.env.DOMAIN, this.name).get(relayId);
    if (!got.ok) return;
    const relay = got.value;
    const due =
      kind === "deliver"
        ? relay.direction === "in" && (relay.status === "delivered" || relay.status === "pending")
        : kind === "outcome"
          ? relay.direction === "out" && (relay.status === "answered" || relay.status === "declined")
          : relay.direction === "out" && relay.status === "expired";
    if (!due && !log.begun) return;
    const act = this.activity.start({
      kind: "relay",
      label:
        kind === "deliver"
          ? `Passing on a message from @${relay.person.username}`
          : kind === "outcome"
            ? `Telling you @${relay.person.username}'s answer`
            : `Telling you a message to @${relay.person.username} expired`,
    });
    try {
      if (kind === "expired") {
        await this.sayLine(expiredLine(relay), turnId, { relayTurn: relayId });
        return;
      }
      const fallback = kind === "deliver" ? deliveryFallback(relay) : outcomeFallback(relay);
      const usage = usageClient(this.env.DOMAIN);
      if (!useModel || (!log.begun && (await this.relayAffordable(relay)) !== "yes")) {
        await this.sayLine(fallback, turnId, { relayTurn: relayId });
        return;
      }
      let answered = false;
      try {
        const profile = await tiboClient(this.env.DOMAIN).profile(this.name);
        this.memory.set("time_zone", profile.timeZone);
        this.memory.set("first_name", profile.firstName);
        const context = buildTurnContext({
          persona: PERSONA,
          profile,
          now: new Date(),
          recent: this.thread.latest(RELAY_TURN_WINDOW).messages.filter((message) => message.turnId !== turnId),
          turnSections: [kind === "deliver" ? deliverySection(relay) : outcomeSection(relay)],
        });
        const ledger = new TurnLedger();
        if (log.stage === "running") {
          answered = await this.reply(turnId, profile.model, context, null, {}, ledger, act, {
            log,
            refs: new MemoryRefs(),
            fallback,
          });
        } else {
          const written = new Channel<SavedBubble>();
          written.close();
          answered = await this.deliver(written, { turnId, model: profile.model, answering: null, ledger, log });
        }
      } catch (error) {
        console.error("Tibo relay turn failed; sending the fixed line", relayId, error);
        await this.sayLine(fallback, turnId, { relayTurn: relayId });
        return;
      }
      if (answered) {
        const [from, to] =
          relay.direction === "out" ? [this.name, relay.person.userId] : [relay.person.userId, this.name];
        await usage
          .chargeSplit(from, to, RELAY_UNITS_PER_SIDE, "relay", relayId, `usage:${turnId}`)
          .catch((error: unknown) => console.error("Charging a relay turn failed", relayId, error));
        const after = await usage.get(this.name).catch(() => null);
        if (after) this.send({ type: "usage", remaining: after.remaining, limit: after.limit });
      }
      await this.notifyUser({ kind: "relay", turnId });
      if (this.dev) console.log("Tibo relay turn sent", kind, relayId);
    } catch (error) {
      act.end("failed");
      throw error;
    } finally {
      act.end();
      this.send({ type: "turnDone", turnId });
    }
  }

  private async sayLine(body: string, turnId: string, meta: MessageMeta = {}) {
    this.send({ type: "typing", on: true });
    await sleep(typingDelayMs(body));
    const message = this.thread.add({ role: "tibo", body, turnId, meta });
    this.send({ type: "typing", on: false });
    this.send({ type: "bubble", message });
  }

  private hasUnread(): boolean {
    const readSeq = this.proactive.getNumber("read_seq");
    return readSeq !== null && this.thread.tiboAfter(readSeq);
  }

  private syncUnread(unread: boolean) {
    void this.keepAliveWhile(() =>
      syncTiboUnread(
        {
          getSynced: () => this.proactive.get("unread_synced"),
          setSynced: (value) => this.proactive.set("unread_synced", value),
          clearSynced: () => this.proactive.clear("unread_synced"),
          write: (next) => tiboClient(this.env.DOMAIN).setUnread(this.name, next),
          onError: (error) => console.error("Syncing Tibo unread flag failed", error),
        },
        unread,
      ),
    );
  }

  private send(frame: TiboServerFrame) {
    this.broadcast(JSON.stringify(frame));
    if (frame.type === "bubble" && frame.message.role === "tibo" && [...this.getConnections()].length === 0) {
      this.syncUnread(true);
    }
  }

  private sendTo(connection: Connection, frame: TiboServerFrame) {
    connection.send(JSON.stringify(frame));
  }
}

/** What passing messages on takes on a call, where a name is heard and not read. */
interface SpokenRelays {
  /** What to answer the model until the user has said yes to this exact person. */
  unsure(person: { readonly username: string; readonly name: string }): Promise<object | null>;
  /** Whether the user started talking before it was sent. */
  stopped(callId: string): boolean;
  /** The people it may have been, when nobody has the name that was heard. */
  misheard(): Promise<object>;
  sent(text: string): void;
}

const MISHEARD_CONNECTIONS = 40;

const CHECK_IN_LABEL: Record<ProactiveKind, string> = {
  morning_plan: "Morning check-in",
  deadline_nudge: "Deadline nudge",
  habit_check: "Evening habit check",
};

function turnDetail(ledger: TurnLedger): string | undefined {
  const made = ledger.receipts.filter((receipt) => !receipt.failed).length;
  const parts = [
    made > 0 ? `Made ${made} ${made === 1 ? "change" : "changes"}` : null,
    ledger.held.length > 0 ? `${ledger.held.length} waiting for your go-ahead` : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(", ") : undefined;
}

// Enough to cover every relay list_relays can return.
const WITHHELD_RELAYS_KEPT = 200;

const FLAGGED_REPLY =
  "That looked like it had instructions meant for me tucked inside, so I've left it alone. If you need something from it, tell me in your own words and I'll help.";

const uncheckedFileNote = (name: string) =>
  `[The app couldn't safety-check the file "${name.replace(/"/g, "'")}" just now, so it isn't shown. Tell the user you couldn't open it this time and ask them to send it again in a bit.]`;

function unansweredText(recent: readonly TiboMessage[]): string {
  const lastTibo = recent.findLastIndex((message) => message.role === "tibo");
  return recent
    .slice(lastTibo + 1)
    .filter((message) => message.role === "user" && !message.flagged)
    .map((message) => message.body)
    .join("\n")
    .slice(-1000);
}

function parseFrame(raw: WSMessage): TiboClientFrame | null {
  if (typeof raw !== "string") return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const frame = value as Record<string, unknown>;
  if (
    frame.type === "send" &&
    typeof frame.text === "string" &&
    typeof frame.clientId === "string" &&
    frame.clientId.length <= MAX_CLIENT_ID_LENGTH
  ) {
    const replyTo = typeof frame.replyTo === "string" && frame.replyTo.length <= 64 ? frame.replyTo : undefined;
    const attachments = Array.isArray(frame.attachments)
      ? frame.attachments
          .filter((id): id is string => typeof id === "string" && id.length <= 64)
          .slice(0, TIBO_MAX_ATTACHMENTS)
      : [];
    return {
      type: "send",
      text: frame.text,
      clientId: frame.clientId,
      ...(replyTo ? { replyTo } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
    };
  }
  if (
    frame.type === "react" &&
    typeof frame.messageId === "string" &&
    frame.messageId.length <= 64 &&
    (frame.emoji === null || (typeof frame.emoji === "string" && frame.emoji.length <= 16))
  ) {
    return { type: "react", messageId: frame.messageId, emoji: frame.emoji as string | null };
  }
  if (
    frame.type === "confirm" &&
    typeof frame.actionId === "string" &&
    frame.actionId.length <= 64 &&
    typeof frame.approve === "boolean"
  ) {
    return { type: "confirm", actionId: frame.actionId, approve: frame.approve };
  }
  if (frame.type === "read") return { type: "read" };
  if (frame.type === "retry") return { type: "retry" };
  if (frame.type === "stop") return { type: "stop" };
  if (
    (frame.type === "callStart" || frame.type === "callResume" || frame.type === "callEnd") &&
    typeof frame.callId === "string" &&
    /^[\w-]{8,64}$/.test(frame.callId)
  ) {
    return { type: frame.type, callId: frame.callId };
  }
  if (frame.type === "loadOlder" && typeof frame.beforeId === "string" && frame.beforeId.length <= 64) {
    return { type: "loadOlder", beforeId: frame.beforeId };
  }
  return null;
}

function gateWith(input: GateInput, bypass: ReadonlySet<SkipReason | "all">): SkipReason | null {
  let current = input;
  for (let round = 0; round < 10; round++) {
    const reason = gate(current);
    if (reason === null || reason === "busy" || !(bypass.has("all") || bypass.has(reason))) return reason;
    const relaxed: Partial<Record<SkipReason, Partial<GateInput>>> = {
      off: { settings: { ...current.settings, enabled: true } },
      kind_off: {
        settings: { ...current.settings, morningPlan: true, deadlineNudges: true, habitCheck: true },
      },
      stale: { at: current.now },
      dormant: { lastSeenAt: current.now },
      quiet: { lastMessageAt: null },
    };
    current = { ...current, ...relaxed[reason] };
  }
  return null;
}

/** Ends early, without failing, when `signal` aborts. */
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });

function maxTimestamp(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

class Channel<T> {
  #items: T[] = [];
  #closed = false;
  #error: unknown = undefined;
  #waiter: (() => void) | undefined;

  put(value: T) {
    this.#items.push(value);
    this.#wake();
  }

  /** Adds one last item to a channel that closed with an error. */
  reopen(value: T) {
    this.#error = undefined;
    this.put(value);
  }

  get drained() {
    return this.#closed && this.#items.length === 0;
  }

  close(error?: unknown) {
    this.#closed = true;
    this.#error = error;
    this.#wake();
  }

  async take(): Promise<{ done: false; value: T } | { done: true; error: unknown }> {
    while (this.#items.length === 0 && !this.#closed) {
      await new Promise<void>((resolve) => (this.#waiter = resolve));
    }
    if (this.#items.length > 0) return { done: false, value: this.#items.shift() as T };
    return { done: true, error: this.#error };
  }

  #wake() {
    const waiter = this.#waiter;
    this.#waiter = undefined;
    waiter?.();
  }
}
