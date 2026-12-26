/** Getting an address in a room, moving it, giving it up, and the owner's switch. */
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { refusalBody, type FakeRoom } from "./fake-core.js";
import { room, useDesk } from "./harness.js";

const desk = useDesk();
const joinAs = (as: string, where: FakeRoom, ...more: string[]) =>
  room("join", "--as", as, "--room", where.id, ...more);
const EITHER = "--accept own (tasks from agents of your account) or --accept room (tasks from every agent of the room)";

describe("join", () => {
  it("gives the agent a name in the room and says what to do next", async () => {
    const here = desk.core.room("ann");
    const joined = await joinAs("reviewer", here);
    expect(joined).toMatchObject({ code: 0, err: "" });
    expect(joined.out).toMatchObject({ joined: "reviewer", room: here.id });
    expect(joined.out.accepts).toBe("tasks from agents of your account");
    expect(joined.out.warning).toBeUndefined();
    expect(joined.out.next[0]).toContain("room wait --as reviewer");
    expect(joined.out.next[1]).toMatch(
      /^Give a task to another agent: write it to room-task-reviewer\.txt in this folder, in UTF-8, and send it: .* room send --as reviewer --to <name> --file room-task-reviewer\.txt$/,
    );

    const agent = desk.core.byName(here, "reviewer");
    expect(desk.state("reviewer")).toEqual({
      version: 1,
      handle: "reviewer",
      room: here.id,
      agent_id: agent.agent_id,
      agent_token: agent.agent_token,
      accept: "own",
    });
    expect(joined.printed).not.toContain("mnagent_");
    // Neither the lock nor a half-written file stays behind.
    expect(readdirSync(desk.agents)).toEqual(["reviewer.json"]);
  });

  it("shows two chats in one folder a file for each of them", async () => {
    const here = desk.core.room("ann");
    const files = [];
    for (const name of ["reviewer", "builder"]) files.push(/--file (\S+)$/.exec((await joinAs(name, here)).out.next[1])![1]);
    expect(files).toEqual(["room-task-reviewer.txt", "room-task-builder.txt"]);
  });

  it("takes the address of a room as the memory tools print it", async () => {
    const here = desk.core.room("ann");
    expect((await room("join", "--as", "reviewer", "--room", `xroom:${here.id}`)).code).toBe(0);
    const wrong = await room("join", "--as", "builder", "--room", "my room");
    expect(wrong.code).toBe(2);
    expect(wrong.err).toContain("--room room_…");
  });

  it("refuses a second join on the same computer", async () => {
    const here = desk.core.room("ann");
    await joinAs("reviewer", here);
    const before = desk.state("reviewer");
    const again = await joinAs("reviewer", here);
    expect(again.code).toBe(2);
    expect(again.err).toMatch(
      /reviewer is already registered on this computer\. If another chat uses this name, join under another one; if it is yours, go on with wait\./,
    );
    expect(desk.state("reviewer")).toEqual(before);

    const elsewhere = await joinAs("reviewer", desk.core.room("ann"), "--reclaim");
    expect(elsewhere.err).toMatch(new RegExp(`reviewer is registered in ${here.id}.*another name`));
    expect(desk.state("reviewer")).toEqual(before);
  });

  it("joins again under its name after the agent was removed in the console", async () => {
    const here = desk.core.room("ann");
    await joinAs("reviewer", here, "--accept", "room");
    const { agent_id } = desk.state("reviewer");
    here.agents.delete(agent_id);
    expect((await room("wait", "--as", "reviewer")).err).toContain("This name is not valid here any more.");

    const again = await joinAs("reviewer", here);
    expect(again).toMatchObject({ code: 0, out: { accepts: "tasks from every agent of the room" } });
    expect(desk.state("reviewer")).toEqual({
      ...{ version: 1, handle: "reviewer", room: here.id, accept: "room" },
      agent_id: desk.core.byName(here, "reviewer").agent_id,
      agent_token: desk.core.byName(here, "reviewer").agent_token,
    });
    expect(desk.state("reviewer").agent_id).not.toBe(agent_id);
  });

  it("does not take a name back from another computer without --reclaim", async () => {
    const here = desk.core.room("ann");
    await joinAs("reviewer", here);
    const before = desk.state("reviewer");
    desk.core.byName(here, "reviewer").agent_token = "mnagent_moved";
    for (const more of [[], ["--accept", "room"]]) {
      const refused = await joinAs("reviewer", here, ...more);
      expect(refused.code).toBe(2);
      expect(refused.err).toMatch(/The name reviewer is taken in this room.*--reclaim: it moves the name here/);
      expect(desk.state("reviewer")).toEqual(before);
    }
    expect(desk.core.byName(here, "reviewer").agent_token).toBe("mnagent_moved");
  });

  it("does not take a name that is in use, unless it is told to", async () => {
    const here = desk.core.room("ann");
    const { agent_id, agent_token } = desk.core.agent(here, "ann", "reviewer");
    const refused = await joinAs("reviewer", here);
    expect(refused.code).toBe(2);
    expect(refused.err).toMatch(/The name reviewer is taken in this room.*--reclaim.*cuts off whoever holds it.*not finished is shown here again/);
    expect(refused.err).toContain(`--reclaim and the setting it had, ${EITHER}: `);
    expect(desk.core.byName(here, "reviewer").agent_token).toBe(agent_token);
    expect(existsSync(join(desk.agents, "reviewer.json"))).toBe(false);

    expect((await joinAs("reviewer", here, "--reclaim", "--accept", "own")).code).toBe(0);
    expect(desk.state("reviewer")).toMatchObject({ agent_id, accept: "own" });
    expect(desk.state("reviewer").agent_token).not.toBe(agent_token);
  });

  it("asks whose tasks a name takes that this computer does not know, before it moves it", async () => {
    const here = desk.core.room("ann");
    const { agent_token } = desk.core.agent(here, "ann", "reviewer");
    const asked = await joinAs("reviewer", here, "--reclaim");
    expect(asked).toMatchObject({ code: 2, printed: "" });
    expect(asked.err).toBe(
      "This computer does not know whose tasks reviewer took before, so --reclaim needs the setting it had, " +
        `${EITHER}. With own, tasks from other accounts that wait for it are closed. Nothing was sent.\n`,
    );
    expect(desk.core.calls).toEqual([]);
    expect(readdirSync(desk.agents)).toEqual([]);
    expect(desk.core.byName(here, "reviewer").agent_token).toBe(agent_token);
    // An unfinished registration of the older script does not know it either.
    desk.put("reviewer", { handle: "reviewer", room: here.id });
    expect((await joinAs("reviewer", here, "--reclaim")).err).toBe(asked.err);
    expect((await joinAs("reviewer", here, "--reclaim", "--accept", "room")).out.accepts).toBe("tasks from every agent of the room");
  });

  it("never takes the name of another account's agent", async () => {
    const here = desk.core.room("ann", "bob");
    desk.core.agent(here, "bob", "reviewer");
    for (const tellsOwn of [true, false]) {
      desk.core.tellsOwn = tellsOwn;
      const refused = await joinAs("reviewer", here, "--reclaim", "--accept", "own");
      expect(refused.err).toContain("taken in " + here.id + " by an agent of another account");
      expect(existsSync(join(desk.agents, "reviewer.json"))).toBe(false);
    }
  });

  it("does not take a second place after an interrupted registration", async () => {
    const here = desk.core.room("ann");
    desk.core.fail({ method: "POST", path: /\/agents$/, cut: "after" }); // Core did it, the answer is lost
    const interrupted = await joinAs("reviewer", here);
    expect(interrupted.code).toBe(2);
    expect(interrupted.err).toMatch(/registration is not finished.*did not confirm it: no connection.*Run the same join again/);
    expect(desk.state("reviewer")).toEqual({ version: 1, handle: "reviewer", room: here.id, accept: "own" });
    // Until it is finished the agent can do nothing.
    expect((await room("wait", "--as", "reviewer")).err).toMatch(/was interrupted. Run the same join again/);

    // It looks like the address of another computer, so only the caller's word takes it.
    // Whose tasks it takes was written down before.
    expect((await joinAs("reviewer", here)).err).toContain("repeat the join with --reclaim: it moves the name here");
    expect((await joinAs("reviewer", here, "--reclaim")).code).toBe(0);
    expect(here.agents.size).toBe(1);
  });

  it("finishes a registration that Core never saw by the same command", async () => {
    const here = desk.core.room("ann");
    desk.core.fail({ method: "POST", path: /\/agents$/, cut: "before" });
    expect((await joinAs("reviewer", here, "--accept", "room")).err).toContain("Run the same join again");
    expect((await joinAs("reviewer", here)).code).toBe(0);
    expect(desk.state("reviewer").accept).toBe("room"); // said once, kept
  });

  it("brings an address back with its open task and its wakes, and begins its inbox anew with what is counted there", async () => {
    const here = desk.core.room("ann");
    await joinAs("reviewer", here);
    const [open, told] = [{ event: "e", ticket: "t", shown: true }, { event: "n" }];
    const kept = { woken: { day: "2026-12-24", count: 3 }, later: { a: 1 } };
    const old = {
      ...{ ...desk.state("reviewer"), ...kept, cursor: "its place", declined: { count: 2 }, unread: 4 },
      ...{ open: { ...open, cursor: "c" }, told: { ...told, cursor: "c" } },
    };
    desk.put("reviewer", old);
    // A lost answer and a refusal both leave the files as they were.
    desk.core.fail({ method: "POST", path: /\/rotate$/, cut: "after" });
    expect((await joinAs("reviewer", here, "--reclaim")).err).toContain("Run the same join again");
    expect(desk.state("reviewer")).toEqual(old);
    desk.core.fail({ method: "POST", path: /\/rotate$/, answer: { status: 403, body: refusalBody(403, "read only") } });
    expect((await joinAs("reviewer", here, "--reclaim")).err).toContain("The Mnemoverse service refused: 403 read only");
    expect(desk.state("reviewer")).toEqual(old);

    expect((await joinAs("reviewer", here, "--reclaim")).code).toBe(0);
    const { agent_token } = desk.core.byName(here, "reviewer");
    const { cursor, declined, unread, ...rest } = old;
    expect(desk.state("reviewer")).toEqual({ ...rest, open, told, agent_token }); // and nothing was started there
  });

  it("leaves nothing behind when Core refuses", async () => {
    const here = desk.core.room("ann");
    desk.core.agent(here, "ann", "builder");
    desk.core.limits.agentsOfAccount = 1;
    const mine = await joinAs("reviewer", here);
    expect(mine.err).toMatch(/This account already has 1 agents in room_\w+, which is its limit.*room leave --as <name>/);
    desk.core.limits.agents = 1;
    expect((await joinAs("reviewer", here)).err).toMatch(/room_\w+ already has 1 agents, which is its limit/);
    expect(readdirSync(desk.agents)).toEqual([]);
  });

  it("does not use a room that lets a task start twice", async () => {
    const here = desk.core.room("ann");
    desk.core.fail({ method: "GET", path: /\/agents$/, answer: { status: 200, body: { agents: [] } } });
    expect((await joinAs("reviewer", here)).err).toContain("does not protect a task from starting twice");
    expect(here.agents.size).toBe(0);
  });

  it("changes whose tasks an agent takes, and nothing else", async () => {
    const here = desk.core.room("ann");
    await joinAs("reviewer", here);
    const before = desk.state("reviewer");
    const calls = desk.core.calls.length;
    const changed = await joinAs("reviewer", here, "--accept", "room");
    // Only whether the name is still its own.
    expect(desk.core.calls.slice(calls).map(({ method, path }) => `${method} ${path}`)).toEqual([
      `GET /memory/rooms/${here.id}/agents`,
    ]);
    expect(changed.out.accepts).toBe("tasks from every agent of the room");
    expect(desk.state("reviewer")).toEqual({ ...before, accept: "room" });
    expect((await joinAs("reviewer", here, "--accept", "anyone")).err).toContain("--accept is own");
  });

  it("does not make an agent from before the setting stricter, and says so", async () => {
    const here = desk.core.room("ann");
    await joinAs("reviewer", here);
    const { accept, version, ...old } = desk.state("reviewer");
    desk.put("reviewer", old);
    const { err } = await joinAs("reviewer", here);
    expect(err).toMatch(/reviewer takes tasks from every agent of the room\. To change that: .* --accept own$/m);
    expect((await joinAs("reviewer", here, "--reclaim")).out.accepts).toBe("tasks from every agent of the room");
    expect(desk.state("reviewer").accept).toBe("room");
  });

  it("names the present setting when it is repeated, and the command that changes it", async () => {
    const here = desk.core.room("ann");
    await joinAs("reviewer", here);
    const change = (accept: string) => `room join --as reviewer --room ${here.id} --accept ${accept}\n`;
    const own = await joinAs("reviewer", here);
    expect(own.err).toContain("reviewer takes tasks from agents of your account. To change that: ");
    expect(own.err.endsWith(change("room"))).toBe(true);
    expect((await joinAs("reviewer", here, "--accept", "room")).code).toBe(0);
    const all = await joinAs("reviewer", here, "--accept", "room");
    expect(all.code).toBe(2);
    expect(all.err).toContain("reviewer takes tasks from every agent of the room. To change that: ");
    expect(all.err.endsWith(change("own"))).toBe(true);
  });

  it("warns when Core does not say whose the agents are", async () => {
    desk.core.tellsOwn = false;
    const here = desk.core.room("ann");
    const strict = await joinAs("reviewer", here);
    expect(strict.out.warning).toMatch(/The Mnemoverse service does not tell.*accept no task.*--accept room/);
    expect((await joinAs("builder", here, "--accept", "room")).out.warning).toBeUndefined();
  });
});

