/**
 * A concept is printed exactly (#273): each one as a JSON string literal
 * (src/names.ts), so a stored concept that itself contains ", " is one quoted
 * item and not two, an invisible character shows as an escape with the legend,
 * and the structured item carries the same concepts as an array.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DOMAIN_ESCAPE_LEGEND } from "../src/names.js";
import { formatReadItem, formatRecentItem, structuredItem } from "../src/render.js";
import { startMemoryServer, type Harness } from "./harness.js";

const READ = "POST /memory/read";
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

const item = (concepts: unknown) => ({
  atom_id: "a1",
  content: "hit",
  domain: "general",
  concepts,
});

describe("the text of one entry", () => {
  it("prints each concept quoted, on a read line and a feed line", () => {
    const concepts = ["Deploy", "new york"];
    expect(formatReadItem(item(concepts) as never, 0)).toContain('1. hit ("Deploy", "new york")');
    expect(formatRecentItem(item(concepts) as never, 0)).toContain('1. hit ("Deploy", "new york")');
  });

  it("a concept containing ', ' round-trips: one literal, recoverable by JSON.parse", () => {
    const stored = "new york, usa";
    const line = formatReadItem(item([stored, "b"]) as never, 0);
    expect(line).toContain('("new york, usa", "b")');
    const printed = JSON.parse(`[${line.slice(line.indexOf("(") + 1, line.indexOf(")"))}]`);
    expect(printed).toEqual([stored, "b"]);
    // And the two-concept spelling is a different line.
    expect(formatReadItem(item(["new york", "usa", "b"]) as never, 0)).not.toBe(line);
  });

  it("an entry with no concepts prints no parentheses", () => {
    expect(formatReadItem(item([]) as never, 0)).not.toContain("(");
    expect(formatRecentItem(item(undefined) as never, 0)).not.toContain("(");
  });
});

describe("structured items carry concepts", () => {
  it("structuredItem has concepts exactly as stored, and omits the key when there are none", () => {
    expect(structuredItem(item(["a, b", "c"]) as never).concepts).toEqual(["a, b", "c"]);
    expect(structuredItem(item([]) as never)).not.toHaveProperty("concepts");
    expect(structuredItem(item(undefined) as never)).not.toHaveProperty("concepts");
  });

  it("memory_read and memory_list_recent declare and return it", async () => {
    const { tools } = await mcp.client.listTools();
    for (const name of ["memory_read", "memory_list_recent"]) {
      const schema = tools.find((t) => t.name === name)?.outputSchema as unknown as {
        properties: { items: { items: { properties: Record<string, { type?: string; items?: { type?: string } }>; required?: string[] } } };
      };
      const props = schema.properties.items.items.properties;
      expect(props.concepts?.type).toBe("array");
      expect(props.concepts?.items?.type).toBe("string");
      expect(schema.properties.items.items.required).not.toContain("concepts");
    }
    mcp.on(READ, { items: [item(["a, b", "c"])] });
    const read = await mcp.call("memory_read", { query: "q" });
    expect((read.structuredContent as { items: { concepts: string[] }[] }).items[0].concepts).toEqual(["a, b", "c"]);
    mcp.on(RECENT, { items: [item(["a, b", "c"])], next_cursor: null });
    const recent = await mcp.call("memory_list_recent", {});
    expect((recent.structuredContent as { items: { concepts: string[] }[] }).items[0].concepts).toEqual(["a, b", "c"]);
  });
});

describe("an escaped concept brings the legend", () => {
  const sneaky = "dep\u200bloy"; // zero-width space inside

  it("memory_read: escaped in the text, legend present once", async () => {
    mcp.on(READ, { items: [item([sneaky])] });
    const res = await mcp.call("memory_read", { query: "q" });
    expect(res.text).toContain('("dep\\u200bloy")');
    expect(res.text.split(DOMAIN_ESCAPE_LEGEND)).toHaveLength(2);
  });

  it("memory_list_recent: escaped in the text, legend present once", async () => {
    mcp.on(RECENT, { items: [item([sneaky])], next_cursor: null });
    const res = await mcp.call("memory_list_recent", {});
    expect(res.text).toContain('("dep\\u200bloy")');
    expect(res.text.split(DOMAIN_ESCAPE_LEGEND)).toHaveLength(2);
  });

  it("a plain concept adds no legend", async () => {
    mcp.on(RECENT, { items: [item(["a, b"])], next_cursor: null });
    const res = await mcp.call("memory_list_recent", {});
    expect(res.text).not.toContain(DOMAIN_ESCAPE_LEGEND);
  });

  it("a concept that is escaped AND is the filter yields one legend, not two", async () => {
    mcp.on(RECENT, { items: [item([sneaky])], next_cursor: "abc" });
    const res = await mcp.call("memory_list_recent", { concept: sneaky });
    expect(res.text.split(DOMAIN_ESCAPE_LEGEND)).toHaveLength(2);
  });
});
