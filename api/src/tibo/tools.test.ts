import { describe, expect, test } from "bun:test";
import type { DomainResult } from "../domain-client.ts";
import { BULK_LIMIT, TurnLedger } from "./actions.ts";
import { type ToolRuntime, tiboTools } from "./tools.ts";

function setup(answer: (title: string) => DomainResult = (title) => ({ ok: true, value: { id: title, title } })) {
  const made: string[] = [];
  const ledger = new TurnLedger();
  const tools = tiboTools({
    domain: {
      run: async (_user: string, _rpc: string, payload: { name: string }) => {
        await Bun.sleep(1);
        made.push(payload.name);
        return answer(payload.name);
      },
    },
    userId: "u",
    timeZone: "UTC",
    today: "2026-12-26",
    ledger,
    confirmPending: null,
    log: { key: (callId: string) => callId, intend: () => {} },
  } as unknown as ToolRuntime);
  const create = (name: string) =>
    tools.create_tag!.execute!({ name, color: "blue" } as never, { toolCallId: name } as never) as Promise<{
      status?: string;
    }>;
  return { ledger, made, create };
}

describe("the limit on changes in one reply", () => {
  test("holds the ones past it when they're all asked for at once", async () => {
    const { ledger, made, create } = setup();
    const answers = await Promise.all(["a", "b", "c", "d", "e"].map(create));
    expect(made).toEqual(["a", "b", "c"]);
    expect(answers.map((answer) => answer.status)).toEqual([
      ...Array(BULK_LIMIT).fill("done"),
      "needs_confirmation",
      "needs_confirmation",
    ]);
    expect(ledger.held.map((call) => call.item?.title)).toEqual(["d", "e"]);
  });

  test("holds them one after another too", async () => {
    const { ledger, made, create } = setup();
    for (const name of ["a", "b", "c", "d"]) await create(name);
    expect(made).toEqual(["a", "b", "c"]);
    expect(ledger.held).toHaveLength(1);
  });

  test("a change that failed gives its place back", async () => {
    const { made, ledger, create } = setup((name) =>
      name === "a" ? { ok: false, error: { tag: "No", message: "No" } } : { ok: true, value: { id: name } },
    );
    for (const name of ["a", "b", "c", "d"]) await create(name);
    expect(made).toEqual(["a", "b", "c", "d"]);
    expect(ledger.held).toHaveLength(0);
  });
});
