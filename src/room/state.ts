/**
 * The agent's own files: its name, its token, its place in the inbox. Also the
 * two things that stop an agent, the STOP file and the daily limits.
 *
 * The folder, the names and the format are those of earlier versions of this
 * client, which are in use. A state without `version` is version 1, and a field
 * this program does not know is written back as it was.
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { clock, today } from "./clock.js";
import { codeOf, ready, secret, stop } from "./say.js";

const STATE_VERSION = 1;

/** Whose tasks an agent takes: those of its own account, or of every agent of the room. */
export type Accept = "own" | "room";
/** An agent from before this setting takes tasks from everybody, and goes on like that. */
export const takes = (accept: Accept = "room"): string =>
  accept === "own" ? "tasks from agents of your account" : "tasks from every agent of the room";
/** For a reader who has to say it, because the file of the agent is not here. */
export const EITHER = `--accept own (${takes("own")}) or --accept room (${takes("room")})`;

export interface State {
  version?: number;
  handle: string;
  room: string;
  /** Both are absent while a registration is not finished. */
  agent_id?: string;
  agent_token?: string;
  /** Absent in a file from before this setting existed, and then it means "room". */
  accept?: Accept;
  /** The agent's place in its inbox. */
  cursor?: string;
  /** The task that is not finished. Its ticket is here before Core sees it. */
  open?: {
    event: string;
    ticket: string;
    cursor?: string;
    sent?: string;
    /** Whether an agent of this account sent it, and the id that `send` gave it there. */
    own?: boolean;
    dispatch?: string;
    /** The sender's name, and its `agent_id`: another agent can get the name later. */
    from?: string;
    sender?: string;
    shown?: boolean;
  };
  /** The last news that was printed, for `check`. */
  news?: { event: string; sent?: string; own?: boolean; from?: string };
  /** News that is being printed. It stays here only when the process died before it could say so. */
  printing?: string;
  /** A message that is settled here and may not be acknowledged at Core yet. */
  told?: { event: string; cursor?: string };
  /** The wakes of a day, and how many of them were news from other accounts. */
  woken?: { day: string; count: number; others?: number };
  /** Tasks that were not accepted, counted until the next printed message. */
  declined?: { count: number; untold?: boolean };
  /** News that was settled without a wake, counted until the next printed message. */
  unread?: number;
  /**
   * `join` took the name over: the tasks that were started before that and not finished, or
   * `true` when nobody could tell which these are. Kept until `wait` has come to the end of
   * the inbox.
   */
  reclaimed?: true | string[];
}

/** The state of an agent whose registration is finished. */
export type Address = State & { agent_id: string; agent_token: string };

// Read on every use, so that a test can move both folders.
const owners = (): string => join(homedir(), ".mnemoverse", "room-wake");
/** The folder of all agents of this user. */
export const folder = (): string => process.env.ROOM_WAKE_HOME || owners();
export const makeFolder = (): void =>
  void mkdirSync(folder(), { recursive: true, mode: 0o700 });
export const file = (handle: string): string => join(folder(), `${handle}.json`);
/**
 * Holds the keys of the messages that an agent sent on the present day (UTC), one in a line:
 * each when it is tried, behind an = right before it goes out, and behind a ! when the service
 * refused it then.
 */
export const sentFile = (handle: string): string => join(folder(), `${handle}.${today()}.sent`);

// ---- what stops an agent ----

/**
 * While a file named STOP exists, no agent of this user waits, starts a task or
 * sends. The folder in the home directory is looked at even when another one is
 * in use, so that the owner needs to know only one place.
 */
export function allowed(): void {
  for (const place of new Set([owners(), folder()])) {
    const found =
      existsSync(place) && readdirSync(place).find((name) => /^stop(\.txt)?$/i.test(name));
    if (found) {
      stop(`Stopped by the owner: ${join(place, found)} exists. Do not remove it yourself.`);
    }
  }
}

export async function pause(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 2000) {
    allowed();
    await clock.sleep(Math.min(left, 2000));
  }
  allowed(); // the call that follows is the one that would wake somebody
}

