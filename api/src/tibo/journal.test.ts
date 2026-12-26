import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { ToolSet } from "ai";
import { type DomainCall, recoveredReceipt, TurnLedger } from "./actions.ts";
import { CARRY_ON, canResume, journaled, MAX_RESUMES, RESUME_WITHIN_MS, TurnJournal } from "./journal.ts";
import { MemoryRefs } from "./recall.ts";

function setup() {
  const db = new Database(":memory:");
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      if (query.includes("CREATE TABLE")) {
        db.exec(query);
        return { toArray: () => [] };
      }
      const rows = db.query(query).all(...(bindings as never[]));
      return { toArray: () => rows, one: () => rows[0] };
    },
  } as unknown as SqlStorage;
  const journal = new TurnJournal(sql);
  journal.migrate();
  return journal;
}

const call: DomainCall = {
  rpc: "CreateTask",
  payload: { title: "Call mom" },
  summary: "Create task: Call mom",
  done: "Created task: Call mom",
  keys: ["tasks"],
  verb: "Created",
  item: { kind: "task", title: "Call mom" },
};

describe("a turn cut off by a restart", () => {
  test("stays open until it's closed, and opening it again keeps what it saved", () => {
    const journal = setup();
    const log = journal.open("t1", "reply", undefined, 1000);
    log.say(1, "Hey!");
    journal.open("t1", "reply", undefined, 9000);
    expect(journal.cutOff()).toMatchObject([
      { id: "t1", kind: "reply", stage: "running", startedAt: 1000, resumes: 0 },
    ]);
    expect(journal.open("t1", "reply").bubbles()).toMatchObject([{ step: 1, said: "Hey!" }]);
    log.close();
    expect(journal.cutOff()).toEqual([]);
    expect(journal.open("t1", "reply").begun).toBe(false);
  });

  test("is picked up a few times, and only while it's fresh", () => {
    const journal = setup();
    journal.open("t1", "reply", undefined, 1000);
    const turn = () => journal.cutOff()[0]!;
    for (let i = 0; i < MAX_RESUMES; i += 1) {
      expect(canResume(turn(), 2000)).toBe(true);
      journal.resume("t1");
    }
    expect(canResume(turn(), 2000)).toBe(false);
    expect(canResume({ ...turn(), resumes: 0 }, 1000 + RESUME_WITHIN_MS)).toBe(false);
  });

  test("carries on after whole steps with what the cut-off one got done", () => {
    const log = setup().open("t1", "reply");
    const ledger = new TurnLedger();
    log.say(1, "One sec.");
    log.start("c0", "list_tasks", {});
    log.finished("c0", { tasks: [] }, ledger, []);
    log.checkpoint([{ role: "assistant", content: "One sec." }], 1, ledger, []);
    log.say(2, "Adding it.");
    log.start("c1", "create_task", { title: "Call mom" });
    log.signed("c1", "create_task", { title: "Call mom" }, { google: { thoughtSignature: "s" } });
    log.intend("c1", { kind: "domain", call });
    expect(log.tools()).toMatchObject([{ callId: "c1", finished: false, intent: { kind: "domain", call } }]);
    log.finished("c1", { status: "done" }, ledger, []);
    expect(log.messages()).toEqual([
      { role: "assistant", content: "One sec." },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Adding it." },
          {
            type: "tool-call",
            toolCallId: "c1",
            toolName: "create_task",
            input: { title: "Call mom" },
            providerOptions: { google: { thoughtSignature: "s" } },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "c1",
            toolName: "create_task",
            output: { type: "json", value: { status: "done" } },
          },
        ],
      },
    ]);
    expect(log.stepsTaken).toBe(2);
  });

  test("a cut-off answer ends with a note, since a model can't go on from its own words", () => {
    const log = setup().open("t1", "reply");
    log.checkpoint([], 0, new TurnLedger(), []);
    expect(log.messages()).toEqual([]);
    expect(log.stepsTaken).toBe(0);
    log.say(1, "First,");
    expect(log.messages().at(-1)).toEqual({ role: "user", content: CARRY_ON });
  });

  test("a call the stream tells of late isn't taken for one still running", () => {
    const log = setup().open("t1", "reply");
    log.start("c1", "list_tasks", {});
    log.finished("c1", {}, new TurnLedger(), []);
    log.checkpoint([], 1, new TurnLedger(), []);
    log.signed("c1", "list_tasks", {}, { google: {} });
    expect(log.tools()).toEqual([]);
  });
});

