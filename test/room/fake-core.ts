/**
 * A small imitation of Core on 127.0.0.1: rooms, agents, dispatches, start
 * tickets and acknowledgements, in memory. The order of its checks and the words
 * of its refusals are those of Core, because the client reads some of them.
 *
 * `fail` breaks a call before Core sees it, after Core did the work, or with an
 * answer that Core did not give.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeAgent {
  agent_id: string;
  handle: string;
  account: string;
  agent_token: string;
  seq: number;
}
interface FakeEvent {
  eventId: string;
  seq: number;
  agent: string;
  dispatch: FakeDispatch;
  ticket: string | null;
  acknowledged: boolean;
}
interface FakeDispatch {
  id: string;
  digest: string;
  entry: string;
  intent: "inform" | "request";
  /** `null` once the sender has given its name up. Its account stays known. */
  sender: string | null;
  account: string;
  at: string;
}
export interface FakeRoom {
  id: string;
  owner: string;
  members: Map<string, "read_write" | "read">;
  on: boolean;
  archived: boolean;
  /** Opened by the settings of the service and not by its owner. */
  byService: boolean;
  agents: Map<string, FakeAgent>;
  events: FakeEvent[];
  entries: Map<string, string>;
  dispatches: Map<string, FakeDispatch>;
}
export interface Call {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown> | null;
}
interface Fault {
  method: string;
  path: RegExp;
  times?: number;
  /** `before`: Core never sees the call. `after`: Core did the work and the answer is lost. */
  cut?: "before" | "after";
  answer?: { status: number; body: unknown; headers?: Record<string, string> };
  then?: () => void;
}

class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: { code?: string; retryable?: boolean; details?: unknown; retryAfter?: number } = {},
  ) {
    super(message);
  }
}
const CODES: Record<number, string> = {
  400: "VALIDATION_ERROR",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
  429: "RATE_LIMITED",
};
/** What a refusal of Core looks like on the wire. */
export const refusalBody = (status: number, message: string, extra: object = {}): object => ({
  code: CODES[status] ?? "SERVICE_UNAVAILABLE",
  message,
  requestId: randomUUID(),
  retryable: status === 429 || status === 503,
  details: null,
  ...extra,
});

const LIKE_ANOTHER =
  "Refused as a duplicate: by embedding, this message is indistinguishable from one already in " +
  "this room (novelty 0.000). Similarity is judged on roughly the first 500 tokens, so a long " +
  "message that OPENS like an earlier one can land here even when its body differs — if this is " +
  "new, lead with what is different. Near-duplicates are allowed in rooms; only " +
  "indistinguishable ones are refused";

export class FakeCore {
  /** `false`: the service does not offer agent events at all. */
  offered = true;
  /** `false`: a Core from before it said whose an agent is, and whose and how far a message. */
  tellsOwn = true;
  /** `false`: a Core that refuses a text it has already, and does not say which entry it is. */
  namesDuplicates = true;
  /** How long an empty inbox is really held open, in milliseconds. */
  holds = 50;
  /** Runs when a client has begun to wait at an empty inbox. */
  idle: () => void = () => {};
  limits = { agents: 256, agentsOfAccount: 10, waits: 16, waitsOfAccount: 10 };
  /** How many calls an account may make in a minute. On the free plan of Core that is 60. */
  perMinute = Infinity;
  /** The clock of that limit. */
  now: () => number = Date.now;
  readonly calls: Call[] = [];
  readonly rooms = new Map<string, FakeRoom>();
  private readonly accounts = new Map<string, string>();
  private readonly admitted = new Map<string, number[]>();
  private readonly faults: Fault[] = [];
  private readonly waits = new Set<{ agent: string; account: string; look: () => void }>();
  private readonly server = createServer((ask, answer) => {
    const parts: Buffer[] = [];
    ask.on("data", (part: Buffer) => parts.push(part));
    ask.on("end", () => {
      const path = (ask.url ?? "").replace(/^\/api\/v1/, "");
      const text = Buffer.concat(parts).toString();
      const call: Call = {
        method: ask.method ?? "",
        path,
        headers: ask.headers,
        body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
      };
      this.calls.push(call);
      void this.serve(call, answer);
    });
  });

