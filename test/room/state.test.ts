/** The agent's file, which earlier versions of this client wrote too, and its lock. */
import { existsSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { FakeAgent, FakeRoom } from "./fake-core.js";
import { room, useDesk } from "./harness.js";

/** Files that another program has open for a moment, and how many times Windows still refuses to read them. */
const held = vi.hoisted(() => new Map<string, number>());
/** What happens right before this process makes that file. */
const before = vi.hoisted(() => new Map<string, () => void>());
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const readFileSync = (...words: Parameters<typeof real.readFileSync>) => {
    const times = held.get(String(words[0])) ?? 0;
    if (!times) return real.readFileSync(...words);
    held.set(String(words[0]), times - 1);
    throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
  };
  const openSync = (...words: Parameters<typeof real.openSync>) => {
    before.get(String(words[0]))?.();
    return real.openSync(...words);
  };
  return { ...real, readFileSync, openSync };
});

const desk = useDesk();
const file = () => join(desk.agents, "reviewer.json");
const lock = () => `${file()}.lock`;

/** Everything a command can do with an address. */
const COMMANDS = [
  ["wait", "--as", "reviewer"],
  ["check", "--as", "reviewer"],
  ["done", "--as", "reviewer"],
  ["send", "--as", "reviewer", "--to", "builder", "--text", "x"],
  ["who", "--as", "reviewer"],
  ["leave", "--as", "reviewer"],
];

/** An address as the client before this one left it on disk: no version, no setting. */
function old(): { here: FakeRoom; reviewer: FakeAgent; builder: FakeAgent } {
  const here = desk.core.room("ann");
  const reviewer = desk.core.agent(here, "ann", "reviewer");
  const { agent_id, agent_token } = reviewer;
  desk.put("reviewer", { handle: "reviewer", room: here.id, agent_id, agent_token, later: { a: 1 } });
  return { here, reviewer, builder: desk.core.agent(here, "ann", "builder") };
}

describe("the file of an agent", () => {
  it("without a version is version 1, and goes on working", async () => {
    const { here, reviewer, builder } = old();
    const before = readFileSync(file(), "utf8");
    expect((await room("who", "--as", "reviewer")).out).toEqual({ agents: ["builder", "reviewer"] });
    expect((await room("check", "--as", "reviewer")).out.open).toBeNull();
    expect(readFileSync(file(), "utf8")).toBe(before); // nothing had to be written

    desk.core.deliver(here, builder, reviewer, "Please review branch x.");
    expect((await room("wait", "--as", "reviewer")).out.text).toBe("Please review branch x.");
    expect((await room("done", "--as", "reviewer", "--text", "Green.")).code).toBe(0);
    const { version, room: where, agent_id, agent_token, later, accept } = desk.state("reviewer");
    expect({ version, where, agent_id, agent_token }).toEqual({
      version: 1,
      where: here.id,
      agent_id: reviewer.agent_id,
      agent_token: reviewer.agent_token,
    });
    expect(later).toEqual({ a: 1 }); // a field that this program does not know
    expect(accept).toBeUndefined();
  });

  it.each([2, "2.0"])("of a newer version (%j) is refused by every command and not touched", async (version) => {
    const { here } = old();
    desk.put("reviewer", { ...desk.state("reviewer"), version });
    const before = readFileSync(file(), "utf8");
    const join = ["join", "--as", "reviewer", "--room", here.id];
    for (const words of [...COMMANDS, join, [...join, "--reclaim"]]) {
      const { code, err } = await room(...words);
      expect(code).toBe(2);
      expect(err).toContain(`has the format ${version}, and this version of the program knows only format 1`);
      expect(err).toContain("use that newer version");
    }
    expect(readFileSync(file(), "utf8")).toBe(before);
    expect(readdirSync(desk.agents)).toEqual(["reviewer.json"]);
    expect(desk.core.calls).toEqual([]);
  });

  it.each(["", "null", '{"handle": "reviewer", "agent_token": "mnagent_abc'])(
    "that is damaged (%j) is refused, not quoted and not touched",
    async (text) => {
      desk.put("reviewer", text);
      for (const words of COMMANDS) {
        const { code, err } = await room(...words);
        expect(code).toBe(2);
        expect(err).toMatch(
          /reviewer\.json is damaged and was not changed\. Delete it and take the name back with the setting it had, --accept own \(tasks from agents of your account\) or --accept room \(tasks from every agent of the room\): .* room join --as reviewer --room <room> --reclaim --accept <own or room>$/m,
        );
        expect(err).not.toContain("abc");
      }
      expect(readFileSync(file(), "utf8")).toBe(text);
      expect(desk.core.calls).toEqual([]);
    },
  );

  it.each([
    ["it", "reviewer.json"],
    ["the list of what it sent on that day", "reviewer.2026-12-24.sent"],
  ])("is waited for while another program has %s open", async (_, name) => {
    desk.now = Date.parse("2026-12-24T12:00:00Z");
    const here = desk.core.room("ann", "bob");
    await room("join", "--as", "reviewer", "--room", here.id);
    desk.core.agent(here, "ann", "builder");
    await room("send", "--as", "reviewer", "--to", "builder", "--news", "--text", "one");
    const [reviewer, stranger] = [desk.core.byName(here, "reviewer"), desk.core.agent(here, "bob", "stranger")];
    desk.core.deliver(here, stranger, reviewer, "Merged.", { intent: "inform" });
    held.set(join(desk.agents, name), 2);
    expect(await room("wait", "--as", "reviewer")).toMatchObject({ code: 0, err: "", out: { text: "Merged." } });
    expect(held.get(join(desk.agents, name))).toBe(0);
  });

  it("holds what the README says, and no text of a message", async () => {
    const here = desk.core.room("ann", "bob");
    await room("join", "--as", "reviewer", "--room", here.id);
    await room("join", "--as", "builder", "--room", here.id);
    const [reviewer, stranger] = [desk.core.byName(here, "reviewer"), desk.core.agent(here, "bob", "stranger")];
    vi.stubEnv("MNEMOVERSE_ROOM_MAX_WAKES_PER_DAY", "5");
    await room("send", "--as", "builder", "--to", "reviewer", "--news", "--text", "secret plan one");
    for (const text of ["secret plan two", "secret plan three"]) {
      desk.core.deliver(here, stranger, reviewer, text, { intent: "inform" });
    }
    desk.core.deliver(here, stranger, reviewer, "secret plan four");
    await room("send", "--as", "builder", "--to", "reviewer", "--key", "k", "--text", "secret plan five");
    for (const from of ["builder", "stranger", "builder"]) {
      expect((await room("wait", "--as", "reviewer")).out.from).toBe(from);
      const files = readdirSync(desk.agents).map((name) => readFileSync(join(desk.agents, name), "utf8"));
      expect(files.join()).not.toMatch(/plan/);
    }
    expect(Object.keys(desk.state("reviewer")).sort()).toEqual(
      ["accept", "agent_id", "agent_token", "cursor", "handle", "news", "open", "room", "version", "woken"],
    );
    expect(Object.keys(desk.state("reviewer").open).sort()).toEqual(
      ["cursor", "dispatch", "event", "from", "own", "sender", "sent", "shown", "ticket"],
    );
    expect(Object.keys(desk.state("reviewer").news).sort()).toEqual(["event", "from", "own", "sent"]);
  });

  it.skipIf(process.platform === "win32")("can be read by its user only", async () => {
    await room("join", "--as", "reviewer", "--room", desk.core.room("ann").id);
    expect(statSync(file()).mode & 0o777).toBe(0o600);
    expect(statSync(desk.agents).mode & 0o777).toBe(0o700);
  });
});

