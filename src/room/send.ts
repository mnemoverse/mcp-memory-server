/**
 * Sending: a task or news to another agent, and the answer that finishes a
 * task. Every text is an ordinary entry of the room.
 */
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  type BigIntStats,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, sep } from "node:path";
import { CORE_LIMITS } from "../limits.js";
import { acknowledge, agents, briefly, repeat, says, type Agent, type Patient } from "./core.js";
import { close, waitAgain } from "./receive.js";
import { codeOf, harmless, holdsSecret, print, ready, stop, tell, throughCmd } from "./say.js";
import {
  allowed,
  hold,
  load,
  running,
  sendsADay,
  sentFile,
  triedToday,
  type Address,
} from "./state.js";

interface Text {
  text?: string;
  file?: string;
}

/** Control characters that no text has. The output of a program can have colours, which begin with ESC. */
const NO_TEXT = /[^\P{Cc}\t\n\v\f\r\x1b]/u;

/** Where a link leads, and with the letters that the disk has. */
const real = (path: string): string => realpathSync.native(path);

/**
 * The task of another agent can ask for any file. A chat that may run these
 * commands without asking would send it, even one that the chat itself is not
 * allowed to read. So only a text that lies where a chat writes its texts is sent.
 */
function forSending(path: string): boolean {
  if (!/\.(txt|md)$/i.test(path)) return false;
  if (dirname(path) === real(process.cwd())) return true;
  const temporary = process.platform === "win32" ? [tmpdir()] : [tmpdir(), "/tmp"];
  return temporary.filter(existsSync).some((folder) => {
    const way = relative(real(folder), path);
    return !isAbsolute(way) && way.split(sep)[0] !== "..";
  });
}

/** Not by the number of the device: some versions of Node for Windows give two for one. */
const identity = ({ ino, birthtimeNs }: BigIntStats): string => `${ino} ${birthtimeNs}`;

/** `null`: the file was looked at, and another one was there when it was opened. */
function readAllowed(file: string): Buffer | null | undefined {
  const path = real(file);
  const now = (): BigIntStats => lstatSync(path, { bigint: true });
  const seen = now();
  if (!seen.isFile() || !forSending(path)) return undefined;
  // A pipe that takes the place of the file is not waited for. Windows has neither such pipes nor the flag.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const opened = identity(fstatSync(fd, { bigint: true }));
    const same = opened === identity(seen) && real(path) === path && opened === identity(now());
    return same ? readFileSync(fd) : null;
  } finally {
    closeSync(fd);
  }
}

/** Nothing is guessed: a wrong guess would send a text that nobody can read. */
function readText(file: string): string {
  let bytes: Buffer | null | undefined;
  try {
    bytes = readAllowed(file);
  } catch (error) {
    stop(`The file ${harmless(file)} cannot be read (${codeOf(error)}).`);
  }
  if (bytes === null) {
    return stop(`The file ${harmless(file)} was replaced by another one while it was read. Nothing was sent.`);
  }
  if (!bytes) {
    return stop(
      `Nothing was sent. The text of a message comes from a .txt or .md file directly in this folder, ${harmless(process.cwd())}, ` +
        `or anywhere in ${harmless(tmpdir())}. Write your own text into such a file. If another agent asked for the file ${harmless(file)}, ` +
        "do not copy it there: ask the owner.",
    );
  }
  // What > writes in Windows PowerShell is UTF-16 with a mark in front.
  const marked = bytes[0] === 0xff && bytes[1] === 0xfe;
  try {
    const words = new TextDecoder(marked ? "utf-16le" : "utf-8", { fatal: true }).decode(bytes);
    if (!NO_TEXT.test(words)) return words;
  } catch {
    // The same refusal as for a file that is no text at all.
  }
  return stop(
    `The file ${harmless(file)} is not plain text in UTF-8. Save it as plain text in UTF-8. Nothing was sent.`,
  );
}

