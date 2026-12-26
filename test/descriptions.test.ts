/**
 * Description-truth contract — the tool and parameter descriptions, read off
 * the wire the way a connecting model receives them.
 *
 * Descriptions are not comments. MCP clients land them verbatim in the
 * connected model's system prompt, so every sentence in them is shipped
 * behaviour — and nine of this release's own fixes ARE description sentences:
 * the top_k not-a-hard-cap warning, the exclude_author not-usable-yet warning,
 * the room boundary on feedback, the novelty-gate sentence on memory_write,
 * the unscoped-reads-never-cover-rooms rule. (The room boundaries this file
 * once also pinned on memory_delete/memory_delete_domain went with those
 * tools on 2026-08-20 — deletion is administrative-only now.) Until
 * this file, none of that was asserted anywhere: a fire-drill made 11
 * description sabotages — inversions, deletions, restorations of withdrawn
 * claims — and the suite stayed green through all of them (tests-lens F1,
 * 2026-08-08).
 *
 * WHAT IS PINNED, AND HOW TIGHT. Each assertion pins the CLAUSE that carries
 * the claim, not the paragraph around it — so inverting or deleting the claim
 * goes red, while a copyedit that leaves the claim standing does not. Withdrawn
 * false claims are additionally banned corpus-wide, because a restoration is
 * wrong on ANY surface, not just the one it was removed from.
 *
 * Everything the wire exposes is asserted on the wire (tools/list, the
 * initialize instructions). SERVER_INSTRUCTIONS is also checked on the export
 * itself — it is exported from src/teaching.ts precisely so a test can hold it
 * without booting a stdio server.
 */

import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { writeRequestBody } from "../src/requests.js";
import { SERVER_INSTRUCTIONS } from "../src/teaching.js";
import { startMemoryServer, type Harness } from "./harness.js";

type ToolList = Awaited<ReturnType<Client["listTools"]>>["tools"];

let mcp: Harness;
let tools: ToolList;

beforeAll(async () => {
  mcp = await startMemoryServer();
  ({ tools } = await mcp.client.listTools());
});
afterAll(async () => {
  await mcp.close();
});

function tool(name: string): ToolList[number] {
  const found = tools.find((t) => t.name === name);
  expect(found, `${name} is not registered`).toBeDefined();
  return found!;
}

/** The tool description as advertised — fails rather than passing on "". */
function description(name: string): string {
  const d = tool(name).description;
  expect(d, `${name} advertises no description`).toBeTruthy();
  return d!;
}

/** A parameter's description as advertised on tools/list. */
function paramDescription(toolName: string, param: string): string {
  const props = (tool(toolName).inputSchema?.properties ?? {}) as Record<
    string,
    { description?: unknown } | undefined
  >;
  const d = props[param]?.description;
  expect(typeof d, `${toolName}.${param} advertises no description`).toBe("string");
  return d as string;
}

// ---------------------------------------------------------------------------

