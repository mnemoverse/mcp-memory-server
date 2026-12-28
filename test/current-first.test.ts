/**
 * 0.24.0: an entry marked as outdated prints the memory in force first, and a
 * text stands once per answer (src/render.ts, CHAINS).
 *
 * What core sends, and what these pin against it:
 *  - a read or feed item that a later write superseded carries
 *    `superseded_by`, and one that superseded others carries `supersedes`;
 *  - from a deployment that turns it on (core#1107), the superseded item also
 *    carries `current`: `{id, content, domain, created_at, occurred_at?,
 *    provenance?}` of the memory in force at the END of its chain. Without
 *    the switch, from an older service, or when a filter leaves that memory
 *    out, there is no `current`, and the entry prints as it did before, with
 *    the new word.
 *
 * An id alone says that a newer memory exists and nothing about what it says
 * (core#1105), so the text of the memory in force is printed first. A chain of
 * N checkpoints read with history carries the same `current` on N-1 items, so
 * the text is printed once and referred to after that.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  chainView,
  formatReadItem,
  formatRecentItem,
  formatRecentPage,
  structuredChainItem,
  type ReadItem,
} from "../src/render.js";
import { recentRequestBody } from "../src/requests.js";
import { DOMAIN_ESCAPE_LEGEND } from "../src/names.js";
import { MAX_RESULT_CHARS } from "../src/tools.js";
import { startMemoryServer, type Harness } from "./harness.js";

const READ = "POST /memory/read";
const RECENT = "POST /memory/recent";
const ROOMS = "GET /memory/rooms";
const FEEDBACK = "POST /memory/feedback";

/** A was superseded by B, B by C; C is in force. */
const A = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const B = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";
const C = "f47ac10b-58cc-4372-a567-0e02b2c3d479";

const NEW_TEXT = "The nightly reindex begins at 04:15 UTC.";
const OLD_TEXT = "The search reindex job starts at 23:40 UTC every night.";

/** `current` as core#1107 sends it, with a principal that must never print. */
const CURRENT = {
  id: C,
  content: NEW_TEXT,
  domain: "ops",
  created_at: "2026-06-18T04:15:00Z",
  provenance: {
    principal: "person@example.com",
    agent_name: "claude-code",
    client_env: "claude",
    is_external: false,
  },
};

const OUTDATED: ReadItem = {
  atom_id: A,
  content: OLD_TEXT,
  domain: "ops",
  concepts: ["reindex"],
  created_at: "2026-02-11T09:00:00Z",
  superseded_by: C,
  current: CURRENT,
};

const IN_FORCE: ReadItem = {
  atom_id: C,
  content: NEW_TEXT,
  domain: "ops",
  concepts: ["reindex"],
  created_at: "2026-06-18T04:15:00Z",
  supersedes: [A],
  provenance: CURRENT.provenance,
};

/** C itself, as a request made after D superseded it returns it: marked, with
 *  D in force. */
const D = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
const LATEST_TEXT = "The nightly reindex begins at 04:30 UTC.";
const MARKED: ReadItem = {
  ...IN_FORCE,
  superseded_by: D,
  current: { ...CURRENT, id: D, content: LATEST_TEXT, created_at: "2026-06-19T04:30:00Z" },
};

const count = (text: string, needle: string) => text.split(needle).length - 1;

describe("an entry marked as outdated, on its own", () => {
  it("prints the memory in force first, with its date and agent, then its own text under the mark", () => {
    expect(formatReadItem(OUTDATED, 0)).toBe(
      `1. Current version (id: ${C}) [by "claude-code"] · 2026-06-18 04:15Z: ${NEW_TEXT}\n` +
        `   superseded by ${C}, the current version above; this entry was in force from 2026-02-11 09:00Z until 2026-06-18 04:15Z: ` +
        `${OLD_TEXT} ("reindex") @"ops" · 2026-02-11 09:00Z\n` +
        `   id: ${A}`,
    );
  });

  it("never prints the human principal of the memory in force", () => {
    const text = formatReadItem(OUTDATED, 0) + formatRecentItem(OUTDATED, 0);
    expect(text).not.toContain("person@example.com");
  });

  it("prints no author tag when the memory in force has no agent name", () => {
    const line = formatReadItem({ ...OUTDATED, current: { ...CURRENT, provenance: undefined } }, 0);
    expect(line.split("\n")[0]).toBe(`1. Current version (id: ${C}) · 2026-06-18 04:15Z: ${NEW_TEXT}`);
  });

  it("labels the event date of the memory in force, as every entry's", () => {
    const line = formatReadItem(
      { ...OUTDATED, current: { ...CURRENT, occurred_at: "2026-06-17T00:00:00Z" } },
      0,
    );
    expect(line.split("\n")[0]).toBe(
      `1. Current version (id: ${C}) [by "claude-code"] · happened 2026-06-17 · saved 2026-06-18 04:15Z: ${NEW_TEXT}`,
    );
  });

  it("names the domain of the memory in force only when it differs from the entry's", () => {
    const same = formatReadItem(OUTDATED, 0).split("\n")[0];
    expect(same).not.toContain("@");
    const other = formatReadItem(
      { ...OUTDATED, current: { ...CURRENT, domain: "ops:archive" } },
      0,
    ).split("\n")[0];
    expect(other).toContain(`Current version (id: ${C}) @"ops:archive" [by "claude-code"]`);
    // "general" too: here no tag means "the same domain as the outdated entry".
    const moved = formatReadItem({ ...OUTDATED, current: { ...CURRENT, domain: "general" } }, 0).split("\n")[0];
    expect(moved).toContain(`Current version (id: ${C}) @"general" [by "claude-code"]`);
    const general = { ...OUTDATED, domain: "general", current: { ...CURRENT, domain: "general" } };
    expect(formatReadItem(general, 0).split("\n")[0]).not.toContain("@");
  });

  it("after several corrections names both the next revision and the one in force", () => {
    const line = formatReadItem({ ...OUTDATED, superseded_by: B }, 0);
    expect(line).toContain(
      `superseded by ${B}; the current version above is ${C}; this entry was in force from 2026-02-11 09:00Z until ${B} superseded it: ${OLD_TEXT}`,
    );
  });

  it("feed: the memory in force leads, and the entry's own dates open its text", () => {
    expect(formatRecentItem(OUTDATED, 1)).toBe(
      `2. Current version (id: ${C}) [by "claude-code"] · 2026-06-18 04:15Z: ${NEW_TEXT}\n` +
        `   superseded by ${C}, the current version above; this entry was in force from 2026-02-11 09:00Z until 2026-06-18 04:15Z: ` +
        `[2026-02-11 09:00Z] ${OLD_TEXT} ("reindex") @"ops"\n` +
        `   id: ${A}`,
    );
  });
});

