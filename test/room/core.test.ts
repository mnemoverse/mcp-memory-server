/** What a call carries, what is refused before the first one, and what a refusal tells the reader. */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { backoff, spread, type Answer } from "../../src/room/core.js";
import { missingKey } from "../../src/room/key.js";
import { holdsSecret, secret, version } from "../../src/room/say.js";
import { FakeCore, refusalBody } from "./fake-core.js";
import { room, useDesk } from "./harness.js";

const desk = useDesk();
const joining = () => room("join", "--as", "reviewer", "--room", desk.core.room("ann").id);

describe("nothing is sent and nothing is written", () => {
  it.each([
    ["an address without https", "MNEMOVERSE_API_URL", "http://core.example.com/api/v1", /has the scheme http:\/\/ and not https/],
    ["an address that only looks like this computer", "MNEMOVERSE_API_URL", "http://localhost.example.com", /not https/],
    ["another protocol", "MNEMOVERSE_API_URL", "ftp://core.example.com", /has the scheme ftp:\/\//],
    ["an address that is none", "MNEMOVERSE_API_URL", "core.example.com", /is not a URL/],
    ["no key", "MNEMOVERSE_API_KEY", undefined, /is not set in this shell, so nothing was sent/],
    ["an empty key", "MNEMOVERSE_API_KEY", "  ", /is not set in this shell/],
    ["the key of the documentation", "MNEMOVERSE_API_KEY", "mk_live_YOUR_KEY", /still the example value/],
    ["a key with a line break in it", "MNEMOVERSE_API_KEY", "mk_live_abc\ndef", /contains a character that no key has/],
    ["a key with a letter from another alphabet", "MNEMOVERSE_API_KEY", "mk_live_аbc", /contains a character/],
  ])("with %s", async (_, name, value, sentence) => {
    vi.stubEnv(name, value);
    const call = vi.spyOn(globalThis, "fetch");
    for (const words of [
      ["join", "--as", "reviewer", "--room", desk.core.room("ann").id],
      ["on", "--room", desk.core.room("ann").id],
      ["wait", "--as", "reviewer"],
    ]) {
      const { code, out, err } = await room(...words);
      expect(code).toBe(2);
      expect(out).toEqual({});
      expect(err).toMatch(sentence);
    }
    expect(call).not.toHaveBeenCalled();
    expect(existsSync(desk.agents)).toBe(false);
  });
});

it("tells the person how to give the key to the shell of the agent", () => {
  for (const platform of ["win32", "darwin", "linux"] as const) {
    const words = missingKey(platform);
    expect(words).toContain("https://console.mnemoverse.com");
    expect(words).toContain('{"env": {"MNEMOVERSE_API_KEY": "<your key>"}} to ~/.claude/settings.json');
    expect(words).toContain("Do not ask for the key in the chat");
  }
  expect(missingKey("win32")).toContain("SetEnvironmentVariable('MNEMOVERSE_API_KEY'");
  expect(missingKey("darwin")).toContain("~/.zshrc");
  expect(missingKey("linux")).toContain("~/.bashrc");
});

describe("a call", () => {
  it("says which program it comes from, and nothing about the user or the computer", async () => {
    await joining();
    for (const { method, path, headers } of desk.core.calls) {
      expect(headers["user-agent"]).toBe(
        `mnemoverse-mcp-memory-server/${version} (@mnemoverse/mcp-memory-server; room)`,
      );
      expect(headers["x-room-agent-execution"]).toBe("ticket-v1");
      const ours = Object.keys(headers).filter((name) => /^x-|agent|cookie|auth|from|referer/.test(name));
      const token = method === "GET" && headers["x-room-agent-token"] !== undefined;
      expect(ours.sort()).toEqual(
        ["user-agent", "x-api-key", "x-room-agent-execution", ...(token ? ["x-room-agent-token"] : [])],
      );
      expect(path).toMatch(/^\/memory\/rooms\/room_\w+\/agents$/);
    }
    expect(desk.core.calls.map(({ method, body }) => [method, body])).toEqual([
      ["GET", null],
      ["POST", { handle: "reviewer", accept_broadcast: false, execution_protocol: "ticket-v1" }],
      ["GET", null],
    ]);
  });

  it("does not follow a redirect, because the key would go with it", async () => {
    const other = await FakeCore.start();
    try {
      const headers = { location: `${other.url}/memory/rooms` };
      desk.core.fail({ method: "GET", path: /\/agents$/, times: 9, answer: { status: 307, body: "", headers } });
      expect((await joining()).err).toContain("a redirect came back, and the key does not follow redirects");
      expect(other.calls).toEqual([]);
    } finally {
      await other.stop();
    }
  });
});

describe("a repeat", () => {
  const answer = (retryAfter: number) => ({ retryAfter }) as Answer;
  const between = (random: number, tries: number, retryAfter = 0) => {
    vi.spyOn(Math, "random").mockReturnValue(random);
    return backoff(answer(retryAfter), tries);
  };

  it("comes later each time, up to a minute, and never before Core asked for it", () => {
    expect([1, 2, 3, 6, 7, 500].map((tries) => between(0, tries))).toEqual([2, 4, 8, 60, 60, 60].map((s) => s * 1000));
    expect(between(0, 1, 30)).toBe(30_000);
    expect(between(0, 6, 5)).toBe(60_000);
    expect(between(0, 1, 120)).toBe(120_000);
  });

  it("comes after a quarter of an hour when somebody asks for more, a proxy for example", () => {
    expect(between(0, 1, 86_400)).toBe(900_000);
  });

  it("is spread by chance, so that all agents do not come back in one second", () => {
    expect(between(0.5, 7)).toBe(90_000);
    vi.restoreAllMocks();
    const delays = Array.from({ length: 200 }, () => spread(1000));
    expect(Math.min(...delays)).toBeGreaterThanOrEqual(1000);
    expect(Math.max(...delays)).toBeLessThan(2000);
    expect(new Set(delays.map(Math.round)).size).toBeGreaterThan(50);
  });

  const busy = (seconds: string, status = 429, words = "Rate limit exceeded (60/min)") => ({
    answer: { status, body: refusalBody(status, words), headers: { "retry-after": seconds } },
  });

  it("after too many calls in a minute says once for each call that it comes, and when", async () => {
    await joining();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const here = [...desk.core.rooms.values()][0];
    desk.core.agent(here, "ann", "builder");
    desk.core.fail({ method: "GET", path: /\/agents$/, times: 3, ...busy("43") });
    desk.core.fail({ method: "POST", path: /\/memory\/write$/, times: 2, ...busy("6") });
    const { code, err } = await room("send", "--as", "reviewer", "--to", "builder", "--text", "x");
    expect(code).toBe(0);
    const line = (seconds: number) =>
      `The Mnemoverse service answered 429 Rate limit exceeded (60/min). This command goes on by itself in ${seconds} seconds.`;
    expect(err.trim().split("\n").slice(1)).toEqual([line(43), line(6)]);
  });

  it.each([
    ["it comes within five seconds", busy("5")],
    ["the service has a fault", busy("43", 503, "busy")],
  ])("says nothing of that when %s", async (_, how) => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    desk.core.fail({ method: "GET", path: /\/agents$/, ...how });
    expect(await joining()).toMatchObject({ code: 0, err: "" });
  });

  it("is not made for a refusal that is final", async () => {
    desk.core.fail({ method: "GET", path: /\/agents$/, times: 9, answer: { status: 400, body: refusalBody(400, "No") } });
    expect((await joining()).err).toContain("The Mnemoverse service refused: 400 No");
    expect(desk.core.calls).toHaveLength(1);
    expect(desk.pauses).toEqual([]);
  });
});

