import { describe, expect, test } from "bun:test";
import type { Person } from "@dueboard/api/rpc";
import { insertMention, matchPeople, rehypeMentions, splitMentions, typedMention } from "./mentions.ts";

const known = (username: string) => ["bea.k", "alex"].includes(username);
const person = (username: string, name: string) => ({ username, name, image: null }) as unknown as Person;

describe("splitMentions", () => {
  test("finds known usernames, whatever their case, without the full stop after them", () => {
    expect(splitMentions("Ask @Bea.K. Or @alex?", known)).toEqual([
      { text: "Ask ", start: 0 },
      { text: "@Bea.K", start: 4, username: "bea.k" },
      { text: ". Or ", start: 10 },
      { text: "@alex", start: 15, username: "alex" },
      { text: "?", start: 20 },
    ]);
  });

  test("leaves strangers, emails and links as text", () => {
    for (const text of ["@nobody", "me@alex.com", "x.com/@alex"]) {
      expect(splitMentions(text, known)).toEqual([{ text, start: 0 }]);
    }
  });
});

describe("typedMention", () => {
  test("follows the @ at the caret", () => {
    expect(typedMention("ask @", 5)).toEqual({ start: 4, query: "" });
    expect(typedMention("ask @Be if", 7)).toEqual({ start: 4, query: "be" });
  });

  test("is off outside a mention and in emails", () => {
    expect(typedMention("ask @bea if", 11)).toBeNull();
    expect(typedMention("me@al", 5)).toBeNull();
  });
});

test("people match on username first, then any part of their name", () => {
  const people = [person("zoe", "Bea Lund"), person("bea.k", "Beatrice Kim"), person("alex", "Alex Kim")];
  expect(matchPeople(people, "be").map((p) => p.username)).toEqual(["bea.k", "zoe"]);
  expect(matchPeople(people, "kim").map((p) => p.username)).toEqual(["bea.k", "alex"]);
});

test("choosing someone replaces what was typed and leaves one space after it", () => {
  expect(insertMention("ask @be", { start: 4, query: "be" }, "bea.k")).toEqual({ text: "ask @bea.k ", caret: 11 });
  expect(insertMention("ask @be if", { start: 4, query: "be" }, "bea.k")).toEqual({
    text: "ask @bea.k if",
    caret: 11,
  });
});

test("markdown mentions skip code and links", () => {
  const text = (value: string) => ({ type: "text", value });
  const tree = {
    type: "root",
    children: [
      { type: "element", tagName: "p", children: [text("hi @alex")] },
      { type: "element", tagName: "code", children: [text("@alex")] },
    ],
  };
  rehypeMentions()(tree);
  expect(tree.children[0]!.children).toEqual([
    text("hi "),
    { type: "element", tagName: "mention", properties: { username: "alex" }, children: [text("@alex")] },
  ] as never);
  expect(tree.children[1]!.children).toEqual([text("@alex")]);
});
