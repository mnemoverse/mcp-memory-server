/**
 * Runs room commands in this process, against an imitation of Core, with files
 * in a temporary folder and a clock of its own: a pause takes no time, and the
 * clock moves by as much as the program asked for.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, vi } from "vitest";
import { run } from "../../src/room/cli.js";
import { clock } from "../../src/room/clock.js";
import { terminal } from "../../src/room/say.js";
import { FakeCore } from "./fake-core.js";

export interface Ended {
  code: number;
  /** What the command printed for the chat. */
  out: Record<string, any>;
  /** The same as text, to look at the order of its fields. */
  printed: string;
  err: string;
}

const tape = new AsyncLocalStorage<{ 1: string; 2: string }>();
const PLATFORM = Object.getOwnPropertyDescriptor(process, "platform")!;

/**
 * Runs one command, given as its words. Whatever it prints, no key and no agent
 * token is in it, and no word that only we use: the reader knows no "Core", and
 * an agent has a name. The address is that of a room.
 */
export async function room(...words: string[]): Promise<Ended> {
  const said = { 1: "", 2: "" };
  const code = await tape.run(said, () => run(words));
  const all = said[1] + said[2];
  if (/mk_live_\w|mnagent_\w/.test(all)) throw new Error("a secret was printed");
  if (/\bCore\b|\baddress(?!\.)/.test(all)) throw new Error(`a word of ours was printed: ${all}`);
  const out = said[1].startsWith("{") ? JSON.parse(said[1]) : {};
  return { code, out, printed: said[1], err: said[2] };
}

/** Everything a test needs around a command. Set up anew before each test. */
export class Desk {
  core!: FakeCore;
  home!: string;
  /** The folder of the agents, which is not the default one. */
  agents!: string;
  /** Pauses that the program made, in milliseconds. */
  pauses: number[] = [];
  /** The time that the program sees. */
  now = 0;
  /** Runs after each pause, for something that happens in the meantime. */
  meanwhile: () => void = () => {};

  state(handle: string): Record<string, any> {
    return JSON.parse(readFileSync(join(this.agents, `${handle}.json`), "utf8"));
  }
  /** As if npx had started the program on that system. */
  npx(platform: NodeJS.Platform): void {
    vi.stubEnv("npm_lifecycle_event", "npx");
    this.on(platform);
  }
  on(platform: NodeJS.Platform): void {
    Object.defineProperty(process, "platform", { ...PLATFORM, value: platform });
  }
  put(handle: string, state: object | string): void {
    mkdirSync(this.agents, { recursive: true });
    const text = typeof state === "string" ? state : JSON.stringify(state);
    writeFileSync(join(this.agents, `${handle}.json`), text);
  }
}

// A busy machine can take many seconds, and a test that is given up goes on in the next one.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

export function useDesk(): Desk {
  const desk = new Desk();
  beforeEach(async () => {
    desk.core = await FakeCore.start();
    desk.home = mkdtempSync(join(tmpdir(), "room-test-"));
    desk.agents = join(desk.home, "agents");
    desk.pauses = [];
    desk.now = Date.now();
    desk.core.now = () => desk.now;
    desk.meanwhile = () => {};
    vi.stubEnv("HOME", desk.home);
    vi.stubEnv("USERPROFILE", desk.home);
    vi.stubEnv("ROOM_WAKE_HOME", desk.agents);
    if (homedir() !== desk.home) throw new Error("these tests must never see the real home folder");
    vi.stubEnv("MNEMOVERSE_API_URL", desk.core.url);
    vi.stubEnv("MNEMOVERSE_API_KEY", desk.core.account("ann"));
    vi.stubEnv("MNEMOVERSE_ROOM_MAX_SENT_PER_DAY", undefined);
    vi.stubEnv("MNEMOVERSE_ROOM_MAX_WAKES_PER_DAY", undefined);
    vi.stubEnv("npm_lifecycle_event", undefined); // the tests themselves can run through npx
    vi.spyOn(terminal, "write").mockImplementation((fd, text) => {
      const said = tape.getStore();
      if (!said) throw new Error(`printed outside of a command: ${text}`);
      said[fd] += text;
    });
    vi.spyOn(clock, "now").mockImplementation(() => desk.now);
    vi.spyOn(clock, "nap").mockImplementation(() => {});
    vi.spyOn(clock, "sleep").mockImplementation(async (ms) => {
      desk.pauses.push(ms);
      desk.now += ms;
      desk.meanwhile();
      await new Promise((go) => setImmediate(go));
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    Object.defineProperty(process, "platform", PLATFORM);
    await desk.core.stop();
    rmSync(desk.home, { recursive: true, force: true });
  });
  return desk;
}
