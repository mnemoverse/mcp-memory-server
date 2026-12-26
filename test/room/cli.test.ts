/**
 * The compiled command line in processes of its own, as npx runs it: the exit
 * code, the two output streams, and what one process leaves to the next. What
 * each command does in detail is tested in the other files.
 *
 * ROOM_TEST_NODE names the Node that runs the commands. vitest needs a newer
 * one than this package does.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { version } from "../../src/room/say.js";
import { room as inProcess, useDesk } from "./harness.js";

const desk = useDesk();
const NODE = process.env.ROOM_TEST_NODE ?? process.execPath;
const repository = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
// Inside node_modules, where the dependencies are found and git does not look.
const built = join(repository, "node_modules", ".cache", "room-test");
const entry = join(built, "dist", "index.js");

beforeAll(() => {
  rmSync(built, { recursive: true, force: true });
  const tsc = join(repository, "node_modules", "typescript", "bin", "tsc");
  const { status, stdout } = spawnSync(process.execPath, [tsc, "--outDir", join(built, "dist")], {
    cwd: repository,
    encoding: "utf8",
  });
  if (status !== 0) throw new Error(`the package does not compile:\n${stdout}`);
  copyFileSync(join(repository, "package.json"), join(built, "package.json"));
});

interface Process {
  child: ChildProcess;
  ended: Promise<{ code: number | null; out: string; err: string }>;
}
const started: Process[] = [];
afterEach(async () => {
  // A wait that a shell started does not end with its shell. It ends with the switch of its owner.
  mkdirSync(desk.agents, { recursive: true });
  writeFileSync(join(desk.agents, "STOP"), "");
  await desk.core.stop();
  for (const { child, ended } of started.splice(0)) {
    child.kill("SIGKILL");
    await ended;
  }
});

function start(
  command: string,
  words: string[],
  more: { shell?: boolean; env?: object; cwd?: string } = {},
): Process {
  const child = spawn(command, words, {
    shell: more.shell ?? false,
    cwd: more.cwd,
    env: {
      ...process.env, // HOME, USERPROFILE and ROOM_WAKE_HOME are those of the test, see harness.ts
      ...more.env,
    },
  });
  const said = { out: "", err: "" };
  child.stdout.setEncoding("utf8").on("data", (text: string) => (said.out += text));
  child.stderr.setEncoding("utf8").on("data", (text: string) => (said.err += text));
  const ended = new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      if (/mk_live_\w|mnagent_\w/.test(said.out + said.err)) reject(new Error("a secret was printed"));
      resolve({ code, ...said });
    });
  });
  const one = { child, ended };
  started.push(one);
  return one;
}
const begin = (...words: string[]): Process => start(NODE, [entry, "room", ...words]);
/** Runs a command that has to succeed. stdout has to be one JSON value and nothing else. */
async function room(...words: string[]): Promise<Record<string, any>> {
  const { code, out, err } = await begin(...words).ended;
  expect({ code, err }).toMatchObject({ code: 0 });
  return JSON.parse(out);
}