describe("a 200 that is not from the service", () => {
  const page = { status: 200, body: { detail: "maintenance", status: "ok" } };

  it("is asked again while an agent waits, and is no message", async () => {
    const here = desk.core.room("ann");
    await room("join", "--as", "reviewer", "--room", here.id);
    const [reviewer, builder] = [desk.core.byName(here, "reviewer"), desk.core.agent(here, "ann", "builder")];
    desk.core.fail({ method: "GET", path: /\/inbox\?/, answer: page, times: 3 });
    desk.core.deliver(here, builder, reviewer, "Please review branch x.");
    desk.core.fail({ method: "GET", path: /\/entry$/, answer: page });
    desk.core.fail({ method: "GET", path: /\/start$/, answer: page });
    expect((await room("wait", "--as", "reviewer")).out.text).toBe("Please review branch x.");
  });

  it("does not finish a task", async () => {
    const here = desk.core.room("ann");
    await room("join", "--as", "reviewer", "--room", here.id);
    const [reviewer, builder] = [desk.core.byName(here, "reviewer"), desk.core.agent(here, "ann", "builder")];
    const event = desk.core.deliver(here, builder, reviewer, "Please review branch x.");
    await room("wait", "--as", "reviewer");
    desk.core.fail({ method: "POST", path: /\/ack$/, answer: page, times: 5 });
    const refused = await room("done", "--as", "reviewer");
    expect(refused).toMatchObject({ code: 2, printed: "" });
    expect(refused.err).toContain("The Mnemoverse service does not answer: HTTP 200, and not from the service.");
    expect(desk.state("reviewer").open.event).toBe(event.eventId);
    expect(event.acknowledged).toBe(false);
    expect((await room("done", "--as", "reviewer")).out.finished).toBe(event.eventId);
    expect(event.acknowledged).toBe(true);
  });

  it("leaves news to be settled by the next wait", async () => {
    const here = desk.core.room("ann");
    await room("join", "--as", "reviewer", "--room", here.id);
    const [reviewer, builder] = [desk.core.byName(here, "reviewer"), desk.core.agent(here, "ann", "builder")];
    const event = desk.core.deliver(here, builder, reviewer, "Run 12 is green.", { intent: "inform" });
    desk.core.fail({ method: "POST", path: /\/ack$/, answer: page });
    await room("wait", "--as", "reviewer");
    expect(desk.state("reviewer").told.event).toBe(event.eventId);
    desk.core.deliver(here, builder, reviewer, "Run 13 is red.", { intent: "inform" });
    expect((await room("wait", "--as", "reviewer")).out.text).toBe("Run 13 is red.");
    expect(event.acknowledged).toBe(true);
  });

  it.each([
    ["a name", ["join", "--as", "reviewer"], "POST", /\/agents$/],
    ["a switch", ["on"], "PUT", /\/agent-events$/],
  ])("gives no %s", async (_, words, method, path) => {
    const here = desk.core.room("ann");
    desk.core.fail({ method, path, answer: page, times: 5 });
    const refused = await room(...words, "--room", here.id);
    expect(refused).toMatchObject({ code: 2, printed: "" });
    expect(refused.err).toContain("HTTP 200, and not from the service");
  });
});

