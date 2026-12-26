/**
 * Where a room command sends its requests and with which key, decided before
 * the first one. The two refusals are those of the MCP server.
 */
import { DEFAULT_API_URL, refuseInsecureBaseUrl } from "../base-url.js";
import { KEYS_URL } from "../errors.js";
import { refusePlaceholderKey } from "../requests.js";
import { secret, stop } from "./say.js";

/** For the person who has to set the key. The agent that reads it can only pass it on. */
export function missingKey(platform: NodeJS.Platform): string {
  const shell =
    platform === "win32"
      ? "in PowerShell run [Environment]::SetEnvironmentVariable('MNEMOVERSE_API_KEY', " +
        "(Read-Host 'Mnemoverse API key'), 'User') and open a new window"
      : "add the line export MNEMOVERSE_API_KEY=<your key> to " +
        `${platform === "darwin" ? "~/.zshrc" : "~/.bashrc"} and open a new window`;
  return [
    "MNEMOVERSE_API_KEY is not set in this shell, so nothing was sent.",
    `Create a key at ${KEYS_URL}`,
    'For Claude Code, add {"env": {"MNEMOVERSE_API_KEY": "<your key>"}} to ~/.claude/settings.json and start a new session.',
    `For another agent, ${shell}.`,
    "A key in the settings of an MCP client does not reach the shell.",
    "If you are an agent: ask the person to do this. Do not ask for the key in the chat.",
  ].join("\n");
}

const given = (): string => (process.env.MNEMOVERSE_API_KEY ?? "").trim();

/** What a command does first: a refusal quotes words that it did not understand, and the key can be one. */
export function hideKey(): void {
  const key = given();
  if (key) secret(key);
}

export function connection(): { base: string; key: string } {
  const key = given();
  if (!key) stop(missingKey(process.platform));
  const example = refusePlaceholderKey(key);
  if (example) stop(example.command);
  // fetch refuses such a header as well, but in words that quote the key.
  if (!/^[\x21-\x7e]+$/.test(key)) {
    stop(
      "MNEMOVERSE_API_KEY contains a character that no key has, for example a space or a line " +
        "break. Nothing was sent. Copy the key again.",
    );
  }
  const base = process.env.MNEMOVERSE_API_URL || DEFAULT_API_URL;
  const insecure = refuseInsecureBaseUrl(base);
  if (insecure) stop(insecure.command);
  return { base: base.replace(/\/+$/, ""), key };
}