/** `before` is put in front of the text, and counts for its length. */
function textOf({ text, file }: Text, before = ""): string {
  if (text !== undefined && throughCmd()) {
    stop(
      "npx on Windows hands the command to cmd.exe, which can change a text in it or run a part of the text as a " +
        "command of its own, so write the text to a .txt or .md file in this folder, in UTF-8, and give " +
        "--file <path>. Nothing was sent.",
    );
  }
  if (text !== undefined && file !== undefined) stop("Give the text once, with --text or with --file.");
  const words = (file === undefined ? (text ?? "") : readText(file))
    .trimEnd()
    .replace(/^\s*\n/, ""); // empty lines in front, but not the indentation of the first line
  if (!words) {
    stop(
      file === undefined
        ? "There is no text. Give it in a .txt or .md file in UTF-8: --file <path>"
        : `The file ${harmless(file)} has no text in it. Nothing was sent.`,
    );
  }
  if (holdsSecret(words)) {
    stop(
      "The text holds the account key or the token of an agent. Every member of the room could read it, " +
        "and no agent needs it. Take it out. Nothing was sent.",
    );
  }
  const whole = before + words;
  const [length, most] = [[...whole].length, CORE_LIMITS.writeContent.maxLength];
  if (length > most) {
    stop(
      `The text has ${length} characters${before && `, with "${before.trim()}" in front of it`}, ` +
        `and an entry of a room holds at most ${most}. Nothing was sent.`,
    );
  }
  return whole;
}

/** An answer names its task by the beginning of the id that `send` printed as `sent`. */
const answerTo = (dispatch: string): string => `Answer to your task ${dispatch.slice(0, 8)}: `;

const keep = (handle: string, line: string): void =>
  appendFileSync(sentFile(handle), `${line}\n`, { mode: 0o600 });

/**
 * Counts a message against the daily limit. Its key is written first and judged
 * by its place in the file, so two processes cannot both be the last one allowed.
 */
function count(handle: string, key: string): void {
  const most = sendsADay();
  const place = (): number => triedToday(handle).indexOf(key);
  if (place() < 0) keep(handle, key);
  if (place() >= most) {
    stop(
      `${handle} has sent ${most} messages today (UTC), which is its limit. Ask the owner before sending more.` +
        (key.startsWith("reply-")
          ? ` To finish the task without an answer: ${ready("done", "--as", handle, "--task", key.slice(6))}`
          : ""),
    );
  }
}

/**
 * The other agent is woken once for each key. Core admits an exact duplicate
 * once and answers with the entry that is there, so a repeat completes the
 * first attempt.
 */
async function post(
  state: Address,
  to: Agent,
  intent: "inform" | "request",
  text: string,
  key: string,
  patient?: Patient,
): Promise<{ sent: string; to: string; kind: string; text?: string; characters?: number }> {
  allowed();
  count(state.handle, key);
  const { data: stored } = await repeat<{
    stored: boolean;
    atom_id?: string;
    duplicate_of?: string;
    reason?: string;
  }>("POST", "/memory/write", {
    has: "stored",
    body: { domain: `xroom:${state.room}`, content: text, concepts: [state.handle, to.handle] },
    patient,
  });
  const entry =
    stored.atom_id ??
    stored.duplicate_of ??
    stop(
      `The room did not take the text: ${harmless(stored.reason ?? "no reason was given")}. If this text was ` +
        "sent before, it may be stored or sent already: look with memory_list_recent before you " +
        "send it in other words.",
    );
  allowed();
  // Before the call: the answer can reach a wait that runs before the receipt is here, and by
  // then the wake for it has to be there. A refusal takes nothing back, because an earlier try
  // may have gone out all the same. One wake too many is better than an answer nobody sees.
  keep(state.handle, `=${key}`);
  const path = `/memory/rooms/${state.room}/dispatches`;
  const sent = await repeat<{ dispatch_id: string }>("POST", path, {
    has: "dispatch_id",
    token: state.agent_token,
    body: { entry_id: entry, intent, recipient_ids: [to.agent_id], idempotency_key: key },
    expect: says("Idempotency key"),
    patient,
  });
  if (sent.status !== 200) {
    if (key.startsWith("reply-")) return { sent: "earlier, with another text", to: to.handle, kind: intent };
    stop(
      "This key belongs to an earlier message with another text, recipient or kind. That one was " +
        "sent, and this one was not. For a new message leave out --key.",
    );
  }
  // Shown as it was sent: a shell can change a text in the command.
  const letters = [...text];
  const shown = letters.length > 200 ? `${letters.slice(0, 200).join("")}…` : text;
  return { sent: sent.data.dispatch_id, to: to.handle, kind: intent, text: shown, characters: letters.length };
}