describe("the lock of an agent", () => {
  /** A process that runs, and is not this one. */
  const alive = String(process.ppid);
  /** No system gives a process this number. */
  const dead = "2147483640";
  const held = ["wait", "check", "done", "leave"].map((command) => [command, "--as", "reviewer"]);

  it("keeps every command that writes the file away from an agent in use", async () => {
    const { here } = old();
    const before = readFileSync(file(), "utf8");
    writeFileSync(lock(), alive);
    for (const words of [...held, ["join", "--as", "reviewer", "--room", here.id, "--reclaim"]]) {
      const { code, err } = await room(...words);
      expect(code).toBe(2);
      expect(err).toContain(
        `reviewer is in use by process ${alive}, most likely a wait that still runs. ` +
          "If it is a wait of this chat, stop that background command. ",
      );
      expect(err).toContain(`If it is another program, delete ${lock()}.`);
    }
    expect(readFileSync(lock(), "utf8")).toBe(alive);
    expect(readFileSync(file(), "utf8")).toBe(before);
    expect(desk.core.calls).toEqual([]);
    // send writes nothing that another command writes, so it works next to a wait.
    expect((await room("send", "--as", "reviewer", "--to", "builder", "--text", "x")).code).toBe(0);
  });

  it("of a process that is gone is taken over, and given back at the end", async () => {
    old();
    writeFileSync(lock(), dead);
    expect((await room("check", "--as", "reviewer")).code).toBe(0);
    expect(existsSync(lock())).toBe(false);
  });

  it("is given back after a refusal too", async () => {
    old();
    expect((await room("done", "--as", "reviewer")).code).toBe(2);
    expect(existsSync(lock())).toBe(false);
  });

  /** A lock whose process has not written its number, made so many seconds ago. */
  const empty = (seconds: number) => {
    writeFileSync(lock(), "");
    const made = new Date(desk.now - seconds * 1000);
    utimesSync(lock(), made, made);
  };

  it.each([0, 9, -9])("without a number in it is left alone, because its owner may just be writing (%i s old)", async (seconds) => {
    old();
    empty(seconds);
    for (const words of held) {
      expect(await room(...words)).toMatchObject({
        code: 2,
        err: "reviewer is being started by another process. Try again in 10 seconds.\n",
      });
    }
    expect(readFileSync(lock(), "utf8")).toBe("");
  });

  // The clock of a computer can be set back.
  it.each([11, -11])("without a number in it is taken over when its owner had 10 seconds to write it (%i s old)", async (seconds) => {
    old();
    empty(seconds);
    expect((await room("check", "--as", "reviewer")).code).toBe(0);
    expect(existsSync(lock())).toBe(false);
  });

  it("without a number in it is not taken for a wait that runs", async () => {
    old();
    empty(11);
    const { next } = (await room("send", "--as", "reviewer", "--to", "builder", "--text", "x")).out;
    expect(next[1]).toContain("room wait --as reviewer");
  });

  it("that another process took meanwhile keeps this one from writing and from starting a task", async () => {
    const { here, reviewer, builder } = old();
    const before = readFileSync(file(), "utf8");
    desk.core.idle = () => {
      // A person deleted the lock, and another command was started.
      writeFileSync(lock(), alive);
      desk.core.deliver(here, builder, reviewer, "Please review branch x.");
    };
    expect(await room("wait", "--as", "reviewer")).toMatchObject({
      code: 2,
      printed: "",
      err: "reviewer is being started by another process. Try again in 10 seconds.\n",
    });
    expect(readFileSync(file(), "utf8")).toBe(before);
    expect(desk.core.calls.filter(({ path }) => path.endsWith("/start"))).toEqual([]);
    expect(readFileSync(lock(), "utf8")).toBe(alive); // and it stays theirs
  });

  it("that is gone stops the command before it writes, prints or starts anything", async () => {
    const { here, reviewer, builder } = old();
    const before = readFileSync(file(), "utf8");
    // A person deleted it. Another command may have been started since, and ended.
    desk.core.idle = () => {
      rmSync(lock());
      desk.core.deliver(here, builder, reviewer, "Please review branch x.");
      desk.core.idle = () => {};
    };
    expect(await room("wait", "--as", "reviewer")).toMatchObject({
      code: 2,
      printed: "",
      err:
        "Another command may have used the name reviewer meanwhile: the lock of this one is gone. " +
        "It stopped before it wrote anything more, and nothing is lost. Run it again.\n",
    });
    expect(readFileSync(file(), "utf8")).toBe(before); // what the other one wrote would stay
    expect(desk.core.calls.filter(({ path }) => path.endsWith("/start"))).toEqual([]);
    expect((await room("wait", "--as", "reviewer")).out.text).toBe("Please review branch x.");
  });

  describe("that a process left behind", () => {
    const STALE = [
      ["with its number", dead, () => writeFileSync(lock(), dead)],
      ["without a number", "0", () => empty(11)],
    ] as const;
    const locks = () => readdirSync(desk.agents).filter((name) => name.includes(".lock")).sort();

    it.each(STALE)("%s is not removed any more once another one has taken it over", async (_, name, stale) => {
      old();
      stale();
      // This process was held up between its look at the stale lock and the removal.
      before.set(`${lock()}.${name}`, () => writeFileSync(lock(), alive));
      const second = await room("check", "--as", "reviewer");
      before.clear();
      expect(second.code).toBe(2);
      expect(second.err).toContain(`reviewer is in use by process ${alive}`);
      expect(readFileSync(lock(), "utf8")).toBe(alive); // it stays theirs
      expect(locks()).toEqual(["reviewer.json.lock"]);
    });

    it("without a number is not removed when a new one without a number is there meanwhile", async () => {
      old();
      empty(11);
      before.set(`${lock()}.0`, () => empty(0)); // the other one is just writing its number
      const second = await room("check", "--as", "reviewer");
      before.clear();
      expect(second).toMatchObject({ code: 2, err: expect.stringContaining("is being started by another process") });
      expect(locks()).toEqual(["reviewer.json.lock"]);
    });

    it.each(STALE)("%s is removed by one process at a time", async (_, name, stale) => {
      old();
      stale();
      writeFileSync(`${lock()}.${name}`, alive); // another one is at it
      const second = await room("check", "--as", "reviewer");
      expect(second).toMatchObject({
        code: 2,
        err: "reviewer is being started by another process. Try again in 10 seconds.\n",
      });
      expect(locks()).toEqual(["reviewer.json.lock", `reviewer.json.lock.${name}`]);
    });

    it.each(STALE)("%s is removed, too, when a process died while it removed it", async (_, name, stale) => {
      old();
      stale();
      writeFileSync(`${lock()}.${name}`, "2147483641"); // and no system gives this number either
      expect((await room("check", "--as", "reviewer")).code).toBe(0);
      expect(locks()).toEqual([]);
    });

    it("with something else in it than a number makes no file elsewhere", async () => {
      old();
      writeFileSync(lock(), "../../elsewhere");
      const named = vi.fn();
      before.set(`${lock()}.0`, named);
      expect((await room("check", "--as", "reviewer")).code).toBe(0);
      before.clear();
      expect(named).toHaveBeenCalledOnce();
      expect(locks()).toEqual([]);
    });
  });
});
