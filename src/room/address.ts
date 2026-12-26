/**
 * A name in a room: getting one, moving it, giving it up, seeing who else has
 * one. And the switch of the room's owner.
 */
import {
  agents,
  attempt,
  briefly,
  mine,
  passing,
  refusal,
  repeat,
  said,
  says,
  type Answer,
  type Directory,
} from "./core.js";
import { fileFor, print, ready, stop } from "./say.js";
import {
  alone,
  EITHER,
  file,
  forget,
  forgetSent,
  hold,
  known,
  load,
  makeFolder,
  read,
  save,
  takes,
  type Accept,
  type Address,
  type State,
} from "./state.js";
import { leftOver, waitAgain } from "./receive.js";

const TAKES =
  "it moves the name here and cuts off whoever holds it now. A task that was started there and not finished is shown here again.";

/** The memory tools print a room as xroom:room_…, so that form is taken as well. */
export function roomOf(named: string | undefined): string {
  const room = (named ?? "").replace(/^xroom:/, "");
  if (!/^room_[0-9A-Z]{26}$/.test(room)) {
    stop("Name the room: --room room_… The memory tool memory_list_rooms shows its address.");
  }
  return room;
}

interface JoinOptions {
  as: string;
  room?: string;
  accept?: string;
  reclaim?: boolean;
}

/**
 * A room holds a limited number of agents, and each name in it is there once.
 * After an interrupted join nobody can tell whether the name was taken by our own
 * lost answer or by another computer, so only the caller's word takes it.
 */
export async function join({ as, room: named, accept: wanted, reclaim }: JoinOptions): Promise<void> {
  const room = roomOf(named);
  if (wanted !== undefined && wanted !== "own" && wanted !== "room") {
    stop("--accept is own, for tasks from agents of your account, or room, for tasks from every agent of the room.");
  }
  makeFolder();
  const release = alone(as);
  try {
    print(await joined(as, room, wanted as Accept | undefined, reclaim));
  } finally {
    release();
  }
}

async function joined(
  as: string,
  room: string,
  wanted: Accept | undefined,
  reclaim: boolean | undefined,
): Promise<object> {
  const here = known(as) ? read(as) : null; // no token in it: the join was interrupted
  if (here && here.room !== room) {
    stop(
      `${as} ${here.agent_token ? "is registered" : "has an unfinished registration"} in ${here.room}, not in ${room}. ` +
        "On one computer a name belongs to one room: choose another name.",
    );
  }
  const setting = wanted ?? here?.accept ?? (here?.agent_token ? "room" : undefined);
  if (reclaim && !setting) {
    stop(
      `This computer does not know whose tasks ${as} took before, so --reclaim needs the setting it had, ` +
        `${EITHER}. With own, tasks from other accounts that wait for it are closed. Nothing was sent.`,
    );
  }
  const accept = setting ?? "own";
  if (here?.agent_token && !reclaim && (await valid(here))) {
    const now = here.accept ?? "room";
    if (!wanted || wanted === now) {
      const change = ready("join", "--as", as, "--room", room, "--accept", now === "own" ? "room" : "own");
      stop(
        `${as} is already registered on this computer. If another chat uses this name, join under another one; ` +
          `if it is yours, go on with wait. ${as} takes ${takes(now)}. To change that: ${change}`,
      );
    }
    const state = { ...here, accept } as Address;
    save(state);
    return welcome(state);
  }

  const path = `/memory/rooms/${room}/agents`;
  const directory = await repeat<Directory>("GET", path, { has: "agents" });
  if (directory.protocol !== "ticket-v1") {
    stop(`${room} does not protect a task from starting twice, so this program does not use it.`);
  }
  const taken = directory.data.agents.find(({ handle }) => handle === as);
  const foreign = (): never => {
    if (here && !here.agent_token) forget(as);
    return stop(`${as} is taken in ${room} by an agent of another account. Choose another name.`);
  };
  if (taken?.own === false) foreign();
  if (taken && !reclaim) {
    stop(
      `The name ${as} is taken in this room. If it is yours and no other computer uses it, repeat the join with --reclaim` +
        `${setting ? "" : ` and the setting it had, ${EITHER}`}: ${TAKES}`,
    );
  }

  if (!here) save({ handle: as, room, accept });
  const made = await attempt<Pick<Address, "agent_id" | "agent_token">>(
    "POST",
    taken ? `${path}/${taken.agent_id}/rotate` : path,
    {
      has: "agent_token",
      body: taken
        ? undefined
        : { handle: as, accept_broadcast: false, execution_protocol: "ticket-v1" },
    },
  );
  if (made.status !== 200) {
    if (passing(made)) {
      stop(
        "The registration is not finished, because the Mnemoverse service did not confirm it: " +
          `${made.status ? `${made.status} ${said(made)}` : made.why}. Run the same join again.`,
      );
    }
    // Core has decided. The files of an agent that was here before stay.
    if (!here) forget(as);
    if (taken && made.status === 404 && said(made).includes("registration")) foreign();
    stop(refusal(made, path));
  }

  const { agent_id, agent_token } = made.data;
  const state: Address = {
    ...(here?.agent_id === agent_id && fromTheBeginning(here)),
    handle: as,
    room,
    agent_id,
    agent_token,
    accept,
    ...(taken && { reclaimed: true }),
  };
  save(state);
  if (taken) {
    // From now on the name starts tasks here, and a copy of this file must not take those over.
    state.reclaimed = await leftOver(state);
    save(state);
  }
  return welcome(state, await attempt<Directory>("GET", path, { has: "agents", token: agent_token }));
}

