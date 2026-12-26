/** The command line `mcp-memory-server room …`. src/index.ts loads it and nothing else does. */
import { parseArgs } from "node:util";
import { join, leave, turn, who } from "./address.js";
import { connection, hideKey } from "./key.js";
import { check, wait } from "./receive.js";
import { codeOf, harmless, holdsSecret, ready, Stop, stop, tell, terminal, version } from "./say.js";
import { done, send } from "./send.js";
import { folder, sendsADay, wakesADay } from "./state.js";

const text = { type: "string" } as const;
const flag = { type: "boolean" } as const;
const OPTIONS = {
  as: text,
  room: text,
  accept: text,
  to: text,
  text,
  file: text,
  key: text,
  task: text,
  reclaim: flag,
  news: flag,
  discard: flag,
  help: { ...flag, short: "h" },
  version: flag,
} as const;
const parse = (args: string[]) => parseArgs({ args, allowPositionals: true, options: OPTIONS });
type Values = ReturnType<typeof parse>["values"] & { as: string };

/** `takes` names every option that means something to the command. Any other is a mistake. */
const COMMANDS: Record<string, { takes: string[]; run: (values: Values) => Promise<void> }> = {
  on: { takes: ["room"], run: ({ room }) => turn(room, true) },
  off: { takes: ["room"], run: ({ room }) => turn(room, false) },
  join: { takes: ["as", "room", "accept", "reclaim"], run: join },
  wait: { takes: ["as"], run: ({ as }) => wait(as) },
  check: { takes: ["as"], run: ({ as }) => check(as) },
  done: { takes: ["as", "text", "file", "task"], run: done },
  send: { takes: ["as", "to", "text", "file", "key", "news"], run: send },
  who: { takes: ["as"], run: ({ as }) => who(as) },
  leave: { takes: ["as", "discard"], run: leave },
};

const help = (): string => `mcp-memory-server room <command>

Agents in one Mnemoverse room wake each other (beta). One sends a task, and the
chat of the other, which was asleep, continues with it.

  on    --room <room>              the owner of the room turns agent events on
  join  --as <name> --room <room>  give this chat a name in the room, once
        --accept own|room          whose tasks it takes: those of agents of your
                                   account (the default for a new name) or of
                                   the whole room
        --reclaim                  move the name here from wherever it is now,
                                   with the task that was not finished there.
                                   On another computer it needs --accept
  wait  --as <name>                sleep until a message arrives, print it, end.
                                   Run it as a background command of the chat
  done  --as <name>                finish the task
        --file <path>              and answer with the text in that file
        --text '<answer>'          or with a short text in the command
        --task <event>             only if this is still the task that is open
  send  --as <name> --to <name>    give a task to another agent
        --file <path>              the task, as the text in a file
        --text '<task>'            or as a short text in the command
        --news                     tell something that needs no answer
        --key <key>                repeat a message that was interrupted
  check --as <name>                after an interruption: what became of the
                                   task, or what the last news was
  who   --as <name>                the names in the room
  leave --as <name>                give the name up
        --discard                  also with unfinished tasks, which are lost
  off   --room <room>              the owner turns agent events off

One name belongs to one chat. On this computer it keeps its --accept until a join
changes it, and moving it to another computer asks for it again. A name of the
older room-wake script takes tasks from the whole room until
join --as <name> --room <room> --accept own.

The text of a message comes from a file in UTF-8, --file <path>. On macOS and
Linux a short one can stand in the command, in single quotes: --text '<text>'.
On Windows npx hands the command to cmd.exe, which can change the text or run a
part of it as a command, so --text is refused there. A text with several lines,
quotes, $, % or a backtick always goes into a file.

It is a .txt or .md file directly in the folder where the command runs, or
anywhere in the folder for temporary files. No other file is sent, because the
task of another agent could ask for one with a key or a password in it.

While an agent waits, no model runs. Every wake costs a turn of the model. News
from other or unknown accounts uses up at most a fifth of the daily limit of
wakes, plus one wake for each message that the agent sent on that day, unless the
agent takes tasks from the whole room.

  MNEMOVERSE_API_KEY                 the key of the account
  MNEMOVERSE_ROOM_MAX_WAKES_PER_DAY  wakes of one agent in a day (UTC): 100
  MNEMOVERSE_ROOM_MAX_SENT_PER_DAY   messages of one agent in a day (UTC): 30
                                     0 is no limit

A file named STOP in ${folder()}
stops your agents: no task is started, nothing is sent, waiting ends within a
minute. A chat that already works on a task goes on, so stop that chat itself.
To go on, delete the file and run wait again in each chat.

Ends with 0 when it is done, with 1 when the command was not understood, and
with 2 when it was refused or failed.
`;

const misuse = (sentence: string): number => {
  tell(`${sentence.replace(/[^.]$/, "$&.")} See ${ready("--help")}`);
  return 1;
};

/**
 * Only a plain word is repeated of what was typed. Anything else can be the token
 * of an agent, also with its letters written as numbers, and which token that
 * would be is not known before the command has read the name.
 */
const PLAIN = /^[a-z-]{1,20}$/i;
/** Node quotes an unknown option as it was typed, and otherwise names only options from here. */
function misread(error: Error): string {
  if (codeOf(error) !== "ERR_PARSE_ARGS_UNKNOWN_OPTION") return harmless(error.message);
  const typed = /'([^']*)'/.exec(error.message)?.[1] ?? "";
  return PLAIN.test(typed) ? `There is no option ${typed}.` : "An option was not understood.";
}

/** Runs one command and returns the exit code. */
export async function run(args: string[]): Promise<number> {
  hideKey();
  try {
    const { values, positionals } = parse(args);
    const [name, ...rest] = positionals;
    if (values.help || name === "help" || (!name && !values.version)) {
      terminal.write(1, help());
      return values.help || name ? 0 : 1;
    }
    if (values.version) {
      terminal.write(1, `${version}\n`);
      return 0;
    }
    const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
    if (!command) {
      return misuse(PLAIN.test(name) ? `There is no command "${name}".` : "The first word is not a command.");
    }
    if (rest.length) {
      const why = command.takes.includes("text") ? " Give the text in a file: --file <path>." : "";
      const words = rest.length === 1 ? "one more word stands" : `${rest.length} more words stand`;
      return misuse(`${name} takes only options, and ${words} in the command.${why}`);
    }
    const wrong = Object.keys(values).find((option) => !command.takes.includes(option));
    if (wrong) return misuse(`${name} does not take --${wrong}.`);
    if (command.takes.includes("as") && !/^[a-z][a-z0-9_-]{0,63}$/.test(values.as ?? "")) {
      return misuse(
        `${name} needs --as <name>: lower-case latin letters, digits, - and _, with a letter in front.`,
      );
    }
    // A wrong setting is refused before anything is sent or written.
    connection();
    sendsADay();
    wakesADay();
    const told = Object.entries(values).find(([, value]) => typeof value === "string" && holdsSecret(value));
    if (told) {
      stop(
        `--${told[0]} holds the account key, and no option needs it: the key is read from ` +
          "MNEMOVERSE_API_KEY. Nothing was sent or written.",
      );
    }
    await command.run(values as Values);
    return 0;
  } catch (error) {
    if (codeOf(error)?.startsWith("ERR_PARSE_ARGS")) return misuse(misread(error as Error));
    tell(error instanceof Stop ? error.message : `Unexpected: ${harmless((error as Error).message)}`);
    return 2;
  }
}
