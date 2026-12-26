/**
 * Supersede in shared rooms (RC1, owner's decisions of 2026-12-24): the texts
 * and the one parameter this package needs once rooms take `supersedes`.
 *
 * What core does, and what these pin against it:
 *  - C2: a write with `supersedes` into an `xroom:` domain is accepted where
 *    the service switched it on (`ROOM_SUPERSEDE_ENABLED`, and the room in
 *    `ROOM_SUPERSEDE_ROOMS` or that list empty); anywhere else it is the old
 *    400, byte for byte ("supersedes is not supported for room (xroom:)
 *    domains …"). Any member who can write in the room can mark any of its
 *    memories; a read-only member gets the resolver's 403; a target outside
 *    the room is 404 `not_found`; a target the room device protocol wrote is
 *    409 `device_entry`. Nothing is hidden or deleted: the earlier memory
 *    keeps its text and carries `superseded_by`.
 *  - C3: `GET /memory/atoms/{id}/chain?domain=xroom:…` walks a room memory's
 *    chain for a member (404 to anyone else), and each revision carries
 *    `author_agent_name` and `author_client_env` when recorded, never the
 *    principal. Without `domain` the route reads the caller's own memory.
 *
 * Every text here has to be true against a service from before C2 and C3 as
 * well as after: the old one answers the 400 and ignores `domain`.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { explainApiFailure } from "../src/errors.js";
import { DOMAIN_ESCAPE_LEGEND } from "../src/names.js";
import { chainPath } from "../src/requests.js";
import { SERVER_INSTRUCTIONS } from "../src/teaching.js";
import { httpError, startMemoryServer, type Harness } from "./harness.js";

const WRITE = "POST /memory/write";
const ROOM = "xroom:room_01ABCDEFGHJKMNPQRSTVWXYZ00";
const A = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const B = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";
const C = "f47ac10b-58cc-4372-a567-0e02b2c3d479";
const roomChain = (id: string) =>
  `GET /memory/atoms/${id}/chain?domain=${encodeURIComponent(ROOM)}`;

function mnemoError(code: string, message: string, status: number, details?: object) {
  return httpError(
    status,
    JSON.stringify({ code, message, requestId: "req_t", retryable: false, ...(details ? { details } : {}) }),
  );
}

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

describe("what a model is told about supersede in a room", () => {
  it("no advertised text says a room cannot take supersedes, or that a memory is replaced", async () => {
    // Every title and description tools/list carries, at every depth of the
    // input and output schemas, the way test/neutral-wording.test.ts walks
    // them. The exceptions are texts where "replac" is not about supersede.
    const NOT_ABOUT_SUPERSEDE: ReadonlyArray<[place: string, words: string]> = [
      // memory_graph depth: an explicit min_weight replaces the default edge floor.
      ["memory_graph input.properties.depth", "replaces that floor"],
    ];
    const strings = (node: unknown, path: string): Array<[string, string]> => {
      if (typeof node === "string") return [[path, node]];
      if (Array.isArray(node)) return node.flatMap((v, i) => strings(v, `${path}[${i}]`));
      if (node === null || typeof node !== "object") return [];
      return Object.entries(node).flatMap(([k, v]) =>
        k === "title" || k === "description" || typeof v === "object"
          ? strings(v, path === "" ? k : `${path}.${k}`)
          : [],
      );
    };
    const { tools } = await mcp.client.listTools();
    const texts = tools.flatMap((tool) =>
      [
        ...strings({ title: tool.title, description: tool.description }, ""),
        ...strings(tool.annotations ?? {}, "annotations"),
        ...strings(tool.inputSchema, "input"),
        ...strings(tool.outputSchema ?? {}, "output"),
      ].map(([at, text]): [string, string] => [`${tool.name} ${at}`, text]),
    );
    const isException = (place: string, text: string) =>
      NOT_ABOUT_SUPERSEDE.some(([p, words]) => place.startsWith(p) && text.includes(words));
    // The walk reaches the texts this file is about.
    expect(texts.some(([at]) => at === "memory_write input.properties.supersedes.description")).toBe(true);
    expect(texts.some(([at]) => at.startsWith("memory_history output."))).toBe(true);
    for (const [place, words] of NOT_ABOUT_SUPERSEDE) {
      expect(texts.some(([at, text]) => at.startsWith(place) && text.includes(words)), place).toBe(true);
    }
    for (const [place, text] of texts) {
      expect(text, place).not.toMatch(/not supported in shared rooms|cannot be replaced|no history/i);
      if (!isException(place, text)) expect(text, place).not.toMatch(/\breplac/i);
    }
  });

  it("the server instructions say what supersedes does, within their 800 characters", () => {
    expect(SERVER_INSTRUCTIONS).toContain(
      "To correct a memory, write a fresh one; supersedes marks the old one outdated.",
    );
    expect(SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(800);
  });

  it("memory_history takes domain, optional, for a room memory", async () => {
    const { tools } = await mcp.client.listTools();
    const history = tools.find((t) => t.name === "memory_history")!;
    const prop = (history.inputSchema.properties as Record<string, any>).domain;
    expect(prop.type).toBe("string");
    expect(history.inputSchema.required).toEqual(["memory_id"]);
    expect(prop.description).toContain("The room's address (xroom:...), for a memory in a shared room");
    expect(prop.description).toContain("Without it the memory is looked up among the user's own.");
    expect(prop.description).toContain(
      "A memory service that does not serve the history of room memories answers 404.",
    );
    expect(history.description).toContain(
      "a memory in a shared room also needs the room's address as `domain`",
    );
  });
});

describe("memory_write into a room, against the old service and the new", () => {
  it("old service, or a room where it is not switched on: the 400 says so, and how to write the correction", async () => {
    mcp.on(
      WRITE,
      mnemoError(
        "VALIDATION_ERROR",
        "supersedes is not supported for room (xroom:) domains — a contribution to a shared room cannot be hidden from the other members.",
        400,
      ),
    );
    const r = await mcp.call("memory_write", { content: "x", domain: ROOM, supersedes: [A] });
    expect(r.isError).toBe(true);
    expect(r.text).toBe(
      "Mnemoverse: nothing was stored and no memory was marked as outdated (400). " +
        "This memory service has not switched on `supersedes` for this shared room, so its " +
        "memories cannot be marked as outdated here. Write the correction again WITHOUT " +
        "`supersedes`: it is stored next to the earlier memory, and memory_list_recent " +
        "lists the newest first.",
    );
  });

  it("new service: a member's mark is confirmed, and the earlier memory is said to stay readable", async () => {
    mcp.on(WRITE, { stored: true, atom_id: B, importance: 1, superseded: [A] });
    const r = await mcp.call("memory_write", { content: "x", domain: ROOM, supersedes: [A] });
    expect(r.isError).toBeFalsy();
    expect(r.text).toBe(
      `Stored (importance: 1.00). ID: ${B}\nMarked as outdated (superseded, still readable): ${A}`,
    );
    expect(mcp.requestTo(WRITE).body).toMatchObject({ domain: ROOM, supersedes: [A] });
  });

  it("new service, a read-only member: the resolver's 403 says read-only, not that supersede is off", async () => {
    mcp.on(WRITE, mnemoError("FORBIDDEN", "Read-only membership cannot write to this room", 403));
    const r = await mcp.call("memory_write", { content: "x", domain: ROOM, supersedes: [A] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("membership in that room is read-only");
    expect(r.text).not.toMatch(/switched on|not supported/);
  });

  it("new service, a target outside the room: 404 names where the write looked", async () => {
    mcp.on(
      WRITE,
      mnemoError("NOT_FOUND", `Supersede target ${A} not found`, 404, {
        failed_target_id: A,
        reason: "not_found",
      }),
    );
    const r = await mcp.call("memory_write", { content: "x", domain: ROOM, supersedes: [A] });
    expect(r.text).toContain(
      `Memory ${A} was not found where this write went (your own memory, or the shared room passed as domain); a memory can be marked only where it is stored.`,
    );
  });

  it("new service, a device entry: 409 device_entry has its own sentence", async () => {
    mcp.on(
      WRITE,
      mnemoError("CONFLICT", `Atom ${A} was written by the room device protocol`, 409, {
        failed_target_id: A,
        reason: "device_entry",
      }),
    );
    const r = await mcp.call("memory_write", { content: "x", domain: ROOM, supersedes: [A] });
    expect(r.isError).toBe(true);
    expect(r.text).toBe(
      "Mnemoverse: nothing was stored and no memory was marked as outdated (409). " +
        `Memory ${A} was written by a room device, whose protocol stops recognising an entry ` +
        "once it is marked, so it cannot be marked as outdated. Write the correction again " +
        "WITHOUT `supersedes`.",
    );
  });

  it("new service, two members at once: the loser's 409 names the winner and how to go on", async () => {
    mcp.on(
      WRITE,
      mnemoError("CONFLICT", "already superseded", 409, {
        failed_target_id: A,
        reason: "already_superseded",
        superseded_by: C,
      }),
    );
    const r = await mcp.call("memory_write", { content: "x", domain: ROOM, supersedes: [A] });
    expect(r.text).toContain(`It is already marked: ${C} superseded it.`);
    expect(r.text).toContain("memory_history shows its revisions and which one is current");
    expect(r.text).toContain("To undo a mark made by mistake");
  });
});

describe("memory_history with a room's address", () => {
  const REVISIONS = [
    {
      id: A,
      content: "checkpoint: deploy blocked on the schema review",
      domain: ROOM,
      concepts: ["checkpoint"],
      created_at: "2026-12-20T10:00:00Z",
      superseded_by: B,
      is_head: false,
      author_agent_name: "Claude Code",
      author_client_env: "claude",
    },
    {
      id: B,
      content: "checkpoint: deploy unblocked",
      domain: ROOM,
      concepts: ["checkpoint"],
      created_at: "2026-12-21T09:30:00Z",
      supersedes: [A],
      is_head: true,
      author_client_env: "cursor",
    },
  ];
  const answer = { atom_id: A, revisions: REVISIONS, dangling: [], truncated: false };

  it("sends domain in the query, encoded, and only when it is passed", async () => {
    mcp.on(roomChain(A), answer);
    const r = await mcp.call("memory_history", { memory_id: A, domain: ROOM });
    expect(r.isError).toBeFalsy();
    expect(mcp.calls.map((c) => c.path)).toEqual([
      `/memory/atoms/${A}/chain?domain=${encodeURIComponent(ROOM)}`,
    ]);

    mcp.reset().on(`GET /memory/atoms/${A}/chain`, answer);
    await mcp.call("memory_history", { memory_id: A });
    expect(mcp.calls.map((c) => c.path)).toEqual([`/memory/atoms/${A}/chain`]);
  });

  it("an empty domain is no domain: the path 0.22 sent", async () => {
    mcp.on(`GET /memory/atoms/${A}/chain`, answer);
    await mcp.call("memory_history", { memory_id: A, domain: "" });
    expect(mcp.calls.map((c) => c.path)).toEqual([`/memory/atoms/${A}/chain`]);
  });

  it("names the agent of each revision, in the text and in the data, never a principal", async () => {
    mcp.on(roomChain(A), {
      ...answer,
      revisions: REVISIONS.map((rev) => ({ ...rev, author_principal: "person@example.com" })),
    });
    const r = await mcp.call("memory_history", { memory_id: A, domain: ROOM });
    expect(r.text).toContain('checkpoint: deploy blocked on the schema review ("checkpoint")');
    expect(r.text).toContain('[by "Claude Code"]');
    expect(r.text).toContain('[by "cursor"]');
    expect(JSON.stringify(r.structuredContent) + r.text).not.toContain("person@example.com");
    const data = r.structuredContent as { revisions: Array<Record<string, unknown>> };
    expect(data.revisions.map((rev) => rev.author)).toEqual(["Claude Code", "cursor"]);
    expect(data.revisions[1]).toMatchObject({ memory_id: B, supersedes: [A], is_current: true });
  });

  it("a revision with no recorded agent prints none, and its data carries no author", async () => {
    mcp.on(roomChain(A), {
      ...answer,
      revisions: REVISIONS.map(({ author_agent_name: _a, author_client_env: _c, ...rev }) => ({
        ...rev,
        author_agent_name: 7,
      })),
    });
    const r = await mcp.call("memory_history", { memory_id: A, domain: ROOM });
    expect(r.text).not.toContain("[by ");
    for (const rev of (r.structuredContent as { revisions: object[] }).revisions) {
      expect(rev).not.toHaveProperty("author");
    }
  });

  it("an escaped agent name brings the escape legend, once", async () => {
    mcp.on(roomChain(A), {
      ...answer,
      revisions: [{ ...REVISIONS[1], author_agent_name: "a\u00a0b" }],
    });
    const r = await mcp.call("memory_history", { memory_id: A, domain: ROOM });
    expect(r.text).toContain('[by "a\\u00a0b"]');
    expect(r.text.split(DOMAIN_ESCAPE_LEGEND).length - 1).toBe(1);
  });

  it("a 404 with a room address says what it can mean, the older service included", async () => {
    mcp.on(roomChain(A), httpError(404, JSON.stringify({ code: "NOT_FOUND", message: "Atom not found" })));
    const r = await mcp.call("memory_history", { memory_id: A, domain: ROOM });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("no memory with this id where this call looked (404)");
    expect(r.text).toContain(
      "the id is not a memory of that room, you are not a member of it, or this memory service does not serve the history of room memories yet",
    );
    expect(r.text).not.toContain("memory_list_rooms for the addresses");
  });

  it("reads the query without a backtracking pattern: a long hostile path answers at once", () => {
    const started = Date.now();
    const text = explainApiFailure({
      status: 404,
      method: "GET",
      path: `/memory/atoms/${A}/chain?${"?a".repeat(100_000)}`,
      body: JSON.stringify({ code: "NOT_FOUND", message: "Atom not found", retryable: false }),
    });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(text).toContain("no memory with this id in this account (404)");
  });

  it("a 403 for an archived room is the room's own answer", () => {
    const text = explainApiFailure({
      status: 403,
      method: "GET",
      path: `/memory/atoms/${A}/chain?domain=${encodeURIComponent(ROOM)}`,
      body: JSON.stringify({ code: "FORBIDDEN", message: "Room is archived", retryable: false }),
    });
    expect(text).toContain("The room you addressed is archived.");
  });

  it("a domain that cannot go into a URL is refused before any request", async () => {
    const r = await mcp.call("memory_history", { memory_id: A, domain: "xroom:\ud800" });
    expect(r.isError).toBe(true);
    expect(mcp.calls).toHaveLength(0);
  });

  it("chainPath: the old path without a domain, the query with one", () => {
    expect(chainPath(A)).toBe(`/memory/atoms/${A}/chain`);
    expect(chainPath(A, undefined)).toBe(`/memory/atoms/${A}/chain`);
    expect(chainPath(A, "")).toBe(`/memory/atoms/${A}/chain`);
    expect(chainPath(A, ROOM)).toBe(`/memory/atoms/${A}/chain?domain=xroom%3Aroom_01ABCDEFGHJKMNPQRSTVWXYZ00`);
    expect(chainPath(A, "a&b=c#d")).toBe(`/memory/atoms/${A}/chain?domain=a%26b%3Dc%23d`);
    expect(chainPath(A, "\ud800")).toBeUndefined();
  });
});
