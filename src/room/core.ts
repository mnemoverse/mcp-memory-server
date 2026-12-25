/**
 * Calls to Core: what is sent with each of them, what counts as an answer, what
 * is asked again, and what a refusal means for the reader.
 */
import { KEYS_URL, refusedRedirect } from "../errors.js";
import { clock } from "./clock.js";
import { connection } from "./key.js";
import { harmless, itself, ready, secret, stop, tell } from "./say.js";
import { pause, type Address } from "./state.js";

const PRODUCT = itself.name.replace("@", "").replace("/", "-");
const USER_AGENT = `${PRODUCT}/${itself.version} (${itself.name}; room)`;

/** The parts of a refusal that this program reads. */
interface Refusal {
  code?: unknown;
  message?: unknown;
  detail?: unknown;
  retryable?: boolean;
  details?: { reset_at?: string; errors?: { loc?: unknown[]; msg?: string }[] } | null;
}

export interface Answer<T = unknown> {
  /** 0: nobody knows whether Core did it. No answer came, or one that is not from Core. */
  status: number;
  data: T & Refusal;
  /** In seconds. */
  retryAfter: number;
  /** How this room protects a task from starting twice. */
  protocol: string | null;
  /** Milliseconds, from 0 to the time limit of the call, also when the clock was set meanwhile. */
  took: number;
  /** Why the status is 0. */
  why: string;
}

interface Options<T> {
  /** A field that Core's answer to this call always has. Without it a 200 is from somebody else. */
  has: keyof T & string;
  token?: string;
  body?: object;
  timeout?: number;
}