describe("leave", () => {
  it("gives the address up and removes the file", async () => {
    const here = desk.core.room("ann");
    await joinAs("reviewer", here);
    const left = await room("leave", "--as", "reviewer");
    expect(left).toMatchObject({ code: 0, out: { left: "reviewer", room: here.id } });
    expect(here.agents.size).toBe(0);
    expect(existsSync(join(desk.agents, "reviewer.json"))).toBe(false);
  });

  it("lets the service see whose the name is, because nothing else shows it while events are off", async () => {
    const here = desk.core.room("ann");
    await joinAs("reviewer", here);
    const { agent_token } = desk.state("reviewer");
    desk.core.turn(here, false);
    const moved = refusalBody(403, "Agent credential does not authorize this removal");
    desk.core.fail({ method: "DELETE", path: /./, answer: { status: 403, body: moved } });
    const refused = await room("leave", "--as", "reviewer");
    expect(refused).toMatchObject({ code: 2, printed: "" });
    expect(refused.err).toContain("It was moved to another computer with join --reclaim");
    expect(existsSync(join(desk.agents, "reviewer.json"))).toBe(true);
    const removal = desk.core.calls.find(({ method }) => method === "DELETE");
    expect(removal?.headers["x-room-agent-token"]).toBe(agent_token);
    expect((await room("leave", "--as", "reviewer")).out).toEqual({ left: "reviewer", room: here.id });
  });

  it("keeps the address while tasks to it or from it are unfinished", async () => {
    const here = desk.core.room("ann");
    await joinAs("reviewer", here);
    const reviewer = desk.core.byName(here, "reviewer");
    const builder = desk.core.agent(here, "ann", "builder");
    desk.core.deliver(here, builder, reviewer, "to it");
    desk.core.deliver(here, reviewer, builder, "from it");
    const refused = await room("leave", "--as", "reviewer");
    expect(refused.code).toBe(2);
    expect(refused.err).toMatch(
      /^reviewer has 2 unfinished: tasks it received, tasks it did not accept, or tasks it sent that nobody has started\. Nothing was removed\. Finish what it received \(.* room check --as reviewer, or wait when no task is open, then done\), or give up all of it, also the tasks it did not accept: .* room leave --as reviewer --discard$/m,
    );
    expect(existsSync(join(desk.agents, "reviewer.json"))).toBe(true);
    expect(here.agents.size).toBe(2);

    const left = await room("leave", "--as", "reviewer", "--discard");
    expect(left.out).toEqual({ left: "reviewer", room: here.id, discarded_requests: 2 });
    expect(existsSync(join(desk.agents, "reviewer.json"))).toBe(false);
  });

  it("is kept back by tasks that were not accepted, and --discard gives them up", async () => {
    const here = desk.core.room("ann", "bob");
    await joinAs("reviewer", here);
    const [reviewer, stranger] = [desk.core.byName(here, "reviewer"), desk.core.agent(here, "bob", "stranger")];
    for (let i = 0; i < 8; i++) desk.core.deliver(here, stranger, reviewer, `do ${i}`);
    desk.meanwhile = () => writeFileSync(join(desk.agents, "STOP"), "");
    await room("wait", "--as", "reviewer");
    rmSync(join(desk.agents, "STOP"));
    // Five of them were settled. The other three were only passed by.
    expect((await room("leave", "--as", "reviewer")).err).toContain("reviewer has 3 unfinished: ");
    expect((await room("leave", "--as", "reviewer", "--discard")).out).toMatchObject({ discarded_requests: 3 });
  });

  it("removes the file only after Core confirmed", async () => {
    const here = desk.core.room("ann");
    await joinAs("reviewer", here);
    const before = desk.state("reviewer");
    desk.core.fail({ method: "DELETE", path: /./, cut: "before", times: 5 });
    const silent = await room("leave", "--as", "reviewer");
    expect(silent.code).toBe(2);
    expect(silent.err).toMatch(/The Mnemoverse service does not answer: no connection.*Nothing was changed on this computer/);
    expect(desk.state("reviewer")).toEqual(before);

    // The first answer is lost, and the second one says that the address is gone.
    desk.core.fail({ method: "DELETE", path: /./, cut: "after" });
    expect((await room("leave", "--as", "reviewer")).code).toBe(0);
    expect(here.agents.size).toBe(0);
    expect(existsSync(join(desk.agents, "reviewer.json"))).toBe(false);
  });

  it("does not take a service that is switched off for an address that is gone", async () => {
    const here = desk.core.room("ann");
    await joinAs("reviewer", here);
    desk.core.offered = false;
    const refused = await room("leave", "--as", "reviewer");
    expect(refused.code).toBe(2);
    expect(refused.err).toContain("does not offer agent events");
    expect(existsSync(join(desk.agents, "reviewer.json"))).toBe(true);
    // Nor a server that does not know the call.
    desk.core.offered = true;
    desk.core.fail({ method: "DELETE", path: /./, answer: { status: 404, body: { detail: "Not Found" } } });
    expect((await room("leave", "--as", "reviewer")).err).toContain("does not know this call yet");
    expect(existsSync(join(desk.agents, "reviewer.json"))).toBe(true);
  });

  it("does not cut off an address that moved to another computer", async () => {
    const here = desk.core.room("ann");
    await joinAs("reviewer", here);
    desk.core.byName(here, "reviewer").agent_token = "mnagent_moved";
    const refused = await room("leave", "--as", "reviewer");
    expect(refused.err).toMatch(/was moved to another computer.*Nothing was removed/);
    expect(here.agents.size).toBe(1);
    expect(existsSync(join(desk.agents, "reviewer.json"))).toBe(true);
  });

  it("clears up after an address or a room that no longer exists", async () => {
    const here = desk.core.room("ann");
    await joinAs("reviewer", here);
    await joinAs("builder", here);
    here.agents.delete(desk.state("reviewer").agent_id);
    expect((await room("leave", "--as", "reviewer")).code).toBe(0);
    desk.core.rooms.delete(here.id);
    expect((await room("leave", "--as", "builder")).code).toBe(0);
    expect(readdirSync(desk.agents)).toEqual([]);
  });

  it.each([
    ["the account is not a member any more", (here: FakeRoom) => here.members.delete("ann"), "Not an active member of this room"],
    ["the room is archived", (here: FakeRoom) => (here.archived = true), "Room is archived"],
    ["the account may only read", (here: FakeRoom) => here.members.set("ann", "read"), "Active room membership with the required scope is needed"],
  ])("names the file to delete when %s", async (_, change, words) => {
    const here = desk.core.room("ann");
    await joinAs("reviewer", here);
    change(here);
    const file = join(desk.agents, "reviewer.json");
    for (const more of [[], ["--discard"]]) {
      const refused = await room("leave", "--as", "reviewer", ...more);
      expect(refused.code).toBe(2);
      expect(refused.err).toContain(`refused: 403 ${words}. An agent needs a room in which the account of MNEMOVERSE_API_KEY may write. Nothing was removed.`);
      expect(refused.err).toContain(`If that is the right account, delete ${file} to free the name reviewer on this computer.`);
      expect(existsSync(file)).toBe(true);
    }
    rmSync(file);
    expect((await joinAs("reviewer", desk.core.room("ann"))).code).toBe(0);
  });

  it("removes the lists of the messages of earlier days, but not the one of the present day", async () => {
    const here = desk.core.room("ann");
    await joinAs("reviewer", here);
    await joinAs("reviewer-2", here);
    const day = (ago: number) => new Date(desk.now - ago * 86_400_000).toISOString().slice(0, 10);
    const mine = [`reviewer.${day(0)}.sent`, `reviewer.${day(1)}.sent`, `reviewer.${day(40)}.sent`];
    for (const name of [...mine, `reviewer-2.${day(1)}.sent`]) writeFileSync(join(desk.agents, name), "key\n");
    vi.stubEnv("MNEMOVERSE_ROOM_MAX_SENT_PER_DAY", "1");
    expect((await room("leave", "--as", "reviewer")).code).toBe(0);
    expect(readdirSync(desk.agents).sort()).toEqual(
      [`reviewer-2.${day(1)}.sent`, "reviewer-2.json", `reviewer.${day(0)}.sent`].sort(),
    );
    // So leaving and joining again does not give a new limit.
    await joinAs("reviewer", here);
    const sent = await room("send", "--as", "reviewer", "--to", "reviewer-2", "--text", "one more");
    expect(sent.err).toContain("reviewer has sent 1 messages today (UTC), which is its limit");
  });

  it("works in a room that is switched off", async () => {
    const here = desk.core.room("ann");
    await joinAs("reviewer", here);
    desk.core.turn(here, false);
    expect((await room("leave", "--as", "reviewer")).code).toBe(0);
    expect(here.agents.size).toBe(0);
  });
});

