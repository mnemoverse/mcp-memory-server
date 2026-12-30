/**
 * Result-rendering helpers for memory_read and memory_list_recent.
 *
 * Kept out of index.ts (same move as teaching.ts) so tests can pin the
 * rendered contract: since the #404 temporal work, every item line
 * carries its id and created_at date WHENEVER the server provides them
 * (memory_feedback is uncallable without ids — the tool description always
 * promised them, the old render never delivered any; a reader cannot reason
 * about recency it cannot see). An item with an event date (occurred_at) shows
 * it next to the saved one, each under its own word. Legacy response
 * shapes without atom_id/created_at degrade gracefully: those parts of
 * the line are simply omitted.
 */

import { MAX_DOMAIN_TAG_LITERAL, exactLiteral, structuredText } from "./names.js";
import { parseAsUtc, utcInstant } from "./time.js";

/** CN-001 server-stamped authorship, as returned nested on read/feed items. */
export type Provenance = {
  principal?: string | null;
  agent?: string | null;
  agent_name?: string | null;
  client_env?: string | null;
  is_external?: boolean | null;
};

/**
 * The memory in force at the end of a superseded entry's chain, as core sends
 * it next to `superseded_by` on a read or feed item (CurrentRevisionSchema):
 * only from a deployment that turns it on, and left out when nothing is in
 * force, when the request's own domain, author or time filter leaves that
 * memory out, or when the lookup did not finish in time. Every field is
 * checked before use ({@link usableCurrent}); an older service never sends it.
 */
export type CurrentRevision = {
  id?: string;
  content?: string;
  domain?: string;
  created_at?: string;
  occurred_at?: string;
  provenance?: Provenance | null;
};

export type ReadItem = {
  atom_id?: string;
  content?: string;
  relevance?: number;
  concepts?: string[];
  domain?: string;
  created_at?: string;
  /** When the remembered thing happened; core omits it when the write gave
   *  none. The same on {@link RecentItem}. */
  occurred_at?: string;
  provenance?: Provenance | null;
  /** Set by core on a superseded revision, which a read returns only with
   *  `include_history` (or while the account does not hide superseded ones).
   *  The chain fields are the same on {@link RecentItem}. */
  superseded_by?: string | null;
  /** The ids this item superseded; core omits it when there are none. */
  supersedes?: unknown;
  /** The memory in force, next to `superseded_by` ({@link CurrentRevision}). */
  current?: CurrentRevision | null;
};

export type RecentItem = {
  atom_id?: string;
  content?: string;
  domain?: string;
  created_at?: string;
  occurred_at?: string;
  concepts?: string[];
  provenance?: Provenance | null;
  superseded_by?: string | null;
  supersedes?: unknown;
  current?: CurrentRevision | null;
};

/**
 * Sanitize a string for inline interpolation into tool output (CN-032: hostile
 * connectors choose their own agent_name). The single implementation, imported
 * by index.ts and injected into src/scope.ts for the machine-shaped room
 * fields (address, room_id — core charset-validates both; this is a defensive
 * second pass).
 *
 * NOT for anything the reader must reproduce. This is lossy and non-injective
 * by design — non-ASCII becomes spaces, whitespace is collapsed and trimmed,
 * the tail is cut — so two distinct values can come out as one string and a
 * padded value comes out as its clean twin. For a domain name, an id, or
 * anything else that gets compared or sent back, use src/names.ts
 * (`exactLiteral`), which prints exactly or refuses to print.
 *
 * NOT for room NAMES either, as of 0.8.1 (`roomNamePhrase`, src/names.ts).
 * They are display-only, but this sanitiser did not make them harmless so much
 * as it made them wrong: "проект" rendered "(unnamed room)", and "Zoë" was
 * quoted as "Zo" — a different name presented as the name. The exact literal
 * is single-line with quotes and invisibles escaped, so it carries the same
 * anti-injection property without the renaming.
 *
 * `s` is `unknown` — like `roomNamePhrase` and `exactLiteral`, and for the same
 * reason. Every call site reads a field off the wire where the response types
 * are aspirational, and this was `(s ?? "").replace(…)`, which throws on
 * anything that is not a string. The SDK turns a thrown Error into the WHOLE
 * tool result, so one numeric `agent_name` on one item of fifty replaced a page
 * of memories with `(s ?? "").replace is not a function` — no `Mnemoverse: `
 * prefix, no diagnosis, nothing to act on. `asRoom` (src/scope.ts) narrowed the
 * room list for exactly this reason and recorded it as "a latent crash fixed";
 * the five remaining call sites (the author tag here, and address / room_id /
 * scope / alias / context in src/index.ts) are closed by the guard below.
 *
 * A non-string sanitises to "" rather than to `String(s)`: this output is
 * interpolated into sentences that are already written to handle a missing
 * value — an absent author tag, "(no alias)", "the server did not return a room
 * address" — and every one of those is true of a field we cannot read, while
 * `"[object Object]"` as an author would not be.
 */