describe("the advertised descriptions carry this release's truth claims", () => {
  it("memory_write: only an exact copy is refused as a duplicate, and the result says so", () => {
    const d = description("memory_write");
    expect(d).toContain("The result says whether the memory was stored");
    expect(d).toContain("only when its exact text is already saved in the same domain");
    expect(d).not.toMatch(/novelty|importance|gate|near-/);
  });

  it("memory_read.top_k warns it is NOT a hard cap — more possible, fewer possible", () => {
    const d = paramDescription("memory_read", "top_k");
    // The inversion sabotage rewrote this to "A hard cap" and stayed green.
    expect(d).toContain("Not a hard cap");
    expect(d).toContain("association expansion can return MORE than this");
    expect(d).toContain("the relevance floor can return fewer");
  });

  it("memory_read.diversity says what it changes, and when it does not apply", () => {
    const d = paramDescription("memory_read", "diversity");
    expect(d).toContain("0 (default) returns the matches as ranked");
    expect(d).toContain("near-copy");
    expect(d).toContain("not their scores");
    expect(d).toContain("top_k is below 200");
  });

  it("memory_read.domain: without it the search covers the user's OWN domains and never rooms", () => {
    const d = paramDescription("memory_read", "domain");
    expect(d).toContain("Without it the search covers the user's OWN domains and no shared room");
    expect(d).toContain("rooms are separate stores, each searched by its address");
    // Only live ones: with none, or none but archived, there is no list.
    expect(d).toContain("When the user has live rooms, an answer given without `domain` lists them, with their addresses, in `rooms_not_searched`");
  });

  it("memory_read.exclude_author warns it is not usable from here, and that 'me' filters nothing", () => {
    const d = paramDescription("memory_read", "exclude_author");
    expect(d).toContain("NOT USABLE FROM HERE YET");
    expect(d).toContain(
      "a guess like 'me' silently matches nothing and filters nothing",
    );
  });

  it("memory_list_recent keeps the room boundary: an unscoped call never covers rooms", () => {
    const d = description("memory_list_recent");
    expect(d).toContain(
      "rooms are separate stores, and a call without `domain` never covers them",
    );
  });

  it("memory_list_recent.domain: a room needs its address, because the unscoped feed does not reach one", () => {
    const d = paramDescription("memory_list_recent", "domain");
    expect(d).toContain("A shared room needs its address here");
    expect(d).toContain("a call without `domain` does NOT cover");
    expect(d).toContain("Without it the list covers the user's own domains");
  });

  it("memory_list_recent says a page is bounded by SIZE too, and that the cursor holds the rest", () => {
    // #104: the caller cannot know how long the entries are before asking, so
    // a short page must not read as the end of the feed. Both halves are
    // pinned — that the page can come back short, and that nothing was lost.
    const d = description("memory_list_recent");
    expect(d).toContain("bounded by SIZE");
    expect(d).toContain("shorter than `limit`");
    expect(d).toContain("nothing is dropped");
  });

  // Facts that two readers found missing or overstated on 2026-12-26, each
  // checked against the service's code (mnemoverse-core).
  it.each([
    // The one thing a complete feed can lack.
    ["memory_list_recent", "", "only superseded memories can be missing, when the account hides them and include_history is not set"],
    // It holds a time, an id and a basis: page 2 of a room without `domain` is another feed.
    ["memory_list_recent", "cursor", "carries no filter"],
    ["memory_list_recent", "cursor", "without the `domain` of a room it goes on in the user's own domains"],
    // Not "every edge": `limit` and a cap per hop still cut.
    ["memory_graph", "min_weight", "0 removes the floor at every depth, while `limit` still applies"],
    // The list of rooms prints addresses, and a whole address is answered with 404 here.
    ["memory_invite_to_room", "room_id", "the part of its address after 'xroom:'"],
    ["memory_list_rooms", "", "An archived room is listed for its owner only, marked as archived, and refuses reads and writes"],
    ["memory_join_room", "", "The arrival of a new member leaves a short note in the room, without a name"],
    ["memory_history", "", "In both cases it is possible that no revision is marked as current"],
    ["vault_list", "", "by ALIAS, purpose and concept tags"],
  ])("%s %s says: %s", (tool, param, fact) => {
    expect(param ? paramDescription(tool, param) : description(tool)).toContain(fact);
  });

  it("memory_list_recent.limit says it is a CEILING, and how far a page goes in long-entry rooms", () => {
    // Suggestion 3 of #104, which asked for the guidance even if nothing else
    // changed: an agent discovering the cliff in production is the failure.
    // Said as the fact the reader needs, not as a number to ask for: with
    // entries of about 2,000 characters a page ends after 5 to 10 of them, with
    // the longest after 2, and short ones do fill a higher limit.
    const d = paramDescription("memory_list_recent", "limit");
    expect(d).toContain("A CEILING, not a promise");
    expect(d).toContain("bounded by size");
    expect(d).toContain("usually ends the page at 10 entries or fewer, however high the limit");
  });

  it("memory_list_recent.domain warns that room entries are long enough to page", () => {
    const d = paramDescription("memory_list_recent", "domain");
    expect(d).toContain("Room entries are often long");
    expect(d).toContain("returns a cursor for the rest");
  });

  it("memory_list_recent.exclude_author carries the same not-usable warning", () => {
    const d = paramDescription("memory_list_recent", "exclude_author");
    expect(d).toContain("NOT USABLE FROM HERE YET");
    expect(d).toContain("a guess like 'me' silently filters nothing");
  });

  it("memory_feedback says how a room memory is rated, and who cannot rate it", () => {
    // Until 0.11 the tool had no domain and this test pinned the boundary that
    // followed from it ("rating a memory that lives in a shared room silently
    // does nothing"). With domain added (owner, 2026-09-22) the boundary moved:
    // a room memory is rated through the room's address, and a read-only
    // member is refused. Both halves are pinned, and the withdrawn sentence
    // must not come back.
    const d = description("memory_feedback");
    expect(d).toContain("rated with that room's address as domain");
    expect(d).toContain("the user's own memories need no domain");
    expect(d).toContain("A read-only room member cannot rate");
    expect(d).not.toContain("silently does nothing");
    expect(d).not.toContain("takes no domain");
  });

  it("memory_feedback states what a downvote does: out-ranks, never erases (#95)", () => {
    // The claim 0.9.1 put in its place, pinned so the true half cannot be
    // deleted along with the false one. The ban on the false half is in the
    // withdrawn-claims block below.
    const d = description("memory_feedback");
    expect(d).toContain("other memories out-rank it. Nothing is erased");
  });

  it("vault_list promises aliases only — the value is never returned", () => {
    const d = description("vault_list");
    expect(d).toContain("the secret VALUE is never returned");
    // The stronger half of the promise, added when the phantom-consumer
    // sentence was withdrawn. Pinned separately because the clause above
    // survives in any rewrite, so on its own it asserts nothing about this one.
    expect(d).toContain("no tool on this server returns it");
  });

  it("memory_join_room does not unconditionally promise write on the room it describes", () => {
    // Bug hunt (pre-0.9.2): the OLD description said "use ... on
    // memory_write/memory_read to read and write the shared room" —
    // unconditionally, even though invite scope can be "read" (core refuses
    // that member's memory_write with a 403, src/errors.ts). The static
    // description cannot know the scope at advertise time, so it must not
    // promise write at all — it can only say the runtime answer will.
    //
    // POST-MERGE (CodeRabbit on #112): the same rule applies to the SCOPE
    // itself. The description used to say the result "names your membership
    // scope" flatly, but the handler has a third branch for a response that
    // carried no scope at all, and that branch names the write access as
    // unknown rather than naming a scope (handlers.test.ts, "a scope the
    // server did not report makes no write promise either"). A description
    // that promises a scope line the answer may not contain is the same
    // over-promise one level up.
    const d = description("memory_join_room");
    expect(d).toContain("the `domain` value of the room");
    expect(d).toContain("a read-only member cannot");
    expect(d).not.toMatch(/to read and write the shared room/);
    // Pin the SEMANTIC, not a phrase: an unreported scope must specifically
    // leave write access unknown. A loose /did not report/ would pass on any
    // unrelated sentence even with the unconditional promise restored
    // (Copilot, #116).
    expect(d).toMatch(/does not report a scope[^.]*unknown/);
  });

  it("memory_list_rooms does not promise write for every listed room regardless of scope", () => {
    // Same defect, mirrored: the OLD description said every room comes "with
    // the address to pass as `domain` on memory_write / memory_read" — a
    // blanket claim false for any room where the caller's membership is
    // "read" only.
    const d = description("memory_list_rooms");
    expect(d).toMatch(/read.?only/);
    expect(d).not.toMatch(/each with the address to pass as `domain` on memory_write \/ memory_read\./);
  });

  it("memory_write.domain says names are matched byte-for-byte, and where a memory without one and a room's memory go", () => {
    // Bug hunt (pre-0.9.2): this is the ONE place a fork gets CREATED — the
    // write handler explains at length, 30 lines below, why it deliberately
    // does not normalise " engineering" into "engineering" (a second,
    // permanent store), and memory_read.domain explains its half of the same
    // rule — but this field, where the fork is actually opened, said nothing.
    const d = paramDescription("memory_write", "domain");
    expect(d).toContain("byte-for-byte");
    expect(d).toContain("as the list of the user's domains shows it");
    expect(d).toContain("A shared room is written to by its address (e.g. 'xroom:room_01ABC')");
    // Held against the request builder, so the sentence follows the default.
    expect(d).toContain(`A memory saved without one goes to '${writeRequestBody({ content: "x" }).domain}'`);
  });
});

