/**
 * The WIRE CONTRACT of 0.8.1: byte-identical to 0.8.0 for every input.
 *
 * This exists because the previous guard was a regex over src/index.ts
 * asserting the ABSENCE of a `trim()`. It could not catch a DELETED coercion,
 * and that is precisely what shipped — the read path lost `|| undefined`, so
 * `domain: ""` became `WHERE domain = ''` (a store that cannot exist) while all
 * 60 tests stayed green (reviews, 2026-08-08).
 *
 * The expected bodies below are transcribed from 0.8.0's handlers. If a change
 * makes one of these fail, that change moves data and belongs in a MINOR
 * release — do not update the expectation to match new behaviour without
 * bumping the version. That is the whole point of the file.
 *
 * THE ASSERTION MATCHES THE CLAIM. "Byte-identical" is a statement about the
 * SERIALIZED body — what JSON.stringify(body) puts on the wire — so every
 * matrix case compares serialized forms, not just deep equality: `toEqual`
 * is key-order-insensitive and treats an `undefined`-valued key as equal to
 * an absent one, so it alone could stay green through a reordering or a
 * `domain: undefined` that starts being serialized as `null`. The expected
 * object literals below are written in 0.8.0's key order, and {@link wire}
 * compares the exact bytes.
 */

import { describe, it, expect } from "vitest";
import {
  readRequestBody,
  recentRequestBody,
  writeRequestBody,
  searchedScope,
  refusePlaceholderKey,
} from "../src/requests.js";

/** The bytes fetch would send: serialization drops `undefined`-valued keys and
 *  preserves the literal's key order, exactly like the real request path. */
const wire = (body: unknown): string => JSON.stringify(body);

/** Every domain shape that has been a real finding on this branch. */
const DOMAINS: Array<[label: string, value: string | undefined]> = [
  ["absent", undefined],
  ["empty string", ""],
  ["spaces only", "   "],
  ["leading space", " engineering"],
  ["trailing newline", "engineering\n"],
  ["non-breaking space", " engineering"],
  ["zero-width space", "​engineering"],
  ["padded room address", " xroom:room_01ABC"],
  ["uppercase room address", "XROOM:room_01ABC"],
  ["canonical room address", "xroom:room_01ABC"],
  ["the string zero", "0"],
  ["a bare colon", ":"],
  ["ordinary", "engineering"],
];

describe("searchedScope — the only normalisation allowed", () => {
  it("maps absent and empty to undefined, and passes everything else through", () => {
    // core filters on `domain is not None`, so "" must NOT reach it: it would
    // become a real filter for a store that cannot exist.
    expect(searchedScope(undefined)).toBeUndefined();
    expect(searchedScope("")).toBeUndefined();
    for (const [, value] of DOMAINS) {
      if (value === undefined || value === "") continue;
      expect(searchedScope(value)).toBe(value);
    }
  });

  it("does not trim, case-fold, or strip invisible characters", () => {
    expect(searchedScope("   ")).toBe("   ");
    expect(searchedScope(" engineering")).toBe(" engineering");
    expect(searchedScope("​engineering")).toBe("​engineering");
    // The security-relevant one: core 400s a non-canonical room address on
    // purpose. Normalising it here would route a write into a shared room.
    expect(searchedScope(" xroom:room_01ABC")).toBe(" xroom:room_01ABC");
  });
});

