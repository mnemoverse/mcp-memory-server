/**
 * `supersedes` on memory_write and `include_history` on memory_read.
 *
 * The core contract these pin (mnemoverse-core, origin/main):
 *  - POST /memory/write takes `supersedes: list[UUID] | None`, at most 32,
 *    all distinct (schemas.py WriteRequestSchema, `_supersedes_are_distinct`),
 *    and answers `superseded: list[UUID]` (WriteResponseSchema).
 *  - A refused supersede is a MnemoError (api/errors.py): 400 for an `xroom:`
 *    domain (routes._reject_supersede_in_room_domain, no details), 404 with
 *    `details {failed_target_id, reason: "not_found"}`, 409 with
 *    `details {failed_target_id, reason, superseded_by?}`
 *    (routes._supersede_http_error).
 *  - POST /memory/read takes `include_history: bool`; a returned replaced
 *    revision carries `superseded_by` (schemas.py MemoryItemSchema).
 *
 * Fixtures are in the shape core sends: the MnemoError body is the top-level
 * envelope {code, message, requestId, retryable, details}.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { httpError, startMemoryServer, type Harness } from "./harness.js";
import { explainApiFailure } from "../src/errors.js";
import { readRequestBody, writeRequestBody } from "../src/requests.js";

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

const WRITE = "POST /memory/write";
const READ = "POST /memory/read";
// An unscoped read also lists the rooms it did not search.
const ROOMS = "GET /memory/rooms";

const ID_A = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const ID_B = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";
const NEW_ID = "f47ac10b-58cc-4372-a567-0e02b2c3d479";

/** n distinct, well-formed UUIDs. */
const ids = (n: number): string[] =>
  Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);

const stored = { stored: true, atom_id: NEW_ID, importance: 0.8, superseded: [] };

function mnemoError(
  code: string,
  message: string,
  status: number,
  details?: Record<string, unknown>,
) {
  return httpError(
    status,
    JSON.stringify({
      code,
      message,
      requestId: "req_test",
      retryable: false,
      ...(details ? { details } : {}),
    }),
  );
}

describe("memory_write: the supersedes parameter in tools/list", () => {
  it("is an optional array of 1 to 32 UUID strings, described for the model", async () => {
    const { tools } = await mcp.client.listTools();
    const write = tools.find((t) => t.name === "memory_write")!;
    const prop = (write.inputSchema.properties as Record<string, any>).supersedes;
    expect(prop.type).toBe("array");
    expect(prop.minItems).toBe(1);
    expect(prop.maxItems).toBe(32);
    expect(write.inputSchema.required).toEqual(["content"]);
    // Changed with supersede in rooms (RC1): the description said "corrects
    // or replaces", "marked as replaced", and "Not supported in shared rooms
    // (xroom: domains)". It now says they are marked as outdated and stay
    // readable, who can mark in a room, and how a mistaken mark is undone.
    expect(prop.description).toContain(
      "The memory_id values of memories that this write corrects, once they are known to be outdated or wrong. They are marked as outdated (superseded) and stay readable: nothing is deleted.",
    );
    expect(prop.description).not.toContain("Not supported in shared rooms");
    expect(prop.description).not.toMatch(/\breplac/i);
    expect(prop.description).toContain(
      "In a shared room any member who can write there can mark any of its memories; a memory service that has not switched this on for the room refuses the write and stores nothing.",
    );
    expect(prop.description).toContain(
      "A mistaken mark is undone by another write: the text that stands, with the current version's id here, and its text says why the mark was a mistake.",
    );
    expect(prop.items).toMatchObject({ type: "string", minLength: 1 });
    expect(prop.items).not.toHaveProperty("format");
  });

  it("states in the tool description that the parameter exists", async () => {
    const { tools } = await mcp.client.listTools();
    const write = tools.find((t) => t.name === "memory_write")!;
    // Changed with supersede in rooms (RC1): it said "marked as replaced and
    // kept as history".
    expect(write.description).toContain(
      "A correction is a new memory: with `supersedes` the earlier one is marked as outdated and stays readable, without it both stay as they are.",
    );
  });

  it("declares superseded in the output schema, optional", async () => {
    const { tools } = await mcp.client.listTools();
    const out = tools.find((t) => t.name === "memory_write")!.outputSchema as {
      properties: Record<string, unknown>;
      required: string[];
    };
    expect(out.properties).toHaveProperty("superseded");
    expect(out.required).toEqual(["stored", "memory_id"]);
  });
});