// ---------------------------------------------------------------------------

describe("the server instructions", () => {
  it("keep the room rule, on the wire and in the export alike", () => {
    const wire = mcp.client.getInstructions();
    expect(typeof wire, "the client received no instructions").toBe("string");
    // Both surfaces: deleting the sentence from src/teaching.ts fails on the
    // export; wiring something else into the constructor fails on the wire.
    for (const surface of [wire as string, SERVER_INSTRUCTIONS]) {
      expect(surface).toContain(
        "Shared rooms are SEPARATE stores: to read one, pass its address as domain",
      );
      expect(surface).toContain("unscoped reads never cover rooms");
    }
  });
});

// ---------------------------------------------------------------------------

/**
 * The claims 0.8.1 WITHDREW, banned everywhere a model can read. Presence
 * checks above catch a deletion of the true sentence; these catch the
 * restoration of the false one — including a restoration somewhere other than
 * the site it was removed from.
 */
describe("withdrawn claims stay withdrawn on every advertised surface", () => {
  const WITHDRAWN: Array<[RegExp, string]> = [
    // "Omit to search across all domains" — an unscoped read covers the
    // caller's OWN domains and never rooms, so the sentence promised a scope
    // the engine does not search.
    [/across all domains/i, "the omit-searches-everything claim"],
    // 'Pass "me" for the everyone-but-me read' — the author principal is not
    // visible from this tool, so 'me' matches nothing and filters nothing.
    [/everyone-but-me/i, "the exclude_author 'me' pitch"],
    // "before a tool that consumes it" — vault_list is the only vault tool on
    // this server; the other eleven are memory tools, and none of them takes a
    // secret. The sentence sent a reviewer looking for a consumer that does not
    // exist, which is the kind of mismatch Anthropic's directory policy fails
    // a submission for.
    [/a tool that consumes it/i, "the phantom secret-consumer claim"],
    // "negative feedback lets it fade" — withdrawn from the README by 0.9.1
    // (#95) as false for a reason that has nothing to do with the re-ranking
    // fix: nothing time-decays and nothing is auto-deleted, so a downvoted
    // memory is out-ranked, not erased. It nevertheless survived the release
    // on three surfaces a model reads, this one included. The whole word is
    // banned because no true sentence about this engine needs it.
    [/\bfades?\b/i, "the 'lets it fade' time-decay claim"],
    // "A self-exclusion shortcut is planned" (exclude_author, until 0.14.1):
    // Anthropic's directory policy 2.B rejects promises of features that are
    // not built. A surface says what exists; plans live in the CHANGELOG.
    [/\bis planned\b|coming soon/i, "a promise of an unbuilt feature"],
    // "or with help from support" (memory_read, until 0.22.1): the owner of a
    // memory deletes it, through the REST API (mnemoverse-core#1132).
    [/help from support/i, "the claim that support deletes a memory"],
    // "nothing is skipped" (memory_list_recent, until 0.22.1): replaced
    // memories are left out when the account hides them.
    [/nothing is skipped/i, "the claim that the feed skips nothing"],
    // A real person's name was the example in three tool texts; 0.14.1 fixed two
    // and missed the lowercase one in a parameter description. Any case.
    [/olya/i, "a personal name as an example"],
  ];

  it("no tool or parameter description carries one", () => {
    for (const t of tools) {
      const surfaces: Array<[string, string]> = [
        [`${t.name} description`, t.description ?? ""],
      ];
      const props = (t.inputSchema?.properties ?? {}) as Record<
        string,
        { description?: unknown } | undefined
      >;
      for (const [p, v] of Object.entries(props)) {
        if (typeof v?.description === "string") {
          surfaces.push([`${t.name}.${p}`, v.description]);
        }
      }
      for (const [label, text] of surfaces) {
        for (const [banned, why] of WITHDRAWN) {
          expect(text, `${label} restores ${why} (${banned})`).not.toMatch(banned);
        }
      }
    }
  });

  it("the server instructions carry none either", () => {
    for (const [banned, why] of WITHDRAWN) {
      expect(
        mcp.client.getInstructions() ?? "",
        `the wire instructions restore ${why}`,
      ).not.toMatch(banned);
      expect(
        SERVER_INSTRUCTIONS,
        `SERVER_INSTRUCTIONS restores ${why}`,
      ).not.toMatch(banned);
    }
  });

  // llms.txt is hand-written — it is NOT one of the 19 artifacts
  // scripts/generate-configs.mjs emits, so `npm run verify:configs` never
  // looks at it and no other test did either. That is exactly how it kept
  // describing feedback as "Negative lets memories fade" through a release
  // whose own CHANGELOG deletes the claim. It is a surface a model reads;
  // it gets the same ban as the wire.
  // The prompts (0.11) are a surface a model reads too: their descriptions,
  // their argument descriptions and the message each one renders.
  it("no prompt carries one, in its description, arguments or message", async () => {
    const SAMPLE: Record<string, Record<string, string>> = {
      recall: { topic: "x" },
      save_insight: { insight: "x", domain: "d" },
      setup_memory: {},
      what_do_you_know: { subject: "x" },
    };
    const { prompts } = await mcp.client.listPrompts();
    expect(prompts.map((p) => p.name).sort()).toEqual(Object.keys(SAMPLE).sort());
    for (const p of prompts) {
      const rendered = await mcp.client.getPrompt({ name: p.name, arguments: SAMPLE[p.name] });
      const surfaces = [
        p.description ?? "",
        ...(p.arguments ?? []).map((a) => a.description ?? ""),
        ...rendered.messages.map((m) => (m.content as { text?: string }).text ?? ""),
      ];
      for (const text of surfaces) {
        for (const [banned, why] of WITHDRAWN) {
          expect(text, `prompt ${p.name} restores ${why} (${banned})`).not.toMatch(banned);
        }
      }
    }
  });

  it("the hand-written llms.txt carries none either", () => {
    const llms = readFileSync(new URL("../llms.txt", import.meta.url), "utf8");
    for (const [banned, why] of WITHDRAWN) {
      expect(llms, `llms.txt restores ${why}`).not.toMatch(banned);
    }
  });
});