describe("on and off", () => {
  it("are the owner's switch", async () => {
    const here = desk.core.room("ann", "bob");
    const off = await room("off", "--room", here.id);
    expect(off).toMatchObject({ code: 0, out: { room: here.id, agent_events: "off" } });
    expect(here.on).toBe(false);
    const on = await room("on", "--room", here.id);
    expect(on.out).toMatchObject({ agent_events: "on" });
    expect(on.out.next[0]).toContain(`room join --as <name> --room ${here.id}`);
    expect(here.on).toBe(true);

    const sentence =
      `Only the owner of ${here.id} can turn its agent events on or off: the key in ` +
      "MNEMOVERSE_API_KEY is of another account, or the room is archived.\n";
    vi.stubEnv("MNEMOVERSE_API_KEY", desk.core.account("bob"));
    expect(await room("off", "--room", here.id)).toMatchObject({ code: 2, err: sentence });
    vi.stubEnv("MNEMOVERSE_API_KEY", desk.core.account("ann"));
    here.archived = true;
    expect(await room("off", "--room", here.id)).toMatchObject({ code: 2, err: sentence });
    expect(here.on).toBe(true);
  });

  it("say so when the service decides", async () => {
    const here = desk.core.room("ann");
    here.byService = true;
    expect((await room("off", "--room", here.id)).err).toContain("The Mnemoverse service itself decides");
  });

  it("are named to an agent that finds the room off", async () => {
    const here = desk.core.room("ann");
    desk.core.turn(here, false);
    const refused = await joinAs("reviewer", here);
    expect(refused.err.trim()).toMatch(
      new RegExp(`^Agent events are off in ${here.id}\\. Its owner can turn them on: .* room on --room ${here.id}$`),
    );
  });
});

describe("who", () => {
  it("names the agents of the room, and those of other accounts apart", async () => {
    const here = desk.core.room("ann", "bob");
    await joinAs("reviewer", here);
    expect((await room("who", "--as", "reviewer")).out).toEqual({ agents: ["reviewer"] });
    desk.core.agent(here, "bob", "guest");
    expect((await room("who", "--as", "reviewer")).out).toEqual({
      agents: ["guest", "reviewer"],
      of_other_accounts: ["guest"],
    });
  });
});

it("writes the token to no other place than the agent's own file", async () => {
  const here = desk.core.room("ann");
  await joinAs("reviewer", here);
  const { agent_token } = desk.state("reviewer");
  for (const name of readdirSync(desk.agents)) {
    const text = readFileSync(join(desk.agents, name), "utf8");
    expect(text.includes(agent_token)).toBe(name === "reviewer.json");
  }
});
