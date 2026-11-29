// Google's OpenAI-compatible endpoint differs from OpenAI's chat format in three ways the AI SDK trips on:
// streamed tool calls arrive whole but without `index`; each call carries a thought signature in
// `extra_content.google` that must go back with that call on the next step, or Gemini rejects the request;
// and it refuses OpenAI's `file` content part, but reads a PDF sent as a data URL in an `image_url` part.

export const SKIP_SIGNATURE = "skip_thought_signature_validator";

export type Signatures = Map<string, string>;

interface ToolCallChunk {
  index?: number;
  id?: string;
  extra_content?: { google?: { thought_signature?: string } };
}

interface ChatChunk {
  choices?: { delta?: { tool_calls?: ToolCallChunk[] }; finish_reason?: string | null }[];
}

interface OutgoingToolCall {
  id?: string;
  extra_content?: unknown;
}

interface OutgoingPart {
  type?: string;
  file?: { file_data?: string };
  image_url?: { url: string };
}

interface OutgoingMessage {
  role?: string;
  content?: string | OutgoingPart[];
  tool_calls?: OutgoingToolCall[];
}

const asImageUrl = (part: OutgoingPart): OutgoingPart =>
  part.type === "file" && part.file?.file_data ? { type: "image_url", image_url: { url: part.file.file_data } } : part;

export function prepareRequest(body: string, signatures: Signatures): string {
  const parsed = JSON.parse(body) as { messages?: OutgoingMessage[] };
  for (const message of parsed.messages ?? []) {
    if (Array.isArray(message.content)) message.content = message.content.map(asImageUrl);
    if (message.role !== "assistant" || !message.tool_calls) continue;
    message.tool_calls.forEach((call, position) => {
      const signature = call.id ? signatures.get(call.id) : undefined;
      if (signature) call.extra_content = { google: { thought_signature: signature } };
      else if (position === 0) call.extra_content = { google: { thought_signature: SKIP_SIGNATURE } };
    });
  }
  return JSON.stringify(parsed);
}

export function fixChunk(chunk: ChatChunk, signatures: Signatures, indexes: Map<string, number>): ChatChunk {
  for (const choice of chunk.choices ?? []) {
    for (const call of choice.delta?.tool_calls ?? []) {
      const signature = call.extra_content?.google?.thought_signature;
      if (call.id && signature) signatures.set(call.id, signature);
      if (call.index !== undefined) continue;
      const known = call.id ? indexes.get(call.id) : undefined;
      call.index = known ?? indexes.size;
      if (known === undefined) indexes.set(call.id ?? `#${call.index}`, call.index);
    }
    if (choice.finish_reason === "stop" && indexes.size > 0) choice.finish_reason = "tool_calls";
  }
  return chunk;
}

export function fixLine(line: string, signatures: Signatures, indexes: Map<string, number>): string {
  if (!line.startsWith("data:")) return line;
  const data = line.slice(5).trim();
  if (data === "" || data === "[DONE]") return line;
  try {
    return `data: ${JSON.stringify(fixChunk(JSON.parse(data) as ChatChunk, signatures, indexes))}`;
  } catch {
    return line;
  }
}

export function fixStream(response: Response, signatures: Signatures): Response {
  if (!response.ok || !response.body) return response;
  if (!(response.headers.get("content-type") ?? "").includes("text/event-stream")) return response;
  const indexes = new Map<string, number>();
  let buffered = "";
  const lines = new TransformStream<string, string>({
    transform(text, controller) {
      buffered += text;
      const parts = buffered.split("\n");
      buffered = parts.pop() ?? "";
      for (const part of parts) controller.enqueue(`${fixLine(part, signatures, indexes)}\n`);
    },
    flush(controller) {
      if (buffered) controller.enqueue(fixLine(buffered, signatures, indexes));
    },
  });
  const body = response.body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(lines)
    .pipeThrough(new TextEncoderStream());
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