describe("memory_write: supersedes is validated before anything is sent", () => {
  const rejected: Array<[string, unknown]> = [
    ["an empty list (0 ids)", []],
    ["33 ids", ids(33)],
    ["a repeated id", [ID_A, ID_A]],
    ["an empty string", [""]],
    ["a non-string element", [42]],
  ];
  for (const [label, supersedes] of rejected) {
    it(`refuses ${label}, with no request to core`, async () => {
      mcp.on(WRITE, stored);
      const r = await mcp.call("memory_write", { content: "x", supersedes });
      expect(r.isError).toBe(true);
      expect(mcp.calls.filter((c) => c.key === WRITE)).toHaveLength(0);
    });
  }

  for (const n of [1, 32]) {
    it(`accepts ${n} id${n === 1 ? "" : "s"}`, async () => {
      mcp.on(WRITE, stored);
      const r = await mcp.call("memory_write", { content: "x", supersedes: ids(n) });
      expect(r.isError).toBeFalsy();
      expect((mcp.requestTo(WRITE).body as { supersedes: string[] }).supersedes).toEqual(ids(n));
    });
  }
});

describe("memory_write: ids are opaque strings (OD-7), not UUIDs", () => {
  it("accepts a non-UUID id on input and shows it on output", async () => {
    mcp.on(WRITE, { ...stored, superseded: ["atom_7"] });
    const r = await mcp.call("memory_write", { content: "x", supersedes: ["atom_7"] });
    expect(r.isError).toBeFalsy();
    expect(mcp.requestTo(WRITE).body).toMatchObject({ supersedes: ["atom_7"] });
    expect(r.text).toContain("Marked as outdated (superseded, still readable): atom_7");
    expect((r.structuredContent as { superseded: string[] }).superseded).toEqual(["atom_7"]);
  });

  it("treats ids that differ only in letter case as different (no UUID semantics here)", async () => {
    mcp.on(WRITE, stored);
    const r = await mcp.call("memory_write", { content: "x", supersedes: ["Ab", "aB"] });
    expect(r.isError).toBeFalsy();
  });
});

describe("memory_write: supersedes reaches the wire exactly when passed", () => {
  it("is sent verbatim when passed", async () => {
    mcp.on(WRITE, stored);
    await mcp.callText("memory_write", { content: "x", supersedes: [ID_A, ID_B] });
    expect(mcp.requestTo(WRITE).body).toMatchObject({ supersedes: [ID_A, ID_B] });
  });

  it("is absent from the body when not passed", async () => {
    mcp.on(WRITE, stored);
    await mcp.callText("memory_write", { content: "x" });
    expect(Object.keys(mcp.requestTo(WRITE).body as object)).toEqual([
      "content",
      "concepts",
      "domain",
    ]);
  });

  it("writeRequestBody: same bytes as before without it, one extra key with it", () => {
    expect(JSON.stringify(writeRequestBody({ content: "c" }))).toBe(
      '{"content":"c","concepts":[],"domain":"general"}',
    );
    expect(writeRequestBody({ content: "c", supersedes: [ID_A] }).supersedes).toEqual([ID_A]);
  });
});

