/**
 * An entry with an event date shows it, on memory_read and memory_list_recent.
 *
 * The core contract these pin (mnemoverse-core, origin/main, schemas.py,
 * MemoryItemSchema and RecentItemSchema): both items carry `occurred_at`, a UTC
 * ISO-8601 instant, and omit it when the write gave none. The default feed is
 * ordered by it, so a line that showed only the saved date could look out of
 * order.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMemoryServer, type Harness } from "./harness.js";

let mcp: Harness;

beforeAll(async () => {
  mcp = await startMemoryServer();
});
afterAll(async () => {
  await mcp.close();
});
beforeEach(() => {
  mcp.reset().on("GET /memory/rooms", []);
});

const ITEM = {
  atom_id: "atom_1",
  content: "Met Ada",
  domain: "work",
  concepts: ["ada"],
  provenance: { agent_name: "sigma" },
  created_at: "2026-12-24T09:15:30Z",
};
const SAVED = "2026-12-24 09:15Z";

/** Each tool, and the first two lines of its page for the dates given. */
const TOOLS = [
  {
    tool: "memory_read",
    route: "POST /memory/read",
    args: { query: "ada" },
    body: (item: object) => ({ items: [item], search_time_ms: 1 }),
    entry: (dates: string) =>
      `1. Met Ada ("ada") @"work" [by "sigma"]${dates && ` · ${dates}`}\n   id: atom_1\n`,
  },
  {
    tool: "memory_list_recent",
    route: "POST /memory/recent",
    args: {},
    body: (item: object) => ({ items: [item], next_cursor: null }),
    entry: (dates: string) =>
      `1. ${dates && `[${dates}] `}Met Ada ("ada") @"work" [by "sigma"]\n   id: atom_1\n`,
  },
] as const;

describe.each(TOOLS)("$tool", ({ tool, route, args, body, entry }) => {
  async function page(over: object) {
    mcp.on(route, body({ ...ITEM, ...over }));
    const r = await mcp.call(tool, args);
    expect(r.isError).toBeFalsy();
    const [item] = (r.structuredContent as { items: Record<string, unknown>[] }).items;
    return { text: `${r.text}\n`, item };
  }

  it("shows when it happened and when it was saved, each under its own word", async () => {
    const { text, item } = await page({ occurred_at: "2026-11-04T00:00:00Z" });
    expect(text.startsWith(entry(`happened 2026-11-04 · saved ${SAVED}`))).toBe(true);
    expect(item).toMatchObject({
      occurred_at: "2026-11-04T00:00:00Z",
      created_at: "2026-12-24T09:15:30Z",
    });
  });

  it("shows the time of an event date that has one, to the minute, as the saved date does", async () => {
    for (const [occurred_at, shown] of [
      ["2026-11-04T12:30:45Z", "2026-11-04 12:30Z"],
      ["2026-11-04T01:30:00+03:00", "2026-11-03 22:30Z"],
      ["2026-11-04T00:00:30Z", "2026-11-04 00:00Z"],
    ]) {
      const { text, item } = await page({ occurred_at });
      expect(text.startsWith(entry(`happened ${shown} · saved ${SAVED}`)), occurred_at).toBe(true);
      expect(item.occurred_at).toBe(occurred_at);
    }
  });

  it("reads an offset-less value as UTC, in the text and in the data", async () => {
    const { text, item } = await page({ occurred_at: "2026-11-04T12:30:00" });
    expect(text.startsWith(entry(`happened 2026-11-04 12:30Z · saved ${SAVED}`))).toBe(true);
    expect(item.occurred_at).toBe("2026-11-04T12:30:00.000Z");
  });

  it("without a usable event date the entry is what it always was", async () => {
    for (const over of [
      {},
      { occurred_at: null },
      { occurred_at: "" },
      { occurred_at: "last Tuesday" },
      { occurred_at: "2026-13-40T00:00:00Z" },
      { occurred_at: 1793750400000 },
      { occurred_at: { at: "2026-11-04" } },
    ]) {
      const { text, item } = await page(over);
      expect(text.startsWith(entry(SAVED)), JSON.stringify(over)).toBe(true);
      expect(text).not.toMatch(/happened|saved/);
      expect(item).not.toHaveProperty("occurred_at");
      expect(item.created_at).toBe("2026-12-24T09:15:30Z");
    }
  });

  it("a memory with an event date and no saved date shows the one it has", async () => {
    const { text } = await page({ occurred_at: "2026-11-04T00:00:00Z", created_at: undefined });
    expect(text.startsWith(entry("happened 2026-11-04"))).toBe(true);
  });

  it("declares the field as an optional string", async () => {
    const { tools } = await mcp.client.listTools();
    const items = (
      tools.find((t) => t.name === tool)!.outputSchema!.properties as Record<string, any>
    ).items.items;
    expect(items.properties.occurred_at.type).toBe("string");
    expect(items.properties.occurred_at.description).toContain("the remembered thing happened");
    expect(items.required).not.toContain("occurred_at");
  });
});

describe("memory_history", () => {
  it("keeps showing the saved date alone: its revisions carry no event date", async () => {
    mcp.on("GET /memory/atoms/atom_1/chain", {
      atom_id: "atom_1",
      revisions: [
        {
          id: "atom_1",
          content: "Met Ada",
          domain: "work",
          concepts: [],
          created_at: ITEM.created_at,
          occurred_at: "2026-11-04T00:00:00Z",
          is_head: true,
        },
      ],
      dangling: [],
      truncated: false,
    });
    const r = await mcp.call("memory_history", { memory_id: "atom_1" });
    expect(r.text).toContain(`1. Met Ada @"work" · ${SAVED}\n   id: atom_1`);
    expect(r.text).not.toContain("happened");
    expect(JSON.stringify(r.structuredContent)).not.toContain("occurred_at");
  });
});
