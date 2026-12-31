/// <reference types="@cloudflare/workers-types" />

import { createGoogle } from "@ai-sdk/google";
import type {
  Experimental_RealtimeModelV4ClientEvent as ClientEvent,
  Experimental_RealtimeModelV4ServerEvent as ServerEvent,
  Experimental_RealtimeModelV4ToolDefinition as ToolDefinition,
} from "@ai-sdk/provider";
import { CALL_MODEL } from "../domain/core/ai-models.ts";
import { TIBO_VOICE_RATE } from "./protocol.ts";

const OPEN_TIMEOUT_MS = 12_000;

export interface LiveEnv {
  readonly AI_ACCOUNT_ID: string;
  readonly AI_GATEWAY_ID: string;
  /** A token that may only run models through the stage's gateway. Empty until it's set up. */
  readonly AI_GATEWAY_TOKEN: string;
}

/**
 * Opens the socket the way the model's page says to (developers.cloudflare.com/ai/models/google/gemini-live-1):
 * AI Gateway's REST API, on the stage's gateway and our stored key. The `AI` binding and `createAI` have no
 * documented way to reach a live model yet, which is why calls need a token when nothing else does.
 */
async function openSocket(env: LiveEnv, userId: string): Promise<WebSocket> {
  if (!env.AI_GATEWAY_TOKEN) throw new Error("AI_GATEWAY_TOKEN isn't set, so calls can't connect");
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${env.AI_ACCOUNT_ID}/ai/run?model=${CALL_MODEL.id}`,
    {
      headers: {
        Authorization: `Bearer ${env.AI_GATEWAY_TOKEN}`,
        Upgrade: "websocket",
        "cf-aig-gateway-id": env.AI_GATEWAY_ID,
        "cf-aig-metadata": JSON.stringify({ userId, purpose: "call" }),
        // A missing key is an error instead of Unified Billing.
        "cf-aig-no-wholesale": "true",
      },
    },
  );
  if (!response.webSocket) {
    throw new Error(`The live model didn't pick up (${response.status}): ${(await response.text()).slice(0, 300)}`);
  }
  return response.webSocket;
}

export interface LiveOptions {
  readonly userId: string;
  readonly instructions: string;
  readonly tools: readonly ToolDefinition[];
  /** Carries on an earlier session. */
  readonly handle: string | null;
  readonly onEvent: (event: ServerEvent) => void;
  /** Only when the other side closed it. */
  readonly onClose: (reason: string) => void;
}

/** One connection to the live model. */
export class LiveSession {
  readonly #model = createGoogle({ apiKey: "gateway" }).experimental_realtime(CALL_MODEL.requestModel);
  #closed = false;
  #lastSentAt = Date.now();

  private constructor(private readonly socket: WebSocket) {}

  static async open(env: LiveEnv, options: LiveOptions): Promise<LiveSession> {
    const socket = await openSocket(env, options.userId);
    socket.binaryType = "arraybuffer";
    socket.accept();
    const session = new LiveSession(socket);
    try {
      await session.#start(options);
    } catch (error) {
      session.close();
      throw error;
    }
    return session;
  }

  async #start({ instructions, tools, handle, onEvent, onClose }: LiveOptions) {
    const parse = this.#model.createServerEventParser?.() ?? ((raw: unknown) => this.#model.parseServerEvent(raw));
    let ready = false;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("The live model took too long to pick up")), OPEN_TIMEOUT_MS);
      this.socket.addEventListener("message", ({ data }) => {
        if (this.#closed) return;
        try {
          const text = typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer);
          const events = parse(JSON.parse(text));
          for (const event of Array.isArray(events) ? events : [events]) {
            if (event.type === "session-created") {
              ready = true;
              clearTimeout(timer);
              resolve();
            } else onEvent(event);
          }
        } catch (error) {
          console.error("Reading from the live model failed", error);
        }
      });
      const gone = (reason: string) => {
        clearTimeout(timer);
        if (this.#closed) return;
        this.#closed = true;
        if (ready) onClose(reason);
        else reject(new Error(`The live model hung up: ${reason}`));
      };
      this.socket.addEventListener("close", ({ code, reason }) => gone(`${code} ${reason}`));
      this.socket.addEventListener("error", () => gone("socket error"));
      void this.#send({
        type: "session-update",
        config: {
          instructions,
          voice: CALL_MODEL.voice,
          outputModalities: ["audio"],
          inputAudioFormat: { type: "audio/pcm", rate: TIBO_VOICE_RATE },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          tools: [...tools],
          providerOptions: {
            google: { thinkingConfig: { thinkingLevel: "MINIMAL" }, defaultToolBehavior: "BLOCKING" },
            contextWindowCompression: { slidingWindow: {} },
            sessionResumption: handle ? { handle } : {},
          },
        },
      });
    });
  }

  async #send(event: ClientEvent) {
    const message = await this.#model.serializeClientEvent(event);
    if (this.#closed || message == null) return;
    this.#lastSentAt = Date.now();
    this.socket.send(JSON.stringify(message));
  }

  /** The model hangs up when it hears nothing at all for two minutes. */
  get quietMs() {
    return Date.now() - this.#lastSentAt;
  }

  audio(sound: Uint8Array) {
    void this.#send({ type: "input-audio-append", audio: toBase64(sound) });
  }

  /** The microphone went quiet, so what was heard so far is complete. */
  audioPaused() {
    void this.#send({ type: "input-audio-commit" });
  }

  note(text: string) {
    void this.#send({
      type: "conversation-item-create",
      item: { type: "text-message", role: "user", text: `[App note: ${text}]` },
    });
  }

  answer(callId: string, name: string, output: unknown) {
    void this.#send({
      type: "conversation-item-create",
      item: { type: "function-call-output", callId, name, output: JSON.stringify(output ?? null) },
    });
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.socket.close(1000, "done");
    } catch {
      // It was already gone.
    }
  }
}

const toBase64 = (bytes: Uint8Array) => {
  let binary = "";
  for (let start = 0; start < bytes.length; start += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  }
  return btoa(binary);
};

export const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