describe("the time an outdated entry was in force (0.24.0)", () => {
  // A reader asked about the past takes "marked as outdated" for "wrong"
  // (mnemoverse-benchmarks#154), so the entry says when it was in force: from
  // when it was saved until the current version was, as memory_history does.
  const { current: _none, ...plain } = OUTDATED;
  const mark = (item: ReadItem) =>
    formatReadItem(item, 0).split("\n").find((l) => l.includes("superseded by"))!.trim();

  it("a direct replacement: from this entry's date until the current version's", () => {
    expect(mark(OUTDATED)).toBe(
      `superseded by ${C}, the current version above; this entry was in force from 2026-02-11 09:00Z until 2026-06-18 04:15Z: ` +
        `${OLD_TEXT} ("reindex") @"ops" · 2026-02-11 09:00Z`,
    );
  });

  it("event dates never make the period: they say when the thing happened", () => {
    const item: ReadItem = {
      ...OUTDATED,
      occurred_at: "2026-01-05T00:00:00Z",
      current: { ...CURRENT, occurred_at: "2026-06-01T08:30:00Z" },
    };
    expect(mark(item)).toBe(
      `superseded by ${C}, the current version above; this entry was in force from 2026-02-11 09:00Z until 2026-06-18 04:15Z: ` +
        `${OLD_TEXT} ("reindex") @"ops" · happened 2026-01-05 · saved 2026-02-11 09:00Z`,
    );
    expect(formatReadItem(item, 0)).toContain("happened 2026-06-01 08:30Z · saved 2026-06-18 04:15Z");
    // The same without a current version in the answer, and after several corrections.
    expect(mark({ ...plain, occurred_at: "2026-01-05T00:00:00Z" })).toContain("in force from 2026-02-11 09:00Z until that one was saved");
    expect(mark({ ...item, superseded_by: B })).toContain(`in force from 2026-02-11 09:00Z until ${B} superseded it:`);
  });

  it("two saves within one minute print no dates, not an empty period", () => {
    const item: ReadItem = { ...OUTDATED, created_at: "2026-06-18T04:15:02Z", current: { ...CURRENT, created_at: "2026-06-18T04:15:48Z" } };
    expect(mark(item)).toContain(
      `superseded by ${C}, the current version above; this entry was in force until the current version superseded it: ${OLD_TEXT}`,
    );
    // One minute further there is a period.
    expect(mark({ ...item, current: { ...CURRENT, created_at: "2026-06-18T04:16:00Z" } })).toContain(
      "in force from 2026-06-18 04:15Z until 2026-06-18 04:16Z:",
    );
  });

  it("a chain of three or more: until the next entry superseded it", () => {
    expect(mark({ ...OUTDATED, superseded_by: B })).toContain(
      `this entry was in force from 2026-02-11 09:00Z until ${B} superseded it: ${OLD_TEXT}`,
    );
  });

  it("no current version came: until the one that superseded it was saved", () => {
    expect(mark(plain)).toBe(
      `superseded by ${C}: this entry was in force from 2026-02-11 09:00Z until that one was saved`,
    );
  });

  it("an entry without a date says only how the period ended", () => {
    const { created_at: _c, ...undated } = OUTDATED;
    expect(mark(undated)).toContain(
      `superseded by ${C}, the current version above; this entry was in force until 2026-06-18 04:15Z: ${OLD_TEXT}`,
    );
    const { created_at: _d, ...undatedPlain } = plain;
    expect(mark(undatedPlain)).toBe(`superseded by ${C}: this entry was in force until that one was saved`);
    expect(mark({ ...undated, superseded_by: B })).toContain(
      `this entry was in force until ${B} superseded it: ${OLD_TEXT}`,
    );
  });

  it("a current version without a date: from this entry's date until it superseded it", () => {
    const { created_at: _c, ...undatedCurrent } = CURRENT;
    expect(mark({ ...OUTDATED, current: undatedCurrent })).toContain(
      "this entry was in force from 2026-02-11 09:00Z until the current version superseded it:",
    );
  });

  it("a start later than the end prints no dates", () => {
    const item: ReadItem = { ...OUTDATED, current: { ...CURRENT, created_at: "2026-01-01T00:00:00Z" } };
    const line = mark(item);
    expect(line).toContain(
      `superseded by ${C}, the current version above; this entry was in force until the current version superseded it: ${OLD_TEXT}`,
    );
    expect(line).not.toContain("from 2026");
  });

  it("never says the entry is wrong or marked as outdated", () => {
    for (const item of [OUTDATED, plain, { ...OUTDATED, superseded_by: B }]) {
      const text = formatReadItem(item, 0) + formatRecentItem(item, 0);
      expect(text).not.toMatch(/wrong|marked as outdated|incorrect/i);
    }
  });
});