  static async start(): Promise<FakeCore> {
    const core = new FakeCore();
    await new Promise<void>((ready) => core.server.listen(0, "127.0.0.1", ready));
    return core;
  }
  async stop(): Promise<void> {
    this.server.closeAllConnections?.();
    await new Promise((gone) => this.server.close(gone));
  }
  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/api/v1`;
  }

  // ---- what a test arranges ----

  account(name: string, key = `mk_live_${name}0fake`): string {
    this.accounts.set(key, name);
    return key;
  }
  room(owner: string, ...members: string[]): FakeRoom {
    const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    const id = `room_${[...randomBytes(26)].map((byte) => alphabet[byte % 32]).join("")}`;
    const room: FakeRoom = {
      id,
      owner,
      members: new Map([owner, ...members].map((name) => [name, "read_write"])),
      on: true,
      archived: false,
      byService: false,
      agents: new Map(),
      events: [],
      entries: new Map(),
      dispatches: new Map(),
    };
    this.rooms.set(id, room);
    return room;
  }
  agent(room: FakeRoom, account: string, handle: string): FakeAgent {
    const agent: FakeAgent = {
      agent_id: randomUUID(),
      handle,
      account,
      agent_token: `mnagent_${randomBytes(32).toString("base64url")}`,
      seq: 0,
    };
    room.agents.set(agent.agent_id, agent);
    return agent;
  }
  byName(room: FakeRoom, handle: string): FakeAgent {
    const agent = [...room.agents.values()].find((one) => one.handle === handle);
    if (!agent) throw new Error(`${handle} has no address in the imitation`);
    return agent;
  }
  /** A message of `from` to `to`, as if its own client had sent it. */
  deliver(
    room: FakeRoom,
    from: FakeAgent,
    to: FakeAgent,
    text: string,
    { intent = "request", at = new Date().toISOString() }: Partial<Pick<FakeDispatch, "intent" | "at">> = {},
  ): FakeEvent {
    const entry = randomUUID();
    room.entries.set(entry, text);
    const dispatch: FakeDispatch = {
      id: randomUUID(),
      digest: randomUUID(),
      entry,
      intent,
      sender: from.agent_id,
      account: from.account,
      at,
    };
    room.dispatches.set(randomUUID(), dispatch);
    return this.append(room, to, dispatch);
  }
  /** The text of that message is deleted from the room. Every delivery of the text goes with it. */
  erase(room: FakeRoom, { dispatch: { entry } }: FakeEvent): void {
    room.entries.delete(entry);
    for (const [key, dispatch] of room.dispatches) {
      if (dispatch.entry === entry) room.dispatches.delete(key);
    }
    room.events = room.events.filter(({ dispatch }) => dispatch.entry !== entry);
  }
  fail(fault: Fault): Fault {
    this.faults.push(fault);
    return fault;
  }
  /** Every failure that a test arranged is over. */
  heal(): void {
    this.faults.length = 0;
  }
  turn(room: FakeRoom, on: boolean): void {
    room.on = on;
    this.look();
  }
  /** Resolves when so many clients wait at an empty inbox. */
  async parked(count = 1): Promise<void> {
    const late = Date.now() + 20_000; // a slow machine starts a process in seconds
    while (this.waits.size !== count) {
      if (Date.now() > late) throw new Error(`${this.waits.size} clients wait and not ${count}`);
      await new Promise((go) => setTimeout(go, 2));
    }
  }
  /** Which work Core did: calls that were cut before it are not among them. */
  done(method: string, path: RegExp): Call[] {
    return this.worked.filter((call) => call.method === method && path.test(call.path));
  }
  private readonly worked: Call[] = [];
  /** How many daily queries that work cost: reading a text, and every change but an acknowledgement. */
  get billed(): number {
    return this.worked.filter(({ method, path }) =>
      method === "GET" ? path.endsWith("/entry") : !path.endsWith("/ack"),
    ).length;
  }

  // ---- the server ----

  private append(room: FakeRoom, to: FakeAgent, dispatch: FakeDispatch): FakeEvent {
    const event: FakeEvent = {
      eventId: randomUUID(),
      seq: (to.seq += 1),
      agent: to.agent_id,
      dispatch,
      ticket: null,
      acknowledged: false,
    };
    room.events.push(event);
    this.look();
    return event;
  }
  private look(): void {
    for (const wait of [...this.waits]) wait.look();
  }

  private async serve(call: Call, answer: ServerResponse): Promise<void> {
    const fault = this.faults.find(
      ({ method, path, times = 1 }) => method === call.method && path.test(call.path) && times > 0,
    );
    if (fault) fault.times = (fault.times ?? 1) - 1;
    const write = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
      answer.writeHead(status, { "content-type": "application/json", ...headers });
      answer.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    if (fault?.cut === "before") {
      fault.then?.();
      answer.destroy();
      return;
    }
    if (fault?.answer) {
      write(fault.answer.status, fault.answer.body, fault.answer.headers);
      fault.then?.();
      return;
    }
    let status = 200;
    let body: unknown;
    const headers: Record<string, string> = {};
    const gone = new AbortController();
    answer.on("close", () => gone.abort());
    try {
      body = await this.route(call, headers, gone.signal);
      this.worked.push(call);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      const { retryAfter, ...extra } = error.extra;
      status = error.status;
      body = refusalBody(status, error.message, extra);
      if (retryAfter) headers["retry-after"] = String(retryAfter);
    }
    if (fault?.cut === "after") {
      fault.then?.();
      answer.destroy();
      return;
    }
    write(status, body, headers);
    fault?.then?.();
  }

  private async route(
    call: Call,
    headers: Record<string, string>,
    gone: AbortSignal,
  ): Promise<unknown> {
    const account = this.accounts.get(String(call.headers["x-api-key"]));
    if (!account) throw new Refused(401, "Invalid or revoked API key.");
    this.admit(account);
    const [path, query = ""] = call.path.split("?");
    if (call.method === "POST" && path === "/memory/write") return this.write(call, account);
    const [, id, rest = ""] = /^\/memory\/rooms\/([^/]+)(\/.*)$/.exec(path) ?? [];
    if (!id) throw new Error(`the imitation has no ${call.method} ${call.path}`);
    if (!this.offered) throw new Refused(404, "Room agent events are disabled");
    if (
      /\/(inbox|entry|ack)$/.test(rest) &&
      call.headers["x-room-agent-execution"] !== "ticket-v1"
    ) {
      throw new Refused(409, "A ticket-v1 reader is required");
    }
    if (rest === "/agent-events") return this.switched(call, this.rooms.get(id), account);
    const { room, scope } = this.member(id, account);
    if (scope !== "read_write") {
      throw new Refused(403, "Active room membership with the required scope is needed");
    }
    const leaving = call.method === "DELETE";
    const on = (): void => {
      if (!room.on && !leaving) {
        throw new Refused(409, "Agent events are off in this room. Its owner can turn them on.");
      }
    };
    on();
    const token = call.headers["x-room-agent-token"];

    if (rest === "/agents" && call.method === "GET") {
      if (token !== undefined && !this.sender(room, account, token)) {
        throw new Refused(403, "Agent credential does not authorize this room");
      }
      headers["x-room-agent-execution"] = "ticket-v1";
      return {
        agents: [...room.agents.values()]
          .sort((a, b) => a.handle.localeCompare(b.handle))
          .map((agent) => ({
            agent_id: agent.agent_id,
            handle: agent.handle,
            ...this.told(room, { own: agent.account === account }),
          })),
      };
    }
    if (rest === "/agents" && call.method === "POST") return this.register(call, room, account);
    if (rest === "/dispatches" && call.method === "POST") {
      return this.dispatch(call, room, account, this.sender(room, account, token));
    }
    const [, agentId, what = ""] = /^\/agents\/([^/]+)(\/.*)?$/.exec(rest) ?? [];
    const agent = room.agents.get(agentId ?? "");
    const mine = agent?.account === account ? agent : undefined;
    if (what === "/rotate" || leaving) {
      if (!mine) throw new Refused(404, "Active registration owned by this member not found");
      if (leaving) return this.unregister(room, mine, query);
      mine.agent_token = `mnagent_${randomBytes(32).toString("base64url")}`;
      this.look();
      return { agent_id: mine.agent_id, agent_token: mine.agent_token };
    }
    const reader = (): FakeAgent => {
      const current = room.agents.get(agentId ?? "");
      if (!current || current.account !== account || current.agent_token !== token) {
        throw new Refused(403, "Agent credential does not authorize this inbox");
      }
      return current;
    };
    if (what === "/inbox") {
      return this.inbox(room, reader, on, account, new URLSearchParams(query), gone);
    }
    const own = reader();
    const eventId = /^\/inbox\/([^/]+)/.exec(what)?.[1] ?? call.body?.event_id;
    const event = room.events.find((one) => one.eventId === eventId && one.agent === own.agent_id);
    if (what.endsWith("/entry")) {
      const content = event && room.entries.get(event.dispatch.entry);
      if (!event || content === undefined) throw new Refused(404, "Delivered entry not found");
      return { entry_id: event.dispatch.entry, content, sender_agent_id: event.dispatch.sender };
    }
    if (!event) throw new Refused(404, "Delivery not found");
    if (what === "/ack") {
      event.acknowledged = true;
      return { acknowledged: true };
    }
    if (call.method === "GET") {
      return { event_id: event.eventId, ticket_id: event.ticket, acknowledged: event.acknowledged };
    }
    const { sender, intent } = event.dispatch;
    if (event.ticket || event.acknowledged || intent !== "request" || !sender) {
      throw new Refused(409, "Delivery cannot be started");
    }
    if (!room.agents.has(sender)) throw new Refused(409, "Inactive sender");
    event.ticket = String(call.body?.ticket_id);
    return { event_id: event.eventId, ticket_id: event.ticket, admitted: true };
  }

  private member(id: string, account: string): { room: FakeRoom; scope: "read_write" | "read" } {
    const room = this.rooms.get(id);
    if (!room) throw new Refused(404, "Room not found");
    const scope = room.members.get(account);
    if (!scope) throw new Refused(403, "Not an active member of this room");
    if (room.archived) throw new Refused(403, "Room is archived");
    return { room, scope };
  }

  /** Core counts the calls that it lets in, over the minute before each of them. */
  private admit(account: string): void {
    const now = this.now();
    const lately = (this.admitted.get(account) ?? []).filter((at) => at >= now - 60_000);
    this.admitted.set(account, lately);
    if (lately.length >= this.perMinute) {
      const retryAfter = Math.trunc((60_000 - (now - lately[0])) / 1000) + 1;
      throw new Refused(429, `Rate limit exceeded (${this.perMinute}/min)`, { retryAfter });
    }
    lately.push(now);
  }

  /** What Core says of an agent or a message only in a room that its owner opened. */
  private told(room: FakeRoom, facts: object): object {
    return this.tellsOwn && !room.byService ? facts : {};
  }

  private sender(room: FakeRoom, account: string, token: unknown): FakeAgent | undefined {
    return [...room.agents.values()].find(
      (agent) => agent.agent_token === token && agent.account === account,
    );
  }

  private switched(call: Call, room: FakeRoom | undefined, account: string): object {
    if (call.method !== "PUT") throw new Error("the imitation only turns the switch");
    if (typeof call.body?.enabled !== "boolean" || Object.keys(call.body).length !== 1) {
      throw new Refused(400, "Request validation failed");
    }
    if (room?.byService) throw new Refused(409, "Agent events of this room are set by the service");
    if (room?.owner !== account || room.archived) {
      throw new Refused(403, "You do not own this room, or it is archived.");
    }
    this.turn(room, call.body.enabled);
    return { enabled: room.on };
  }

  private register(call: Call, room: FakeRoom, account: string): object {
    const { handle, execution_protocol: protocol } = call.body ?? {};
    if (protocol !== "ticket-v1" || call.headers["x-room-agent-execution"] !== "ticket-v1") {
      throw new Refused(409, "Registration protocol mismatch");
    }
    const all = [...room.agents.values()];
    if (all.some((agent) => agent.handle === handle)) {
      throw new Refused(409, "Handle already registered in this room");
    }
    const { agents, agentsOfAccount } = this.limits;
    if (all.length >= agents) {
      throw new Refused(409, `Room has reached its limit of ${agents} active agents`);
    }
    if (all.filter((agent) => agent.account === account).length >= agentsOfAccount) {
      throw new Refused(409, `Account has reached its limit of ${agentsOfAccount} agents in the room`);
    }
    const { agent_id, agent_token } = this.agent(room, account, String(handle));
    return { agent_id, agent_token };
  }

  private unregister(room: FakeRoom, agent: FakeAgent, query: string): object {
    const unfinished = room.events.filter(
      ({ agent: to, dispatch, ticket, acknowledged }) =>
        dispatch.intent === "request" &&
        !acknowledged &&
        (to === agent.agent_id || (dispatch.sender === agent.agent_id && !ticket)),
    ).length;
    if (unfinished && query !== "discard_unacknowledged=true") {
      throw new Refused(
        409,
        `${unfinished} unacknowledged requests to or from this agent would be lost. ` +
          "Finish them, or repeat with discard_unacknowledged=true",
      );
    }
    room.agents.delete(agent.agent_id);
    room.events = room.events.filter((event) => event.agent !== agent.agent_id);
    for (const { dispatch } of room.events) {
      if (dispatch.sender === agent.agent_id) dispatch.sender = null;
    }
    this.look();
    return { agent_id: agent.agent_id, discarded_requests: unfinished };
  }

  private write(call: Call, account: string): object {
    const { domain, content } = call.body as { domain: string; content: string };
    const { room, scope } = this.member(domain.replace(/^xroom:/, ""), account);
    if (scope !== "read_write") {
      throw new Refused(403, "Read-only membership cannot write to this room");
    }
    const same = [...room.entries].find(([, text]) => text === content)?.[0];
    if (same && this.namesDuplicates) {
      return { stored: false, atom_id: null, reason: "exact_duplicate", duplicate_of: same };
    }
    if (same) return { stored: false, atom_id: null, reason: LIKE_ANOTHER, duplicate_of: null };
    const id = randomUUID();
    room.entries.set(id, content);
    return { stored: true, atom_id: id, reason: null, duplicate_of: null };
  }

  private dispatch(call: Call, room: FakeRoom, account: string, sender?: FakeAgent): object {
    if (!sender) throw new Refused(403, "A room agent credential is required");
    const body = call.body as {
      entry_id: string;
      intent: FakeDispatch["intent"];
      recipient_ids: string[];
      idempotency_key: string;
    };
    if (body.recipient_ids.includes(sender.agent_id)) {
      throw new Refused(400, "Room agents cannot dispatch to themselves");
    }
    const digest = JSON.stringify([body.entry_id, body.intent, body.recipient_ids, sender.agent_id]);
    const key = `${account} ${body.idempotency_key}`;
    const earlier = room.dispatches.get(key);
    if (earlier) {
      if (earlier.digest !== digest) {
        throw new Refused(409, "Idempotency key already used for a different dispatch");
      }
      return { dispatch_id: earlier.id };
    }
    if (!room.entries.has(body.entry_id)) throw new Refused(404, "Room entry not found");
    const to = room.agents.get(body.recipient_ids[0]);
    if (!to) throw new Refused(404, "Recipient not registered in this room");
    const dispatch: FakeDispatch = {
      id: randomUUID(),
      digest,
      entry: body.entry_id,
      intent: body.intent,
      sender: sender.agent_id,
      account,
      at: new Date().toISOString(),
    };
    room.dispatches.set(key, dispatch);
    this.append(room, to, dispatch);
    return { dispatch_id: dispatch.id };
  }

  private async inbox(
    room: FakeRoom,
    reader: () => FakeAgent,
    on: () => void,
    account: string,
    query: URLSearchParams,
    gone: AbortSignal,
  ): Promise<object> {
    const [limit, patience] = [Number(query.get("limit") ?? 50), Number(query.get("wait_ms") ?? 0)];
    if (!(limit >= 1 && limit <= 100 && patience >= 0 && patience <= 25_000)) {
      throw new Refused(400, "Request validation failed");
    }
    const agent = reader().agent_id;
    const cursor = (seq: number): string => `v1.${agent.replace(/-/g, "")}.${seq}`;
    const place = query.get("after");
    const after = Number(place?.split(".")[2] ?? 0);
    const page = (): object | null => {
      on();
      const own = reader();
      if (place !== null && (cursor(after) !== place || after > own.seq)) {
        throw new Refused(400, "Invalid cursor for this agent");
      }
      // Acknowledged events stay in the journal, as they do in Core.
      const all = room.events.filter((event) => event.agent === agent && event.seq > after);
      const some = all.slice(0, limit);
      if (!some.length) return null;
      return {
        has_more: all.length > some.length,
        events: some.map(({ eventId, seq, dispatch, ticket, acknowledged }) => ({
          eventId,
          name: "room.entry.addressed",
          timestamp: dispatch.at,
          data: {
            room_id: room.id,
            entry_id: dispatch.entry,
            agent_id: own.agent_id,
            dispatch_id: dispatch.id,
            intent: dispatch.intent,
            ...this.told(room, { own: dispatch.account === account, started: ticket !== null, acknowledged }),
          },
          cursor: cursor(seq),
        })),
        next_cursor: cursor(some[some.length - 1].seq),
      };
    };
    const none = (): object => ({ has_more: false, events: [], next_cursor: cursor(reader().seq) });
    const now = page();
    if (now) return now;
    if (!patience) return none(); // a read that does not wait takes no place
    const waits = [...this.waits];
    if (waits.length >= this.limits.waits || waits.some((wait) => wait.agent === agent)) {
      throw new Refused(429, "Room-event wait capacity is busy", { retryAfter: 1 });
    }
    const most = this.limits.waitsOfAccount;
    if (waits.filter((wait) => wait.account === account).length >= most) {
      throw new Refused(429, `Account has reached its limit of ${most} waiting agents`, { retryAfter: 1 });
    }
    return new Promise((answer, refuse) => {
      const end = (settle: () => void): void => {
        clearTimeout(timer);
        this.waits.delete(wait);
        settle();
      };
      const wait = {
        agent,
        account,
        /** Reads the inbox again, and the room and the credential with it. */
        look: (over = false): void => {
          try {
            const found = page();
            if (found || over) end(() => answer(found ?? none()));
          } catch (error) {
            end(() => refuse(error));
          }
        },
      };
      const timer = setTimeout(
        () => wait.look(true),
        Math.min(patience, this.holds),
      );
      this.waits.add(wait);
      // A client that leaves gives its place back.
      gone.addEventListener("abort", () => end(() => refuse(new Refused(499, "Client disconnected"))));
      this.idle();
    });
  }
}
