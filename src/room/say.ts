/**
 * What a room command prints, and the refusals it ends with.
 *
 * stdout carries one JSON value for the chat that reads it. stderr carries
 * sentences. Nothing else is printed.
 */
import { writeSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { inertOneLine } from "../errors.js";
import { escapeUnits } from "../names.js";
import { clock } from "./clock.js";

/** A refusal with a sentence for the reader. Any other error is a fault of this program. */
export class Stop extends Error {}
export function stop(sentence: string): never {
  throw new Stop(sentence);
}

export const codeOf = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | undefined)?.code;

/** An object, so that a test can read what a command prints. */
export const terminal = {
  write(fd: 1 | 2, text: string): void {
    const bytes = Buffer.from(text);
    for (let at = 0; at < bytes.length; ) {
      try {
        at += writeSync(fd, bytes, at);
      } catch (error) {
        // A pipe whose reader is slower than this program.
        if (codeOf(error) !== "EAGAIN") throw error;
        clock.nap(10);
      }
    }
  },
};

/** The account key and the token of the agent, each also as JSON and a URL write it. */
const secrets = new Set<string>();
/**
 * Whoever sends such a value says it here first. From then on it is taken out of what is printed.
 * One of a few letters, such as "dev", is none: names and ordinary words hold it.
 */
export function secret(value: string): void {
  if (value.length < 8) return;
  for (const form of [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)]) {
    secrets.add(form);
  }
}
const without = (words: string): string =>
  [...secrets].reduce((rest, value) => rest.replaceAll(value, "…"), words);

/**
 * Written at once: a process that dies on the next line has already told the chat.
 *
 * The text of a message is that of another agent. What a reader or a terminal
 * would not see in it is printed as an escape. JSON.parse gives the same text.
 */
export const print = (value: object): void => {
  // Before it is JSON: taken out of that, a key with a quote in it would break it.
  const json = JSON.stringify(value, (_, part) => (typeof part === "string" ? cleaned(part) : part), 1);
  terminal.write(1, `${visible(json)}\n`);
};
/** Lines stay lines. Everything else that is not seen, or that a terminal acts on, is an escape. */
const visible = (text: string): string =>
  text.replace(/(?!\n)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, escapeUnits);

/**
 * Whether the letters and digits of a value stand in the words one after the other, with nothing
 * but signs and escapes in between. A letter can also be written as a number, %61 or \u0061. What
 * can be read in two ways is read in both: \b is an escape, or a backslash in front of a b.
 */
function spelled(value: string, words: string): boolean {
  const letters = value.replace(/[^a-z0-9]/gi, "");
  if (letters.length < 10) return false; // an example such as <key>: ordinary words hold so few
  const places = new Map<string, bigint>(); // bit k: the letter number k of the value is this one
  [...letters].forEach((letter, k) => places.set(letter, (places.get(letter) ?? 0n) | (1n << BigInt(k))));
  const whole = 1n << BigInt(letters.length);
  const canBegin = (sign: string): boolean => sign === letters[0] || sign === "%" || sign === "\\";
  // What can have been read up to here, and up to each of the next six characters: bit k stands
  // for the first k letters. Bit 0 is not kept, because a value can begin anywhere.
  const read = [0n, 0n, 0n, 0n, 0n, 0n, 0n];
  for (let i = 0; ; i++) {
    if (read.every((some) => some === 0n)) while (i < words.length && !canBegin(words[i])) i++;
    const before = read.shift() ?? 0n;
    read.push(0n);
    if (before & whole) return true;
    if (i >= words.length) return false;
    const after = (letter: string): bigint => ((before | 1n) & (places.get(letter) ?? 0n)) << 1n;
    read[0] |= /[a-z0-9]/i.test(words[i]) ? after(words[i]) : before;
    if (words[i] !== "%" && words[i] !== "\\") continue;
    const [escape, code] =
      /^(?:(?:%|\\u00)([0-9a-f]{2})|\\u[0-9a-f]{4}|\\[bfnrt])/i.exec(words.slice(i, i + 6)) ?? [];
    if (escape) {
      read[escape.length - 1] |= before | (code ? after(String.fromCharCode(parseInt(code, 16))) : 0n);
    }
  }
}

/**
 * Whether the key or a token is in the words, also broken up or written as
 * numbers. One in capitals, in base64, encoded twice or without its first letters is not found.
 */
export const holdsSecret = (words: string): boolean =>
  [...secrets].some((value) => words.includes(value) || spelled(value, words));

/** Takes the key and the token out of the words, whoever wrote them. */
function cleaned(words: string): string {
  const rest = without(words);
  return holdsSecret(rest) ? "(not shown, because a key or a token is in it)" : rest;
}
/** A sentence can quote the key of somebody else as well. */
const hidden = (words: string): string =>
  cleaned(words).replace(/(mk_[a-z]+_|mnagent_)[\w-]+/g, "$1…");

/** The words of whoever answered, made fit to quote on both outputs: one line, and not a long one. */
export function harmless(words: string): string {
  const line = inertOneLine(hidden(words));
  return line.length > 500 ? `${line.slice(0, 499)}…` : line;
}

/** A sentence can carry words of Node as well, and they can quote a header. */
export const tell = (sentence: string): void => terminal.write(2, `${visible(hidden(sentence))}\n`);

export const itself = createRequire(import.meta.url)("../../package.json") as {
  name: string;
  version: string;
};
export const { version } = itself;
const root = dirname(dirname(dirname(fileURLToPath(import.meta.url)))).replace(/\\/g, "/");
const installed = root.endsWith(`/node_modules/${itself.name}`);

/**
 * A command the reader can run as it is.
 *
 * It names the version that runs now. Whoever allows it once and for all allows
 * the program they know, and not every later one. Without a version npx can stay
 * on a cached one from before `room` existed. That one would start the MCP server
 * and wait on stdin for ever, which looks like an agent that is listening.
 */
export const ready = (...words: string[]): string =>
  [
    installed
      ? `npx -y ${itself.name}@${version} room`
      : `node "${root}/dist/index.js" room`,
    ...words,
  ].join(" ");

/**
 * npx on Windows starts a program through cmd.exe. That replaces %NAME:a=b% in
 * an argument, so words of a stranger that an agent repeats could bring the
 * account key into the room, and it can run a part of them as a command.
 */
export const throughCmd = (): boolean =>
  process.platform === "win32" && process.env.npm_lifecycle_event === "npx";

/**
 * Where a chat is told to write its words, in the folder of its project. The name
 * of the agent is in it, so two chats in one folder do not send each other's words.
 */
export const fileFor = (what: "task" | "answer", handle: string): string =>
  `room-${what}-${handle}.txt`;