describe("without `current`: an older service, the switch off, or a filter that leaves it out", () => {
  it("prints the entry as before, marked 'superseded by' under its id", () => {
    const { current: _none, ...plain } = OUTDATED;
    expect(formatReadItem(plain, 0)).toBe(
      `1. ${OLD_TEXT} ("reindex") @"ops" · 2026-02-11 09:00Z\n` +
        `   id: ${A}\n` +
        `   superseded by ${C}: this entry was in force from 2026-02-11 09:00Z until that one was saved`,
    );
    expect(formatRecentItem(plain, 0)).toBe(
      `1. [2026-02-11 09:00Z] ${OLD_TEXT} ("reindex") @"ops"\n` +
        `   id: ${A}\n` +
        `   superseded by ${C}: this entry was in force from 2026-02-11 09:00Z until that one was saved`,
    );
  });

  it("an item with no chain at all prints exactly as in 0.22", () => {
    const item = { atom_id: A, content: OLD_TEXT, domain: "ops", created_at: "2026-02-11T09:00:00Z" };
    expect(formatReadItem(item, 0)).toBe(`1. ${OLD_TEXT} @"ops" · 2026-02-11 09:00Z\n   id: ${A}`);
    expect(formatRecentItem(item, 0)).toBe(`1. [2026-02-11 09:00Z] ${OLD_TEXT} @"ops"\n   id: ${A}`);
  });

  it.each([
    ["null", null],
    ["an array", [CURRENT]],
    ["a string", NEW_TEXT],
    ["no id", { ...CURRENT, id: undefined }],
    ["a numeric id", { ...CURRENT, id: 5 }],
    ["an empty id", { ...CURRENT, id: "" }],
    ["no text", { ...CURRENT, content: undefined }],
    ["a numeric text", { ...CURRENT, content: 7 }],
    ["the entry itself", { ...CURRENT, id: A }],
  ])("a `current` that is not core's answer (%s) is not printed as the memory in force", (_label, current) => {
    const { current: _none, ...plain } = OUTDATED;
    const item = { ...OUTDATED, current } as unknown as ReadItem;
    expect(formatReadItem(item, 0)).toBe(formatReadItem(plain, 0));
    const data = structuredChainItem(item, 0, chainView([item]));
    expect(data).not.toHaveProperty("current");
    expect(data.superseded_by).toBe(C);
  });

  it("a `current` on an item without superseded_by is ignored: core sends it only next to the mark", () => {
    const item = { ...OUTDATED, superseded_by: undefined };
    const line = formatReadItem(item, 0);
    expect(line).not.toContain("Current version");
    expect(line).not.toContain("superseded by");
    expect(structuredChainItem(item, 0, chainView([item]))).not.toHaveProperty("current");
  });
});