function limit(name: string, usual: number): number {
  const set = process.env[name];
  if (set === undefined) return usual;
  if (!/^\d+$/.test(set.trim())) {
    stop(`${name} is "${set}". It must be a whole number: how many a day (UTC), or 0 for no limit.`);
  }
  return Number(set) || Infinity;
}
export const sendsADay = (): number => limit("MNEMOVERSE_ROOM_MAX_SENT_PER_DAY", 30);
export const wakesADay = (): number => limit("MNEMOVERSE_ROOM_MAX_WAKES_PER_DAY", 100);
export const wokenToday = ({ woken }: State): { count: number; others: number } =>
  woken?.day === today()
    ? { count: woken.count, others: woken.others ?? 0 }
    : { count: 0, others: 0 };
function sentLines(handle: string): string[] {
  const list = sentFile(handle);
  return existsSync(list) ? patiently(() => readFileSync(list, "utf8")).split("\n").filter(Boolean) : [];
}
/** The keys of the messages of the present day, also of those that failed or that the limit refused. */
export const triedToday = (handle: string): string[] => [
  ...new Set(sentLines(handle).filter((line) => !/^[=!]/.test(line))),
];
/** The keys of those that went out. One whose receipt was lost, or is still on its way, counts too. */
export function wentOut(handle: string): Set<string> {
  const out = new Set<string>();
  for (const line of sentLines(handle)) {
    if (line.startsWith("=")) out.add(line.slice(1));
    if (line.startsWith("!")) out.delete(line.slice(1));
  }
  return out;
}
/**
 * How many wakes of a day news from other accounts may use up: a fifth of them,
 * and one for each message that went out, because an answer is such news.
 */
export const shareOfOthers = (handle: string): number =>
  Math.max(1, Math.floor(wakesADay() / 5)) + wentOut(handle).size;

// ---- the file ----

/** Windows can refuse to read, replace or delete a file while another program has it open. It passes. */
function patiently<T>(action: () => T): T {
  for (let turn = 1; ; turn++) {
    try {
      return action();
    } catch (error) {
      if (turn === 10 || !["EPERM", "EACCES", "EBUSY"].includes(codeOf(error) ?? "")) throw error;
      clock.nap(turn * 20);
    }
  }
}

export const known = (handle: string): boolean => existsSync(file(handle));
export const forget = (handle: string): void =>
  patiently(() => rmSync(file(handle), { force: true }));
/** The list of the present day stays: a name that leaves and joins again gets no new limit. */
export function forgetSent(handle: string): void {
  const kept = sentFile(handle);
  for (const name of readdirSync(folder())) {
    const path = join(folder(), name);
    if (name.startsWith(`${handle}.`) && name.endsWith(".sent") && path < kept) {
      patiently(() => rmSync(path, { force: true }));
    }
  }
}

export function read(handle: string): State {
  const text = patiently(() => readFileSync(file(handle), "utf8"));
  let state: State | null = null;
  try {
    state = JSON.parse(text) as State | null;
  } catch {
    // Not repeated here: the words of a parse error quote the file, and it holds the token.
  }
  if (typeof state !== "object" || state === null) {
    return stop(
      `${file(handle)} is damaged and was not changed. Delete it and take the name back with the ` +
        `setting it had, ${EITHER}: ` +
        ready("join", "--as", handle, "--room", "<room>", "--reclaim", "--accept", "<own or room>"),
    );
  }
  if ((state.version ?? STATE_VERSION) !== STATE_VERSION) {
    stop(
      `${file(handle)} has the format ${String(state.version)}, and this version of the program ` +
        `knows only format ${STATE_VERSION}. A newer version wrote it. The file was not changed: ` +
        "use that newer version.",
    );
  }
  return state;
}

export function load(handle: string): Address {
  if (!known(handle)) {
    stop(
      `${handle} has not joined a room on this computer. Join first: ` +
        ready("join", "--as", handle, "--room", "<room>"),
    );
  }
  const state = read(handle);
  if (!state.agent_id || !state.agent_token) {
    stop(`The registration of ${handle} was interrupted. Run the same join again.`);
  }
  secret(state.agent_token);
  return state as Address;
}