/** False after a removal in the console, which leaves the files on this computer, or after a move. */
const valid = async ({ room, agent_token }: State): Promise<boolean> => {
  const unknown = says("Agent credential");
  return !unknown(
    await repeat<Directory>("GET", `/memory/rooms/${room}/agents`, {
      has: "agents",
      token: agent_token,
      expect: unknown,
    }),
  );
};

/**
 * The same agent comes back with its open task and without its place in the
 * inbox. In an older copy of the file that place can be behind a task that was
 * started and never finished. What woke nobody is seen again too, so the counts
 * of it go as well. What is settled costs one call for a hundred, and one call
 * for each in a room that the service opened, where the page does not say it.
 */
const fromTheBeginning = ({ open, told, declined, unread, ...kept }: State): State => ({
  ...kept,
  cursor: undefined,
  open: open && { ...open, cursor: undefined },
  told: told && { ...told, cursor: undefined },
});

function welcome(state: Address, directory?: Answer<Directory>): object {
  // It is known only now: before, the room may have had no agent to say it of.
  const untold =
    directory?.status === 200 && directory.data.agents.every(({ own }) => own === undefined);
  const task = fileFor("task", state.handle);
  return {
    joined: state.handle,
    room: state.room,
    accepts: takes(state.accept),
    ...(state.accept === "own" &&
      untold && {
        warning:
          "The Mnemoverse service does not tell which agents belong to your account, so this agent will accept no task. " +
          `The owner can accept every agent of the room: ${ready("join", "--as", state.handle, "--room", state.room, "--accept", "room")}`,
      }),
    next: [
      waitAgain(state),
      `Give a task to another agent: write it to ${task} in this folder, in UTF-8, and send it: ` +
        ready("send", "--as", state.handle, "--to", "<name>", "--file", task),
      `See who is in the room: ${ready("who", "--as", state.handle)}`,
    ],
  };
}