describe("a text stands once per answer", () => {
  const second: ReadItem = {
    ...OUTDATED,
    atom_id: B,
    content: "The reindex job starts at 23:50 UTC.",
    created_at: "2026-03-01T10:00:00Z",
  };

  it("two outdated entries with one memory in force: its text prints at the first, the second refers to it", () => {
    const items = [OUTDATED, second];
    const view = chainView(items);
    const lines = items.map((it, i) => formatReadItem(it, i, view));
    expect(count(lines.join("\n\n"), NEW_TEXT)).toBe(1);
    expect(lines[1]).toBe(
      `2. superseded by ${C}, the current version, whose text is shown at entry 1; ` +
        `this entry was in force from 2026-03-01 10:00Z until 2026-06-18 04:15Z: The reindex job starts at 23:50 UTC. ("reindex") @"ops" · 2026-03-01 10:00Z\n` +
        `   id: ${B}`,
    );
  });

  it("the memory in force listed AFTER an outdated entry keeps its id and links, and refers to the text above", () => {
    const items = [OUTDATED, IN_FORCE];
    const view = chainView(items);
    const lines = items.map((it, i) => formatReadItem(it, i, view));
    expect(count(lines.join("\n\n"), NEW_TEXT)).toBe(1);
    expect(lines[1]).toBe(
      `2. (the current version; its text is shown at entry 1) ("reindex") @"ops" [by "claude-code"] · 2026-06-18 04:15Z\n` +
        `   id: ${C}\n` +
        `   supersedes ${A} (entry 1)`,
    );
    expect(lines[0]).toContain(`superseded by ${C}, the current version above;`);
  });

  it("the memory in force listed BEFORE: it prints its own text, and the outdated entry refers up to it", () => {
    const items = [IN_FORCE, OUTDATED];
    const view = chainView(items);
    const lines = items.map((it, i) => formatReadItem(it, i, view));
    expect(count(lines.join("\n\n"), NEW_TEXT)).toBe(1);
    // The outdated entry comes later, so the link names its id only: every
    // entry number on a page points up.
    expect(lines[0]).toBe(
      `1. ${NEW_TEXT} ("reindex") @"ops" [by "claude-code"] · 2026-06-18 04:15Z\n` +
        `   id: ${C}\n` +
        `   supersedes ${A}`,
    );
    expect(lines[1]).toContain(`2. superseded by ${C}, the current version, whose text is shown at entry 1;`);
  });

  it("every reference points UP, so a cap that cuts the end leaves none dangling", () => {
    // Order as a read may rank them: outdated ones around the one in force.
    const items: ReadItem[] = [second, OUTDATED, IN_FORCE];
    const view = chainView(items);
    const text = items.map((it, i) => formatReadItem(it, i, view)).join("\n\n");
    const refs = [...text.matchAll(/shown at entry (\d+)/g)];
    expect(refs.length).toBeGreaterThan(0);
    for (const m of refs) {
      const at = Number(m[1]);
      const where = text.indexOf(m[0]);
      // indexOf answers -1 for an entry that is not on the page, and -1 is
      // less than any position: the target has to be found first.
      const target = text.indexOf(`${at}. `);
      expect(target).toBeGreaterThanOrEqual(0);
      expect(target).toBeLessThan(where);
    }
    expect(count(text, NEW_TEXT)).toBe(1);
  });
});