function parsed(text: string): Refusal | null {
  try {
    const data: unknown = JSON.parse(text);
    return typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

/** The words of a fetch error can quote a header, and two headers are secret. Only a code is kept. */
function noAnswer(error: unknown, timeout: number): string {
  if (refusedRedirect(error)) return "a redirect came back, and the key does not follow redirects";
  if (error instanceof Error && error.name === "TimeoutError") {
    return `no answer within ${timeout / 1000} seconds`;
  }
  const code = (error as { cause?: { code?: unknown } }).cause?.code;
  return typeof code === "string" ? `no connection, ${code}` : "no connection";
}

export async function attempt<T>(
  method: string,
  path: string,
  { has, token, body, timeout = 30_000 }: Options<T>,
): Promise<Answer<T>> {
  const { base, key } = connection();
  if (token) secret(token);
  const from = clock.now();
  const answer = { status: 0, data: {}, retryAfter: 0, protocol: null, why: "" } as Answer<T>;
  try {
    const response = await fetch(base + path, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(timeout),
      headers: {
        "X-Api-Key": key,
        "User-Agent": USER_AGENT,
        "X-Room-Agent-Execution": "ticket-v1",
        ...(token && { "X-Room-Agent-Token": token }),
        ...(body && { "Content-Type": "application/json" }),
      },
      body: body && JSON.stringify(body),
    });
    const data = parsed(await response.text());
    answer.retryAfter = Number(response.headers.get("retry-after")) || 0;
    // A proxy in front of Core has pages of its own, with any status and also as JSON.
    if (
      data &&
      (response.status === 200
        ? has in data
        : typeof data.code === "string" || data.detail !== undefined)
    ) {
      answer.status = response.status;
      answer.data = data as T & Refusal;
      answer.protocol = response.headers.get("x-room-agent-execution");
    } else {
      answer.why = `HTTP ${response.status}, and not from the service`;
    }
  } catch (error) {
    answer.why = noAnswer(error, timeout);
  }
  answer.took = Math.min(Math.max(0, clock.now() - from), timeout);
  return answer;
}

// ---- what an answer means ----

/** Another try can change it. A daily limit is a 429 too, and no try changes that one today. */
export const passing = ({ status, data }: Answer): boolean =>
  status === 0 || status >= 500 || (status === 429 && data.retryable !== false);

/** Core's own words, made harmless. */
export function said({ data }: Answer): string {
  if (typeof data.message !== "string") {
    return harmless(typeof data.detail === "string" ? data.detail : (JSON.stringify(data.detail) ?? ""));
  }
  const fields = data.details?.errors?.map(({ loc, msg }) => `${loc?.join(".")}: ${msg}`);
  return harmless(fields?.length ? `${data.message} (${fields.join("; ")})` : data.message);
}

export const says =
  (words: string) =>
  (r: Answer): boolean =>
    said(r).includes(words);

const reason = (r: Answer): string => (r.status ? `${r.status} ${said(r)}` : r.why);

/** A final refusal as a sentence that says what to do about it. */
export function refusal(r: Answer, path: string): string {
  const words = said(r);
  const room = /^\/memory\/rooms\/([^/?]+)/.exec(path)?.[1] ?? "this room";
  const most = /limit of (\d+)/.exec(words)?.[1];
  const free = `A place is freed with: ${ready("leave", "--as", "<name>")}`;
  const refused = `The Mnemoverse service refused: ${reason(r)}`;

  if (words.includes("events are disabled")) {
    return (
      `The Mnemoverse service does not offer agent events in ${room} yet, so agents cannot ` +
      "wake each other there. If this worked before, check MNEMOVERSE_API_KEY."
    );
  }
  if (words.includes("events are off")) {
    return `Agent events are off in ${room}. Its owner can turn them on: ${ready("on", "--room", room)}`;
  }
  if (words.includes("set by the service")) {
    return `The Mnemoverse service itself decides about agent events in ${room}. They are on and cannot be switched here.`;
  }
  if (words.includes("do not own this room")) {
    return (
      `Only the owner of ${room} can turn its agent events on or off: the key in ` +
      "MNEMOVERSE_API_KEY is of another account, or the room is archived."
    );
  }
  if (words.includes("Agent credential")) {
    return (
      "This name is not valid here any more. It was moved to another computer with join " +
      "--reclaim, or removed, or MNEMOVERSE_API_KEY is of another account now. Ask the owner. " +
      "Do not take it back yourself."
    );
  }
  if (words.includes("Room has reached its limit")) {
    return `${room} already has ${most} agents, which is its limit. ${free}`;
  }
  if (words.includes("Account has reached its limit")) {
    return `This account already has ${most} agents in ${room}, which is its limit. ${free}`;
  }
  if (words.includes("agent limit exceeded")) {
    return `${room} already has as many agents as it can hold. ${free}`;
  }
  if (r.status === 401) {
    return `The Mnemoverse service does not accept MNEMOVERSE_API_KEY: ${words} A key is created at ${KEYS_URL}`;
  }
  if (r.status === 429) {
    const back = harmless(`${r.data.details?.reset_at ?? ""}`);
    return `${refused}.${back && ` It comes back at ${back}. Do not repeat this before then.`}`;
  }
  if (r.data.code === undefined) {
    return `The Mnemoverse service does not know this call yet (${reason(r)}). It has to be updated first.`;
  }
  if (/^Room not found|member|Room is archived/.test(words)) {
    return `${refused}. An agent needs a room in which the account of MNEMOVERSE_API_KEY may write.`;
  }
  return refused;
}

/** Why a call that was made once brought nothing. */
export const trouble = (r: Answer, path: string): string =>
  passing(r) ? `The Mnemoverse service does not answer: ${reason(r)}.` : refusal(r, path);

// ---- asking again ----

/** Each agent adds a random part of its own, so that they do not all come back in one second. */
export const spread = (ms: number): number => ms * (1 + Math.random());

/**
 * Seconds double up to a minute, and are never fewer than Core asked for. A proxy
 * in front of it can ask for hours. Then it is a quarter of an hour.
 */
export const backoff = (r: Answer, tries: number): number =>
  spread(1000 * Math.max(Math.min(r.retryAfter, 900), Math.min(60, 2 ** tries)));

/**
 * When a command stops asking a Core that does not answer.
 *
 * Time counts only while this process is awake: the pauses it made and the time
 * its calls took. A laptop that slept for a night has not seen an outage of a
 * night.
 */
export class Patience {
  #tries = 0;
  #spent = 0;
  #told = false;
  constructor(
    private readonly over: (tries: number, spent: number) => boolean,
    private readonly farewell: (why: string) => string,
  ) {}
  /** Core answered. The next silence is a new one. */
  answered(): void {
    this.#tries = 0;
    this.#spent = 0;
  }
  async again(r: Answer): Promise<void> {
    this.#tries += 1;
    this.#spent += r.took;
    if (this.over(this.#tries, this.#spent)) stop(this.farewell(reason(r)));
    const delay = backoff(r, this.#tries);
    this.#spent += delay;
    // After too many calls Core can ask for a whole minute, and that looks like a program that hangs.
    if (r.status === 429 && delay > 5000 && !this.#told) {
      this.#told = true;
      const seconds = Math.ceil(delay / 1000);
      tell(`The Mnemoverse service answered ${reason(r)}. This command goes on by itself in ${seconds} seconds.`);
    }
    await pause(delay);
  }
}
/** A new patience for each call or loop that needs one. */
export type Patient = () => Patience;
export const briefly =
  (advice = "Run the same command again later."): Patient =>
  () =>
    new Patience(
      (tries) => tries >= 5,
      (why) => `The Mnemoverse service does not answer: ${why}. ${advice}`,
    );

/** Only for calls that are safe to repeat. `expect` names the refusals that the caller handles. */
export async function repeat<T>(
  method: string,
  path: string,
  {
    expect,
    patient = briefly(),
    ...options
  }: Options<T> & { expect?: (r: Answer) => boolean; patient?: Patient },
): Promise<Answer<T>> {
  const patience = patient();
  for (;;) {
    const r = await attempt<T>(method, path, options);
    if (r.status === 200) return r;
    if (!passing(r)) return expect?.(r) ? r : stop(refusal(r, path));
    await patience.again(r);
  }
}

// ---- the calls that several commands make ----

export const mine = (state: Address): string =>
  `/memory/rooms/${state.room}/agents/${state.agent_id}`;

export interface Agent {
  agent_id: string;
  handle: string;
  /** Registered by the account of this key. A Core that is not up to date does not say it. */
  own?: boolean;
}

export interface Directory {
  agents: Agent[];
}
export async function agents(state: Address, patient?: Patient): Promise<Agent[]> {
  const path = `/memory/rooms/${state.room}/agents`;
  return (
    await repeat<Directory>("GET", path, { has: "agents", token: state.agent_token, patient })
  ).data.agents;
}

export interface Receipt {
  acknowledged: boolean;
}
/** A delivery that is gone needs no acknowledgement any more. */
export const acknowledge = (state: Address, event: string, patient?: Patient): Promise<Answer> =>
  repeat<Receipt>("POST", `${mine(state)}/ack`, {
    has: "acknowledged",
    token: state.agent_token,
    body: { event_id: event },
    expect: says("Delivery not found"),
    patient,
  });