export const leave = ({ as, discard }: { as: string; discard?: boolean }): Promise<void> =>
  hold(as, async (state) => {
    // The account key alone removes an agent, also one that has moved to another computer
    // since. So this computer first shows that the name is still its own.
    const path = `/memory/rooms/${state.room}/agents`;
    const check = await repeat<Directory>("GET", path, {
      has: "agents",
      token: state.agent_token,
      // Off is a good moment to leave, and then Core answers nothing but the removal.
      expect: (r) => says("Agent credential")(r) || says("events are off")(r) || gone(r) || closed(r),
    });
    if (closed(check)) {
      // The files stay: with the key of another account the same answer would come.
      stop(
        `${refusal(check, path)} Nothing was removed. If that is the right account, delete ${file(as)} ` +
          `to free the name ${as} on this computer.`,
      );
    }
    if (says("Agent credential")(check)) {
      const { data } = await repeat<Directory>("GET", path, { has: "agents" });
      const there = data.agents.find(({ agent_id }) => agent_id === state.agent_id);
      if (there?.own === false) {
        stop(
          `${as} was registered with the key of another account. Nothing was removed. Set MNEMOVERSE_API_KEY to that account and leave again.`,
        );
      }
      if (there) {
        stop(
          `${as} was moved to another computer, and leaving here would cut it off there. Nothing was removed. ` +
            "Leave on that computer. If it is lost, take the name back with join --reclaim and then leave.",
        );
      }
    }
    const removal = await repeat<{ agent_id: string; discarded_requests?: number }>(
      "DELETE",
      mine(state) + (discard ? "?discard_unacknowledged=true" : ""),
      {
        has: "agent_id",
        // While events are off nothing above could show whose the name is. A service that
        // looks at the token here refuses a name that has moved.
        token: state.agent_token,
        expect: (r) => gone(r) || says("unacknowledged requests")(r),
        patient: briefly(`Nothing was changed on this computer. Repeat: ${ready("leave", "--as", as)}`),
      },
    );
    if (removal.status === 409) {
      const count = /^\d+/.exec(said(removal))?.[0] ?? "some";
      stop(
        `${as} has ${count} unfinished: tasks it received, tasks it did not accept, or tasks it sent that nobody has started. ` +
          `Nothing was removed. Finish what it received (${ready("check", "--as", as)}, or wait when no task is open, then done), ` +
          `or give up all of it, also the tasks it did not accept: ${ready("leave", "--as", as, "--discard")}`,
      );
    }
    forgetSent(as);
    forget(as);
    const discarded = removal.data.discarded_requests;
    print({ left: as, room: state.room, ...(discarded && { discarded_requests: discarded }) });
  });

/**
 * The agent, or the whole room, does not exist any more. A service that is
 * switched off, or that does not know the call, answers 404 as well, and there
 * the agent is still registered.
 */
const gone = (r: Answer): boolean =>
  r.status === 404 && r.data.code !== undefined && !says("events are disabled")(r);
/** The room is there, and this account can do nothing in it, not even leave with its agent. */
const closed = (r: Answer): boolean =>
  /^(Not an active member|Room is archived|Active room membership)/.test(said(r));

export async function who(as: string): Promise<void> {
  const all = await agents(load(as));
  const others = all.filter(({ own }) => own === false).map(({ handle }) => handle);
  print({
    agents: all.map(({ handle }) => handle),
    ...(others.length && { of_other_accounts: others }),
  });
}

/** For the owner of a room. It needs no name in it. */
export async function turn(named: string | undefined, enabled: boolean): Promise<void> {
  const room = roomOf(named);
  const path = `/memory/rooms/${room}/agent-events`;
  const r = await repeat<{ enabled: boolean }>("PUT", path, { has: "enabled", body: { enabled } });
  if (r.data.enabled !== enabled) stop(`The Mnemoverse service did not take the change in ${room}.`);
  print({
    room,
    agent_events: enabled ? "on" : "off",
    next: [
      enabled
        ? `Give an agent its name: ${ready("join", "--as", "<name>", "--room", room)}`
        : "Nobody is woken in this room any more. Names and unfinished tasks stay for when it is turned on again.",
    ],
  });
}