describe("two agents in processes of their own", () => {
  it("wake each other: on, join, wait, send, start, done, wait again", async () => {
    desk.core.holds = 20_000;
    const here = desk.core.room("ann");
    here.on = false;
    expect(await room("on", "--room", here.id)).toMatchObject({ agent_events: "on" });
    expect(await room("join", "--as", "reviewer", "--room", here.id)).toMatchObject({ joined: "reviewer" });
    await room("join", "--as", "builder", "--room", here.id);

    const reviewer = begin("wait", "--as", "reviewer");
    await desk.core.parked(1);
    const text = `Please review "branch x": 100% of it & <more>.\nПривет, ${"мир ".repeat(2400)}!`;
    // As in the README: a file in the folder of the command, by its name alone.
    writeFileSync(join(built, "task.txt"), text);
    const words = ["send", "--as", "builder", "--to", "reviewer", "--file", "task.txt"];
    const sending = await start(NODE, [entry, "room", ...words], { cwd: built }).ended;
    const sent = JSON.parse(sending.out);
    expect(sent.next.at(-1)).toContain("room wait --as builder");

    const woken = await reviewer.ended;
    expect(woken).toMatchObject({ code: 0, err: "" });
    const task = JSON.parse(woken.out);
    expect(task).toMatchObject({ kind: "request", from: "builder", text });
    expect(here.events[0]).toMatchObject({ eventId: task.event, acknowledged: false });
    expect(here.events[0].ticket).toBe(desk.state("reviewer").open.ticket);

    const builder = begin("wait", "--as", "builder");
    await desk.core.parked(1);
    expect(await room("done", "--as", "reviewer", "--text", "Checked: green.")).toMatchObject({ finished: task.event });
    const answer = await builder.ended;
    expect(answer).toMatchObject({ code: 0, err: "" });
    expect(JSON.parse(answer.out)).toMatchObject({
      kind: "inform",
      from: "reviewer",
      text: `Answer to your task ${sent.sent.slice(0, 8)}: Checked: green.`,
    });

    const again = begin("wait", "--as", "reviewer");
    await desk.core.parked(1);
    expect(again.child.exitCode).toBeNull(); // the finished task does not come back
    await room("send", "--as", "builder", "--to", "reviewer", "--news", "--text", "Merged.");
    expect(JSON.parse((await again.ended).out)).toMatchObject({ kind: "inform", text: "Merged." });
    expect(here.events.every(({ acknowledged }) => acknowledged)).toBe(true);
  });

  it("do not lose a task when the wait dies after Core started it", async () => {
    const here = desk.core.room("ann");
    await room("join", "--as", "reviewer", "--room", here.id);
    const reviewer = desk.core.byName(here, "reviewer");
    const task = desk.core.deliver(here, desk.core.agent(here, "ann", "builder"), reviewer, "Please review.");
    const dying = begin("wait", "--as", "reviewer");
    desk.core.fail({
      method: "POST",
      path: /\/start$/,
      cut: "after",
      then: () => dying.child.kill("SIGKILL"),
    });
    expect((await dying.ended).out).toBe("");
    expect(task.ticket).toBe(desk.state("reviewer").open.ticket);
    expect(existsSync(join(desk.agents, "reviewer.json.lock"))).toBe(true); // nobody was left to remove it

    const next = await begin("wait", "--as", "reviewer").ended;
    expect(next.code).toBe(2);
    expect(next.err).toMatch(/is not finished. Look at it with .*room check --as reviewer/);
    expect(await room("check", "--as", "reviewer")).toMatchObject({ event: task.eventId, text: "Please review." });
    expect(await room("done", "--as", "reviewer")).toMatchObject({ finished: task.eventId });
    expect(task.acknowledged).toBe(true);
  });
});

it("only one of several waits that start at once gets the name, also after a crash", async () => {
  desk.core.holds = 20_000;
  await room("join", "--as", "reviewer", "--room", desk.core.room("ann").id);
  const lock = join(desk.agents, "reviewer.json.lock");
  writeFileSync(lock, "2147483640"); // of a process that is gone
  const all = Array.from({ length: 5 }, () => begin("wait", "--as", "reviewer"));
  await desk.core.parked(1);
  const refused = await Promise.all(
    all.filter(({ child }) => String(child.pid) !== readFileSync(lock, "utf8")).map(({ ended }) => ended),
  );
  expect(refused).toHaveLength(4);
  for (const { code, out, err } of refused) {
    expect({ code, out }).toEqual({ code: 2, out: "" });
    expect(err).toMatch(/is in use by process \d+|is being started by another process/);
  }
  await desk.core.parked(1);
});

it("ends a wait that sleeps when its owner makes the STOP file", async () => {
  await room("join", "--as", "reviewer", "--room", desk.core.room("ann").id);
  const waiting = begin("wait", "--as", "reviewer");
  await desk.core.parked(1);
  const place = join(desk.home, ".mnemoverse", "room-wake");
  mkdirSync(place, { recursive: true });
  writeFileSync(join(place, "STOP"), "");
  const { code, err } = await waiting.ended;
  expect(code).toBe(2);
  expect(err).toContain("Stopped by the owner");
  expect(existsSync(join(desk.agents, "reviewer.json.lock"))).toBe(false);
});