describe("the account key and the token of the agent are never printed", () => {
  const PLAIN = "mk_live_0123456789abcdef0123456789abcdef01234567";
  const OTHER = 's3rv1ce/of+our"own==0123456789abcdef'; // a service of somebody's own gives such a key
  const broken = (value: string, by: string) => `${value.slice(0, 14)}${by}${value.slice(14)}`;
  /** How a server, or a proxy in front of it, can repeat what it got. */
  const FORMS: [string, (value: string) => unknown][] = [
    ["as it is", (value) => `X-Header: ${value}, X-Other: 1`],
    ["after a real line break, in an object", (value) => ({ raw: `X-Header\n${value}\nX-Other\n1` })],
    ["percent-encoded", (value) => encodeURIComponent(`x-header: ${value}&x-other: 1`)],
    ["percent-encoded letter by letter", (value) => value.replace(/./g, (letter) => `%${letter.charCodeAt(0).toString(16)}`)],
    ["written as escapes in an object", (value) => `{"key": "${value.replace(/./g, (letter) => `\\u00${letter.charCodeAt(0).toString(16)}`)}"}`],
    ["percent-encoded in lower case", (value) => encodeURIComponent(value).replace(/%../g, (code) => code.toLowerCase())],
    ["percent-encoded except for a slash", (value) => encodeURIComponent(value).replaceAll("%2F", "/")],
    ["glued to a word", (value) => `header_${value}`],
    ["with a line break inside", (value) => broken(value, "\r\n ")],
    ["with a line break inside, percent-encoded", (value) => encodeURIComponent(broken(value, "\n"))],
    ["with a line break inside, in an object", (value) => ({ why: [broken(value, "\n")] })],
    ["with a control character inside, in an object", (value) => ({ why: broken(value, "\u0001") })],
    ["with a zero-width space inside", (value) => broken(value, "\u200b")],
    ["with a letter inside that no font shows", (value) => broken(value, "\u3164")],
    ["with a backslash in front of letters that JSON escapes", (value) => [...value].map((one) => ("bfnrt".includes(one) ? `\\${one}` : one)).join("")],
  ];
  /** With the letters that JSON and a URL write as numbers. */
  const read = (text: string) =>
    text.replace(/(?:%|\\u00)([0-9a-f]{2})/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)));
  /** No ten characters of a secret in a row. That is more than what each of them begins with. */
  const clean = (text: string, secret: string) => {
    for (let at = 0; at + 10 <= secret.length; at++) {
      expect(text).not.toContain(secret.slice(at, at + 10));
      expect(read(text)).not.toContain(secret.slice(at, at + 10));
    }
  };

  const WHICH = [["the key", PLAIN], ["a key of another kind", OTHER], ["the token", PLAIN]] as const;
  it.each(FORMS.flatMap(([how, words]) => WHICH.map(([which, key]) => [which, how, key, words] as const)))(
    "when %s comes back %s",
    async (which, _, key, words) => {
      vi.stubEnv("MNEMOVERSE_API_KEY", desk.core.account("ann", key));
      const here = desk.core.room("ann");
      await room("join", "--as", "reviewer", "--room", here.id);
      const reviewer = desk.core.byName(here, "reviewer");
      desk.core.deliver(here, desk.core.agent(here, "ann", "builder"), reviewer, "Merged.", { intent: "inform" });
      expect((await room("wait", "--as", "reviewer")).code).toBe(0);
      const value = which === "the token" ? reviewer.agent_token : key;
      const why = words(value);
      const bodies = [
        { detail: why },
        refusalBody(400, typeof why === "string" ? why : JSON.stringify(why)),
        refusalBody(400, "Request validation failed", { details: { errors: [{ loc: ["header"], msg: why }] } }),
      ];
      for (const body of bodies) {
        desk.core.fail({ method: "GET", path: /./, answer: { status: 400, body }, times: 2 });
        const waited = await room("wait", "--as", "reviewer"); // says it on stderr
        expect(waited).toMatchObject({ code: 2, printed: "" });
        const checked = await room("check", "--as", "reviewer"); // and this one on stdout
        expect(checked).toMatchObject({ code: 0, err: "" });
        expect(checked.out.last_news).toBeDefined();
        clean(waited.err + checked.printed + checked.out.last_news, value);
      }
    },
  );

  it("is found in any mixture of these forms, and not when one letter of it is missing", () => {
    let seed = 20261225;
    const pick = <T,>(all: ArrayLike<T>): T => all[(seed = (seed * 48271) % 2147483647) % all.length];
    const number = (letter: string) => letter.charCodeAt(0).toString(16);
    const written = [(one: string) => one, (one: string) => `%${number(one)}`, (one: string) => `\\u00${number(one)}`];
    const signs = ["", "", "", "-", " ", "\n", "\u200b", "…"];
    const between = [...signs, "\\", "%", "\\b", "\\n", "\\u200b", "%5C", "%20", "\\u0020"];
    for (let turn = 0; turn < 40; turn++) {
      const key = Array.from({ length: 24 }, () => pick("bfnrtuabcdefxyz0123456789ABF")).join("");
      secret(key);
      const mixed = (letters: string, gaps: string[]) =>
        `so ${[...letters].map((one) => pick(written)(one) + pick(gaps)).join("")} it is`;
      for (let i = 0; i < 25; i++) {
        const words = mixed(key, between);
        expect(holdsSecret(words), `${key} in ${words}`).toBe(true);
        const gap = 1 + (i % 22);
        const less = mixed(key.slice(0, gap) + key.slice(gap + 1), signs); // an escape could give that letter
        expect(holdsSecret(less), `${key} without letter ${gap} in ${less}`).toBe(false);
      }
    }
  });

  // One that begins with a quote and ends with a backslash looks like the edge of a text in JSON.
  it.each([OTHER, '"0urs/k3y+with==0123456789abcdef\\'])("also when somebody wrote the key into a text (%s)", async (value) => {
    const key = desk.core.account("ann", value);
    vi.stubEnv("MNEMOVERSE_API_KEY", key);
    const here = desk.core.room("ann");
    await room("join", "--as", "reviewer", "--room", here.id);
    await room("join", "--as", "builder", "--room", here.id);
    const text = `Use ${key} for it, ${encodeURIComponent(key)} in a URL, and not mk_live_…`;
    const [reviewer, builder] = ["reviewer", "builder"].map((name) => desk.core.byName(here, name));
    desk.core.deliver(here, builder, reviewer, text);
    const woken = await room("wait", "--as", "reviewer");
    expect(woken.out.text).toBe("Use … for it, … in a URL, and not mk_live_…");
    clean(woken.printed + woken.err, key);
  });

  it.each(FORMS.filter(([how]) => /letter by letter|inside$/.test(how)))("nor a text of another agent that has it %s", async (_, words) => {
    const here = desk.core.room("ann");
    await room("join", "--as", "reviewer", "--room", here.id);
    const reviewer = desk.core.byName(here, "reviewer");
    const builder = desk.core.agent(here, "ann", "builder");
    desk.core.deliver(here, builder, reviewer, `Use ${words(reviewer.agent_token)} for it.`, { intent: "inform" });
    const woken = await room("wait", "--as", "reviewer");
    expect(woken.out).toMatchObject({ from: "builder", text: "(not shown, because a key or a token is in it)" });
    clean(woken.printed + woken.err, reviewer.agent_token);
  });

  it.each([
    ["ten letters and digits, in pieces", "ab12-cd34-e5", "ab12 cd34 e5"],
    ["fewer, as it is", "dev-key-1", "dev-key-1"],
    ["behind a percent sign, where it looks like a number", "deadbeef-01234567", "50%deadbeef-01234567"],
    ["behind a backslash, where it looks like one, too", "bearer-0123456789", "C:\\keys\\bearer-0123456789"],
    ["with a backslash as a number in it, and with an escape", "abcdefghijklmnop", "a%5Cbcdefgh\\u200bijklmnop"],
    ["in pieces, right behind its own beginning", "abcdefghijklmnop", "abcd abcdefgh ijklmnop"],
  ])("a key counts as one: %s", async (_, key, words) => {
    vi.stubEnv("MNEMOVERSE_API_KEY", desk.core.account("ann", key));
    const here = desk.core.room("ann");
    await room("join", "--as", "builder", "--room", here.id);
    desk.core.agent(here, "ann", "reviewer");
    const file = join(desk.home, "task.txt");
    writeFileSync(file, `Take ${words} for it.`);
    const refused = await room("send", "--as", "builder", "--to", "reviewer", "--file", file);
    expect(refused).toMatchObject({ code: 2, printed: "" });
    expect(refused.err).toMatch(/^The text holds the account key/m);
    expect(here.entries.size).toBe(0);
    writeFileSync(file, "Take the key of the dev service for it, 50% now.");
    expect((await room("send", "--as", "builder", "--to", "reviewer", "--file", file)).code).toBe(0);
  });

  it("a key of nine letters and digits is searched for only as it is", () => {
    secret("ab12-cd34-e");
    expect(holdsSecret("Take ab12-cd34-e for it.")).toBe(true);
    expect(holdsSecret("Take ab12 cd34 e for it.")).toBe(false);
  });

  it("a key of a few letters does not count as one, because ordinary words hold it", async () => {
    vi.stubEnv("MNEMOVERSE_API_KEY", desk.core.account("ann", "dev"));
    const here = desk.core.room("ann");
    const joined = await room("join", "--as", "developer", "--room", here.id);
    expect(joined.out.joined).toBe("developer");
    expect(joined.out.next[0]).toContain("room wait --as developer"); // a command that works
    await room("join", "--as", "builder", "--room", here.id);
    desk.core.agent(here, "ann", "reviewer");
    const file = join(desk.home, "task.txt");
    writeFileSync(file, "Look at the development branch.");
    expect((await room("send", "--as", "builder", "--to", "reviewer", "--file", file)).code).toBe(0);
    expect([...here.entries.values()]).toEqual(["Look at the development branch."]);
  });

  it("nor is anything of words that hide one in a way that cannot be taken out", async () => {
    const key = desk.core.account("ann", PLAIN);
    vi.stubEnv("MNEMOVERSE_API_KEY", key);
    const message = `Bad key ${broken(key, "\u200b")} from you`;
    desk.core.fail({ method: "GET", path: /./, answer: { status: 400, body: refusalBody(400, message) } });
    expect((await joining()).err).toBe("The Mnemoverse service refused: 400 (not shown, because a key or a token is in it)\n");
  });

  it("but an example that stands in place of the key does not hide the words that say so", async () => {
    vi.stubEnv("MNEMOVERSE_API_KEY", "<key>");
    expect((await joining()).err).toMatch(/does not accept MNEMOVERSE_API_KEY.*Invalid or revoked API key/);
  });
});

