/**
 * memory_list_recent `concept` (core#1013): only entries whose stored concepts
 * hold exactly that string. The wire forwarding is also pinned in
 * test/requests.test.ts and test/tool-wiring.test.ts; this file pins what a
 * model is shown and what it is told.
 *
 *   - the schema: an optional string of at most 200 characters, and a
 *     blank value refused before any request is made;
 *   - the body carries `concept` only when given, on every sub-request of a
 *     page (a cursor does not carry it);
 *   - an empty filtered page speaks about the concept, not about the store;
 *   - the cursor line names the concept so the next call repeats it;
 *   - the tool description stays inside the 1,024 characters some hosts cut at.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMemoryServer, type Harness } from "./harness.js";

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

function recentCalls() {
  return mcp.calls.filter((c) => c.key === RECENT);
}

const ITEM = {
  atom_id: "a1",
  content: "hit",
  domain: "general",
  concepts: ["Deploy"],
};

describe("what a model is shown", () => {
  it("concept is an optional string of at most 200 characters", async () => {
    const tool = await listedTool();
    const props = tool.inputSchema.properties as Record<
      string,
      Record<string, unknown>
    >;
    expect(props.concept.type).toBe("string");
    // Counted in characters by a refine (as memory_graph's seeds), so the
    // limit is stated in the description, not as a UTF-16 maxLength.
    expect(String(props.concept.description)).toContain("at most 200 characters");
    expect(tool.inputSchema.required ?? []).not.toContain("concept");
    expect(String(props.concept.description)).toContain(
      "'Deploy' does not match 'deploy'",
    );
  });

  it("the tool description names concept and fits in 1,024 characters", async () => {
    const tool = await listedTool();
    expect(tool.description!.length).toBeLessThanOrEqual(1024);
    expect(tool.description).toContain("`concept` narrows the list to entries that carry one concept");
  });
});

describe("the schema refuses what core refuses", () => {
  for (const bad of ["", "   ", "\t\n"]) {
    it(`a blank concept ${JSON.stringify(bad)} is refused and sends nothing`, async () => {
      mcp.on(RECENT, { items: [ITEM], next_cursor: null });
      const res = await mcp.call("memory_list_recent", { concept: bad });
      expect(res.isError).toBe(true);
      expect(recentCalls()).toHaveLength(0);
    });
  }

  it("a concept over 200 characters is refused", async () => {
    mcp.on(RECENT, { items: [ITEM], next_cursor: null });
    const res = await mcp.call("memory_list_recent", {
      concept: "x".repeat(201),
    });
    expect(res.isError).toBe(true);
    expect(recentCalls()).toHaveLength(0);
  });

  it("a concept of exactly 200 characters is accepted", async () => {
    mcp.on(RECENT, { items: [ITEM], next_cursor: null });
    const concept = "x".repeat(200);
    const res = await mcp.call("memory_list_recent", { concept });
    expect(res.isError).toBeFalsy();
    expect(mcp.requestTo(RECENT).body).toMatchObject({ concept });
  });

  // Core tests blankness with Python's str.strip(), whose whitespace set
  // differs from JS trim(): U+001C–U+001F and U+0085 are blank there, U+FEFF
  // is not. A NUL is refused there too.
  for (const bad of ["\u0085", "\u001c\u3000", "a\u0000b"]) {
    it(`${JSON.stringify(bad)} is refused like core refuses it`, async () => {
      mcp.on(RECENT, { items: [ITEM], next_cursor: null });
      const res = await mcp.call("memory_list_recent", { concept: bad });
      expect(res.isError).toBe(true);
      expect(recentCalls()).toHaveLength(0);
    });
  }

  it("a lone U+FEFF is not blank for core, so it is sent", async () => {
    mcp.on(RECENT, { items: [ITEM], next_cursor: null });
    const res = await mcp.call("memory_list_recent", { concept: "\ufeff" });
    expect(res.isError).toBeFalsy();
    expect(mcp.requestTo(RECENT).body).toMatchObject({ concept: "\ufeff" });
  });

  it("counts characters, not UTF-16 units: 200 emoji pass, 201 do not", async () => {
    mcp.on(RECENT, { items: [ITEM], next_cursor: null });
    const ok = await mcp.call("memory_list_recent", { concept: "🎉".repeat(200) });
    expect(ok.isError).toBeFalsy();
    expect(recentCalls()).not.toHaveLength(0);
    const before = recentCalls().length;
    const bad = await mcp.call("memory_list_recent", { concept: "🎉".repeat(201) });
    expect(bad.isError).toBe(true);
    expect(recentCalls()).toHaveLength(before);
  });
});

describe("the request body", () => {
  it("has no concept key when none was passed", async () => {
    mcp.on(RECENT, { items: [ITEM], next_cursor: null });
    await mcp.call("memory_list_recent", {});
    expect(mcp.requestTo(RECENT).body).not.toHaveProperty("concept");
  });

  it("carries the concept exactly as given, with the other filters", async () => {
    mcp.on(RECENT, { items: [ITEM], next_cursor: null });
    await mcp.call("memory_list_recent", {
      concept: " Deploy ",
      domain: "work",
      since: "2026-12-01T00:00:00Z",
      time_basis: "added",
    });
    expect(mcp.requestTo(RECENT).body).toMatchObject({
      concept: " Deploy ",
      domain: "work",
      time_basis: "added",
    });
  });

  it("repeats it on every sub-request of a page, cursor included", async () => {
    mcp.on(RECENT, { items: [ITEM], next_cursor: "cur_1" });
    await mcp.call("memory_list_recent", { concept: "Deploy", limit: 20 });
    const sent = recentCalls();
    expect(sent.length).toBeGreaterThan(1);
    for (const r of sent) {
      expect((r.body as Record<string, unknown>).concept).toBe("Deploy");
    }
  });
});

describe("a page listed under a concept", () => {
  it("names the concept in the cursor line", async () => {
    mcp.on(RECENT, { items: [ITEM], next_cursor: "cur_c_1" });
    const text = await mcp.callText("memory_list_recent", {
      concept: "Deploy",
      limit: 1,
    });
    expect(text).toContain(
      'More older entries exist — pass cursor: cur_c_1 with concept: "Deploy"',
    );
  });

  it("names both the basis and the concept when both were passed", async () => {
    mcp.on(RECENT, { items: [ITEM], next_cursor: "cur_c_2" });
    const text = await mcp.callText("memory_list_recent", {
      concept: "Deploy",
      time_basis: "added",
      limit: 1,
    });
    expect(text).toContain(
      `pass cursor: cur_c_2 with time_basis: 'added' and concept: "Deploy"`,
    );
  });

  it("prints an invisible character escaped, with the legend", async () => {
    mcp.on(RECENT, { items: [ITEM], next_cursor: "cur_c_4" });
    const text = await mcp.callText("memory_list_recent", {
      concept: "De\u200bploy",
      limit: 1,
    });
    expect(text).toContain('with concept: "De\\u200bploy"');
    expect(text).not.toContain("De\u200bploy");
    expect(text).toContain("JSON string literals");
  });

  it("leaves the cursor line bare without a concept", async () => {
    mcp.on(RECENT, { items: [ITEM], next_cursor: "cur_c_3" });
    const text = await mcp.callText("memory_list_recent", { limit: 1 });
    expect(text).toContain("pass cursor: cur_c_3");
    expect(text).not.toContain("concept:");
  });
});

describe("an empty page under a concept", () => {
  it("says no entries carry it and points at the exact spelling", async () => {
    mcp.on(RECENT, { items: [], next_cursor: null });
    const text = await mcp.callText("memory_list_recent", {
      concept: "deploy",
    });
    expect(text).toContain(
      'No entries in your own domains carry the concept "deploy".',
    );
    expect(text).toContain("check the spelling shown on an entry");
    expect(text).not.toContain("No memories in");
  });

  it("says the time filters also bounded it", async () => {
    mcp.on(RECENT, { items: [], next_cursor: null });
    const text = await mcp.callText("memory_list_recent", {
      concept: "deploy",
      since: "2020-01-01T00:00:00Z",
    });
    expect(text).toContain(
      'carry the concept "deploy" within the given time/author filters.',
    );
    expect(text).not.toContain("watermark");
  });

  it("past a cursor, speaks about the continuation", async () => {
    mcp.on(RECENT, { items: [], next_cursor: null });
    const text = await mcp.callText("memory_list_recent", {
      concept: "Deploy",
      cursor: "cur_x",
    });
    expect(text).toContain(
      'Nothing further in your own domains past this cursor that carries the concept "Deploy".',
    );
    expect(text).not.toContain("time/author filters");
  });

  it("past a cursor with filters, keeps the filter note", async () => {
    mcp.on(RECENT, { items: [], next_cursor: null });
    const text = await mcp.callText("memory_list_recent", {
      concept: "Deploy",
      cursor: "cur_y",
      since: "2020-01-01T00:00:00Z",
    });
    expect(text).toContain("The given time/author filters still bounded this page.");
  });

  it("escapes the concept on an empty page too", async () => {
    mcp.on(RECENT, { items: [], next_cursor: null });
    const text = await mcp.callText("memory_list_recent", {
      concept: "a\u2028b",
    });
    expect(text).toContain('carry the concept "a\\u2028b"');
    expect(text).toContain("JSON string literals");
  });
});