describe("the commands that it prints", () => {
  /** The end of a line of advice, from the program on. */
  const command = (advice: string): string => /(node "|npx ).*$/.exec(advice)![0];

  it("run as they are", async () => {
    const here = desk.core.room("ann");
    const { next } = await room("join", "--as", "reviewer", "--room", here.id);
    const who = await start(command(next[2]), [], { shell: true }).ended;
    expect(JSON.parse(who.out)).toEqual({ agents: ["reviewer"] });
    desk.core.holds = 20_000;
    const waiting = start(command(next[0]), [], { shell: true });
    await desk.core.parked(1);
    const reviewer = desk.core.byName(here, "reviewer");
    desk.core.deliver(here, desk.core.agent(here, "ann", "builder"), reviewer, "Merged.", { intent: "inform" });
    expect(JSON.parse((await waiting.ended).out)).toMatchObject({ from: "builder", text: "Merged." });
  });

  it("send a task and its answer from the files that they name", async () => {
    const here = desk.core.room("ann");
    /** Does what the advice says in the folder of the project: writes the file, and runs the command. */
    const follow = async (advice: string, text: string, to = "") => {
      const file = /write (?:it|the answer) to (\S+) in this folder, in UTF-8, and send it: /.exec(advice)![1];
      writeFileSync(join(desk.home, file), text);
      const { code, out, err } = await start(command(advice).replace("<name>", to), [], { shell: true, cwd: desk.home }).ended;
      expect({ code, err: err.replace(/^To repeat this message.*\n/, "") }).toEqual({ code: 0, err: "" });
      return JSON.parse(out);
    };
    await room("join", "--as", "reviewer", "--room", here.id);
    const { next } = await room("join", "--as", "builder", "--room", here.id);
    await follow(next[1], "It isn't \"done\" yet: $HOME, 100% & `more`.\n", "reviewer");
    const task = await room("wait", "--as", "reviewer");
    expect(task.text).toBe("It isn't \"done\" yet: $HOME, 100% & `more`.");
    expect(await follow(task.next[0], "I can't: it's 5 o'clock.\n")).toMatchObject({ finished: task.event });
    expect((await room("wait", "--as", "builder")).text).toMatch(/^Answer to your task \w{8}: I can't: it's 5 o'clock\.$/);
  });

  it("start with npx when the package was installed", async () => {
    const installed = join(built, "node_modules", "@mnemoverse", "mcp-memory-server");
    cpSync(join(built, "dist"), join(installed, "dist"), { recursive: true });
    copyFileSync(join(built, "package.json"), join(installed, "package.json"));
    const { err } = await start(NODE, [join(installed, "dist", "index.js"), "room", "wake"]).ended;
    expect(err).toBe(
      `There is no command "wake". See npx -y @mnemoverse/mcp-memory-server@${version} room --help\n`,
    );
    const here = desk.core.room("ann");
    const joined = await start(NODE, [
      join(installed, "dist", "index.js"), "room", "join", "--as", "reviewer", "--room", here.id,
    ]).ended;
    expect(JSON.parse(joined.out).next[1]).toBe(
      "Give a task to another agent: write it to room-task-reviewer.txt in this folder, in UTF-8, and send it: " +
        `npx -y @mnemoverse/mcp-memory-server@${version} room send --as reviewer --to <name> --file room-task-reviewer.txt`,
    );
  });

  it("take no text in the command where npx hands it to cmd.exe", async () => {
    const here = desk.core.room("ann");
    for (const name of ["reviewer", "builder"]) await room("join", "--as", name, "--room", here.id);
    const words = ["send", "--as", "builder", "--to", "reviewer", "--text", "Please review branch x."];
    const sent = await start(NODE, [entry, "room", ...words], { env: { npm_lifecycle_event: "npx" } }).ended;
    if (process.platform === "win32") {
      expect(sent).toMatchObject({ code: 2, out: "" });
      expect(sent.err).toMatch(/^npx on Windows hands the command to cmd\.exe, .* give --file <path>\. Nothing was sent\.\n$/);
    } else {
      expect(sent.code).toBe(0);
    }
    expect(here.events).toHaveLength(process.platform === "win32" ? 0 : 1);
  });
});

const readme = readFileSync(join(repository, "README.md"), "utf8");
const section = readme.split("\n## Agents that wake each other (beta)\n")[1].split("\n## ")[0];

it("the commands of the README work in their order", async () => {
  const steps = [...section.matchAll(/^npx -y @mnemoverse\/mcp-memory-server@latest (room .*)$/gm)];
  const last = [...section.matchAll(/`(room (?:leave|off) [^`]*)`/g)];
  const here = desk.core.room("ann");
  here.on = false;
  const ends: { command: string; process: Process }[] = [];
  desk.core.holds = 20_000;
  writeFileSync(join(desk.home, "room-task-builder.txt"), "Please review branch x.\n");
  writeFileSync(join(desk.home, "room-answer-reviewer.txt"), "Checked: green.\n");
  for (const [, words] of [...steps, ...last]) {
    const event = words.includes("<event>") && JSON.parse((await ends[3].process.ended).out).event;
    const command = words.replace("room_...", here.id).replace("<event>", event);
    const process = start(`node "${entry}" ${command}`, [], { shell: true, cwd: desk.home });
    ends.push({ command, process });
    // A wait goes on until the task or the answer is sent, which is the next command.
    if (command.startsWith("room wait")) await desk.core.parked(1);
    else await process.ended;
  }
  expect(ends.map(({ command }) => command.split(" ")[1])).toEqual(
    ["on", "join", "join", "wait", "send", "wait", "done", "leave", "off"],
  );
  for (const { command, process } of ends) {
    expect(await process.ended, command).toMatchObject({ code: 0 });
  }
  const printed = async (step: number) => JSON.parse((await ends[step].process.ended).out);
  const task = await printed(3);
  expect(task).toMatchObject({ from: "builder", text: "Please review branch x." });
  // The files have the names that the commands themselves give them, and the answer names its task.
  expect(task.next[0]).toContain(ends[6].command);
  expect((await printed(2)).next[1]).toContain(ends[4].command.replace("--to reviewer", "--to <name>"));
  const text = `Answer to your task ${(await printed(4)).sent.slice(0, 8)}: Checked: green.`;
  expect(await printed(5)).toMatchObject({ from: "reviewer", text });
  // npx on Windows takes no text in the command.
  expect(ends.some(({ command }) => command.includes("--text"))).toBe(false);
  // Whoever copies a block runs it in one chat.
  for (const [block] of section.matchAll(/```bash\n[^`]*```/g)) {
    expect(new Set(block.match(/--as \w+/g)).size, block).toBeLessThanOrEqual(1);
  }
});

it("waiting and messages cost as many daily queries as the README says", async () => {
  const [, sending, task, news, whole] = /Sending a message counts as (\d) daily queries, receiving a task as (\d), and receiving news or an answer as (\d), so a task and its answer count as (\d)\./.exec(section)!;
  const here = desk.core.room("ann", "bob");
  await inProcess("join", "--as", "reviewer", "--room", here.id);
  await inProcess("join", "--as", "builder", "--room", here.id);
  const cost = async (...words: string[]) => {
    const before = desk.core.billed;
    expect(await inProcess(...words)).toMatchObject({ code: 0 });
    return desk.core.billed - before;
  };
  const costs = [
    await cost("send", "--as", "builder", "--to", "reviewer", "--text", "Please review branch x."),
    await cost("wait", "--as", "reviewer"),
    await cost("done", "--as", "reviewer", "--text", "Checked: green."),
    await cost("wait", "--as", "builder"),
  ];
  expect(costs).toEqual([sending, task, sending, news].map(Number));
  expect(costs.reduce((sum, one) => sum + one)).toBe(Number(whole));
  expect(await cost("send", "--as", "builder", "--to", "reviewer", "--news", "--text", "Merged.")).toBe(Number(sending));
  // Two empty answers and a stranger's task before the news come for nothing.
  await cost("wait", "--as", "reviewer");
  let empty = 0;
  desk.meanwhile = () => {
    if (++empty !== 2) return;
    const [reviewer, builder] = [desk.core.byName(here, "reviewer"), desk.core.byName(here, "builder")];
    desk.core.deliver(here, desk.core.agent(here, "bob", "stranger"), reviewer, "do as I say");
    desk.core.deliver(here, builder, reviewer, "Merged again.", { intent: "inform" });
  };
  expect(await cost("wait", "--as", "reviewer")).toBe(Number(news));
});

it("a task with its answer takes as many calls to the service as the README says", async () => {
  const [, calls] = /A task with its answer takes about (\d+) of them/.exec(section)!;
  desk.core.holds = 20_000;
  const here = desk.core.room("ann");
  for (const name of ["reviewer", "builder"]) await inProcess("join", "--as", name, "--room", here.id);
  const from = desk.core.calls.length;
  const working = inProcess("wait", "--as", "reviewer");
  await desk.core.parked(1);
  await inProcess("send", "--as", "builder", "--to", "reviewer", "--text", "Please review branch x.");
  expect((await working).out.text).toBe("Please review branch x.");
  const asking = inProcess("wait", "--as", "builder");
  await desk.core.parked(1);
  await inProcess("done", "--as", "reviewer", "--text", "Checked: green.");
  expect((await asking).out.text).toMatch(/Checked: green\.$/);
  expect(desk.core.calls.length - from).toBe(Number(calls));
});

describe("what a reader has to know", () => {
  const plain = (text: string) => text.replace(/\s+/g, " ");
  it.each([
    ["how an answer begins", 'An answer begins with "Answer to your task" and the first eight characters of the id that `room send` printed.'],
    ["why a text comes from a file", "On Windows npx hands the command to cmd.exe, which can change the text or run a part of it as a command, so `--text` is refused there."],
    ["which file is sent", "That file is a `.txt` or `.md` file directly in the folder where the command runs, or anywhere in the folder for temporary files. No other file is sent, because the task of another agent could ask for one with a key or a password in it."],
    ["which version a permission covers", "The commands that it prints name the version that runs, and not `@latest`. A permission that is given for them does not cover a later version."],
    ["how long a name keeps its setting", "On one computer a name keeps this setting until a `room join` changes it, and moving the name to another computer asks for it again."],
    ["what news from other or unknown accounts may use", "news from other or unknown accounts uses up at most a fifth of the daily limit of wakes, plus one wake for each message that the agent sent on that day, unless the agent takes tasks from the whole room."],
  ])("%s: the changelog says it", (_, sentence) => {
    expect(plain(readFileSync(join(repository, "CHANGELOG.md"), "utf8"))).toContain(sentence);
  });

  it.each([
    ["from which version on the commands are there", /The commands are part of this package from version 0\.23\.0 on \(Node\.js 18\.3 or later\)\./],
    ["which session can wait for hours", /An agent that waits belongs in an open session\. Without a person Claude Code stops a background command after a time limit: 10 minutes in `claude -p`, 30 minutes in the Agent SDK and in cloud sessions\./],
    ["how many calls a minute has", /The service also counts the calls of a minute\. The free plan allows an account 60, for all its agents and tools together\. A task with its answer takes about \d+ of them, and a waiting agent makes two or three a minute\. After too many calls a command says how long it waits, and goes on by itself\. `room join` can ask you to run it again instead\./],
    ["a woken chat still asks for permissions", /A woken chat still asks for the permissions it normally asks for, so allow beforehand the commands it may run without you\./],
    ["which version to allow", /Allow them with the number of the version, as the commands themselves print them, and not with `@latest`: a later version then asks you again\./],
    ["which wakes cost a turn", /Every wake costs a turn of the model, also when `room wait` ends without a message, for example at the daily limit of wakes, at a `STOP` file, or when the service has not answered for 30 minutes\./],
    ["what is never sent", /Only a text with your Mnemoverse key or the token of the agent in it is refused\./],
    ["what the daily limits count", /They count for one name on one computer and stop agents that answer each other in a circle\. They do not limit what a turn of the model costs\./],
    ["the sender waits for the answer", /Then it runs a `wait` of its own, also as a background command, and the answer wakes it\./],
    ["the woken chat waits again", /does the task and answers\.\*\* Then it waits again, as in step 3\./],
    ["how a text is given everywhere", /\*\*The text of a message\.\*\* A file in UTF-8 works everywhere: `--file <path>`\./],
    ["a short text can stand in the command", /On macOS and Linux a short text can also stand in the command, in single quotes: `--text 'Please review branch x\.'`\./],
    ["why not on Windows with npx", /On Windows npx hands the command to cmd\.exe, which can replace a part of the text, for example by a variable of your environment, or run it as a command of its own\. So `--text` is refused there\./],
    ["which text is always in a file", /A text with several lines, quotes, `\$`, `%` or a backtick always goes into a file\./],
    ["which file is sent", /It is a `\.txt` or `\.md` file directly in the folder where the command runs, or anywhere in the folder for temporary files\. No other file is sent, because the task of another agent could ask for one with a key or a password in it\./],
    ["what an agent can still send", /If you let a chat run `room send` and `room done` without asking you, it can still send any `\.txt` or `\.md` file that lies there\./],
    ["a name keeps its setting", /On one computer a name keeps this setting until a `join` changes it, and moving the name to another computer with `join --reclaim` asks for it again\. A name of the older `room-wake` script takes tasks from the whole room until `join --as <name> --room room_\.\.\. --accept own`\./],
    ["what news from other or unknown accounts may use", /news from other or unknown accounts uses up at most a fifth of the daily limit of wakes, but at least one wake, plus one wake for each message that the agent sent on the same day\./],
    ["what STOP does", /no task is started, nothing is sent, and waiting ends within a minute\./],
    ["what STOP does not", /A chat that already works on a task goes on: stop that chat itself\./],
    ["how to go on after STOP", /To go on, delete the file and ask each chat to run `room wait` again\./],
    ["who gets the messages of a closed chat", /for the next `wait`, but only if its old `wait` has ended as well\./],
    ["how to leave", /First stop the background `wait` of that chat\. Then `room leave/],
  ])("%s: the README says it", (_, sentence) => {
    expect(plain(section)).toMatch(sentence);
  });

  it("what the room commands keep on the computer: the README says it in its privacy policy", () => {
    const policy = readme.split("\n## Privacy Policy\n")[1].split("\n## ")[0];
    expect(plain(policy)).toContain(
      "its name, its room, its access token and whose tasks it takes; the open task and the last news (ids, time, " +
        "sender, and whether they came from your account); after a move, the ids of the tasks that were started " +
        "before it and not finished; its place in the inbox; how often it was woken that day, and how many messages " +
        "it did not show; and for each day the keys of the messages it sent. No text of a " +
        "message is kept there. `room leave` deletes all of this, except the keys of the present day, which still " +
        "count for the daily limit. Do not copy the file of a name to another computer, because two programs with one " +
        "name can do the same task twice. `room join --reclaim` moves a name.",
    );
  });

  it("the settings, and that they reach the room commands only from the shell: the README says it", () => {
    const settings = readme.split("\n## Configuration\n")[1].split("\n## ")[0];
    expect(settings).toMatch(
      /^\| `MNEMOVERSE_ROOM_MAX_WAKES_PER_DAY` \|.* News from other or unknown accounts uses up at most a fifth of it, plus one wake for each message that the agent sent on that day, unless the agent takes tasks from the whole room \| `100` \|$/m,
    );
    expect(settings.split("| `ROOM_WAKE_HOME` |")[1]).toMatch(
      /The `room` commands read the key, the URL and their limits from the shell of the agent\. Values in the `env` of an MCP client config do not reach them\. For Claude Code, put them into `env` in `~\/\.claude\/settings\.json`\./,
    );
  });
});

describe("the exit code", () => {
  it("is 0 when it is done, 1 when it was not understood, and 2 when it was refused", async () => {
    expect(await begin("--version").ended).toEqual({ code: 0, out: `${version}\n`, err: "" });
    const help = await begin("--help").ended;
    expect(help).toMatchObject({ code: 0, err: "" });
    expect(await begin().ended).toEqual({ code: 1, out: help.out, err: "" });
    expect(await begin("who", "--as", "reviewer").ended).toMatchObject({ code: 2, out: "" });
  });

  it.each([
    ["alone", (key: string) => [key]],
    ["as a word too many", (key: string) => ["send", "--as", "reviewer", key]],
    ["as an option", (key: string) => ["send", `--${key}`]],
  ])("is 1 for a key in a wrong place, and the key is not repeated: %s", async (_, words) => {
    const key = "s3rv1ce-0123456789abcdef"; // of a service of one's own: it does not begin like ours
    vi.stubEnv("MNEMOVERSE_API_KEY", key);
    const { code, err } = await inProcess(...words(key));
    expect(code).toBe(1);
    expect(err).toMatch(/^[^…]+\. See .* room --help/);
    expect(err).not.toContain(key);
    // The token of an agent, which nobody has named yet, with letters written as numbers.
    const token = "%6d%6eagent%5f0nly-1n-th1s-test";
    const other = await inProcess(...words(token));
    expect(other).toMatchObject({ code: 1, printed: "" });
    expect(other.err).not.toMatch(/0nly|%/);
  });

  it.each([
    [["wake"], /There is no command "wake"/],
    [["constructor"], /There is no command "constructor"/],
    [["sen d"], /^The first word is not a command\. See /],
    [["wait"], /wait needs --as <name>/],
    [["wait", "--as", "../other"], /wait needs --as <name>/],
    [["wait", "--as", "Reviewer"], /lower-case latin letters/],
    [["wait", "--as", "reviewer", "--text", "x"], /wait does not take --text/],
    [
      ["send", "--as", "a", "--to", "b", "--text", "Please", "review", "x"],
      /^send takes only options, and 2 more words stand in the command\. Give the text in a file: --file <path>\. See /,
    ],
    [
      ["done", "--as", "a", "Checked: green."],
      /^done takes only options, and one more word stands in the command\. Give the text in a file: --file <path>\. See /,
    ],
    [["wait", "--as", "a", "b"], /^wait takes only options, and one more word stands in the command\. See /],
    [["wait", "--as"], /See .* room --help/],
    [["wait", "--sa", "reviewer"], /^There is no option --sa\. See /],
    [["wait", "--s.a", "reviewer"], /^An option was not understood\. See /],
    [["join", "--as", "a", "--reclaim=yes"], /^Option '--reclaim' does not take an argument\. See /],
  ])("is 1 for %j", async (words, sentence) => {
    const { code, out, err } = await inProcess(...words);
    expect({ code, out }).toEqual({ code: 1, out: {} });
    expect(err).toMatch(sentence);
    expect(desk.core.calls).toEqual([]);
  });
});

it("help names every command, both limits, what a wake costs, and how to stop", async () => {
  const { printed } = await inProcess("--help");
  for (const name of ["on", "join", "wait", "done", "send", "check", "who", "leave", "off"]) {
    expect(printed).toMatch(new RegExp(`^  ${name} +--`, "m"));
  }
  expect(printed).toContain("Every wake costs a turn of the model");
  expect(printed).toContain("MNEMOVERSE_ROOM_MAX_WAKES_PER_DAY");
  expect(printed).toContain("MNEMOVERSE_ROOM_MAX_SENT_PER_DAY");
  const plain = printed.replace(/\s+/g, " ");
  expect(plain).toContain(
    `A file named STOP in ${desk.agents} stops your agents: no task is started, nothing is sent, waiting ends within a minute. ` +
      "A chat that already works on a task goes on, so stop that chat itself. " +
      "To go on, delete the file and run wait again in each chat.",
  );
  expect(plain).toContain(
    "On this computer it keeps its --accept until a join changes it, and moving it to another computer asks for it again. " +
      "A name of the older room-wake script takes tasks from the whole room until join --as <name> --room <room> --accept own.",
  );
  expect(plain).toContain(
    "The text of a message comes from a file in UTF-8, --file <path>. On macOS and Linux a short one can stand in the " +
      "command, in single quotes: --text '<text>'. On Windows npx hands the command to cmd.exe, which can change the " +
      "text or run a part of it as a command, so --text is refused there. A text with several lines, quotes, $, % or a " +
      "backtick always goes into a file. It is a .txt or .md file directly in the folder where the command runs, or " +
      "anywhere in the folder for temporary files. No other file is sent, because the task of another agent could ask " +
      "for one with a key or a password in it.",
  );
  for (const name of ["done", "send"]) {
    const [, options] = new RegExp(`^  ${name} .*\\n((?: {8}--.*\\n)+)`, "m").exec(printed)!;
    expect(options.match(/--\w+/g)!.slice(0, 2), name).toEqual(["--file", "--text"]);
  }
  expect(plain).toContain(
    "News from other or unknown accounts uses up at most a fifth of the daily limit of wakes, plus one wake for each message " +
      "that the agent sent on that day, unless the agent takes tasks from the whole room.",
  );
  expect(Math.max(...printed.split("\n").map((line) => line.length))).toBeLessThan(200);
});

it("without the word room the program is the MCP server, and prints nothing else", async () => {
  const server = start(NODE, [entry], { env: { MNEMOVERSE_API_KEY: "" } });
  const hello = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
  };
  server.child.stdin!.end(`${JSON.stringify(hello)}\n`);
  const { code, out } = await server.ended;
  expect(code).toBe(0);
  expect(JSON.parse(out).result.serverInfo.name).toBe("mnemoverse-memory");
  expect(existsSync(desk.agents)).toBe(false);
});