export function safeInline(s: unknown, cap = 200): string {
  if (typeof s !== "string") return "";
  return s
    .replace(/[^\w .@:+/-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, cap);
}

/**
 * `agent_name || agent || client_env`, exactly as the wire sent it: no
 * sanitising, no suffix. The single raw value `authorName` and
 * `formatAuthorTag` below BOTH derive from, so the bare structured field and
 * the quoted text tag cannot end up naming two different agents. The same
 * raw value is what src/tools.ts passes to `withDomainEscapeLegend` as an
 * author candidate, so its independent recomputation of `exactLiteral` finds
 * the same literal `formatAuthorTag` printed (I66-3, issue #66).
 *
 * Returns `""`, not `null`/`undefined`, when there is no renderable name at
 * all: an absent provenance, every field empty, or the field that won the
 * `||` chain arriving with the wrong wire type. A numeric `agent_name` is a
 * real shape a hostile or buggy connector sends, not a hypothetical one; see
 * "a non-string where the type promised a string" below, and CN-032's own
 * history with this exact field.
 */
export function rawAuthorName(p?: Provenance | null): string {
  if (!p) return "";
  const raw = p.agent_name || p.agent || p.client_env;
  return typeof raw === "string" ? raw : "";
}

/**
 * "X" / "X · external": agent identity only, never the human `principal`
 * (may be an email / PII), even though the response carries it. Empty string
 * when there is no renderable name.
 *
 * Feeds `structuredContent.author` (via `structuredItem`, below), not the
 * text tag; `formatAuthorTag` now quotes `rawAuthorName`'s value itself
 * (I66-1) rather than building its bracketed text from this one, so the two
 * no longer share a derivation the way the original S4 extraction intended,
 * and instead share `rawAuthorName` as their common raw input.
 *
 * Until owner decision I66-2 (issue #66, 2026-09-23), this ran the raw name
 * through `safeInline`, the same ASCII-only, bracket-stripping sanitiser the
 * text tag used, which erased Cyrillic/CJK/Arabic names from the DATA just
 * as completely as it erased them from the text: a second, previously
 * unreported instance of the bug the issue reports for the tag, found with
 * zero non-Latin fixtures anywhere in this file's history. It now runs
 * through `structuredText` (src/names.ts) instead, the same
 * control/bidi/zero-width-only normalisation `reason` already gets on this
 * surface, so a name survives here whenever it survives on the page.
 *
 * This deliberately drops bracket-stripping on this field: a bare JSON
 * value cannot be "closed early" by a literal `]` or `"` the way a
 * hand-built sentence can (the MCP SDK serialises the field; this code does
 * not concatenate it into one). The property CN-032 actually needs here, a
 * reader must not be shown something that is not there or have text
 * hidden/reordered inside it, is exactly what `structuredText` still strips
 * (control, bidi, zero-width). The `[by "…"]` TEXT tag carries the
 * anti-injection burden for the rendered surface instead, via
 * `exactLiteral`'s quoting.
 */
export function authorName(p?: Provenance | null): string {
  // Present exactly when the text tag prints the name (Sigma, review round
  // 3 on #66): the same exactLiteral check under MAX_DOMAIN_TAG_LITERAL
  // decides, so a name the tag refuses ("(name cannot be printed exactly)")
  // is withheld here too, and a name the tag prints is carried whole (the
  // structuredText normalisation, never a truncated prefix). The old cap of
  // 64 code points, inherited from safeInline, let the data hold a shorter
  // name than the page showed, with nothing marking the cut.
  const raw = rawAuthorName(p);
  if (!raw || !exactLiteral(raw, MAX_DOMAIN_TAG_LITERAL)) return "";
  // One stated exception: a name made only of the characters structuredText
  // removes (whitespace, control, bidi, zero-width) is printed exactly in
  // the tag, as an escaped literal with the legend, but leaves nothing to
  // carry as a plain data value; the data omits the field rather than carry
  // "" or the raw characters.
  const who = structuredText(raw, MAX_DOMAIN_TAG_LITERAL);
  if (!who) return "";
  return p?.is_external === true ? `${who} · external` : who;
}

/**
 * ` [by "X"]` / ` [by "X" · external]`: agent identity only, never the
 * human `principal` (may be an email / PII), even though the response
 * carries it.
 *
 * Quoted as an exact JSON literal (`exactLiteral`, src/names.ts), the same
 * treatment `formatDomainTag` below already gives `@domain`, for EVERY
 * name, including a plain ASCII one like "sigma", not only names that
 * happen to need escaping (owner decision I66-1, issue #66, 2026-09-24:
 * full symmetry with domains, no second unquoted branch). Before this, a
 * Cyrillic, CJK or Arabic `agent_name` sanitised through `safeInline`'s
 * ASCII-only charset to an empty string, and the tag disappeared with no
 * trace, the exact defect `formatDomainTag` was already fixed for in 0.8.1,
 * reached here in a later release (issue #66).
 *
 * Operates on `rawAuthorName`, not `authorName`'s sanitised value: quoting
 * the raw wire name is what lets `exactLiteral` print and escape characters
 * a sanitiser would have dropped, and what lets `withDomainEscapeLegend`'s
 * independent recomputation (src/tools.ts) find the same literal this
 * function printed.
 *
 * `" · external"` sits OUTSIDE the quotes (I66-3): it is a server-added
 * qualifier, not part of the name, so it is not part of what gets escaped
 * and not part of what the escape-legend candidate has to match.
 *
 * The cap is `MAX_DOMAIN_TAG_LITERAL` itself, not a second constant with the
 * same value (I66-4): a name too long to print exactly gets the same
 * disclosed, name-free fallback `formatDomainTag` uses, reworded for "name".
 */
export function formatAuthorTag(p?: Provenance | null): string {
  const raw = rawAuthorName(p);
  if (!raw) return "";
  const exact = exactLiteral(raw, MAX_DOMAIN_TAG_LITERAL);
  const printed = exact ? exact.literal : "(name cannot be printed exactly)";
  return ` [by ${printed}${p?.is_external === true ? " · external" : ""}]`;
}

/**
 * ` @"domain"` — which store the memory actually came from, printed so it can
 * be re-sent.
 *
 * Absent before 0.8.1, and its absence was a real trap: an unscoped search for
 * a common name returned five different people's "Maria Chen" from five
 * different projects, ranked together, with nothing on the line to tell them
 * apart (dogfood, 2026-08-07). A reader could not answer "is this mine?"
 * without re-querying scoped.
 *
 * The tag went out through `safeInline`, which defeated the one job it has. It
 * is a DISAMBIGUATOR between stores whose names differ by a space or a
 * character set, and the sanitiser erases exactly those differences:
 * `"проект:acme"` and `"план:acme"` both printed `@:acme`, merging the two
 * stores the tag exists to separate. Worse, `" general"` sanitised to `general`
 * and was then SUPPRESSED by the check below, so a memory from a padded store
 * rendered as if it came from the caller's default bucket. Now the value is
 * printed as an exact JSON literal (src/names.ts) and only the literal string
 * `"general"` is suppressed.
 *
 * Still omitted when the server doesn't send a domain, and for the caller's own
 * default bucket — labelling everything `@"general"` would be noise on the
 * common case. When the literal will not fit, the tag says so rather than
 * disappearing: an absent tag means "the default bucket", which would be a
 * false statement about the store.
 */
export function formatDomainTag(domain?: string): string {
  if (!domain || domain === "general") return "";
  const exact = exactLiteral(domain, MAX_DOMAIN_TAG_LITERAL);
  return exact ? ` @${exact.literal}` : ` @(domain cannot be printed exactly)`;
}

/**
 * ` · 2026-08-01 21:04Z` — minute-precision UTC, compact enough for a line
 * tail, precise enough to order a same-day room conversation by eye.
 * Empty for legacy atoms without a timestamp.
 *
 * The `Z` is an ASSERTION, and until now it was made about a number this
 * function had not established. `new Date(createdAt)` reads an offset-less
 * `created_at` as LOCAL time — the reading core's schema and this server's own
 * `since` descriptions both contradict — and `toISOString()` then stamped the
 * local reading with a `Z`. So one stored atom rendered a different clock time
 * in every timezone the client happened to sit in: `2026-08-01T23:30:00` was
 * `23:30Z` in UTC, `14:30Z` in Asia/Tokyo, and `2026-08-02 06:30Z` in
 * America/Los_Angeles — a memory dated to a day it was not written, on the tag
 * a reader uses to order a conversation and to decide what is recent.
 *
 * `parseAsUtc` (src/time.ts) is the same reader src/scope.ts uses for the
 * future-watermark note, which is the point: the convention is now implemented
 * once. It also rejects a non-string, so a `created_at` that arrives as epoch
 * millis degrades to no tag rather than to a date the contract does not
 * promise.
 */
export function formatDateTag(createdAt?: string): string {
  const t = parseAsUtc(createdAt);
  if (t === null) return "";
  const iso = new Date(t).toISOString();
  return ` · ${iso.slice(0, 10)} ${iso.slice(11, 16)}Z`;
}

/**
 * The dates of one entry, without a separator in front.
 *
 * With an event date: `happened 2026-11-04 · saved 2026-12-24 21:04Z`, both
 * labelled so that neither reads as the other. Without one, or with a value
 * that is no instant, the bare saved date alone, as every entry printed before
 * event dates were shown. An event date at midnight UTC prints as a date,
 * because that is what core stores for one given without a time.
 */
function entryDates(item: { created_at?: string; occurred_at?: string }): string {
  const tag = (value?: string): string => formatDateTag(value).replace(/^ · /, "");
  const saved = tag(item?.created_at);
  const at = parseAsUtc(item?.occurred_at);
  if (at === null) return saved;
  const happened = tag(item.occurred_at);
  return (
    `happened ${at % 86_400_000 === 0 ? happened.slice(0, 10) : happened}` +
    (saved ? ` · saved ${saved}` : "")
  );
}

/** The string concepts of an item: the ones an entry can show and the ones the
 *  structured item carries. A non-string value is no concept. */
export function itemConcepts(concepts: unknown): string[] {
  return Array.isArray(concepts)
    ? concepts.filter((c): c is string => typeof c === "string")
    : [];
}

/** One concept as an entry prints it: the exact literal (src/names.ts), so a
 *  concept that itself contains ", " is one quoted item and not two, and an
 *  invisible or bidi character shows as an escape. A concept too long to print
 *  within the cap is not printed under another spelling: it is marked, since
 *  the structured item still carries it. */
function printedConcept(concept: string): string {
  return (
    exactLiteral(concept, RECENT_CONCEPT_LITERAL_MAX)?.literal ??
    "(concept cannot be printed exactly)"
  );
}

/** True when an item's concepts include one that prints with an escape, so the
 *  page needs the escape legend. Under the same cap printedConcept uses. */
export function conceptsNeedLegend(items: readonly { concepts?: unknown }[]): boolean {
  return items.some((it) =>
    itemConcepts(it?.concepts).some(
      (c) => exactLiteral(c, RECENT_CONCEPT_LITERAL_MAX)?.escaped === true,
    ),
  );
}

/** ` ("a", "b")` after the content, or "" when the entry has none. */
function conceptsTag(concepts: unknown): string {
  const list = itemConcepts(concepts);
  return list.length > 0 ? ` (${list.map(printedConcept).join(", ")})` : "";
}

/**
 * One memory_read result line:
 * `N. content ("concept", "concept") @"domain" [by X] · 2026-08-01 21:04Z\n   id: <uuid>`
 * (the dates of an item with an event date: {@link entryDates}; an item marked
 * as outdated, and one that superseded others: see CHAINS below)
 *
 * `view` is the answer's {@link chainView}, so that a text stands once per
 * answer; without one the item is rendered as if it were the whole answer.
 *
 * The id sits on its own indented line: full-width (feedback needs the
 * EXACT id, truncation would break it) without crowding the content line a
 * model actually reads.
 *
 * NO SCORE, as of 0.8.1 (Eduard's call). The line used to lead with the
 * server's `relevance` rendered as a percentage, and that was wrong twice
 * over:
 *
 *   - It read as confidence and wasn't. The engine's relevance floor
 *     (`min_relevance`, default 0.3) is low enough that a query about
 *     something never stored still returns near-neighbours — dogfooding got a
 *     real person's profile at "73%" for a question about someone fictional,
 *     and month-old notes at "73%" for "what's new". A number that in practice
 *     never bottoms out cannot say "I don't know", but a reader takes it as
 *     though it can. (An earlier draft of this comment claimed there was NO
 *     floor. There is one; it is simply too low to mean anything — review,
 *     2026-08-08.)
 *   - It wasn't a percentage of anything. Positive feedback pushes the score
 *     above 1.0, so reads showed "112%".
 *
 * Rank order still carries the ranking, which is the part that is true. A
 * genuinely dependable signal is worth surfacing and is on the 0.9 list —
 * this is a deliberate removal until there is one, not a decision that
 * scores are useless. `relevance` stays on the type because the server sends
 * it; we simply do not put it in front of a reader yet.
 */
export function formatReadItem(item: ReadItem, index: number, view?: ChainView): string {
  const v = view ?? chainView([item]);
  const k = view ? index : 0;
  const dates = entryDates(item);
  const own = `${ownText(item, v, k)}${conceptsTag(item?.concepts)}${formatDomainTag(
    item?.domain,
  )}${formatAuthorTag(item?.provenance)}${dates ? ` · ${dates}` : ""}`;
  return chainedEntry(`${index + 1}. `, own, item, v, k);
}

/* ========================================================================= *
 * CHAINS: an entry marked as outdated, and the memory in force
 *
 * A write with `supersedes` marks the memories it names as outdated. Nothing is
 * deleted: the outdated entry keeps its text and still comes back, with
 * `superseded_by`, and from a service that sends it, with `current`, the
 * memory in force at the end of its chain (core#1107).
 *
 * An id alone tells a reader that a newer memory exists and nothing about what
 * it says, and a reader whose answer did not include that memory takes the old
 * text as current (core#1105). So an outdated entry that carries `current`
 * prints it FIRST, with its dates and its author, and then its own text under
 * the mark.
 *
 * Once per answer: a chain of ten checkpoints read with `include_history`
 * brings the same `current` on nine items, and a page holding nine copies of
 * one long text is the opposite of current state. Each memory's text is
 * printed at its first appearance in the answer, whether as an entry of its own
 * or as the `current` of an outdated one; every later appearance names the
 * entry where the text stands. References therefore always point UP, so a cap
 * that cuts the end of a page never leaves one dangling.
 *
 * Without `current` (an older service, the deployment's switch off, a filter
 * that leaves the memory in force out) the entry prints as it always did,
 * marked `superseded by <id>` under its id. So does an entry whose `current`
 * names a memory that the same answer shows marked as outdated
 * ({@link chainView}).
 * ========================================================================= */

/** Longest id printed back from the service; ids are opaque strings here
 *  (OD-7), so there is no format to check, only inline safety. */
export const MAX_ID_CHARS = 200;

/** A list of ids from the service, each normalised like `reason`
 *  (structuredText), so one value serves the text and the structure. What is
 *  not a usable id is left out. */
export function cleanIds(ids: unknown): string[] {
  return Array.isArray(ids)
    ? ids.flatMap((id) => structuredText(id, MAX_ID_CHARS) ?? [])
    : [];
}

/**
 * An id as the wire sent it, for IDENTITY: map keys and comparisons use the
 * exact string, so two ids that print alike are still two ids. One that prints
 * as nothing (structuredText) is no id, as everywhere on this surface. A link
 * (`superseded by`, `supersedes`) is printed and carried as {@link printedId};
 * the id of the memory in force is printed and carried as this exact string,
 * like an entry's own `id:` line and `memory_id`, because memory_feedback is
 * told to rate it and sends it on unchanged.
 */
function wireId(v: unknown): string | undefined {
  return typeof v === "string" && structuredText(v, MAX_ID_CHARS) !== undefined ? v : undefined;
}

/** A link id as printed and carried: normalised like `reason`. Only for a
 *  value {@link wireId} accepted. */
function printedId(id: string): string {
  return structuredText(id, MAX_ID_CHARS) ?? "";
}

/** The ids in a list from the service, exact, unusable ones left out: the
 *  wire twin of {@link cleanIds}, same members, same order. */
function wireIds(ids: unknown): string[] {
  return Array.isArray(ids) ? ids.flatMap((id) => wireId(id) ?? []) : [];
}

/** The id of the memory that superseded this one, as printed and carried, or
 *  undefined. An opaque string (OD-7); a non-string or empty value is no id. */
function supersededById(item: ReadItem | RecentItem): string | undefined {
  return structuredText(item?.superseded_by, MAX_ID_CHARS);
}

/** A `current` this client can print: checked field by field, since the wire
 *  types are aspirational. `id` is the exact wire id: identity, and what the
 *  text and `current.memory_id` carry. */
interface Current {
  id: string;
  content: string;
  domain?: string;
  created_at?: string;
  occurred_at?: string;
  provenance?: Provenance | null;
}

/**
 * The memory in force for an outdated item, or undefined when there is none
 * to show. Core sends `current` only next to `superseded_by`; one without it,
 * one without a usable id or a string text, and one that names the item
 * itself are not core's answer, so they are not printed as the memory in
 * force (the item then prints as it would without the field).
 */
function usableCurrent(item: ReadItem | RecentItem): Current | undefined {
  if (wireId(item?.superseded_by) === undefined) return undefined;
  const c: unknown = item?.current;
  if (typeof c !== "object" || c === null || Array.isArray(c)) return undefined;
  const rev = c as CurrentRevision;
  const id = wireId(rev.id);
  if (id === undefined || typeof rev.content !== "string") return undefined;
  if (id === item?.atom_id) return undefined;
  return {
    id,
    content: rev.content,
    ...(typeof rev.domain === "string" ? { domain: rev.domain } : {}),
    created_at: rev.created_at,
    occurred_at: rev.occurred_at,
    provenance: rev.provenance,
  };
}

/** How one outdated entry shows its memory in force: `at` is the entry where
 *  that text already stands, absent when this entry prints it. */
interface CurrentShown {
  rev: Current;
  at?: number;
}

/**
 * What one answer knows about the links between its entries: which entry
 * prints each text, so that no text is printed twice. Computed once per answer
 * over its items in order, and passed to each entry's renderer.
 */
export interface ChainView {
  /** The 1-based entry number of each exact id in the answer. */
  readonly entryOf: ReadonlyMap<string, number>;
  /** Per entry: its memory in force, when it is outdated and core sent one. */
  readonly current: readonly (CurrentShown | undefined)[];
  /** Per entry: where its own text already stands, as an earlier entry's
   *  memory in force; absent when the entry prints its own text. */
  readonly textAt: readonly (number | undefined)[];
}

export function chainView(items: readonly (ReadItem | RecentItem)[]): ChainView {
  const entryOf = new Map<string, number>();
  // The exact ids this answer itself shows marked as outdated, from either
  // end of a link: an entry that carries `superseded_by`, and every id an
  // entry lists in `supersedes`; and the memory that superseded an entry, when
  // that entry's `current` is another one: it was superseded in turn, whether
  // or not it is on the page. A feed page is assembled from several
  // requests, so a correction written between two of them can leave an
  // earlier entry's `current` naming a memory that a later entry shows
  // superseded, or that a later entry (the correction) says it superseded;
  // core's lookup can race the same way inside one answer. Such a `current`
  // is not printed as the memory in force: the entry prints as it does
  // without one, and no successor the service did not send for that entry is
  // put in its place. Every entry still prints its own text.
  const outdated = new Set<string>();
  items.forEach((it, i) => {
    const id = wireId(it?.atom_id);
    if (id !== undefined && !entryOf.has(id)) entryOf.set(id, i + 1);
    const by = wireId(it?.superseded_by);
    if (id !== undefined && by !== undefined) outdated.add(id);
    for (const earlier of wireIds(it?.supersedes)) outdated.add(earlier);
    const named = usableCurrent(it);
    if (by !== undefined && named !== undefined && named.id !== by) outdated.add(by);
  });
  // Where each memory's text stands so far: the entry that printed it as a
  // memory in force, and the entry that printed it as its own text.
  const asCurrentAt = new Map<string, number>();
  const asOwnAt = new Map<string, number>();
  const current: (CurrentShown | undefined)[] = [];
  const textAt: (number | undefined)[] = [];
  items.forEach((it, i) => {
    const own = wireId(it?.atom_id);
    // Only a memory in force printed above stands in for an entry's own text,
    // and only for an entry that is not itself marked outdated: that entry IS
    // the current version, and the reference says so. An entry that carries
    // `superseded_by` prints its text, whatever an earlier `current` said.
    const live = wireId(it?.superseded_by) === undefined;
    textAt.push(own !== undefined && live ? asCurrentAt.get(own) : undefined);
    // The memory in force comes first in the entry, so it is placed first.
    const named = usableCurrent(it);
    const rev = named !== undefined && !outdated.has(named.id) ? named : undefined;
    if (rev === undefined) {
      current.push(undefined);
    } else {
      const at = asCurrentAt.get(rev.id) ?? asOwnAt.get(rev.id);
      current.push(at === undefined ? { rev } : { rev, at });
      if (at === undefined) asCurrentAt.set(rev.id, i + 1);
    }
    if (own !== undefined && textAt[i] === undefined && !asOwnAt.has(own)) {
      asOwnAt.set(own, i + 1);
    }
  });
  return { entryOf, current, textAt };
}

/** An id as printed, with the entry that holds that memory when it is an
 *  EARLIER entry of this answer (`k` is this entry's index). A later one is
 *  not named: a cap that cuts the end of a page could cut it, and every
 *  pointer on a page points up. */
function idRef(id: string, view: ChainView, k: number): string {
  const n = view.entryOf.get(id);
  return n !== undefined && n <= k ? `${printedId(id)} (entry ${n})` : printedId(id);
}

/** An entry's own text, or where it already stands. */
function ownText(item: ReadItem | RecentItem, view: ChainView, k: number): string {
  const at = view.textAt[k];
  return at === undefined
    ? (item?.content ?? "(empty)")
    : `(the current version; its text is shown at entry ${at})`;
}

/**
 * When an entry took effect in this memory: when it was saved (created_at),
 * printed like the entry's own saved date. Undefined for an entry without one.
 *
 * Never its event date (occurred_at). That is when the remembered thing
 * happened, and a correction of it was not true in between: "met Ada on the
 * 4th", saved on 1 December and corrected on the 20th to the 6th, was in force
 * from 1 to 20 December, not from the 4th to the 6th. Event dates stand beside
 * the text, labelled "happened" (entryDates). memory_history tells the same
 * times.
 */
function inForceSince(
  item: { created_at?: string } | undefined,
): { ms: number; text: string } | undefined {
  const created = parseAsUtc(item?.created_at);
  return created === null
    ? undefined
    : { ms: created, text: formatDateTag(item?.created_at).replace(/^ · /, "") };
}

/**
 * The sentence an outdated entry carries in place of a verdict: the time it
 * was in force, never that it is wrong. A reader asked about the past needs
 * the old text as the answer for its period, and "marked as outdated" read as
 * "wrong" (mnemoverse-benchmarks#154). `until` is how the period ended: the
 * current version's date, or a phrase when that date is not in the answer.
 * The start is left out when the entry has no date; both dates are left out
 * when they print alike, as for a correction within the same minute (an
 * import), and when the start is later than the end.
 */
function inForce(
  item: ReadItem | RecentItem,
  until: { date: { ms: number; text: string } | undefined; otherwise: string },
): string {
  const from = inForceSince(item);
  const end = until.date;
  if (from !== undefined && end !== undefined && (from.ms > end.ms || from.text === end.text)) {
    return `this entry was in force until ${until.otherwise}`;
  }
  return (
    "this entry was in force" +
    (from === undefined ? "" : ` from ${from.text}`) +
    ` until ${end === undefined ? until.otherwise : end.text}`
  );
}

/**
 * One entry of a read or a feed, around the line `own` its surface built:
 * the memory in force first when the entry is outdated and core sent it, then
 * the entry, its id, and the ids it superseded.
 *
 * The memory in force carries its own id on its line, `Current version (id:
 * …)`, the form memory_history's header names a revision in: a reader who used
 * that text rates that id, not the outdated entry's (memory_feedback says so).
 * So that id is printed as the wire sent it, as the `id:` line prints an
 * entry's own: memory_feedback sends the id it is given unchanged, and a
 * normalised one would name no memory.
 */
function chainedEntry(
  prefix: string,
  own: string,
  item: ReadItem | RecentItem,
  view: ChainView,
  k: number,
): string {
  const idLine = item?.atom_id ? `\n   id: ${item.atom_id}` : "";
  const supersedes = wireIds(item?.supersedes);
  const supersedesLine =
    supersedes.length > 0
      ? `\n   supersedes ${supersedes.map((id) => idRef(id, view, k)).join(", ")}`
      : "";
  const by = wireId(item?.superseded_by);
  const shown = view.current[k];
  if (by === undefined || shown === undefined) {
    return (
      prefix +
      own +
      idLine +
      (by === undefined
        ? ""
        : `\n   superseded by ${idRef(by, view, k)}: ${inForce(item, { date: undefined, otherwise: "that one was saved" })}`) +
      supersedesLine
    );
  }
  const { rev, at } = shown;
  const current = rev.id;
  // After one correction the entry that superseded this one IS the memory in
  // force; after several, `superseded_by` names the next one and `current` the
  // last, and both are said.
  const link =
    at === undefined
      ? rev.id === by
        ? `superseded by ${current}, the current version above`
        : `superseded by ${idRef(by, view, k)}; the current version above is ${current}`
      : rev.id === by
        ? `superseded by ${current}, the current version, whose text is shown at entry ${at}`
        : `superseded by ${idRef(by, view, k)}; the current version is ${current}, whose text is shown at entry ${at}`;
  // The end of the period: after one correction it is the current version's
  // date; after several the next entry's date is not in the answer, so the
  // next entry is named instead.
  const period =
    rev.id === by
      ? inForce(item, { date: inForceSince(rev), otherwise: "the current version superseded it" })
      : inForce(item, { date: undefined, otherwise: `${printedId(by)} superseded it` });
  const mark = `${link}; ${period}: ${own}`;
  if (at !== undefined) return prefix + mark + idLine + supersedesLine;
  const dates = entryDates(rev);
  // A tag here says that the memory in force lies elsewhere, so the default
  // domain is named too: on this line no tag means "the same domain", not
  // "general", as it does on an entry's own (formatDomainTag).
  const elsewhere = rev.domain !== undefined && rev.domain !== item?.domain;
  const tags =
    (!elsewhere ? "" : rev.domain === "general" ? ' @"general"' : formatDomainTag(rev.domain)) +
    formatAuthorTag(rev.provenance) +
    (dates ? ` · ${dates}` : "");
  return `${prefix}Current version (id: ${current})${tags}: ${rev.content}\n   ${mark}${idLine}${supersedesLine}`;
}

/**
 * The names the memories in force can print, as escape-legend candidates: a
 * domain tag and an author tag each go through `exactLiteral`, like the
 * entry's own. A candidate that is not on the page adds no legend
 * (withEscapeLegendAt checks the text), so every one can be passed.
 */
export function chainLegendNames(items: readonly (ReadItem | RecentItem)[]): string[] {
  return items.flatMap((it) => {
    const c: unknown = it?.current;
    if (typeof c !== "object" || c === null || Array.isArray(c)) return [];
    const rev = c as CurrentRevision;
    return [
      ...(typeof rev.domain === "string" ? [rev.domain] : []),
      rawAuthorName(rev.provenance),
    ];
  });
}

/** `current` in `structuredContent`: the item shape's names, and its text only
 *  where the answer does not already carry it (`at`). `memory_id` is the
 *  exact wire id, as on an item ({@link structuredItem}): the id to rate. */
function structuredCurrent({ rev, at }: CurrentShown): StructuredCurrent {
  const created = utcInstant(rev.created_at);
  const occurred = utcInstant(rev.occurred_at);
  const author = authorName(rev.provenance);
  return {
    memory_id: rev.id,
    ...(at === undefined ? { content: rev.content } : {}),
    ...(rev.domain === undefined ? {} : { domain: rev.domain }),
    ...(created !== null ? { created_at: created } : {}),
    ...(occurred !== null ? { occurred_at: occurred } : {}),
    ...(author ? { author } : {}),
  };
}

export interface StructuredCurrent {
  memory_id: string;
  content?: string;
  domain?: string;
  created_at?: string;
  occurred_at?: string;
  author?: string;
}

/**
 * {@link structuredItem} for memory_read and memory_list_recent, plus the
 * chain: `superseded_by` on an outdated item, `current` next to it when core
 * sent a usable one, and `supersedes` on an item that superseded others.
 *
 * On an outdated item with `current`, the two chain fields come FIRST in the
 * object. Key order means nothing to a parser, but a client that hands the
 * model `structuredContent` instead of the text (Claude Code does, see
 * `rooms_not_searched` in src/tools.ts) shows it the serialised object, and
 * there the memory in force should be read before the outdated text, as on
 * the page.
 *
 * `current.content` follows the page's once-per-answer rule, with one
 * difference: an item's own `content` is required, so a memory in force that
 * an earlier item's `current` already carries still carries its own text as
 * an item. Its text is then in the answer twice at most, never once per
 * outdated item.
 */
export function structuredChainItem(
  item: ReadItem | RecentItem,
  index: number,
  view: ChainView,
): ReturnType<typeof structuredItem> & {
  superseded_by?: string;
  current?: StructuredCurrent;
  supersedes?: string[];
} {
  const base = structuredItem(item);
  const supersedes = cleanIds(item?.supersedes);
  const tail = supersedes.length > 0 ? { supersedes } : {};
  const by = supersededById(item);
  if (by === undefined) return { ...base, ...tail };
  const shown = view.current[index];
  if (shown === undefined) return { ...base, superseded_by: by, ...tail };
  return { superseded_by: by, current: structuredCurrent(shown), ...base, ...tail };
}

/**
 * {@link structuredItem} plus `superseded_by` on a superseded revision, for
 * memory_history, whose revisions carry no `current` and whose `supersedes`
 * the history builds itself.
 */
export function structuredReadItem(item: ReadItem): ReturnType<typeof structuredItem> & {
  superseded_by?: string;
} {
  const by = supersededById(item);
  return {
    ...structuredItem(item),
    ...(by === undefined ? {} : { superseded_by: by }),
  };
}

/**
 * The `structuredContent` twin of {@link formatReadItem} (S4, structured-output
 * plan): the same item, shaped for memory_read's `outputSchema` instead of for
 * a line of text.
 *
 * PRECONDITION, enforced by the caller (src/tools.ts) before this is ever
 * invoked: `item.atom_id`, `item.content` and `item.domain` are all strings.
 * core's MemoryItemSchema sends all three on every item; a response that
 * doesn't is caught by the handler's item guard and answered with
 * `unreadableAnswerReply` before `structuredItem` is reached, so the casts
 * below are a documented precondition, not a runtime assumption made here.
 *
 * `content` is carried EXACTLY, uncapped and unnormalised (decision OD-11,
 * owner, 2026-09-23): unlike the text line, which goes through `capResult`
 * for the 25K-token result-size cap, `structuredContent` is not capped
 * anywhere else in this package either (memory_write's `reason` is the only
 * normalised structured field, and that's control/bidi/zero-width hygiene on
 * a diagnostic string, not a length cap on the memory itself); a client
 * reading structured data reads `content` as the stored memory, and a
 * silently shorter value there would be a different kind of lie than a
 * truncated text block with a notice at the end.
 */
export function structuredItem(item: ReadItem): {
  memory_id: string;
  content: string;
  domain: string;
  created_at?: string;
  occurred_at?: string;
  author?: string;
  concepts?: string[];
} {
  const author = authorName(item.provenance);
  const created = utcInstant(item.created_at);
  const occurred = utcInstant(item.occurred_at);
  const concepts = itemConcepts(item.concepts);
  return {
    memory_id: item.atom_id as string,
    content: item.content as string,
    domain: item.domain as string,
    // Carried exactly as stored, and only when there are some: the text's
    // quoted literals are one rendering of this array (#273).
    ...(concepts.length > 0 ? { concepts } : {}),
    // The rule the text already applies through formatDateTag: a value that
    // does not parse as a date is no creation instant, whatever its type, and
    // the field promises a UTC ISO-8601 instant. A value that states its
    // offset is carried as sent; an offset-less one (UTC by contract) is
    // re-emitted as the UTC instant the text renders, since a consumer
    // would otherwise read it as local time (src/time.ts, utcInstant).
    ...(created !== null ? { created_at: created } : {}),
    ...(occurred !== null ? { occurred_at: occurred } : {}),
    ...(author ? { author } : {}),
  };
}

/**
 * One memory_list_recent line — a feed entry, not a search hit: no
 * relevance, date leads because the feed is ORDERED by it: by the event date
 * first, when the entry has one. An entry marked as outdated, and one that
 * superseded others, carry the same links as on memory_read (CHAINS above);
 * `view` as there.
 */
export function formatRecentItem(item: RecentItem, index: number, view?: ChainView): string {
  const v = view ?? chainView([item]);
  const k = view ? index : 0;
  const dates = entryDates(item);
  const own = `${dates ? `[${dates}] ` : ""}${ownText(item, v, k)}${conceptsTag(
    item?.concepts,
  )}${formatDomainTag(item?.domain)}${formatAuthorTag(item?.provenance)}`;
  return chainedEntry(`${index + 1}. `, own, item, v, k);
}

/**
 * The shape of a continuation token this client is willing to pass on
 * (CN-032): the server-supplied cursor is opaque, so this is an allowlist
 * of bytes, not a format. One constant for BOTH surfaces, the text (below)
 * and `structuredContent.next_cursor` (src/tools.ts), so they cannot
 * disagree about which token is passable.
 */
export const CURSOR_RE = /^[A-Za-z0-9_=-]{1,512}$/;

/**
 * Full feed page: items newest-first + how to continue / that it's over.
 *
 * Returns the BODY only — no escape legend. The legend belongs to the final
 * answer, and the caller (src/index.ts) appends it AFTER capResult: appended
 * here it sat before the cap, which truncates from the end, so the one
 * sentence explaining that an escape like \u200b is ONE character was the
 * first thing cut from every page long enough to be capped (truth F6,
 * 2026-08-08). Once-per-answer still holds — withDomainEscapeLegend is
 * at-most-once by construction (src/names.ts).
 */
// `nextCursor` is typed loosely on purpose: it is a server-supplied wire
// value, and a number where a string was promised must fail the gate below
// rather than be coerced into it by the regex test (review, 2026-09-23).
//
// `timeBasis` is the basis the page was listed under. A cursor continues only
// that basis (core#991 answers the other one with a 400), so under "added" the
// hint names it; under the default the bare cursor already continues correctly.
/** The longest literal a concept core accepts (200 characters) can print as:
 * every character escaped as a surrogate pair (`\\uXXXX\\uXXXX`), plus the
 * quotes. A cap no accepted concept reaches, so it is always named. */
export const RECENT_CONCEPT_LITERAL_MAX = 200 * 12 + 2;

/** A concept named inside a sentence, printed exactly (src/names.ts): one line,
 * invisible and bidi characters escaped, so the caller can send it back. */
export function conceptLiteral(concept: string): string {
  return exactLiteral(concept, RECENT_CONCEPT_LITERAL_MAX)?.literal ?? "the concept you passed";
}

export function formatRecentPage(
  items: RecentItem[],
  nextCursor?: unknown,
  timeBasis?: "event" | "added",
  concept?: string,
  includeHistory?: boolean,
): string {
  // One view over the whole page, so a text stands once on it (see CHAINS).
  const view = chainView(items);
  const lines = items.map((it, i) => formatRecentItem(it, i, view));
  // Defense-in-depth (CN-032 posture): the cursor is server-supplied and
  // interpolated into instructional text — only echo it when it matches the
  // opaque urlsafe-base64 shape ours always has. Core mirrors the same regex on
  // its side, so a cursor that fails here is a contract violation, not a value.
  // The regex itself is UNCHANGED (#67 fixed what gets said when it fails,
  // not what it accepts).
  //
  // Three outcomes, not two (#67, fixed here — was a single `cursorOk`
  // boolean that conflated the last two): no cursor at all means the server
  // says there is nothing older; a cursor that fails the shape check above
  // means the server says there IS more but this client refuses to print an
  // untrusted-shaped token; only a cursor that passes it is an actual
  // continuation. The first two used to share one sentence —
  // could-not-render read exactly like does-not-exist, the same collision
  // 0.8.1 fixed everywhere else and recorded here as "Known and NOT fixed
  // here". The middle case now says entries exist and points at since/until
  // (already on memory_list_recent) as the way to keep going without the
  // token.
  let tail: string;
  if (nextCursor == null) {
    tail = `\n\n(end of feed — nothing older)`;
  } else if (typeof nextCursor === "string" && CURSOR_RE.test(nextCursor)) {
    // A cursor continues neither the basis, nor the concept, nor
    // include_history by itself (core's cursor is a time, an id and the
    // basis), so the line names each one the page was listed under.
    const carried = [
      ...(timeBasis === "added" ? [`time_basis: 'added'`] : []),
      ...(concept ? [`concept: ${conceptLiteral(concept)}`] : []),
      ...(includeHistory === true ? [`include_history: true`] : []),
    ];
    tail =
      `\n\nMore older entries exist — pass cursor: ${nextCursor}` +
      (carried.length ? ` with ${carried.join(" and ")}` : ``);
  } else {
    tail = `\n\nMore entries exist but the continuation token could not be displayed — narrow the window with since/until instead`;
  }
  return lines.join("\n\n") + tail;
}
