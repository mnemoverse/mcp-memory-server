/**
 * memory_read `concept` (core#1020): only matches that carry exactly that
 * concept. The schema is the one memory_list_recent's `concept` uses
 * (test/list-recent-concept.test.ts), so the two refuse the same values; this
 * file pins it on memory_read, plus what is new here:
 *
 *   - the body carries `concept` only when given;
 *   - an empty result under a concept names it, says the search is
 *     approximate, and points at memory_list_recent for the complete view;
 *   - an escaped concept brings the escape legend once, within the cap;
 *   - the description says the filter is approximate and names the feed.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMemoryServer, type Harness } from "./harness.js";
import { MAX_RESULT_CHARS } from "../src/tools.js";

const READ = "POST /memory/read";
const ROOMS = "GET /memory/rooms";
const STATS = "GET /memory/stats";

let mcp: Harness;

beforeAll(async () => {
  mcp = await startMemoryServer();
});
afterAll(async () => {
  await mcp.close();
});
beforeEach(() => {
  mcp
    .reset()
    .on(ROOMS, [])
    .on(STATS, { total_atoms: 1, domains: ["work"] });
});

const ITEM = {
  atom_id: "a1",
  content: "hit",
  domain: "general",
  concepts: ["Deploy"],
};

function readCalls() {
  return mcp.calls.filter((c) => c.key === READ);
}

async function conceptProp() {
  const { tools } = await mcp.client.listTools();
  const tool = tools.find((t) => t.name === "memory_read");
  expect(tool).toBeDefined();
  const props = tool!.inputSchema.properties as Record<
    string,
    Record<string, unknown>
  >;
  return { tool: tool!, concept: props.concept };
}

describe("what a model is shown", () => {
  it("concept is an optional string, described as exact and approximate", async () => {
    const { tool, concept } = await conceptProp();
    expect(concept.type).toBe("string");
    expect(tool.inputSchema.required ?? []).not.toContain("concept");
    const d = String(concept.description);
    expect(d).toContain("at most 200 characters");
    expect(d).toContain("matched exactly, case included");
    expect(d).toContain("Approximate");
    expect(d).toContain("fewer than top_k, or none");
    expect(d).toContain("memory_list_recent with concept");
  });
});

describe("the schema refuses what core refuses", () => {
  it("200 characters are accepted, 201 are refused", async () => {
    mcp.on(READ, { items: [ITEM] });
    const ok = await mcp.call("memory_read", {
      query: "q",
      concept: "x".repeat(200),
    });
    expect(ok.isError).toBeFalsy();
    expect(readCalls()).toHaveLength(1);
    const bad = await mcp.call("memory_read", {
      query: "q",
      concept: "x".repeat(201),
    });
    expect(bad.isError).toBe(true);
    expect(readCalls()).toHaveLength(1);
  });

  it("counts an astral character as one: 200 emoji pass, 201 do not", async () => {
    mcp.on(READ, { items: [ITEM] });
    const ok = await mcp.call("memory_read", {
      query: "q",
      concept: "🎉".repeat(200),
    });
    expect(ok.isError).toBeFalsy();
    expect(readCalls()).toHaveLength(1);
    const bad = await mcp.call("memory_read", {
      query: "q",
      concept: "🎉".repeat(201),
    });
    expect(bad.isError).toBe(true);
    expect(readCalls()).toHaveLength(1);
  });

  // Core's blank test is Python's str.strip(): U+001C–U+001F and U+0085 are
  // blank there, U+FEFF is not. A NUL is refused there too.
  for (const bad of ["", "   ", "\t\n", "\u0085", "\u001c", "\u001c　"]) {
    it(`a blank concept ${JSON.stringify(bad)} is refused and sends nothing`, async () => {
      mcp.on(READ, { items: [ITEM] });
      const res = await mcp.call("memory_read", { query: "q", concept: bad });
      expect(res.isError).toBe(true);
      expect(readCalls()).toHaveLength(0);
    });
  }

  it("a concept with a NUL is refused and sends nothing", async () => {
    mcp.on(READ, { items: [ITEM] });
    const res = await mcp.call("memory_read", {
      query: "q",
      concept: "a\u0000b",
    });
    expect(res.isError).toBe(true);
    expect(readCalls()).toHaveLength(0);
  });

  it("a lone U+FEFF is not blank for core, so it is sent", async () => {
    mcp.on(READ, { items: [ITEM] });
    const res = await mcp.call("memory_read", {
      query: "q",
      concept: "﻿",
    });
    expect(res.isError).toBeFalsy();
    expect(mcp.requestTo(READ).body).toMatchObject({ concept: "﻿" });
  });
});

describe("the request body", () => {
  it("has no concept key when none was passed", async () => {
    mcp.on(READ, { items: [ITEM] });
    await mcp.call("memory_read", { query: "q" });
    expect(mcp.requestTo(READ).body).not.toHaveProperty("concept");
  });

  it("carries the concept exactly as given, with the other filters", async () => {
    mcp.on(READ, { items: [ITEM] });
    await mcp.call("memory_read", {
      query: "q",
      concept: " Deploy ",
      domain: "work",
      since: "2026-12-01T00:00:00Z",
    });
    expect(mcp.requestTo(READ).body).toMatchObject({
      query: "q",
      concept: " Deploy ",
      domain: "work",
      since: "2026-12-01T00:00:00Z",
    });
  });

  it("a non-empty result under a concept adds no concept text", async () => {
    mcp.on(READ, { items: [ITEM] });
    const text = await mcp.callText("memory_read", {
      query: "q",
      concept: "Deploy",
    });
    expect(text).not.toContain("carried the concept");
    expect(text).not.toContain("memory_list_recent");
  });
});

describe("an empty result under a concept", () => {
  it("names the concept, says the search is approximate, points at the feed", async () => {
    mcp.on(READ, { items: [] });
    const text = await mcp.callText("memory_read", {
      query: "q",
      concept: "deploy",
    });
    expect(text).toBe(
      'No match in your own domains carried the concept "deploy". A concept ' +
        "matches exactly, case included, and on a search it is approximate: a " +
        "rare one can be missed. For every entry that carries it, use " +
        "memory_list_recent with the same concept.",
    );
  });

  it("asks for the same domain too when one was searched", async () => {
    mcp.on(READ, { items: [] });
    const text = await mcp.callText("memory_read", {
      query: "q",
      concept: "deploy",
      domain: "work",
    });
    expect(text).toContain('carried the concept "deploy".');
    expect(text).toContain("use memory_list_recent with the same concept and domain.");
  });

  it("says the time/author filters also bounded it", async () => {
    mcp.on(READ, { items: [] });
    const text = await mcp.callText("memory_read", {
      query: "q",
      concept: "deploy",
      since: "2020-01-01T00:00:00Z",
    });
    expect(text).toContain(
      'carried the concept "deploy" within the given time/author filters.',
    );
    expect(text).not.toContain("Nothing in your own domains matches");
  });

  it("keeps structuredContent empty", async () => {
    mcp.on(READ, { items: [] });
    const res = await mcp.call("memory_read", { query: "q", concept: "deploy" });
    expect(res.structuredContent).toEqual({ items: [] });
  });

  it("prints an escaped concept with the legend once", async () => {
    mcp.on(READ, { items: [] });
    const text = await mcp.callText("memory_read", {
      query: "q",
      concept: "a b",
    });
    expect(text).toContain('carried the concept "a\\u2028b".');
    expect(text).not.toContain("a b");
    expect(text.split("JSON string literals")).toHaveLength(2);
  });

  it("stays within the result cap for the longest escaped concept", async () => {
    mcp.on(READ, { items: [] });
    // 200 characters, each one printed as an escaped surrogate pair: the
    // longest literal an accepted concept can print as.
    const concept = "\u{e0001}".repeat(200);
    const text = await mcp.callText("memory_read", { query: "q", concept });
    expect(text).toContain('"' + "\\udb40\\udc01".repeat(200) + '"');
    expect(text.split("JSON string literals")).toHaveLength(2);
    expect(text.length).toBeLessThanOrEqual(MAX_RESULT_CHARS);
  });
});
