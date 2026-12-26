/**
 * memory_list_recent `time_basis` (core#991): "event" (default) orders and
 * bounds the feed by each entry's own date (occurred_at, else created_at);
 * "added" by when the entry was saved (created_at).
 *
 * What these tests pin, beyond the wire forwarding in test/requests.test.ts,
 * test/tool-wiring.test.ts and test/list-recent-budget.test.ts:
 *
 *   - the schema a model sees: a plain two-value enum, and the tool
 *     description inside the 1,024 characters some hosts cut at;
 *   - `time_basis: ""` is absent, as `cursor: ""` and `since: ""` are;
 *   - the empty answer with a watermark is true under both bases: under the
 *     default it may not say "nothing new", because an entry saved after the
 *     watermark with an earlier event date is outside that window;
 *   - the cursor hint names the basis under "added", so a model that follows
 *     it does not get core's cross-basis 400;
 *   - when the model does send a cursor with the other basis, core's own
 *     sentence, which names both bases, reaches it.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { httpError, startMemoryServer, type Harness } from "./harness.js";

const RECENT = "POST /memory/recent";
const ROOMS = "GET /memory/rooms";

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

async function listedTool() {
  const { tools } = await mcp.client.listTools();
  const tool = tools.find((t) => t.name === "memory_list_recent");
  expect(tool).toBeDefined();
  return tool!;
}

describe("what a model is shown", () => {
  it("the tool description fits in 1,024 characters", async () => {
    const tool = await listedTool();
    expect(tool.description!.length).toBeLessThanOrEqual(1024);
    // What gives "new since the last look" is in the description itself, not
    // only in the `since` parameter, so the two cannot disagree.
    expect(tool.description).toContain("time_basis 'added' gives what is new since then");
  });

  it("time_basis is an optional enum of exactly event and added", async () => {
    const tool = await listedTool();
    const props = tool.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(props.time_basis.type).toBe("string");
    expect(props.time_basis.enum).toEqual(["event", "added"]);
    expect(tool.inputSchema.required ?? []).not.toContain("time_basis");
  });
});

describe("an empty time_basis", () => {
  it("is read as absent: no error, and nothing sent", async () => {
    mcp.on(RECENT, {
      items: [{ atom_id: "a1", content: "hit", domain: "general" }],
      next_cursor: null,
    });

    const res = await mcp.call("memory_list_recent", { time_basis: "" });

    expect(res.isError).toBeFalsy();
    expect(mcp.requestTo(RECENT).body).not.toHaveProperty("time_basis");
  });
});

describe("an empty feed with a watermark", () => {
  const SINCE = "2020-01-01T00:00:00Z";

  it("under the default basis says no entries are DATED after it, and points at 'added'", async () => {
    mcp.on(RECENT, { items: [], next_cursor: null });

    const text = await mcp.callText("memory_list_recent", { since: SINCE });

    expect(text).toContain(
      "No entries in your own domains are dated at or after your watermark. " +
        "Entries saved since then with an earlier event date " +
        "(occurred_at) are listed only with time_basis: 'added'.",
    );
    expect(text).not.toContain("Nothing new");
  });

  it("names the default basis the same way when 'event' is passed", async () => {
    mcp.on(RECENT, { items: [], next_cursor: null });

    const text = await mcp.callText("memory_list_recent", {
      since: SINCE,
      time_basis: "event",
    });

    expect(text).toContain("are dated at or after your watermark");
  });

  it("under 'added' says nothing was saved since it", async () => {
    mcp.on(RECENT, { items: [], next_cursor: null });

    const text = await mcp.callText("memory_list_recent", {
      since: SINCE,
      time_basis: "added",
    });

    expect(text).toContain("Nothing was saved in your own domains since your watermark.");
    expect(text).not.toContain("are dated at or after");
  });
});

describe("the cursor hint", () => {
  const PAGE = {
    items: [{ atom_id: "a1", content: "hit", domain: "general" }],
    next_cursor: "cur_added_1",
  };

  it("names time_basis 'added' when the page was listed under it", async () => {
    mcp.on(RECENT, PAGE);

    const res = await mcp.call("memory_list_recent", { limit: 1, time_basis: "added" });

    expect(res.text).toContain(
      "More older entries exist — pass cursor: cur_added_1 with time_basis: 'added'",
    );
    expect((res.structuredContent as { next_cursor?: unknown }).next_cursor).toBe(
      "cur_added_1",
    );
  });

  it("stays the bare cursor under the default basis, which continues without it", async () => {
    mcp.on(RECENT, PAGE);

    const text = await mcp.callText("memory_list_recent", { limit: 1 });

    expect(text).toContain("More older entries exist — pass cursor: cur_added_1");
    expect(text).not.toContain("time_basis");
  });
});

describe("a cursor sent with the other basis", () => {
  it("returns core's 400 sentence, which names both bases", async () => {
    // Core's MnemoError for this case, word for word (mnemoverse-core
    // src/mnemo/api/routes.py, #991, merged as 00c8da4b).
    const coreSentence =
      "This cursor continues a time_basis='added' feed but the request asks for " +
      "time_basis='event'; send it with time_basis='added', or drop the cursor " +
      "to start the other feed from its first page";
    mcp.on(
      RECENT,
      httpError(
        400,
        JSON.stringify({
          code: "VALIDATION_ERROR",
          message: coreSentence,
          requestId: "req_01",
          retryable: false,
          details: null,
        }),
      ),
    );

    const res = await mcp.call("memory_list_recent", {
      cursor: "cur_added_1",
      time_basis: "event",
    });

    expect(res.isError).toBe(true);
    expect(res.text).toContain("(400)");
    expect(res.text).toContain(coreSentence);
  });
});