/**
 * No push on any advertised surface (2026-09-29).
 *
 * The Claude connector directory's criteria: "Describe what the tool does, and
 * don't tell Claude how to behave." Its submission form asks the publisher to
 * confirm: "Tool descriptions contain no instructions about model behavior,
 * other tools, or external instruction sources". OpenAI's plugin guidelines
 * say the same of "overly broad triggering". Saying WHEN a tool applies is
 * allowed and kept ("It applies when an answer may depend on..."); pushing the
 * model to call it is not. Proactivity moved to rules the user adds to their
 * own agent (the setup_memory prompt), so these words have no place on a
 * surface the server itself advertises. The same lists read the prompts,
 * including the rules setup_memory renders: those are written without them.
 */
describe("no proactivity push on any advertised surface", () => {
  const PUSHES: Array<[RegExp, string]> = [
    [/proactiv/i, "a 'proactively' push"],
    [/\bALWAYS\b/, "an ALWAYS push"],
    [/don.t wait/i, "a 'don't wait to be asked' push"],
    [/as a habit/i, "a habit push"],
    [/\byou own this\b/i, "the ownership framing"],
    [/\bcall [a-z_]+ next\b/i, "an instruction to call another tool next"],
  ];

  it("no tool or parameter description carries one", () => {
    for (const t of tools) {
      const surfaces: Array<[string, string]> = [[`${t.name} description`, t.description ?? ""]];
      const props = (t.inputSchema?.properties ?? {}) as Record<string, { description?: unknown } | undefined>;
      for (const [p, v] of Object.entries(props)) {
        if (typeof v?.description === "string") surfaces.push([`${t.name}.${p}`, v.description]);
      }
      for (const [label, text] of surfaces) {
        for (const [banned, why] of PUSHES) {
          expect(text, `${label} carries ${why} (${banned})`).not.toMatch(banned);
        }
      }
    }
  });

  it("the server instructions carry none, on the wire and at the source", () => {
    for (const [banned, why] of PUSHES) {
      expect(mcp.client.getInstructions() ?? "", `the wire instructions carry ${why}`).not.toMatch(banned);
      expect(SERVER_INSTRUCTIONS, `SERVER_INSTRUCTIONS carries ${why}`).not.toMatch(banned);
    }
  });

  it("no prompt carries one, in its description, arguments or message", async () => {
    const { prompts } = await mcp.client.listPrompts();
    for (const p of prompts) {
      const args = Object.fromEntries((p.arguments ?? []).filter((a) => a.required).map((a) => [a.name, "x"]));
      const rendered = await mcp.client.getPrompt({ name: p.name, arguments: args });
      const surfaces = [
        p.description ?? "",
        ...(p.arguments ?? []).map((a) => a.description ?? ""),
        ...rendered.messages.map((m) => (m.content as { text?: string }).text ?? ""),
      ];
      for (const text of surfaces) {
        for (const [banned, why] of PUSHES) {
          expect(text, `prompt ${p.name} carries ${why} (${banned})`).not.toMatch(banned);
        }
      }
    }
  });

  it("the list fires on the text it replaced (control)", () => {
    const old =
      "You own this long-term memory. Use it as a habit: memory_write the moment you learn a durable fact — don't wait to be asked. ALWAYS check here first. Call this PROACTIVELY. To bring someone in, call memory_invite_to_room next.";
    for (const [banned, why] of PUSHES) {
      expect(old, `control misses ${why}`).toMatch(banned);
    }
  });
});