describe("memory_write: the superseded answer", () => {
  // The line read "Replaced: <ids>" until supersede in rooms (RC1).
  it("names the marked ids in the text and in structuredContent", async () => {
    mcp.on(WRITE, { ...stored, superseded: [ID_A, ID_B] });
    const r = await mcp.call("memory_write", { content: "x", supersedes: [ID_A, ID_B] });
    expect(r.isError).toBeFalsy();
    expect(r.text).toBe(
      `Stored (importance: 0.80). ID: ${NEW_ID}\nMarked as outdated (superseded, still readable): ${ID_A}, ${ID_B}`,
    );
    expect(r.structuredContent).toEqual({
      stored: true,
      memory_id: NEW_ID,
      importance: 0.8,
      superseded: [ID_A, ID_B],
    });
  });

  it("shows nothing for an empty or missing superseded array", async () => {
    for (const reply of [stored, { stored: true, atom_id: NEW_ID, importance: 0.8 }]) {
      mcp.reset().on(WRITE, reply);
      const r = await mcp.call("memory_write", { content: "x" });
      expect(r.text).toBe(`Stored (importance: 0.80). ID: ${NEW_ID}`);
      expect(r.structuredContent).not.toHaveProperty("superseded");
    }
  });

  it("normalises control characters in an id and drops entries that are empty or not strings", async () => {
    mcp.on(WRITE, { ...stored, superseded: [ID_A, "b\nc\u202e", "", 7, null] });
    const r = await mcp.call("memory_write", { content: "x", supersedes: [ID_A] });
    expect(r.text).toBe(
      `Stored (importance: 0.80). ID: ${NEW_ID}\nMarked as outdated (superseded, still readable): ${ID_A}, b c`,
    );
    expect((r.structuredContent as { superseded: string[] }).superseded).toEqual([ID_A, "b c"]);
  });

  // "Nothing was replaced either" until supersede in rooms (RC1).
  it("a refused write says no memory was marked as outdated", async () => {
    mcp.on(WRITE, {
      stored: false,
      atom_id: null,
      importance: 0.0,
      reason: "exact duplicate",
      superseded: [],
    });
    const r = await mcp.call("memory_write", { content: "x", supersedes: [ID_A] });
    expect(r.text).toContain("NOT STORED");
    expect(r.text).toContain("No memory was marked as outdated either");
    expect(r.structuredContent).not.toHaveProperty("superseded");
  });
});

describe("memory_write: requested ids the answer does not confirm", () => {
  // "Not confirmed as replaced: …; they may still appear in reads." until
  // supersede in rooms (RC1): every outdated memory still appears in reads.
  const NOTE = (idsText: string) =>
    `\nNot confirmed as marked outdated: ${idsText}; they may still read as current.`;
  const base = `Stored (importance: 0.80). ID: ${NEW_ID}`;

  it("a missing superseded array: every requested id is unconfirmed", async () => {
    mcp.on(WRITE, { stored: true, atom_id: NEW_ID, importance: 0.8 });
    const r = await mcp.call("memory_write", { content: "x", supersedes: [ID_A, ID_B] });
    expect(r.isError).toBeFalsy();
    expect(r.text).toBe(base + NOTE(`${ID_A}, ${ID_B}`));
    expect(r.structuredContent).not.toHaveProperty("superseded");
  });

  it("an empty superseded array: every requested id is unconfirmed", async () => {
    mcp.on(WRITE, stored);
    const r = await mcp.call("memory_write", { content: "x", supersedes: [ID_A] });
    expect(r.text).toBe(base + NOTE(ID_A));
    expect(r.structuredContent).not.toHaveProperty("superseded");
  });

  it("a partial list: the mark names the confirmed, the note names the rest", async () => {
    mcp.on(WRITE, { ...stored, superseded: [ID_A] });
    const r = await mcp.call("memory_write", { content: "x", supersedes: [ID_A, ID_B] });
    expect(r.text).toBe(
      `${base}\nMarked as outdated (superseded, still readable): ${ID_A}${NOTE(ID_B)}`,
    );
    expect((r.structuredContent as { superseded: string[] }).superseded).toEqual([ID_A]);
  });

  it("compares exactly: a different letter case is not a confirmation", async () => {
    mcp.on(WRITE, { ...stored, superseded: ["Ab"] });
    const r = await mcp.call("memory_write", { content: "x", supersedes: ["aB"] });
    expect(r.text).toContain(NOTE("aB").trimStart());
  });

  it("all confirmed, or no supersedes passed: no note", async () => {
    mcp.on(WRITE, { ...stored, superseded: [ID_A] });
    const ok = await mcp.call("memory_write", { content: "x", supersedes: [ID_A] });
    expect(ok.text).not.toContain("Not confirmed");
    mcp.reset().on(WRITE, stored);
    const plain = await mcp.call("memory_write", { content: "x" });
    expect(plain.text).not.toContain("Not confirmed");
  });
});

