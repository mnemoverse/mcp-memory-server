/**
 * Where the API key may be sent, decided before anything is sent.
 *
 * Its own module, with no import, because two programs in this package attach
 * the key to a request: the MCP server (src/index.ts) and the room client
 * (src/room/). One guard for both, so that neither can learn an exception the
 * other does not have.
 */

/** Where the key goes when the user names no host. Referenced by the base-URL
 *  refusal below, which has to tell them what to set it back to. */
export const DEFAULT_API_URL = "https://core.mnemoverse.com/api/v1";

/**
 * A base URL the key may not go to, spelled for each of its three readers.
 *
 * They are computed together, from one parse, so they cannot come to disagree
 * about why the call was refused — but they are NOT the same sentence, because
 * the readers differ. A tool result is read by a MODEL and is written as
 * instructions about the user ("tell them to…"); a startup line is read by the
 * USER in their client's connection log and addresses them directly; and
 * `command` is what a run of `room …` (src/room/) prints before it exits.
 */
export interface BaseUrlRefusal {
  /** What a tool CALL answers instead of running. */
  toolCall: string;
  /** The one line stderr gets at startup, in place of the key probe. */
  startupLog: string;
  /** What a `room` command prints instead of calling anything. */
  command: string;
}

/**
 * Is `MNEMOVERSE_API_URL` an address this client may attach the API key to —
 * and if not, what does the user have to change (#99, CWE-319)?
 *
 * `apiFetch` attaches `X-Api-Key` to whatever this variable holds. Until this
 * check existed, a base URL spelled `http://` — a typo, a copied tunnel address,
 * a misread doc — put a live `mk_live_` key in cleartext on every tool call, on
 * every hop between the user and that host, with nothing anywhere saying so.
 * The key is the whole account: it reads and writes that user's memory.
 *
 * THREE HOSTS ARE EXEMPT, AND ONLY AS LITERAL HOSTNAMES. `http://localhost`,
 * `http://127.0.0.1` and `http://[::1]` are legitimate — a self-hosted engine,
 * this repo's own test harness — and a guard that demanded https unconditionally
 * would break them. The comparison is against `URL.hostname`, NOT a prefix or
 * suffix of the raw string, because `http://localhost.evil.example` passes a
 * prefix test and `http://evil.localhost` passes a suffix test while both
 * resolve to somebody else's server. The exemption is also scheme-bound —
 * `ftp://localhost` is refused — since "aimed at loopback" is not by itself a
 * reason to trust a transport.
 *
 * THE IPv6 LITERAL CARRIES ITS BRACKETS. `new URL("http://[::1]:8100")` reports
 * `hostname` as `"[::1]"` — brackets included, not `"::1"` — so that is what the
 * comparison holds, and test/base-url-guard.test.ts pins both spellings a user
 * can type: the parser compresses `[0:0:0:0:0:0:0:1]` to `[::1]` before this
 * function sees it, so one literal covers the long form too.
 *
 * WHAT IS STILL REFUSED, AND ON PURPOSE. `host.docker.internal` is NOT loopback
 * and is not exempt: it resolves through the container's resolver to an address
 * on the host network, so the packet — and the key — leaves the container before
 * anything knows where it lands. "Aimed at my own machine" is a claim about
 * intent; the exemption is about the wire. `[::ffff:127.0.0.1]` is refused for
 * a smaller reason: it does reach 127.0.0.1, but it is a fourth spelling of an
 * address that already has three legal ones, and widening an exemption that
 * protects a live key is a decision, not a convenience.
 *
 * RETURNS A STRING RATHER THAN THROWING, and src/index.ts calls it at import
 * rather than on each request, because a throw at import would take the server
 * down before `tools/list` — the one thing that is documented to work without
 * any config at all (registries boot this server to enumerate its tools). The
 * refusal has to land where the keyless refusal lands: inside a tool CALL.
 *
 * THE MESSAGE NEVER QUOTES THE URL, only its scheme. src/errors.ts keeps the
 * base URL out of every message it builds on the stated grounds that the base
 * can carry credentials — `http://user:pass@host` is exactly the case this guard
 * fires on, so the one message whose subject IS the base URL is also the one
 * most likely to leak it into a model's context and a client's logs. A scheme
 * is safe to interpolate for a second reason: the URL parser restricts it to
 * `[a-z0-9+.-]`, so it cannot carry a newline and open its own paragraph in
 * this file's instruction voice.
 */