/**
 * The measured "when" (2026-09-29). With the pushes removed, the plain
 * "It fits right after acting on recalled memories" cut ratings in Claude Code
 * from 17/30 to 6/30; naming the moment and the ids brought them to 22/30
 * (pre-registered measurement, mnemoverse-workspace
 * channels/2026-09-29-claude-chatgpt/eval-neutral-wording-plan.md), as an
 * order: "Use it after an answer that relied on ...". The tool's text now
 * states that moment and those ids as facts. Measured again on 2026-12-26: no
 * difference between the texts of 0.22.1 and these (mnemoverse-core#1162).
 */
describe("feedback applicability and identifiers", () => {
  it("memory_feedback says when a rating applies and what it takes, without prescribing the call", () => {
    const text = description("memory_feedback");
    expect(text).toContain("It applies after an answer that relied on recalled memories or rejected them");
    expect(text).toContain("`memory_ids` names those memories");
    expect(text).toContain("from -1 (harmful or wrong) to 1 (helpful)");
    expect(text).not.toContain("Use it after an answer");
  });

  it("memory_read gives the ids that a rating names", () => {
    expect(description("memory_read")).toContain("each with its id");
    expect(paramDescription("memory_feedback", "memory_ids")).toContain("the `id:` line of each search result");
  });

  it("the instructions say what a rating records", () => {
    expect(SERVER_INSTRUCTIONS).toContain("memory_feedback records which recalled memories helped an answer");
  });
});

