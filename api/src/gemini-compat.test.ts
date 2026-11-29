import { describe, expect, test } from "bun:test";
import { fixChunk, fixStream, prepareRequest, type Signatures, SKIP_SIGNATURE } from "./gemini-compat.ts";

const toolChunk = (id: string, signature?: string) => ({
  choices: [
    {
      delta: {
        tool_calls: [
          {
            id,
            type: "function",
            function: { name: "current_time", arguments: "{}" },
            ...(signature ? { extra_content: { google: { thought_signature: signature } } } : {}),
          },
        ],
      },
      finish_reason: null as string | null,
    },
  ],
});

describe("Gemini chat compatibility", () => {
  test("numbers whole tool calls that arrive without an index, one index per call", () => {
    const signatures: Signatures = new Map();
    const indexes = new Map<string, number>();
    const first = fixChunk(toolChunk("a", "sig-a"), signatures, indexes);
    const second = fixChunk(toolChunk("b"), signatures, indexes);
    expect(first.choices?.[0]?.delta?.tool_calls?.[0]?.index).toBe(0);
    expect(second.choices?.[0]?.delta?.tool_calls?.[0]?.index).toBe(1);
    expect(signatures.get("a")).toBe("sig-a");
    expect(signatures.has("b")).toBe(false);
  });

  test("reports a step that called tools as tool_calls, not stop", () => {
    const indexes = new Map<string, number>();
    fixChunk(toolChunk("a"), new Map(), indexes);
    const done = fixChunk({ choices: [{ finish_reason: "stop" }] }, new Map(), indexes);
    expect(done.choices?.[0]?.finish_reason).toBe("tool_calls");
    const plain = fixChunk({ choices: [{ finish_reason: "stop" }] }, new Map(), new Map());
    expect(plain.choices?.[0]?.finish_reason).toBe("stop");
  });

  test("sends each call's thought signature back, and a skip marker when the first has none", () => {
    const signatures: Signatures = new Map([["a", "sig-a"]]);
    const body = JSON.stringify({
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", tool_calls: [{ id: "a" }, { id: "b" }] },
        { role: "assistant", tool_calls: [{ id: "c" }] },
      ],
    });
    const sent = JSON.parse(prepareRequest(body, signatures)) as {
      messages: { tool_calls?: { extra_content?: unknown }[] }[];
    };
    expect(sent.messages[1]?.tool_calls?.[0]?.extra_content).toEqual({ google: { thought_signature: "sig-a" } });
    expect(sent.messages[1]?.tool_calls?.[1]?.extra_content).toBeUndefined();
    expect(sent.messages[2]?.tool_calls?.[0]?.extra_content).toEqual({ google: { thought_signature: SKIP_SIGNATURE } });
  });

  test("sends PDF file parts as data URLs, which Gemini reads natively", () => {
    const body = JSON.stringify({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "read this" },
            { type: "file", file: { filename: "a.pdf", file_data: "data:application/pdf;base64,JVBERi0=" } },
          ],
        },
      ],
    });
    const sent = JSON.parse(prepareRequest(body, new Map())) as { messages: { content: unknown[] }[] };
    expect(sent.messages[0]?.content).toEqual([
      { type: "text", text: "read this" },
      { type: "image_url", image_url: { url: "data:application/pdf;base64,JVBERi0=" } },
    ]);
  });

  test("rewrites a streamed answer split across reads", async () => {
    const lines = `data: ${JSON.stringify(toolChunk("a", "sig-a"))}\n\ndata: [DONE]\n\n`;
    const cut = Math.floor(lines.length / 2);
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(lines.slice(0, cut)));
        controller.enqueue(new TextEncoder().encode(lines.slice(cut)));
        controller.close();
      },
    });
    const signatures: Signatures = new Map();
    const fixed = fixStream(new Response(source, { headers: { "content-type": "text/event-stream" } }), signatures);
    const text = await fixed.text();
    const data = text.split("\n").find((line) => line.startsWith("data: {"))!;
    expect(JSON.parse(data.slice(6)).choices[0].delta.tool_calls[0].index).toBe(0);
    expect(text).toContain("data: [DONE]");
    expect(signatures.get("a")).toBe("sig-a");
  });
});