export function refuseInsecureBaseUrl(raw: string): BaseUrlRefusal | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return {
      toolCall:
        "Mnemoverse: this tool did not run, because MNEMOVERSE_API_URL is not " +
        "a URL this client can parse — so it cannot tell whether sending the " +
        "API key to it would expose the key, and it will not guess. Nothing " +
        "was sent. This is the user's configuration: their key, their network " +
        "and the service are all fine. Tell them to set MNEMOVERSE_API_URL to " +
        "a complete https:// URL including the scheme and the path — the " +
        `default is ${DEFAULT_API_URL} — or to unset it and use that default. ` +
        "A local engine is the one exception and must be addressed as " +
        "http://localhost, http://127.0.0.1 or http://[::1]. Do not retry " +
        "until it is changed; every memory tool will fail the same way " +
        "until then.",
      startupLog:
        "Mnemoverse: startup key check SKIPPED, and nothing was sent — " +
        "MNEMOVERSE_API_URL is not a URL this server can parse, so it cannot " +
        "tell whether sending your API key over it would expose it. Set it to " +
        `a complete https:// URL such as ${DEFAULT_API_URL}, or unset it to ` +
        "use that default. Every memory tool will fail until it is changed.",
      command:
        "MNEMOVERSE_API_URL is not a URL this program can read, so nothing " +
        `was sent. Set it to a complete https:// URL such as ${DEFAULT_API_URL}, ` +
        "or unset it to use that default.",
    };
  }
  const loopback =
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    // Brackets included: that is what `URL.hostname` reports for an IPv6 host.
    url.hostname === "[::1]";
  if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) {
    return undefined;
  }
  return {
    toolCall:
      "Mnemoverse: this tool did not run, because MNEMOVERSE_API_URL does not " +
      `address the API over https — its scheme is ${url.protocol}// — and ` +
      "sending the API key to it would put a live mk_live_ key on the wire in " +
      "cleartext, readable by anything on the path. Nothing was sent: this " +
      "client refuses the call instead. This is the user's configuration, not " +
      "a fault of the key, the network or the service. Tell them to change " +
      "MNEMOVERSE_API_URL to the https:// form of the same host — the default " +
      `is ${DEFAULT_API_URL} — or, if they are deliberately running the ` +
      "engine on their own machine, to address it as http://localhost, " +
      "http://127.0.0.1 or http://[::1] — the only three plain-http hosts " +
      "this client accepts. Do not retry until it is changed; every memory " +
      "tool will fail the same way until then.",
    startupLog:
      "Mnemoverse: startup key check SKIPPED, and nothing was sent — " +
      `MNEMOVERSE_API_URL has the scheme ${url.protocol}// rather than ` +
      "https://, and this server will not put your API key on the wire in " +
      `cleartext. Set it to ${DEFAULT_API_URL}, or to http://localhost, ` +
      "http://127.0.0.1 or http://[::1] if you run the engine yourself. " +
      "Every memory tool will fail until it is changed.",
    command:
      `MNEMOVERSE_API_URL has the scheme ${url.protocol}// and not https://, ` +
      "so nothing was sent: your API key would be readable on the way. Set it " +
      `to ${DEFAULT_API_URL}, or unset it. Without https only ` +
      "http://localhost, http://127.0.0.1 and http://[::1] are accepted.",
  };
}