describe("identity is the exact id, and nothing points down", () => {
  it("two ids that normalise alike are two memories, and the current version's id is printed and carried exactly", () => {
    // "c\nd" normalises to "c d", the entry's id: still another memory. The id
    // of the memory in force is the one memory_feedback is told to rate, so the
    // text and the data carry it as the service sent it, as an entry's own
    // `id:` line and memory_id do; normalised, it would name no memory.
    const outdated: ReadItem = { ...OUTDATED, current: { ...CURRENT, id: "c\nd" } };
    const lookalike: ReadItem = { atom_id: "c d", content: "an unrelated memory", domain: "ops" };
    const items = [outdated, lookalike];
    const view = chainView(items);
    const lines = items.map((it, i) => formatReadItem(it, i, view));
    expect(lines[0]).toContain(`Current version (id: c\nd) [by "claude-code"]`);
    expect(lines[0]).toContain(`superseded by ${C}; the current version above is c\nd; this entry`);
    expect(lines[1]).toBe("2. an unrelated memory @\"ops\"\n   id: c d");
    expect(structuredChainItem(items[0], 0, view).current).toMatchObject({
      memory_id: "c\nd",
      content: NEW_TEXT,
    });
  });

  it("an entry marked outdated prints its own text, even when an earlier current named it", () => {
    // A snapshot where the memory an earlier item calls current is itself
    // marked: it is not the current version, so it does not refer up.
    const items: ReadItem[] = [OUTDATED, { ...IN_FORCE, superseded_by: B }];
    const view = chainView(items);
    const second = formatReadItem(items[1], 1, view);
    expect(second.startsWith(`2. ${NEW_TEXT}`)).toBe(true);
    expect(second).not.toContain("(the current version;");
    expect(second).toContain(`superseded by ${B}: this entry was in force from 2026-06-18 04:15Z until that one was saved`);
  });

  it.each<[string, ReadItem[], string]>([
    ["listed after it", [OUTDATED, MARKED], ""],
    ["listed before it", [MARKED, OUTDATED], " (entry 1)"],
  ])(
    "a memory in force that the same answer shows marked as outdated is not called current (%s)",
    (_label, items, cRef) => {
      // A's `current` names C, and the answer also holds C, superseded by D
      // (a correction saved between two requests of one feed page). A prints
      // as without `current`, and D, which the service did not send for A,
      // is not put in its place. Every text still prints once.
      const view = chainView(items);
      const k = items.indexOf(OUTDATED);
      const text = items.map((it, i) => formatReadItem(it, i, view)).join("\n\n");
      expect(formatReadItem(OUTDATED, k, view)).toBe(
        `${k + 1}. ${OLD_TEXT} ("reindex") @"ops" · 2026-02-11 09:00Z\n` +
          `   id: ${A}\n` +
          `   superseded by ${C}${cRef}: this entry was in force from 2026-02-11 09:00Z until that one was saved`,
      );
      expect(text).not.toContain(`Current version (id: ${C})`);
      expect(text).toContain(`Current version (id: ${D}) [by "claude-code"] · 2026-06-19 04:30Z: ${LATEST_TEXT}`);
      for (const t of [OLD_TEXT, NEW_TEXT, LATEST_TEXT]) expect(count(text, t)).toBe(1);
      const data = structuredChainItem(OUTDATED, k, view);
      expect(data).not.toHaveProperty("current");
      expect(data.superseded_by).toBe(C);
    },
  );

  it.each<[string, (correction: ReadItem) => ReadItem[]]>([
    ["listed after it", (correction) => [OUTDATED, correction]],
    ["listed before it", (correction) => [correction, OUTDATED]],
  ])(
    "a memory in force that another entry says it superseded is not called current (%s)",
    (_label, order) => {
      // The other end of the link: the answer holds D, which lists C in
      // `supersedes`, and not C itself. A prints as without `current`.
      const correction: ReadItem = {
        atom_id: D,
        content: LATEST_TEXT,
        domain: "ops",
        created_at: "2026-06-19T04:30:00Z",
        supersedes: [C],
      };
      const items = order(correction);
      const view = chainView(items);
      const k = items.indexOf(OUTDATED);
      const text = items.map((it, i) => formatReadItem(it, i, view)).join("\n\n");
      expect(formatReadItem(OUTDATED, k, view)).toBe(
        `${k + 1}. ${OLD_TEXT} ("reindex") @"ops" · 2026-02-11 09:00Z\n` +
          `   id: ${A}\n` +
          `   superseded by ${C}: this entry was in force from 2026-02-11 09:00Z until that one was saved`,
      );
      expect(text).not.toContain("Current version");
      expect(text).toContain(`id: ${D}\n   supersedes ${C}`);
      expect(count(text, LATEST_TEXT)).toBe(1);
      const data = structuredChainItem(OUTDATED, k, view);
      expect(data).not.toHaveProperty("current");
      expect(data.superseded_by).toBe(C);
    },
  );

  it.each<[string, boolean]>([
    ["listed before the entry that knows better", true],
    ["listed after it", false],
  ])("one answer never names two current versions of one chain (%s)", (_label, first) => {
    // Two outdated entries, both superseded by C, from two requests of one
    // page; D superseded C between them, and neither C nor D is on the page.
    // The later answer (current D next to superseded_by C) says that C is
    // outdated, so the earlier one does not call C current.
    const late: ReadItem = {
      atom_id: B,
      content: "The reindex job starts at 23:50 UTC.",
      domain: "ops",
      created_at: "2026-03-01T10:00:00Z",
      superseded_by: C,
      current: { id: D, content: LATEST_TEXT, domain: "ops", created_at: "2026-06-19T04:30:00Z" },
    };
    const items = first ? [OUTDATED, late] : [late, OUTDATED];
    const view = chainView(items);
    const k = items.indexOf(OUTDATED);
    const text = items.map((it, i) => formatReadItem(it, i, view)).join("\n\n");
    expect(text).not.toContain(`Current version (id: ${C})`);
    expect(count(text, "Current version (id: ")).toBe(1);
    expect(text).toContain(`Current version (id: ${D})`);
    expect(formatReadItem(OUTDATED, k, view)).toContain(
      `   superseded by ${C}: this entry was in force from 2026-02-11 09:00Z until that one was saved`,
    );
    expect(structuredChainItem(OUTDATED, k, view)).not.toHaveProperty("current");
    expect(structuredChainItem(late, items.indexOf(late), view).current?.memory_id).toBe(D);
  });

  it("an entry number is printed only for an EARLIER entry", () => {
    const items: ReadItem[] = [
      { atom_id: A, content: "a", domain: "ops", superseded_by: B },
      { atom_id: B, content: "b", domain: "ops", supersedes: [A], superseded_by: C },
      { atom_id: C, content: "c", domain: "ops", supersedes: [B] },
    ];
    const view = chainView(items);
    const text = items.map((it, i) => formatReadItem(it, i, view)).join("\n\n");
    expect(text).toContain(`id: ${A}\n   superseded by ${B}: this entry`);
    expect(text).toContain(`supersedes ${A} (entry 1)`);
    expect(text).toContain(`supersedes ${B} (entry 2)`);
    const refs = [...text.matchAll(/\(entry (\d+)\)/g)];
    expect(refs.length).toBeGreaterThan(0);
    for (const m of refs) {
      const at = Number(m[1]);
      const target = text.indexOf(`${at}. `);
      expect(target).toBeGreaterThanOrEqual(0);
      expect(target).toBeLessThan(text.indexOf(m[0]));
    }
  });
});

describe("a long chain does not multiply the text (feed and read)", () => {
  /** X0 → X1 → … → X29, X29 in force; each text is 200 characters. */
  const N = 30;
  const id = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
  const text = (i: number) => `checkpoint ${i}: ${"state ".repeat(32)}`.slice(0, 200);
  const head = N - 1;
  const rev = (i: number): ReadItem => ({
    atom_id: id(i),
    content: text(i),
    domain: "xroom:room_01ABC",
    concepts: ["checkpoint"],
    created_at: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
    ...(i > 0 ? { supersedes: [id(i - 1)] } : {}),
    ...(i < head
      ? {
          superseded_by: id(i + 1),
          current: { id: id(head), content: text(head), domain: "xroom:room_01ABC", created_at: new Date(Date.UTC(2026, 11, 1, 0, head)).toISOString() },
        }
      : {}),
  });
  const chain = Array.from({ length: N }, (_, i) => rev(i));

  it("newest first: every text once, and each outdated entry refers to entry 1", () => {
    const page = formatRecentPage([...chain].reverse(), null);
    for (let i = 0; i < N; i++) expect(count(page, text(i)), `text ${i}`).toBe(1);
    expect(count(page, "whose text is shown at entry 1")).toBe(N - 1);
    // Bounded by the distinct texts, not by N copies of the one in force.
    // 200 of text and 450 of links per entry since 0.24.0 (it was 400): the
    // mark now says when the entry was in force, and names the next entry.
    expect(page.length).toBeLessThan(N * (200 + 450));
  });

  it("in a read's order, the one in force near the end: its text prints once, at the first entry that leads to it", () => {
    const order = [5, 2, head, 9, 0, 17, 1, 28, 3];
    const items = order.map(rev);
    const view = chainView(items);
    const page = items.map((it, i) => formatReadItem(it, i, view)).join("\n\n");
    expect(count(page, text(head))).toBe(1);
    expect(page.split("\n\n")[0].startsWith("1. Current version")).toBe(true);
    expect(page).toContain("3. (the current version; its text is shown at entry 1)");
    for (const i of order.filter((x) => x !== head)) expect(count(page, text(i))).toBe(1);
  });
});