describe("journaled tools", () => {
  test("are saved before they run and after they answer, failures too", async () => {
    const log = setup().open("t1", "reply");
    const ledger = new TurnLedger();
    let during: unknown;
    const tools = journaled(
      {
        works: {
          execute: async () => {
            during = log.tools()[0];
            ledger.record({ text: "Did it" }, ["tasks"], "c1");
            return { status: "done" };
          },
        },
        breaks: {
          execute: async () => {
            throw new Error("no");
          },
        },
      } as unknown as ToolSet,
      log,
      ledger,
      () => ["mem1"],
    );
    await tools.works!.execute!({ a: 1 } as never, { toolCallId: "c1" } as never);
    await expect(tools.breaks!.execute!({} as never, { toolCallId: "c2" } as never)).rejects.toThrow("no");
    expect(during).toMatchObject({ name: "works", input: { a: 1 }, finished: false });
    expect(log.tools().map(({ callId, finished }) => [callId, finished])).toEqual([
      ["c1", true],
      ["c2", true],
    ]);
    expect(new TurnLedger(log.ledger()).receipts).toEqual([{ text: "Did it" }]);
    expect(log.refs()).toEqual(["mem1"]);
  });
});

test("a change is held while the user's newer message waits, and nothing of it is saved", async () => {
  const log = setup().open("t1", "reply");
  let waiting = true;
  log.hold = () => (waiting ? "Read it first" : null);
  const tools = {
    change: {
      execute: async (_input: unknown, { toolCallId }: { toolCallId: string }) => {
        log.intend(toolCallId, { kind: "domain", call });
        return "made";
      },
    },
  } as unknown as ToolSet;
  const { change } = journaled(tools, log, new TurnLedger(), () => []);
  const make = (toolCallId: string) => change!.execute!({} as never, { toolCallId } as never);
  expect(await make("a")).toEqual({ error: "Read it first" });
  waiting = false;
  expect(await make("b")).toBe("made");
  expect(log.tools().map((tool) => [tool.callId, tool.finished, Boolean(tool.intent)])).toEqual([
    ["a", true, false],
    ["b", true, true],
  ]);
});

test("a turn that took in a message on its first step isn't started over", () => {
  const log = setup().open("t1", "reply");
  log.checkpoint([], 0, new TurnLedger(), []);
  expect(log.begun).toBe(false);
  log.checkpoint([{ role: "user", content: "Actually, Friday" }], 0, new TurnLedger(), []);
  expect(log.begun).toBe(true);
});

describe("a stopped turn", () => {
  const start = (tools: Record<string, (id: string) => Promise<unknown>>) => {
    const log = setup().open("t1", "reply");
    const set = Object.fromEntries(
      Object.entries(tools).map(([name, run]) => [
        name,
        { execute: (_input: unknown, { toolCallId }: { toolCallId: string }) => run(toolCallId) },
      ]),
    ) as unknown as ToolSet;
    const wrapped = journaled(set, log, new TurnLedger(), () => []);
    const call = (name: string) =>
      Promise.resolve(wrapped[name]!.execute!({} as never, { toolCallId: name } as never)).catch(
        (error: Error) => error.message,
      );
    return { log, call };
  };

  test("waits for a change under way, but not for a slow read", async () => {
    const { log, call: run } = start({
      change: async (id) => {
        log.intend(id, { kind: "domain", call });
        await Bun.sleep(5);
        return "made";
      },
      read: () => new Promise(() => {}),
    });
    void run("read");
    void run("change");
    log.stop();
    await log.idle(true);
    expect(log.tools().map((tool) => [tool.name, tool.finished])).toEqual([
      ["read", false],
      ["change", true],
    ]);
  });

  test("lets no change start afterwards, and stays stopped", async () => {
    const { log, call: run } = start({
      change: async (id) => {
        await Bun.sleep(1);
        log.intend(id, { kind: "domain", call });
        return "made";
      },
    });
    const under = run("change");
    log.stop();
    expect(await under).toBe("The user stopped this reply");
    expect(await run("change")).toBe("The user stopped this reply");
    log.reach("written");
    expect(log.stage).toBe("stopped");
  });
});

test("a restored ledger doesn't record the same call twice, and keeps counting toward the bulk limit", () => {
  const ledger = new TurnLedger();
  ledger.record({ text: "a" }, ["tasks"], "c1");
  ledger.record({ text: "b" }, ["tasks"], "c2");
  ledger.readUntrusted = true;
  const restored = new TurnLedger(JSON.parse(JSON.stringify(ledger.save())));
  restored.record({ text: "a again" }, ["goals"], "c1");
  expect(restored.save()).toEqual(ledger.save());
  restored.record({ text: "c" }, ["tasks"], "c3");
  expect(restored.overBulkLimit).toBe(true);
});

test("a recovered receipt names its item from the answer when the call couldn't", () => {
  expect(recoveredReceipt(call, { id: "1", title: "Call mom" }).text).toBe("Created task: Call mom");
  const checkIn: DomainCall = {
    ...call,
    verb: "Checked in",
    done: "Checked in a habit",
    item: { kind: "habit", id: "h" },
  };
  expect(recoveredReceipt(checkIn, { habit: { title: "Read" } }).text).toBe("Checked in: Read");
});

test("memory refs come back with the same names", () => {
  const refs = new MemoryRefs();
  refs.ref("a");
  refs.ref("b");
  expect(new MemoryRefs(refs.save()).resolve(["m2", "m1"])).toEqual(["b", "a"]);
});