export function save(state: State): void {
  const now = holder(lockOf(state.handle));
  // A person can delete the lock, as `alone` says, and then another process can take it. That
  // one goes on. It may have finished by now, with no lock left, but what it wrote has to stay.
  if (now === null) {
    stop(
      `Another command may have used the name ${state.handle} meanwhile: the lock of this one is gone. ` +
        "It stopped before it wrote anything more, and nothing is lost. Run it again.",
    );
  }
  if (now !== String(process.pid)) busy(state.handle);
  const target = file(state.handle);
  const draft = `${target}.${process.pid}.new`;
  writeFileSync(draft, JSON.stringify({ ...state, version: STATE_VERSION }, null, 1), {
    mode: 0o600,
  });
  try {
    patiently(() => renameSync(draft, target)); // a crash leaves the previous whole file
  } catch (error) {
    rmSync(draft, { force: true });
    throw error;
  }
}

// ---- the lock ----

const lockOf = (handle: string): string => `${file(handle)}.lock`;
const busy = (handle: string): never =>
  stop(`${handle} is being started by another process. Try again in 10 seconds.`);
function holder(lock: string): string | null {
  try {
    return patiently(() => readFileSync(lock, "utf8"));
  } catch (error) {
    if (codeOf(error) === "ENOENT") return null;
    throw error;
  }
}
function lives(pid: string): boolean {
  if (!pid) return false; // no process, but 0 would stand for this one and its relatives
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    return codeOf(error) === "EPERM";
  }
}

/** An empty lock was made in this moment, and its number follows. An older one was left behind. */
function young(lock: string): boolean {
  const made = patiently(() => statSync(lock, { throwIfNoEntry: false }))?.mtimeMs ?? -Infinity;
  return Math.abs(clock.now() - made) < 10_000;
}

/** Whether a command of this agent holds its lock now. Between tasks that is its wait. */
export function running(handle: string): boolean {
  const pid = holder(lockOf(handle));
  return pid !== null && lives(pid);
}

const ours = (lock: string): boolean => holder(lock) === String(process.pid);
const drop = (lock: string): void => patiently(() => rmSync(lock, { force: true }));

/**
 * Takes the lock, or gives the number of the process that has it, or "" when
 * another one is just taking it.
 *
 * The lock of a process that is gone is removed first, and that needs a lock of
 * its own, named after the one that is gone. So of all who found the same stale
 * lock one at a time looks again and removes it, and a process that was held up
 * in between never removes the new lock of another one.
 */
function take(lock: string): string | null {
  for (let turn = 0; turn < 3; turn++) {
    try {
      const fd = patiently(() => openSync(lock, "wx", 0o600));
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return ours(lock) ? null : "";
    } catch (error) {
      if (codeOf(error) !== "EEXIST") throw error;
    }
    const pid = holder(lock);
    if (pid === null) continue; // released in this moment
    if (!pid && young(lock)) return "";
    if (lives(pid)) return pid;
    const right = `${lock}.${/^\d+$/.test(pid) ? pid : 0}`;
    if (take(right) !== null) return "";
    try {
      if (holder(lock) === pid && (pid || !young(lock))) drop(lock);
    } finally {
      drop(right);
    }
  }
  return "";
}

/**
 * Only the holder of the lock writes the state. `send` writes none and needs no
 * lock. Returns the release, which also runs when the process exits.
 */
export function alone(handle: string): () => void {
  const lock = lockOf(handle);
  const other = take(lock);
  if (other) {
    stop(
      `${handle} is in use by process ${other}, most likely a wait that still runs. ` +
        "If it is a wait of this chat, stop that background command. If the chat that started it " +
        `is closed, end that process. If it is another program, delete ${lock}.`,
    );
  }
  if (other !== null) busy(handle);
  const release = (): void => {
    process.off("exit", release);
    if (ours(lock)) drop(lock);
  };
  process.once("exit", release);
  return release;
}

/** Loads the state, takes the lock and loads again: the state may have changed in between. */
export async function hold<T>(handle: string, work: (state: Address) => Promise<T>): Promise<T> {
  load(handle);
  const release = alone(handle);
  try {
    return await work(load(handle));
  } finally {
    release();
  }
}
