import type { Person } from "@dueboard/api/rpc";

/** Not after a letter, dot or slash, so email addresses and links stay plain text. */
const HANDLE = /(?<![\w@./])@([a-z0-9_.]{3,})/gi;
const TYPED = /(?<![\w@./])@([a-z0-9_.]*)$/i;
const MENU_MAX = 6;

export interface MentionPart {
  readonly text: string;
  readonly start: number;
  /** Set when the part is an @username, in lower case. */
  readonly username?: string;
}

/** Splits text into plain parts and the @usernames `known` accepts. */
export function splitMentions(text: string, known: (username: string) => boolean): MentionPart[] {
  const parts: MentionPart[] = [];
  let end = 0;
  for (const match of text.matchAll(HANDLE)) {
    // "Ask @bea." ends the sentence, not the username.
    const handle = match[1]!.replace(/\.+$/, "");
    const username = handle.toLowerCase();
    if (!known(username)) continue;
    if (match.index > end) parts.push({ text: text.slice(end, match.index), start: end });
    parts.push({ text: `@${handle}`, start: match.index, username });
    end = match.index + handle.length + 1;
  }
  if (end < text.length) parts.push({ text: text.slice(end), start: end });
  return parts;
}

/** The @ being typed at the caret, and what follows it so far. */
export function typedMention(text: string, caret: number): { start: number; query: string } | null {
  const match = TYPED.exec(text.slice(0, caret));
  return match ? { start: match.index, query: match[1]!.toLowerCase() } : null;
}

/** People whose username, or any part of their name, starts with what was typed. Usernames come first. */
export function matchPeople(people: readonly Person[], query: string): Person[] {
  const byUsername = people.filter((person) => person.username.toLowerCase().startsWith(query));
  const byName = people.filter(
    (person) =>
      !byUsername.includes(person) &&
      person.name
        .toLowerCase()
        .split(/\s+/)
        .some((word) => word.startsWith(query)),
  );
  return [...byUsername, ...byName].slice(0, MENU_MAX);
}

/** Swaps the @ being typed for the chosen username, and says where the caret goes. */
export function insertMention(
  text: string,
  typed: { start: number; query: string },
  username: string,
): { text: string; caret: number } {
  const rest = text.slice(typed.start + 1 + typed.query.length).replace(/^[a-z0-9_.]+/i, "");
  const before = `${text.slice(0, typed.start)}@${username}`;
  return { text: `${before}${/^\s/.test(rest) ? "" : " "}${rest}`, caret: before.length + 1 };
}

type HastNode = {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

const LEFT_ALONE = new Set(["code", "pre", "a"]);

/** Turns @usernames in rendered markdown into `mention` elements; code and links are left alone. */
export function rehypeMentions() {
  const walk = (node: HastNode) => {
    if (!node.children || LEFT_ALONE.has(node.tagName ?? "")) return;
    node.children = node.children.flatMap((child): HastNode[] => {
      if (child.type !== "text" || !child.value?.includes("@")) {
        walk(child);
        return [child];
      }
      return splitMentions(child.value, () => true).map(({ text, username }) =>
        username
          ? {
              type: "element",
              tagName: "mention",
              properties: { username },
              children: [{ type: "text", value: text }],
            }
          : { type: "text", value: text },
      );
    });
  };
  return walk;
}