let mcp: Harness;

beforeAll(async () => {
  mcp = await startMemoryServer();
});
afterAll(async () => {
  await mcp.close();
});
beforeEach(() => {
  mcp.reset().on(ROOMS, []);
});

describe("memory_read: the answer as a model gets it", () => {
  it("prints the memory in force first and once, and structures the chain", async () => {
    const second = { ...OUTDATED, atom_id: B, content: "The reindex job starts at 23:50 UTC." };
    mcp.on(READ, { items: [OUTDATED, second, IN_FORCE], search_time_ms: 3 });
    const r = await mcp.call("memory_read", { query: "reindex", include_history: true });
    expect(r.isError).toBeFalsy();
    expect(r.text.startsWith(`1. Current version (id: ${C}) [by "claude-code"] · 2026-06-18 04:15Z: ${NEW_TEXT}`)).toBe(true);
    expect(count(r.text, NEW_TEXT)).toBe(1);
    expect(r.text).not.toContain("person@example.com");

    const data = r.structuredContent as { items: Array<Record<string, unknown>> };
    expect(data.items[0]).toEqual({
      superseded_by: C,
      current: {
        memory_id: C,
        content: NEW_TEXT,
        domain: "ops",
        created_at: "2026-06-18T04:15:00Z",
        author: "claude-code",
      },
      memory_id: A,
      content: OLD_TEXT,
      domain: "ops",
      concepts: ["reindex"],
      created_at: "2026-02-11T09:00:00Z",
    });
    // The memory in force is read before the outdated text in the serialised
    // object, as on the page.
    expect(Object.keys(data.items[0]).slice(0, 3)).toEqual(["superseded_by", "current", "memory_id"]);
    // Its text once in `current`: the second outdated item refers to it.
    expect(data.items[1].current).toEqual({
      memory_id: C,
      domain: "ops",
      created_at: "2026-06-18T04:15:00Z",
      author: "claude-code",
    });
    // The memory in force as an item of its own carries its text (required).
    expect(data.items[2]).toMatchObject({ memory_id: C, content: NEW_TEXT, supersedes: [A] });
    expect(data.items[2]).not.toHaveProperty("superseded_by");
    expect(JSON.stringify(data)).not.toContain("person@example.com");
  });

  it("the current version's id reaches memory_feedback as the service sent it", async () => {
    // Characters the display normalisation would drop or change: a zero-width
    // space and a newline. The structured id and the one on the line are the
    // service's own, so a rating sent with either names that memory.
    const odd = "c\u200bd\ne";
    mcp.on(READ, { items: [{ ...OUTDATED, current: { ...CURRENT, id: odd } }], search_time_ms: 3 });
    const r = await mcp.call("memory_read", { query: "reindex" });
    expect(r.text.startsWith(`1. Current version (id: ${odd}) [by "claude-code"]`)).toBe(true);
    const data = r.structuredContent as { items: Array<{ current?: { memory_id?: string } }> };
    const id = data.items[0].current?.memory_id;
    expect(id).toBe(odd);
    mcp.on(FEEDBACK, { updated_count: 1, avg_valence: 0.5 });
    const rated = await mcp.call("memory_feedback", { memory_ids: [id], outcome: 1 });
    expect(rated.isError).toBeFalsy();
    expect((mcp.requestTo(FEEDBACK).body as { atom_ids?: unknown }).atom_ids).toEqual([odd]);
  });

  it("an escaped name of the memory in force brings the legend, once, at the end", async () => {
    mcp.on(READ, {
      items: [{ ...OUTDATED, current: { ...CURRENT, domain: "ops\u00a0archive" } }],
      search_time_ms: 3,
    });
    const text = await mcp.callText("memory_read", { query: "reindex" });
    expect(text).toContain('@"ops\\u00a0archive"');
    expect(count(text, DOMAIN_ESCAPE_LEGEND)).toBe(1);
    expect(text.endsWith(DOMAIN_ESCAPE_LEGEND)).toBe(true);
  });

  it("a response from a service without `current` reads as before, with the new mark", async () => {
    const { current: _none, ...plain } = OUTDATED;
    mcp.on(READ, { items: [plain], search_time_ms: 3 });
    const r = await mcp.call("memory_read", { query: "reindex" });
    expect(r.text).toContain(`id: ${A}\n   superseded by ${C}: this entry was in force from 2026-02-11 09:00Z until that one was saved`);
    expect(r.text).not.toContain("Current version");
    expect((r.structuredContent as { items: object[] }).items[0]).toEqual({
      memory_id: A,
      content: OLD_TEXT,
      domain: "ops",
      concepts: ["reindex"],
      created_at: "2026-02-11T09:00:00Z",
      superseded_by: C,
    });
  });
});

