/**
 * What memory_write says when the memory service did not store the write.
 *
 * The core contract these pin (mnemoverse-core, origin/main):
 *  - The hosted service refuses a write only when the same organisation and
 *    domain already hold a live memory with the same bytes, and answers
 *    `{stored: false, importance: 1.0, reason: "exact_duplicate",
 *    duplicate_of: <uuid>}` (memory_engine._duplicate_write_result). Nothing
 *    of the refused write (concepts, event date) reaches the existing memory.
 *  - With that check off, a self-hosted or older core runs the similarity gate
 *    (_novelty_gate_refusal): "Below importance threshold (x < y)", or a
 *    longer sentence of its own for a shared room.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMemoryServer, type Harness } from "./harness.js";

const WRITE = "POST /memory/write";
const ID_A = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const ID_B = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";
const DUPLICATE = {
  stored: false,
  atom_id: null,
  importance: 1.0,
  reason: "exact_duplicate",
  duplicate_of: ID_A,
};

let mcp: Harness;

beforeAll(async () => {
  mcp = await startMemoryServer();
});
afterAll(async () => {
  await mcp.close();
});
beforeEach(() => {
  mcp.reset();
});

describe("memory_write: the exact text is already saved", () => {
  const SAVED =
    `NOT STORED — this exact text is already saved in this domain (ID: ${ID_A}).` +
    " Nothing new was stored, and there is no need to write it again.";

  it("names the existing memory, and says nothing about novelty or a gate", async () => {
    mcp.on(WRITE, DUPLICATE);
    const r = await mcp.call("memory_write", { content: "x" });
    expect(r.isError).toBeFalsy();
    expect(r.text).toBe(SAVED);
    // `importance: 1.0` is dropped: beside a refusal it reads as "all new".
    expect(r.structuredContent).toEqual({
      stored: false,
      memory_id: null,
      reason: "exact_duplicate",
      duplicate_of: ID_A,
    });
  });

  it("says room for a shared room", async () => {
    mcp.on(WRITE, DUPLICATE);
    const text = await mcp.callText("memory_write", {
      content: "x",
      domain: "xroom:room_01ABC",
    });
    expect(text).toContain(`already saved in this room (ID: ${ID_A}).`);
    expect(text).not.toContain("Restatements");
  });

  // The same text sent again to correct a date, or to replace another memory
  // with it: core changes nothing, so "no need to write it again" would leave
  // the wrong date or the outdated memory in place.
  it.each([
    [{ concepts: ["a"] }, "concepts"],
    [{ occurred_at: "2026-11-04" }, "event date"],
    [{ supersedes: [ID_B] }, "`supersedes` list"],
    [{ occurred_at: "2026-11-04", supersedes: [ID_A] }, "event date and `supersedes` list"],
    [
      { concepts: ["a"], occurred_at: "2026-11-04", supersedes: [ID_B] },
      "concepts, event date, and `supersedes` list",
    ],
  ])("with %j says what did not apply, and how to make the change", async (extra, what) => {
    mcp.on(WRITE, DUPLICATE);
    const text = await mcp.callText("memory_write", { content: "x", ...extra });
    // "the ids it replaces" until supersede in rooms (RC1).
    expect(text).toBe(
      `NOT STORED — this exact text is already saved in this domain (ID: ${ID_A}).` +
        ` Nothing was changed: this write's ${what} did not apply.` +
        " To make a change, write the fact in different words and list the ids it" +
        " corrects in `supersedes`.",
    );
    expect(text).not.toContain("no need to write it again");
  });

  // Until supersede in rooms (RC1) the way out in a room named no supersedes,
  // because a room did not take it ("a room entry cannot be replaced"). A room
  // takes it now; a service that has not switched it on for the room says so
  // with its 400.
  it("in a room the way out names supersedes too", async () => {
    mcp.on(WRITE, DUPLICATE);
    const text = await mcp.callText("memory_write", {
      content: "x",
      domain: "xroom:room_01ABC",
      occurred_at: "2026-11-04",
    });
    expect(text).toBe(
      `NOT STORED — this exact text is already saved in this room (ID: ${ID_A}).` +
        " Nothing was changed: this write's event date did not apply." +
        " To make a change, write the fact in different words and list the ids it" +
        " corrects in `supersedes`.",
    );
    expect(text).not.toMatch(/cannot be replaced/);
  });

  it("says nothing about them when they were empty", async () => {
    mcp.on(WRITE, DUPLICATE);
    const text = await mcp.callText("memory_write", {
      content: "x",
      concepts: [],
      occurred_at: "",
    });
    expect(text).toBe(SAVED);
  });

  it("cleans duplicate_of as it cleans other ids, and does without one it cannot use", async () => {
    mcp.on(WRITE, { ...DUPLICATE, duplicate_of: "b\nc\u202e" });
    const cleaned = await mcp.call("memory_write", { content: "x" });
    expect(cleaned.text).toContain("(ID: b c).");
    expect(cleaned.structuredContent).toMatchObject({ duplicate_of: "b c" });

    for (const duplicate_of of [undefined, null, 7, " "]) {
      mcp.reset().on(WRITE, { ...DUPLICATE, duplicate_of });
      const r = await mcp.call("memory_write", { content: "x" });
      expect(r.isError).toBeFalsy();
      expect(r.text).toContain("already saved in this domain. Nothing new was stored");
      expect(r.structuredContent).not.toHaveProperty("duplicate_of");
    }
  });
});

describe("memory_write: other refusals say only what the service said", () => {
  it("the similarity gate keeps its rule, its score and its advice", async () => {
    mcp.on(WRITE, {
      stored: false,
      importance: 0.047,
      reason: "Below importance threshold (0.047 < 0.1)",
    });
    const text = await mcp.callText("memory_write", { content: "x" });
    expect(text).toContain("a near-duplicate is refused");
    expect(text).toContain("Novelty score 0.05");
    expect(text).not.toContain("exact text");
  });

  it("the room gate is recognised by its reason, not by the address", async () => {
    const roomReason =
      "Refused as a duplicate: by embedding, this message is indistinguishable from one" +
      " already in this room (novelty 0.000).";
    mcp.on(WRITE, { stored: false, importance: 0, reason: roomReason });
    const args = { content: "x", domain: "xroom:room_01ABC" };
    expect(await mcp.callText("memory_write", args)).toContain(
      "Restatements are allowed in rooms",
    );
    // A core from before the room rule answers a room with the general reason.
    mcp.reset().on(WRITE, {
      stored: false,
      importance: 0.047,
      reason: "Below importance threshold (0.047 < 0.1)",
    });
    const older = await mcp.callText("memory_write", args);
    expect(older).toContain("a near-duplicate is refused");
    expect(older).not.toContain("Restatements");
  });

  it("a reason this client does not know is quoted, with no mechanism and no score", async () => {
    mcp.on(WRITE, { stored: false, importance: 0.3, reason: "domain is archived" });
    const r = await mcp.call("memory_write", { content: "x" });
    expect(r.text).toBe(
      'NOT STORED — nothing was saved. Server reason: "domain is archived".',
    );
    expect(r.structuredContent).toEqual({
      stored: false,
      memory_id: null,
      reason: "domain is archived",
      importance: 0.3,
    });
  });
});

describe("no description says a similar memory is refused", () => {
  it("memory_write and memory_read", async () => {
    const { tools } = await mcp.client.listTools();
    const read = tools.find((t) => t.name === "memory_read")!;
    expect(read.description).not.toContain("too close to an existing memory");
    const write = tools.find((t) => t.name === "memory_write")!;
    const out = write.outputSchema!.properties as Record<string, { description: string }>;
    expect(out.stored.description).toBe("Whether the memory was stored.");
    expect(out.reason.description).toContain('"exact_duplicate" when the same text');
    expect(out.duplicate_of.description).toContain("already holds this exact text");
    expect(write.outputSchema!.required).toEqual(["stored", "memory_id"]);
  });
});