describe("memory_write: core's refusals of a supersede write, in core's own shapes", () => {
  // Until supersede in rooms (RC1) this said that replacing is not supported in
  // a room. The 400 is unchanged byte for byte where the service has not
  // switched marking on for the room (core C2), and from a service before C2,
  // so its text now says exactly that.
  it("400 for a room domain: marking is not switched on for this room", async () => {
    mcp.on(
      WRITE,
      mnemoError(
        "VALIDATION_ERROR",
        "supersedes is not supported for room (xroom:) domains — a contribution to a shared room cannot be hidden from the other members.",
        400,
      ),
    );
    const r = await mcp.call("memory_write", {
      content: "x",
      domain: "xroom:room_01ABC",
      supersedes: [ID_A],
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(
      "This memory service has not switched on `supersedes` for this shared room, so its memories cannot be marked as outdated here.",
    );
    expect(r.text).toContain("nothing was stored and no memory was marked as outdated (400)");
    expect(r.text).toContain("Write the correction again WITHOUT `supersedes`");
    expect(r.text).not.toMatch(/not supported|\breplac/i);
  });

  // "not found in this account's memory" until supersede in rooms (RC1): a
  // write into a room looks its targets up in the room.
  it("404: names the target and says it is not where the write went", async () => {
    mcp.on(
      WRITE,
      mnemoError("NOT_FOUND", `Supersede target ${ID_A} not found`, 404, {
        failed_target_id: ID_A,
        reason: "not_found",
      }),
    );
    const r = await mcp.call("memory_write", { content: "x", supersedes: [ID_B, ID_A] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(ID_A);
    expect(r.text).toContain(
      "was not found where this write went (your own memory, or the shared room passed as domain)",
    );
    expect(r.text).not.toContain(ID_B);
    // No raw body tail: details are not echoed beyond the named fields.
    expect(r.text).not.toContain("Raw detail");
    expect(r.text).not.toContain("req_test");
  });

  // Until supersede in rooms (RC1): "already replaced by X … supersedes set to
  // X". Now: already marked, X superseded it, memory_history for the current
  // version, and how a mistaken mark is undone.
  it("409 already marked: names the target, the reason and what superseded it", async () => {
    mcp.on(
      WRITE,
      mnemoError("CONFLICT", "target already superseded", 409, {
        failed_target_id: ID_A,
        reason: "already_superseded",
        superseded_by: ID_B,
      }),
    );
    const r = await mcp.call("memory_write", { content: "x", supersedes: [ID_A] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(ID_A);
    expect(r.text).toContain("already_superseded");
    expect(r.text).toContain(
      `It is already marked: ${ID_B} superseded it. Read that memory first (memory_history shows its revisions and which one is current); if it is also outdated, write the correction with supersedes set to the current version.`,
    );
    expect(r.text).toContain(
      "To undo a mark made by mistake, write the text that should stand the same way, with the reason in the text.",
    );
    expect(r.text).not.toContain("replace that one instead");
    expect(r.text).not.toContain("Raw detail");
  });

  it("409 without superseded_by: no 'superseded it' clause", async () => {
    mcp.on(
      WRITE,
      mnemoError("CONFLICT", "target cannot be superseded", 409, {
        failed_target_id: ID_A,
        reason: "cross_domain",
      }),
    );
    const r = await mcp.call("memory_write", { content: "x", supersedes: [ID_A] });
    expect(r.text).toContain(ID_A);
    expect(r.text).toContain("cross_domain");
    expect(r.text).not.toContain("superseded it");
  });

  it("prints no field of details beyond the three it names", () => {
    const text = explainApiFailure({
      status: 409,
      method: "POST",
      path: "/memory/write",
      body: JSON.stringify({
        code: "CONFLICT",
        message: "m",
        retryable: false,
        details: {
          failed_target_id: ID_A,
          reason: "already_superseded",
          superseded_by: ID_B,
          internal_note: "SECRET-DETAIL",
        },
      }),
    });
    expect(text).not.toContain("SECRET-DETAIL");
  });

  it("normalises control characters in the fields it prints, and prints non-UUID ids", () => {
    const text = explainApiFailure({
      status: 409,
      method: "POST",
      path: "/memory/write",
      body: JSON.stringify({
        code: "CONFLICT",
        message: "m",
        retryable: false,
        details: {
          failed_target_id: ID_A,
          reason: "already\nsuperseded",
          superseded_by: "atom_9\u202e",
        },
      }),
    });
    expect(text).toContain(ID_A);
    expect(text).toContain("Reason: already superseded.");
    expect(text).toContain("It is already marked: atom_9 superseded it.");
    expect(text).not.toMatch(/[\n\u202e]/);
  });

  it("leaves other 404/409/400 answers on /memory/write as they were", () => {
    const cases: Array<[number, string]> = [
      [404, JSON.stringify({ code: "NOT_FOUND", message: "room gone", retryable: false })],
      [
        409,
        JSON.stringify({
          code: "CONFLICT",
          message: "external_ref taken",
          retryable: false,
          details: { field: "external_ref" },
        }),
      ],
      [400, JSON.stringify({ code: "VALIDATION_ERROR", message: "content too long", retryable: false })],
    ];
    for (const [status, body] of cases) {
      const text = explainApiFailure({ status, method: "POST", path: "/memory/write", body });
      expect(text).toContain("Raw detail");
      expect(text).not.toContain("no memory was marked as outdated");
    }
  });
});

describe("memory_read: include_history", () => {
  const items = [{ atom_id: ID_A, content: "old fact", domain: "general" }];

  it("is an optional boolean described without promising completeness", async () => {
    const { tools } = await mcp.client.listTools();
    const read = tools.find((t) => t.name === "memory_read")!;
    const prop = (read.inputSchema.properties as Record<string, any>).include_history;
    expect(prop.type).toBe("boolean");
    expect(read.inputSchema.required).toEqual(["query"]);
    expect(prop.description).toContain("not a promise of the complete history");
    // What a write does to the earlier memory is memory_write's to say (above);
    // this one says what a read then shows. Never says always hidden, and
    // promises no more than include_history does. Changed with supersede in
    // rooms (RC1): it said "a replaced version is marked as such, and is left
    // out when the account hides replaced memories"; a room never hides.
    expect(read.description).toContain(
      "A corrected memory can come back in its earlier wording too: it is marked as outdated and stays readable.",
    );
    expect(read.description).toContain(
      "It is left out only when the account hides superseded memories and include_history is not set; a shared room does not hide them",
    );
    expect(read.description).not.toContain("not deleted or hidden");
    expect(read.description).not.toMatch(/always hidden|are hidden by default/i);
  });

  it("is sent exactly when passed (true and false), absent otherwise", async () => {
    const cases: Array<[Record<string, unknown>, boolean | undefined]> = [
      [{ query: "q", include_history: true }, true],
      [{ query: "q", include_history: false }, false],
      [{ query: "q" }, undefined],
    ];
    for (const [args, expected] of cases) {
      mcp.reset().on(READ, { items, search_time_ms: 1 }).on(ROOMS, []);
      await mcp.callText("memory_read", args);
      const body = mcp.requestTo(READ).body as Record<string, unknown>;
      if (expected === undefined) expect(body).not.toHaveProperty("include_history");
      else expect(body.include_history).toBe(expected);
    }
    expect(readRequestBody({ query: "q" })).not.toHaveProperty("include_history");
  });

  it("shows 'replaced by <id>' and carries superseded_by on a replaced revision", async () => {
    mcp.on(READ, {
      items: [
        { atom_id: ID_A, content: "old fact", domain: "general", superseded_by: ID_B },
        { atom_id: ID_B, content: "new fact", domain: "general", supersedes: [ID_A] },
      ],
      search_time_ms: 1,
    });
    const r = await mcp.call("memory_read", { query: "fact", include_history: true });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain(`id: ${ID_A}\n   replaced by ${ID_B}`);
    expect(r.text.match(/replaced by/g)).toHaveLength(1);
    const structured = r.structuredContent as { items: Array<Record<string, unknown>> };
    expect(structured.items[0].superseded_by).toBe(ID_B);
    expect(structured.items[1]).not.toHaveProperty("superseded_by");
    expect(structured.items[1]).not.toHaveProperty("supersedes");
  });

  it("treats a null, empty or non-string superseded_by as absent, and shows a non-UUID id", async () => {
    mcp.on(READ, {
      items: [
        { atom_id: ID_A, content: "a", domain: "general", superseded_by: null },
        { atom_id: ID_B, content: "b", domain: "general", superseded_by: "" },
        { atom_id: "c", content: "c", domain: "general", superseded_by: 5 },
        { atom_id: "d", content: "d", domain: "general", superseded_by: "atom_8" },
      ],
      search_time_ms: 1,
    });
    const r = await mcp.call("memory_read", { query: "q" });
    expect(r.text.match(/replaced by/g)).toHaveLength(1);
    expect(r.text).toContain("replaced by atom_8");
    const items = (r.structuredContent as { items: Array<Record<string, unknown>> }).items;
    expect(items.map((i) => i.superseded_by)).toEqual([undefined, undefined, undefined, "atom_8"]);
  });
});