describe("readRequestBody matches 0.8.0 for every domain shape", () => {
  for (const [label, value] of DOMAINS) {
    it(`domain: ${label}`, () => {
      const body = readRequestBody({ query: "q", domain: value });
      expect(wire(body)).toBe(
        wire({
          query: "q",
          top_k: 5,
          domain: value || undefined,
          include_associations: true,
        }),
      );
    });
  }

  it("omits the temporal keys entirely when unused — serialized, they do not exist", () => {
    // The old assertion sorted Object.keys, which said nothing about the wire:
    // an in-memory `domain: undefined` key vanishes at serialization, and key
    // ORDER is part of byte-identity. These are the exact bytes 0.8.0 sent.
    expect(wire(readRequestBody({ query: "q" }))).toBe(
      '{"query":"q","top_k":5,"include_associations":true}',
    );
  });

  it("includes each temporal key only when passed", () => {
    const body = readRequestBody({
      query: "q",
      order_by: "recency",
      since: "2026-08-01",
      until: "2026-08-02",
      exclude_author: "someone",
    });
    expect(wire(body)).toBe(
      '{"query":"q","top_k":5,"include_associations":true,' +
        '"order_by":"recency","since":"2026-08-01","until":"2026-08-02",' +
        '"exclude_author":"someone"}',
    );
  });

  it("defaults top_k to 5 and never clamps a caller's value", () => {
    expect(readRequestBody({ query: "q", top_k: 50 }).top_k).toBe(50);
    expect(readRequestBody({ query: "q", top_k: 1 }).top_k).toBe(1);
  });

  it("sends diversity only when it can change anything (core#656)", () => {
    // 0 is the engine's own default: leaving it out keeps the body
    // byte-identical to what a core that predates the field accepts.
    expect(wire(readRequestBody({ query: "q", diversity: 0 }))).toBe(
      '{"query":"q","top_k":5,"include_associations":true}',
    );
    expect(wire(readRequestBody({ query: "q", diversity: 0.4 }))).toBe(
      '{"query":"q","top_k":5,"include_associations":true,"diversity":0.4}',
    );
  });
});

describe("recentRequestBody matches 0.8.0 for every domain shape", () => {
  for (const [label, value] of DOMAINS) {
    it(`domain: ${label}`, () => {
      expect(wire(recentRequestBody({ domain: value }))).toBe(
        wire({
          domain: value || undefined,
          since: undefined,
          until: undefined,
          exclude_author: undefined,
          limit: 20,
          cursor: undefined,
        }),
      );
    });
  }

  it("defaults limit to 20 — and an unfiltered page serializes to limit alone", () => {
    expect(recentRequestBody({}).limit).toBe(20);
    expect(recentRequestBody({ limit: 100 }).limit).toBe(100);
    expect(wire(recentRequestBody({}))).toBe('{"limit":20}');
  });

  it("sends time_basis only when the caller passed one (core#991)", () => {
    // Omitted: the body is byte-identical to the one before the parameter
    // existed, so a core without #991 sees exactly what it saw before.
    expect(recentRequestBody({})).not.toHaveProperty("time_basis");
    expect(wire(recentRequestBody({ since: "2026-12-11" }))).toBe(
      '{"since":"2026-12-11","limit":20}',
    );
    expect(recentRequestBody({ time_basis: "added" }).time_basis).toBe("added");
    expect(recentRequestBody({ time_basis: "event" }).time_basis).toBe("event");
    // The cursor travels with its basis, unchanged.
    expect(
      wire(recentRequestBody({ time_basis: "added", cursor: "abc_DEF-1" })),
    ).toBe('{"limit":20,"cursor":"abc_DEF-1","time_basis":"added"}');
  });

  it("sends concept only when the caller passed one, untouched (core#1013)", () => {
    expect(recentRequestBody({})).not.toHaveProperty("concept");
    expect(recentRequestBody({ concept: "" })).not.toHaveProperty("concept");
    // Exact text: no trimming, no case change.
    expect(recentRequestBody({ concept: " Deploy " }).concept).toBe(" Deploy ");
    expect(
      wire(recentRequestBody({ concept: "Deploy", cursor: "abc_DEF-1" })),
    ).toBe('{"limit":20,"cursor":"abc_DEF-1","concept":"Deploy"}');
  });
});

describe("writeRequestBody matches 0.8.0 for every domain shape", () => {
  for (const [label, value] of DOMAINS) {
    it(`domain: ${label}`, () => {
      // "general" is 0.8.0's explicit default for a missing domain — NOT a
      // normalisation. A padded name is written as given, because trimming it
      // would relocate the caller's data on an automatic ^0.8 upgrade.
      expect(wire(writeRequestBody({ content: "c", domain: value }))).toBe(
        wire({
          content: "c",
          concepts: [],
          domain: value || "general",
        }),
      );
    });
  }

  it("passes a padded room address through unchanged, so core can refuse it", () => {
    // 0.8.0 sent this verbatim and core answered 400. Trimming it made the
    // write land in the room's store, visible to every member.
    expect(writeRequestBody({ content: "c", domain: " xroom:room_01ABC" }).domain).toBe(
      " xroom:room_01ABC",
    );
  });

  it("defaults concepts to an empty array", () => {
    expect(writeRequestBody({ content: "c" }).concepts).toEqual([]);
    expect(writeRequestBody({ content: "c", concepts: ["a"] }).concepts).toEqual(["a"]);
  });
});

