/**
 * `occurred_at` on memory_write: when the remembered thing happened.
 *
 * The core contract these pin (mnemoverse-core, origin/main, schemas.py
 * WriteRequestSchema): `occurred_at: datetime | None`; a naive value is UTC; a
 * value before 1970-01-01 or more than 5 minutes ahead of the server clock is
 * a validation error, answered as 400 `{code: "VALIDATION_ERROR", details:
 * {errors: [{loc: ["body", "occurred_at"], msg, type}]}}`. The answer to a
 * write does not repeat the date.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { explainApiFailure } from "../src/errors.js";
import { writeRequestBody } from "../src/requests.js";
import { httpError, startMemoryServer, type Harness } from "./harness.js";

const WRITE = "POST /memory/write";
const RECENT = "POST /memory/recent";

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

async function described(tool: string, param: string): Promise<string> {
  const { tools } = await mcp.client.listTools();
  const props = tools.find((t) => t.name === tool)!.inputSchema.properties as Record<
    string,
    { description?: string }
  >;
  return props[param]?.description ?? "";
}

/** Core's 400 for refused arguments, `loc` as FastAPI writes it. */
function refused(...locs: string[][]): string {
  return JSON.stringify({
    code: "VALIDATION_ERROR",
    message: "Request validation failed",
    requestId: "req_test",
    retryable: false,
    details: {
      errors: locs.map((loc) => ({
        type: "value_error",
        loc,
        msg: "Value error, occurred_at may not be in the future",
      })),
    },
  });
}

describe("memory_write: sending an event date", () => {
  it("is an optional string, and says which dates it is for and which it is not for", async () => {
    const { tools } = await mcp.client.listTools();
    const write = tools.find((t) => t.name === "memory_write")!;
    const prop = (write.inputSchema.properties as Record<string, Record<string, unknown>>)
      .occurred_at;
    expect(prop.type).toBe("string");
    expect(prop.maxLength).toBe(40);
    expect(write.inputSchema.required).toEqual(["content"]);
    const d = await described("memory_write", "occurred_at");
    expect(d).toContain("for an event whose exact day is known");
    expect(d).toContain("'2026-11-04'");
    expect(d).toContain("A date without a time is read as 00:00 UTC, so an event of the current day is exact only with its time");
    expect(d).toContain("Not for a date known only by its month or year");
    expect(d).toContain("a fact that is still true");
    expect(d).toContain("A value in the future, or before 1970, is refused");
    expect(d).toContain("those dates belong in `content`");
    expect(d).toContain("it cannot be changed later");
  });

  it.each([
    "2026-11-04",
    "2026-11-04T15:30:00+03:00",
    "2026-11-04 15:30:00",
  ])("sends %s verbatim and says which date was sent", async (occurred_at) => {
    mcp.on(WRITE, { stored: true, atom_id: "atom_1", importance: 1 });
    const r = await mcp.call("memory_write", { content: "met Ada", occurred_at });
    expect(mcp.requestTo(WRITE).body).toMatchObject({ content: "met Ada", occurred_at });
    expect(r.text).toBe(
      `Stored (importance: 1.00). ID: atom_1\nEvent date sent: ${occurred_at}`,
    );
  });

  it("sends it for a shared room too", async () => {
    mcp.on(WRITE, { stored: true, atom_id: "atom_1", importance: 1 });
    await mcp.call("memory_write", {
      content: "met Ada",
      domain: "xroom:room_01ABC",
      occurred_at: "2026-11-04",
    });
    expect(mcp.requestTo(WRITE).body).toMatchObject({
      domain: "xroom:room_01ABC",
      occurred_at: "2026-11-04",
    });
  });

  it.each([{}, { occurred_at: "" }])("sends and says nothing for %j", async (extra) => {
    mcp.on(WRITE, { stored: true, atom_id: "atom_1", importance: 1 });
    const r = await mcp.call("memory_write", { content: "x", ...extra });
    expect(mcp.requestTo(WRITE).body).toEqual({ content: "x", concepts: [], domain: "general" });
    expect(r.text).toBe("Stored (importance: 1.00). ID: atom_1");
  });

  // Core reads a bare number as Unix seconds, so "2026" would be stored as
  // 1970-01-01, for good.
  it.each(["2026", "20261104", "1730000000", "2026-11", "4 November 2026", "yesterday"])(
    "refuses %s before any request: it does not start with a full date",
    async (occurred_at) => {
      const r = await mcp.call("memory_write", { content: "x", occurred_at });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("occurred_at must start with a full date, e.g. 2026-11-04");
      expect(r.text).toContain(
        "If only the month or year is known, omit it and put the date in `content`.",
      );
      expect(mcp.calls).toEqual([]);
    },
  );

  it("the body is byte-identical to before when no date is given", () => {
    const bare = JSON.stringify(writeRequestBody({ content: "c", domain: "d" }));
    expect(bare).toBe('{"content":"c","concepts":[],"domain":"d"}');
    expect(JSON.stringify(writeRequestBody({ content: "c", domain: "d", occurred_at: "" }))).toBe(
      bare,
    );
    expect(
      JSON.stringify(writeRequestBody({ content: "c", domain: "d", occurred_at: "2026-11-04" })),
    ).toBe('{"content":"c","concepts":[],"domain":"d","occurred_at":"2026-11-04"}');
  });
});