describe("memory_list_recent: include_history and the chain", () => {
  const recentBodies = () =>
    mcp.calls.filter((c) => c.key === RECENT).map((c) => c.body as Record<string, unknown>);

  it("advertises include_history as an optional boolean, in the words of the decision", async () => {
    const { tools } = await mcp.client.listTools();
    const tool = tools.find((t) => t.name === "memory_list_recent")!;
    const prop = (tool.inputSchema.properties as Record<string, any>).include_history;
    expect(prop.type).toBe("boolean");
    expect(tool.inputSchema.required ?? []).not.toContain("include_history");
    expect(prop.description).toContain('marked "superseded by <id>"');
    expect(prop.description).toContain("stays readable");
    expect(prop.description).not.toMatch(/\breplaced\b/i);
  });

  it("sends include_history exactly when passed, true or false, and not otherwise", async () => {
    const cases: Array<[Record<string, unknown>, boolean | undefined]> = [
      [{ include_history: true }, true],
      [{ include_history: false }, false],
      [{}, undefined],
    ];
    for (const [args, expected] of cases) {
      mcp.reset().on(ROOMS, []).on(RECENT, { items: [IN_FORCE], next_cursor: null });
      await mcp.callText("memory_list_recent", args);
      const body = mcp.requestTo(RECENT).body as Record<string, unknown>;
      if (expected === undefined) expect(body).not.toHaveProperty("include_history");
      else expect(body.include_history).toBe(expected);
    }
    expect(recentRequestBody({})).not.toHaveProperty("include_history");
    expect(recentRequestBody({ include_history: true }).include_history).toBe(true);
  });

  it("carries include_history on every sub-request of a page", async () => {
    let n = 0;
    mcp.on(RECENT, () => {
      n += 1;
      return {
        items: Array.from({ length: 10 }, (_, i) => ({
          atom_id: `a${n}-${i}`,
          content: "short",
          domain: "general",
        })),
        next_cursor: n < 2 ? `c${n}` : null,
      };
    });
    await mcp.callText("memory_list_recent", { include_history: true });
    const bodies = recentBodies();
    expect(bodies.length).toBe(2);
    for (const body of bodies) expect(body.include_history).toBe(true);
  });

  it("prints 'superseded by' and 'supersedes', the memory in force first, and structures the chain", async () => {
    mcp.on(RECENT, { items: [IN_FORCE, OUTDATED], next_cursor: null });
    const r = await mcp.call("memory_list_recent", { domain: "ops", include_history: true });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain(`id: ${C}\n   supersedes ${A}\n`);
    expect(r.text).toContain(
      `2. superseded by ${C}, the current version, whose text is shown at entry 1; this entry was in force from 2026-02-11 09:00Z until 2026-06-18 04:15Z: [2026-02-11 09:00Z] ${OLD_TEXT}`,
    );
    expect(count(r.text, NEW_TEXT)).toBe(1);
    const data = r.structuredContent as { items: Array<Record<string, unknown>> };
    expect(data.items[0]).toMatchObject({ memory_id: C, supersedes: [A] });
    // The text is carried by the item that is that memory, so not again here.
    expect(data.items[1]).toMatchObject({
      memory_id: A,
      superseded_by: C,
      current: { memory_id: C, domain: "ops", author: "claude-code" },
    });
    expect(data.items[1].current).not.toHaveProperty("content");
  });

  it("a page listed with include_history names it next to the cursor: the cursor does not carry it", async () => {
    for (const [args, named] of [
      [{ include_history: true }, true],
      [{ include_history: false }, false],
      [{}, false],
    ] as const) {
      mcp.reset().on(ROOMS, []).on(RECENT, { items: [IN_FORCE], next_cursor: "c9" });
      const text = await mcp.callText("memory_list_recent", { domain: "ops", limit: 1, ...args });
      if (named) {
        expect(text).toContain("More older entries exist — pass cursor: c9 with include_history: true");
      } else {
        expect(text).toContain("More older entries exist — pass cursor: c9");
        expect(text).not.toContain("include_history");
      }
    }
    const { tools } = await mcp.client.listTools();
    const prop = (tools.find((t) => t.name === "memory_list_recent")!.inputSchema.properties as Record<string, any>)
      .include_history;
    expect(prop.description).toContain("A cursor does not carry it, so each page's call needs the same value.");
  });

  it("memory_feedback says which id to rate when the current version's text was the one used", async () => {
    const { tools } = await mcp.client.listTools();
    const prop = (tools.find((t) => t.name === "memory_feedback")!.inputSchema.properties as Record<string, any>)
      .memory_ids;
    expect(prop.description).toContain("has an id of its own, on its `Current version (id: …)` line");
  });

  it("a correction saved between two requests of one page leaves no stale current version", async () => {
    // The page's first request brings A with C in force; C is superseded by D
    // before the second, which brings C marked, with D in force.
    let n = 0;
    mcp.on(RECENT, () => {
      n += 1;
      return n === 1
        ? {
            items: [
              OUTDATED,
              ...Array.from({ length: 9 }, (_, i) => ({ atom_id: `b1-${i}`, content: "short", domain: "ops" })),
            ],
            next_cursor: "c1",
          }
        : { items: [MARKED], next_cursor: null };
    });
    const r = await mcp.call("memory_list_recent", { domain: "ops", include_history: true });
    expect(r.isError).toBeFalsy();
    expect(n).toBe(2);
    expect(r.text.startsWith(`1. [2026-02-11 09:00Z] ${OLD_TEXT} ("reindex") @"ops"\n   id: ${A}\n   superseded by ${C}: this entry was in force from 2026-02-11 09:00Z until that one was saved`)).toBe(true);
    expect(r.text).not.toContain(`Current version (id: ${C})`);
    expect(r.text).toContain(`11. Current version (id: ${D}) [by "claude-code"]`);
    expect(count(r.text, NEW_TEXT)).toBe(1);
    const data = r.structuredContent as { items: Array<Record<string, unknown>> };
    expect(data.items).toHaveLength(11);
    expect(data.items[0]).not.toHaveProperty("current");
    expect(data.items[0].superseded_by).toBe(C);
    expect(data.items[10]).toMatchObject({
      memory_id: C,
      superseded_by: D,
      current: { memory_id: D, content: LATEST_TEXT },
    });
  });

  it("an outdated entry without `current` is marked, and its data carries superseded_by", async () => {
    const { current: _none, ...plain } = OUTDATED;
    mcp.on(RECENT, { items: [plain], next_cursor: null });
    const r = await mcp.call("memory_list_recent", { domain: "ops" });
    expect(r.text).toContain(`id: ${A}\n   superseded by ${C}: this entry was in force from 2026-02-11 09:00Z until that one was saved`);
    expect((r.structuredContent as { items: Array<Record<string, unknown>> }).items[0].superseded_by).toBe(C);
  });

  it("the text of the memory in force counts toward the page budget", async () => {
    // Batch 1 fits; batch 2 brings a memory in force of 39,500 characters,
    // which the page budget (40,000, less the early-stop reserve) cannot hold
    // next to batch 1, so the page ends after batch 1 with batch 1's cursor.
    // Without its memory in force, batch 2's one entry would have fitted.
    let n = 0;
    mcp.on(RECENT, () => {
      n += 1;
      if (n === 1) {
        return {
          items: Array.from({ length: 10 }, (_, i) => ({
            atom_id: `b1-${i}`,
            content: "short",
            domain: "ops",
          })),
          next_cursor: "c1",
        };
      }
      return {
        items: [
          {
            ...OUTDATED,
            current: { ...CURRENT, content: "z".repeat(39_500) },
          },
        ],
        next_cursor: null,
      };
    });
    const r = await mcp.call("memory_list_recent", { domain: "ops", include_history: true });
    expect(r.text).toContain("More older entries exist — pass cursor: c1");
    expect(r.text).not.toContain("zzzz");
    expect((r.structuredContent as { items: object[] }).items).toHaveLength(10);
  });
});