/**
 * `author` (STEP4-5, owner 2026-09-24): the optional second argument, sent
 * as-is when present. Byte-identical when absent is the load-bearing claim:
 * every case above this block calls `writeRequestBody` with one argument,
 * exactly as every release before this one did, so those cases ALSO prove
 * the claim; these add the "present" half.
 */
describe("writeRequestBody's optional second argument (author, STEP4-5)", () => {
  it("omitted entirely: the body has no author key at all, same bytes as before this argument existed", () => {
    expect(wire(writeRequestBody({ content: "c" }))).toBe(
      wire({ content: "c", concepts: [], domain: "general" }),
    );
    expect(Object.keys(writeRequestBody({ content: "c" }))).toEqual(["content", "concepts", "domain"]);
  });

  it("present: sent exactly as given, as the fourth (last) key, no field-level normalisation", () => {
    const author = { principal: "user_123", agent: "claude-code", is_external: true };
    const body = writeRequestBody({ content: "c", domain: "d" }, author);
    expect(Object.keys(body)).toEqual(["content", "concepts", "domain", "author"]);
    expect(body.author).toBe(author); // the exact same reference, no copy, no reshape
    expect(wire(body)).toBe(wire({ content: "c", concepts: [], domain: "d", author }));
  });

  it("a partial author (some ProvenanceWriteSchema fields only) passes through with only those fields", () => {
    const author = { agent_name: "Cursor" };
    expect(writeRequestBody({ content: "c" }, author).author).toEqual({ agent_name: "Cursor" });
  });

  it("an empty author object is still sent: this function does not decide 'empty means absent'", () => {
    expect(writeRequestBody({ content: "c" }, {}).author).toEqual({});
  });
});

/**
 * refusePlaceholderKey: the config-only guard that keeps a docs placeholder
 * off the wire (see the function's own doc comment for the incident this is
 * against). Every case here is either a CERTAIN placeholder or a value that
 * must reach the engine unchanged; there is deliberately no middle case,
 * because the function itself recognises none.
 */
describe("refusePlaceholderKey fires only for values that are certainly placeholders", () => {
  const placeholders: ReadonlyArray<readonly [label: string, key: string]> = [
    ["the README/docs placeholder", "mk_live_YOUR_KEY"],
    ["the agent-setup.md placeholder", "mk_live_USER_KEY"],
    ["a third labelled placeholder, same shape", "mk_live_CODING_AGENT_KEY"],
    [
      "the source.json template value",
      "mk_live_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    ],
    ["the template value, upper-case x", "mk_live_XXXX"],
    ["the template value, mixed-case x", "mk_live_xXxX"],
  ];

  it.each(placeholders)("fires for %s (%s)", (_label, key) => {
    const refusal = refusePlaceholderKey(key);
    expect(refusal).not.toBeUndefined();
    expect(refusal?.toolCall).toContain("MNEMOVERSE_API_KEY");
    expect(refusal?.startupLog).toContain("MNEMOVERSE_API_KEY is still the example value");
    // Never echoes the value it just refused.
    expect(refusal?.toolCall).not.toContain(key);
    expect(refusal?.startupLog).not.toContain(key);
  });

  const realValues: ReadonlyArray<readonly [label: string, key: string]> = [
    ["a real-shaped key (32 lower-case hex)", "mk_live_" + "a1b2c3d4".repeat(4)],
    ["a truncated real key", "mk_live_deadbeef"],
    ["mixed case in the label, goes to the engine, not refused locally", "mk_live_Your_Key"],
    ["an empty string", ""],
    ["a self-hosted static-auth secret with no mk_live_ shape at all", "static-selfhost-secret"],
    [
      "a JWT-looking string",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    ],
    ["only three x's, below the template's four-x floor", "mk_live_xxx"],
    ["mk_live_ with nothing after it", "mk_live_"],
  ];

  it.each(realValues)("does NOT fire for %s", (_label, key) => {
    expect(refusePlaceholderKey(key)).toBeUndefined();
  });
});