describe("memory_write: core refuses the event date", () => {
  it("says nothing was stored, what a valid date is, and where a plan goes", async () => {
    mcp.on(WRITE, httpError(400, refused(["body", "occurred_at"])));
    const r = await mcp.call("memory_write", { content: "x", occurred_at: "2999-01-01" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(
      "nothing was stored, because the event date in `occurred_at` was refused (400)",
    );
    expect(r.text).toContain("not in the future");
    expect(r.text).toContain("put the date in `content`");
    expect(r.text).toContain("Raw detail");
  });

  const failure = (body: string, path = "/memory/write") => ({
    status: 400,
    body,
    method: "POST",
    path,
  });

  it("is complete without the raw detail a host can switch off", () => {
    const text = explainApiFailure(failure(refused(["body", "occurred_at"])), {
      rawDetail: false,
    });
    expect(text).toContain("`occurred_at` was refused");
    expect(text).not.toContain("detail below");
  });

  it("keeps the generic text when another argument was refused, alone or as well", () => {
    for (const body of [
      refused(["body", "content"]),
      refused(["body", "occurred_at"], ["body", "content"]),
      refused(["body", "occurred_at"], ["body"]),
    ]) {
      const text = explainApiFailure(failure(body));
      expect(text).toContain("rejected the CONTENTS of this request (400)");
      expect(text).not.toContain("the event date in");
    }
    expect(
      explainApiFailure(failure(refused(["body", "occurred_at"]), "/memory/read")),
    ).toContain("rejected the CONTENTS");
  });
});

describe("memory_list_recent: memories written over MCP can carry their own date", () => {
  it("no longer says that memory_write has none", async () => {
    const { tools } = await mcp.client.listTools();
    const all = JSON.stringify(tools);
    expect(all).not.toContain("Memories saved with memory_write have none");
    expect(all).not.toContain("imports and API writes that carry one");
    expect(await described("memory_list_recent", "time_basis")).toContain(
      "entries that carry occurred_at, such as something saved later than it happened, or an import",
    );
  });

  it("since says that a dated entry saved later can fall outside the window", async () => {
    const d = await described("memory_list_recent", "since");
    expect(d).toContain("'What is new since the last look' is a question about 'added'");
    expect(d).toContain(
      "an entry saved after that moment about something dated before it falls outside",
    );
  });

  it("the empty feed names the field, not the client that wrote it", async () => {
    mcp.on("GET /memory/rooms", []).on(RECENT, { items: [], next_cursor: null });
    const text = await mcp.callText("memory_list_recent", { since: "2020-01-01" });
    expect(text).toContain(
      "Entries saved since then with an earlier event date (occurred_at) are listed" +
        " only with time_basis: 'added'.",
    );
  });
});