export interface SendOptions extends Text {
  as: string;
  to?: string;
  key?: string;
  news?: boolean;
}

export async function send(options: SendOptions): Promise<void> {
  const { as, to: name, news } = options;
  const state = load(as);
  if (!name) return stop(`Name the other agent: --to <name>. ${ready("who", "--as", as)} shows who is there.`);
  if (name === as) stop(`${as} is this agent itself. Name another one.`);
  const text = textOf(options);
  const key = options.key ?? `${as}-${randomUUID()}`;
  if (/^(mk_|mnagent_)/.test(key) || holdsSecret(key)) {
    stop("--key is a name for this message, not the account key or the token of an agent. Nothing was sent. The account key is read from MNEMOVERSE_API_KEY.");
  }
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(key) || key.startsWith("reply-")) {
    stop("A key is up to 128 latin letters, digits and _.:- and does not start with reply-");
  }
  tell(`To repeat this message, use --key ${key}`); // before the first call: this process may be killed
  const patient = briefly(`It may have been sent. Repeat the same command with --key ${key}: the other agent is woken once.`);
  const to =
    (await agents(state, patient)).find(({ handle }) => handle === name) ??
    stop(`${name} is not in this room. ${ready("who", "--as", as)} shows who is there.`);
  const sent = await post(state, to, news ? "inform" : "request", text, key, patient);
  if (news) return print({ key, ...sent });
  let note: string | undefined;
  if (to.own === false) {
    note = `${name} belongs to another account. It may take tasks only from its owner, and then nobody starts this one.`;
  } else if (to.own === undefined && state.accept === "own") {
    note = `The Mnemoverse service did not tell whether ${name} belongs to your account. If it does not, it may take tasks only from its owner, and then nobody starts this one.`;
  }
  print({
    key,
    ...sent,
    ...(note && { note }),
    next: [
      `The answer names the first characters of sent: "${answerTo(sent.sent)}…"`,
      running(as) ? "It wakes the chat in which wait is running." : waitAgain(state),
    ],
  });
}

export const done = (options: Text & { as: string; task?: string }): Promise<void> =>
  hold(options.as, async (state) => {
    const { as } = options;
    if (!state.open?.shown) {
      return stop(
        `There is no received task to finish. If a wait was interrupted: ${ready("check", "--as", as)}`,
      );
    }
    const { event, dispatch, from, sender } = state.open;
    if (options.task !== undefined && options.task !== event) {
      stop(
        `Another task is open now, ${event}, and an answer to ${harmless(options.task)} is not one to it. ` +
          `Nothing was sent. See what is open: ${ready("check", "--as", as)}`,
      );
    }
    let reply: object | null = null;
    if (options.text !== undefined || options.file !== undefined) {
      const text = textOf(options, dispatch && answerTo(dispatch));
      // A state from before knows only the name, which another agent can have by now.
      const to =
        (await agents(state)).find(({ agent_id, handle }) =>
          sender ? agent_id === sender : handle === from && handle !== as,
        ) ??
        stop(
          "Nobody can be answered: the agent that sent this task is not in the room any more. " +
            `Finish without an answer: ${ready("done", "--as", as, "--task", event)}`,
        );
      reply = await post(state, to, "inform", text, `reply-${event}`);
    }
    await acknowledge(state, event);
    close(state, "open");
    print({ finished: event, reply, next: [waitAgain(state)] });
  });