describe("rooms_not_searched names up to fifteen rooms", () => {
  const rooms = (n: number, name: (i: number) => string = (i) => `room ${i}`) =>
    Array.from({ length: n }, (_, i) => ({
      room_id: `room_01ROOM${String(i).padStart(2, "0")}`,
      name: name(i),
      address: `xroom:room_01ROOM${String(i).padStart(2, "0")}`,
      role: "member",
      scope: "read_write",
      archived: false,
    }));

  it("an unscoped hit names all twelve rooms of an account that has twelve", async () => {
    mcp.reset().on(ROOMS, rooms(12)).on(READ, { items: [IN_FORCE], search_time_ms: 3 });
    const text = await mcp.callText("memory_read", { query: "reindex" });
    expect(text).toContain("12 rooms went unsearched");
    for (let i = 0; i < 12; i++) {
      expect(text).toContain(`domain="xroom:room_01ROOM${String(i).padStart(2, "0")}"`);
    }
    expect(text).not.toContain("more (memory_list_rooms)");
  });

  it("a capped page still fits the cap with fifteen long room names named, and the note survives whole", async () => {
    const items = Array.from({ length: 30 }, (_, i) => ({
      atom_id: `atom_${i}`,
      content: "x".repeat(4000),
      domain: "general",
    }));
    // Names at the longest literal the note prints (256 characters, quotes
    // and the six-character escape of U+00A0 included), so the legend rides
    // along too.
    const long = (i: number) => `${String(i).padStart(2, "0")}\u00a0${"n".repeat(246)}`;
    mcp.reset().on(ROOMS, rooms(20, long)).on(READ, { items, search_time_ms: 3 });
    const text = await mcp.callText("memory_read", { query: "everything" });
    expect(text.length).toBeLessThanOrEqual(MAX_RESULT_CHARS);
    expect(text).toContain("20 rooms went unsearched");
    expect(text).toContain('domain="xroom:room_01ROOM14"');
    expect(text).not.toContain('domain="xroom:room_01ROOM15"');
    expect(text).toContain("…and 5 more (memory_list_rooms)");
    expect(text).toContain("Re-run with domain set to one of these to read it.");
    expect(count(text, DOMAIN_ESCAPE_LEGEND)).toBe(1);
  });
});