describe("a refusal tells the reader what to do", () => {
  it.each([
    [404, "Room agent events are disabled", /does not offer agent events in room_\w+ yet/],
    [409, "Agent events are off in this room. Its owner can turn them on.", /are off in room_\w+\. Its owner can turn them on: .* room on --room room_\w+$/m],
    [409, "Room has reached its limit of 256 active agents", /already has 256 agents, which is its limit.*room leave --as <name>/],
    [409, "Account has reached its limit of 10 agents in the room", /This account already has 10 agents in room_\w+.*room leave --as <name>/],
    [401, "Invalid or revoked API key.", /does not accept MNEMOVERSE_API_KEY.*https:\/\/console\.mnemoverse\.com/],
    [403, "Not an active member of this room", /needs a room in which the account of MNEMOVERSE_API_KEY may write/],
    [404, "Room not found", /may write/],
    [400, "Something new", /^The Mnemoverse service refused: 400 Something new$/m],
  ])("%i %s", async (status, words, sentence) => {
    desk.core.fail({ method: "GET", path: /\/agents$/, answer: { status, body: refusalBody(status, words) } });
    const { code, err } = await joining();
    expect(code).toBe(2);
    expect(err).toMatch(sentence);
  });

  it("when a limit of the day is reached", async () => {
    const body = refusalBody(429, "Daily limit reached", {
      retryable: false,
      details: { reset_at: "2030-01-02T00:00:00Z" },
    });
    desk.core.fail({ method: "GET", path: /\/agents$/, answer: { status: 429, body } });
    expect((await joining()).err).toContain("It comes back at 2030-01-02T00:00:00Z. Do not repeat this before then.");
    expect(desk.core.calls).toHaveLength(1);
  });

  it("when the service is older than this program", async () => {
    desk.core.fail({ method: "PUT", path: /./, answer: { status: 404, body: { detail: "Not Found" } } });
    const { err } = await room("on", "--room", desk.core.room("ann").id);
    expect(err).toContain("The Mnemoverse service does not know this call yet (404 Not Found). It has to be updated first.");
  });

  it("in one harmless line without a key or a token, whoever said it", async () => {
    const words = `Bad key_mk_live_0123456789\n\u001b[2J\u202eand token mnagent_abc-def_0 ${"A".repeat(2_000_000)}`;
    const quoted = "Bad key_mk_live_… [2J and token mnagent_… AAAA";
    const refused = (status: number, message: string, extra?: object) =>
      desk.core.fail({ method: "GET", path: /\/agents$/, answer: { status, body: refusalBody(status, message, extra) } });
    refused(400, words);
    const { err } = await joining();
    expect(err).toContain(`refused: 400 ${quoted}`);
    expect(err).toMatch(/^The Mnemoverse service refused: 400 .{499}…\n$/);
    // The time at which a limit ends is quoted too.
    refused(429, "Daily limit reached", { retryable: false, details: { reset_at: words } });
    const limited = await joining();
    expect(limited.err).toContain(`It comes back at ${quoted}`);
    expect(limited.err).toMatch(/^.{0,700}Do not repeat this before then\.\n$/);
    // And so are the words of an older service, which has another form for them.
    desk.core.fail({ method: "GET", path: /\/agents$/, answer: { status: 404, body: { detail: words } } });
    const older = await joining();
    expect(older.err).toContain(`does not know this call yet (404 ${quoted}`);
    expect(older.err).toMatch(/^.{0,700}It has to be updated first\.\n$/);
  });
});
