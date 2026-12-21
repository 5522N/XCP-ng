// composer.js: the Agent dock's composer: drafts per conversation, context chips and sends that say whether they arrived (Atlas
// phase 2 Task 11; spec §5.1 and §12, Codex review 001-02 and 001-03). The composer code and askAbout moved here from app.js.
//
// Drafts. Each conversation has its own draft { text, context chips, a pending send }, held in memory for this page (the truth) and
// written to localStorage through drafts.js (the persistence: 30 days, at most 50, one key "vmh-drafts"). The text is saved 300 ms
// after input, at once when the owner switches conversation (whatever the field holds then, so a value set by code is kept too) and
// when the page goes away (pagehide) with a save still due. Storage that throws (blocked, full) changes nothing but the line "draft not saved":
// the memory copy still serves this page, and sending still works (spec Review Focus 3). Sign-out empties everything first
// (clearDrafts, called by shell.js before the logout POST) and stops every later write, in this tab and, through a sign-out marker
// and the storage event, in every other open tab (final review C3; the marker is a stamp cleared at sign-in, Task 18 carry). Another
// tab's change to the stored drafts drops this tab's copies of conversations with no send of its own out, so a stale pending send is
// never written back over an accepted one; a pending send that storage refused to hold lives only here and is never dropped.
// Task 25 (Codex 005-05, ruling R5-E): kept messages are shared between tabs. Each has its own id; a draft holds the SET of kept
// messages and the ids already ended (drafts.js mergeKept, endKept). Every save first reads storage and takes its kept set and ended
// ids into this page's copy, and the store merges again as it writes, so a tab never erases a kept message another tab stored and
// never brings back one another tab discarded or restored. A storage event does the same for the open conversation and repaints:
// another tab's withdrawal or refusal shows here as the kept message (Send off, with its reason), its end as "Kept message ended in
// another tab", and its delivery (the stored `accepted` request id equal to the pending send that went) as "Added to conversation".
// Typing stays each tab's own: the text, the chips and the pending send are not merged.
// Final review 2 (A1, ST-1): a tab writes the draft's text and chips only when the owner changed them ON THIS PAGE since its last
// successful save (or since it loaded them): typing, Ask, Up, chip removal, Restore to draft or Edit, Send's clear (the draft's
// `dirty` mark, memory only). Every other write (settling a send, keeping or ending a kept message, the accepted marker, a rename
// followed from the fleet) carries the STORED text and chips along, never this page's copy: an untouched tab that settles another
// tab's send can no longer write the sent instruction back as the draft (where the next load would offer it to send again under a
// new request id). The field on show is not replaced by another tab's typing.
// Task 26 (Codex 007-01, 007-02, 007-03; rulings R7-A, R7-B; R7-A withdraws R5-E's last-writer-wins for the draft TEXT):
//   - What was accepted is said exactly. The accepted marker names the send (its words, chips and guests left out; drafts.js
//     sameDraft compares all three). A tab that learns another tab's send was accepted (a storage event, or its own lookup or Check
//     of a pending send it took from storage) compares its OWN draft: the same instruction → its field and chips clear in memory
//     ("Sent from another tab", the words in the line's description; Enter sends nothing; Up recalls it, and the line then reads
//     "Recalled · Send sends it again", R8-A; Up after this tab's OWN accepted send reads the same). Fix round 1 (ruling T26-C1):
//     so does a CLEAN draft, one not edited on this page since it was loaded or last cleared (`d.edited` false), whatever its text:
//     it is an inherited copy (a prefix of what the other tab went on to type, say). A draft EDITED here that differs → it is
//     kept and the line says "Not sent. Another tab sent “…”" (never "Added to conversation" beside it); an empty one → "Added to
//     conversation" when it showed that send, as before.
//   - Nobody's draft is lost silently. The stored draft carries a revision (`rev`, a random id: a counter would restart whenever an
//     emptied entry is removed, and two tabs counting from the same base would write the same number). A tab remembers the revision
//     whose CONTENT its field holds (`d.rev`: set at load, at its own write, and when its field equals what storage holds; never
//     just because it read storage). Before it writes its own text it re-reads storage: if the revision moved and the stored draft
//     is a different, non-empty one, that is a conflict: the stored draft is PARKED as one kept, unsent entry ("Unsent draft from
//     another tab": text, chips and guests left out; drafts.js parkDraft, deduplicated by signature) and this tab writes its own,
//     saying "Another tab's draft kept as unsent". At the parking cap nothing is overwritten: this tab's draft stays unsaved and the
//     line says so. A check before the write, not atomic: two truly simultaneous writes stay the disclosed residual R6-H. Texts and
//     guest contexts are never merged. A parked entry does not hold Send off (it is not a submitted instruction); Restore to draft
//     brings it back into an empty draft only (R5-D).
//   - Send clears the stored draft only when storage still holds this tab's own revision or exactly what was sent; another tab's
//     different draft stays stored.
//   - Up from the transcript (no structured provenance) leaves a generated-looking first line out VISIBLY: "Left out: “…”" above
//     the field, with "Put it back" (the line as plain text, no chips) (drafts.js recallSplit).
//
// Sends. A send POSTs the chips' "About:" line and the text (drafts.js wireText) with a request id made ONCE (crypto.randomUUID())
// and kept in the draft's pending send until it settles. Task 22 (Codex hypothesis 4): at Send the field clears to an empty NEXT
// draft (its chips too); the submitted message is shown read-only above the field (#sent-box: its state word and text) until it
// settles, so text typed meanwhile is only ever the next message and nothing already delivered can ride along in a later Send.
// Task 18 (Codex H1, ST-7): a send settles ONLY on the transcript entry its
// OWN request id maps to, as the agent reads it from pi-durable's submission record (the POST's reply { state, entry? }, or
// GET /api/conversations/<name>/requests/<id>; drafts.js sendOutcome). No text is ever compared: another tab's, the CLI's or MCP's
// message with the same words has another request id and settles nothing here, and an earlier accepted send of the same text
// cannot settle a later one. (The floor read before each POST and the one-entry-one-send ledger, which the text match needed, are
// gone with it.) The send's state belongs to the conversation it was sent to, never to the view on show (spec Review Focus 4).
// The bar's line (Task 22, the review's wording; the latest outcome always leads it):
//   sending   "Sending…": the POST is out; the send button is off.
//   queued    "Queued by agent · awaiting placement": the agent has the send but has not placed it in the transcript yet (the
//             conversation was busy). Check is offered (it reads this send's own request record), Retry is not (the agent has it).
//   accepted  "Added to conversation": the request id maps to an entry: in the POST's reply, in Check's answer, or in the lookup a
//             new user entry on the conversation's stream starts (one lookup at a time per conversation; whichever comes first: a
//             later failure of the same POST changes nothing). The submitted line goes; the field is untouched (the next draft).
//   unknown   "Delivery unknown · check status": the POST failed without an answer (network, a time-out, or a 5xx after which the
//             agent may have recorded it), or the page went away while it was out. Check (asks the agent for the request id) and
//             Retry (the SAME request id and the SAME stored text: pi-durable treats a repeated request id as the same submission,
//             so a send that did arrive is not recorded twice).
//   withdrawn "Withdrawn before delivery · draft kept": it ended before it was ever placed; a Retry with the same id could not
//             deliver it. The message is kept read-only (stored with the draft) and "Restore to draft" puts it back in the field, on the
//             owner's click only; the next Send makes a NEW request id.
//   refused   "Not sent: <reason> · draft kept": a 4xx, a definite refusal; kept and offered again as for withdrawn.
//             Task 25 (Codex 005 hypothesis 1, ruling R5-A): except a 401 on a RETRY. Every 4xx of the message route comes before the
//             agent's request store is read; all but 401 depend only on the message and the conversation, so a Retry that gets one
//             proves the first attempt got it too (not sent). A 401 depends on the sign-in, which can end between a send and its
//             Retry, so it says nothing about the first attempt: the send stays "Delivery unknown · check status" with the note
//             "not signed in: sign in, then Check" (the line reads "Delivery unknown · sign in, then Check", final review 2 C3), stored as it was, and Check (after signing in) settles it from the agent's record
//             of its own request id. A 4xx on a FIRST attempt, 401 included, is still a refusal.
// Ruling T22-K: a kept message is never dropped implicitly. While one is shown Send is off ("Edit or discard the kept message
// first"; final review 2, A3: once a next draft is typed, "Clear the field, or discard the kept one" leads the line,
// naming the two real ways out, and Send's and Edit's reasons say the same); its line has Edit (back into an EMPTY field, chips too) and Discard (gone,
// "Kept message discarded"); Enter on the read-only submitted line never sends. Ruling P5-C (extends T22-K): "Restore to draft"
// ("Send again" until Task 24, Codex 005's wording: it restores the field, and a further Send is needed) is off exactly like Edit
// while the draft is occupied, with the same stated reason, so it can never merge the kept message into another draft; on an empty
// draft it puts the kept message back (a new request id at the next Send). Task 24 (Codex 005-04, ruling R5-D): "occupied" is text,
// chips or guests left out past the cap (drafts.js occupiedWords), and the one reason names which ("… while the draft holds text and
// guests: clear the draft, or discard the kept message"); Edit and Restore to draft put back the kept message's OWN text and OWN chips, never merged with
// other chips (so the kept guest can never land among the guests left out past the cap). Send, when a removed chip, the guest check
// or a kept message holds it off, carries the reason as its accessible description (5e).
// A Check's result replaces the state's words ("Still queued by agent · awaiting placement", "Not found: …"), except a FAILED
// Check (5d, Codex review 005 evidence, Observation 8): the outcome still leads, the raw error follows it ("Delivery unknown ·
// check status · Check failed: <error>", "Queued by agent · awaiting placement · Check failed: <error>"), so the ellipsis cuts
// the error, never the outcome; the whole line is Check's description. While a send is out, queued or unknown the conversation takes no new send: Check or Retry the one
// already out (there is no "give up": the owner may Retry until the agent answers, which settles it either way).
//
// Context chips (Task 20, Codex 004-03; the kinds in drafts.js): a guest chip is keyed by its UUID end to end (the fleet's ticks,
// the Inspector's and the scene card's Ask pass { uuid, name }), and the About line names it with its full uuid. Two guests of one
// name are two chips, each marked "name shared by N guests". A chip whose uuid has left the fleet (destroyed, or replaced by a new
// guest under its name) is marked "removed" and is never re-pointed to the guest that now carries the name; while one is shown the
// draft cannot be sent (Send off, Enter refused) and the send line says why: the owner removes it first. Past CTX_MAX nothing is
// silent: the chip row's omission line names the guests left out ("Not included: sbx-alpha-03"; past 3 names, the first 3 and
// "and N more"; ruling P5-D), a tab stop whose accessible description lists them all, and the send line "20 of 23 guests included". The marks are judged against the
// fleet model when they are painted and again whenever a fleet read lands (model.js's "vmh:fleet" event); before the first read
// nothing is called removed. A guest renamed in Xen Orchestra keeps its chip (same uuid) and takes its new name.
//
// The field grows from 3 to 12 lines with its text (the rows attribute, no inline style), and never past a quarter of the window's
// height (C5); Up in an empty field recalls the last
// message the agent ACCEPTED in this conversation (this page's delivered sends and the user entries the stream brought; final
// review 2, D3: never an attempt that was withdrawn, refused, kept or discarded, which have their own controls). Task 24 (Codex 005-03, ruling
// R5-D): recall never brings back a generated "About:" line or a uuid from one. It restores the owner's own text; a send made from
// this page also gets its own chips back, rebuilt from their uuids, so the removed and replaced checks judge them like any chip; a
// message from the CLI, MCP or a reload's backlog recalls as its text alone (transcript text never makes chips). Up acts only on an
// unoccupied draft (the same rule as Restore to draft), so a recall is never merged with chips an Ask put there.
// Guest check (Task 24, Codex hypothesis 2, ruling R5-B): a draft with guest chips does not wait for some view to read the fleet.
// When the open draft gets guest chips (restored from storage, recalled, restored from a kept message, added by Ask) and no fleet
// answer of this page load is current (none yet, or the latest read failed: model.js vmsError), the composer asks for a fleet read
// itself (loadFleet shares one already in flight). While it is out Send is off ("checking guests…"); if it fails each unchecked chip
// says "not checked" and Send stays on, described as unable to check them (the uuid still travels in the About line, and the broker
// refuses a shared name on every change route); a good read applies the removed and replaced rules as before. Enter sends; Shift+Enter is a
// new line. Every string from the agent or the fleet (chip names, error texts) is inserted as text.
//
// Bundle ORDER (build-mockup.mjs): after chat (this module imports sendMessage, readOnlyLine, openConversation and
// currentConversation from it; ruling T9-c), before shell (which imports clearDrafts). chat.js reaches setComposerFor through
// hooks.setComposerFor, set here in initComposer, which app.js calls BEFORE initChat opens the first conversation.

import { $, h, api, ApiError, hooks } from "./core.js";
import { setDockMode } from "./dock.js";
import { onEntries } from "./chat-logic.js";
import { sendMessage, readOnlyLine, openConversation, currentConversation } from "./chat.js";
import { createDrafts, wireText, sendOutcome, DRAFT_KEY, askChip, chipKey, cleanChip, addChips, omissionLine, omittedWords, chipMark, typedOf, ownRecall, entryRecall, newerRecall, occupiedWords, mergeKept, endKept, visibleName, sameDraft, emptyDraft, newerMarker, parkDraft } from "./drafts.js";
import { fleet, loadFleet } from "./model.js";

/** The draft is written this long after the last input. */
const SAVE_MS = 300;
/** The field's height in lines: from MIN_ROWS (empty) to MAX_ROWS, then it scrolls. */
const MIN_ROWS = 3, MAX_ROWS = 12;
/** The send path's time limits (final review C1: TRI-1, ST-2; ruling FR-C1, opt-in per call). A POST that does not answer in
 *  POST_TIMEOUT_MS is "unknown" (Check, and Retry with the same request id, are offered: pi-durable records a request id once); a
 *  Check (or a stream-started lookup) that does not answer in CHECK_TIMEOUT_MS ends as "check failed: timed out…" with Check offered
 *  again (a lookup's failure only stays silent). So no send stays "sending" or "checking" for good. The POST asks wait_s 0 (the agent
 *  answers when it has the submission), so 30 s is long for a working agent. */
const POST_TIMEOUT_MS = 30_000, CHECK_TIMEOUT_MS = 15_000;

// Task 22 (Codex 004-06, the review's wording, adopted verbatim in the disposition): each line LEADS with the latest outcome, so a
// Check result replaces the earlier explanation instead of being appended where the ellipsis would cut it. The whole line is also
// the title of #send-line and the description (aria-describedby) of Check and Retry, so it is reachable by keyboard. (Restore to
// draft has its own description since pre-005, ruling P5-C: what it does, or why it is off.)
const LINES = {
	sending: "Sending…",
	queued: "Queued by agent · awaiting placement",
	stillQueued: "Still queued by agent · awaiting placement",
	accepted: "Added to conversation",
	unknown: "Delivery unknown · check status",
	checking: "Checking this send's request record…",
	notFound: "Not found: it has not arrived · Retry sends it again with the same request id",
	withdrawn: "Withdrawn before delivery · draft kept",
	keptBlocks: "Edit or discard the kept message first", // (ruling T22-K: why Send is off while a message is kept and the draft is empty)
	// Final review 2 (A3, UX-1): with the draft occupied too, Edit and Restore to draft are off as well, so "edit" and "send" are not
	// ways out; the two real ones are named: clear the draft (then restore the kept message), or discard the kept message. "the field"
	// when only text occupies it, "the draft" when chips or guests left out do (they are not in the field).
	// (the line: short enough for its two lines at the default dock, about 22 characters a line at 1440 px; Send's description, which
	// is not cut, says "the kept message" in full)
	keptBlocksOccupied: (what) => `Clear the ${clearWhat(what)}, or discard the kept one`,
	keptBlocksWhy: (what) => `Send is off: clear the ${clearWhat(what)}, or discard the kept message`,
	discarded: "Kept message discarded",
	endedElsewhere: "Kept message ended in another tab", // (Task 25: another tab discarded or restored it; it never comes back here)
	signIn: "not signed in: sign in, then Check", // (Task 25, ruling R5-A: a Retry's 401 leaves the send unknown)
	// Final review 2 (C3): with the sign-in note the line leads with the outcome and then the action that matters, short enough for
	// two lines of the default dock's bar (at 1440 px the line is about 160 px wide), and it may wrap, so it is seen without hovering.
	unknownSignIn: "Delivery unknown · sign in, then Check",
	// Task 24 (ruling R5-D, P5-C extended): Edit and Restore to draft are off for ONE reason, said the same way on both, naming what
	// occupies the draft (drafts.js occupiedWords: "text", "guests", "context", or several); Restore to draft's description says what
	// it does (Codex 005, adopted: it restores the field, and a further Send is needed).
	restoreOff: (what) => `Edit and Restore to draft are off while the draft holds ${what}: clear the ${clearWhat(what)}, or discard the kept message`,
	restoreWhat: "Put the kept message back into the field; press Send to send it as a new request",
	draftFailed: "draft not saved",
	removed: "remove the chip marked removed to send", // (Task 20: short, the line never wraps)
	// Task 24 (ruling R5-B): a draft with guest chips and no current fleet answer waits for the composer's own fleet read (Send off);
	// if that read fails the chips say "not checked" and Send stays on, saying so (the About line still carries each uuid).
	checkingGuests: "checking guests…",
	// (final review 2, T2: the reason names what is true: a read that FAILED, or none answered yet, e.g. skipped while the page was
	// hidden; never a failure that was not seen)
	notChecked: (failed) => `guests not checked: ${failed ? "the fleet read failed" : "no fleet read has answered yet"}`,
	notCheckedWhy: (failed) => `Send is on, but the guests could not be checked (${failed ? "the fleet read failed" : "no fleet read has answered yet"}): their uuids still go in the About line`,
	// Task 26 (R7-A, Codex 007-01): what another tab's accepted send means HERE. Each line fits two lines of the default dock's bar
	// (about 22 characters a line at 1440 px): the quoted words are cut (quoteShort) and the whole of them is in the line's title.
	sentElsewhere: "Sent from another tab",
	sentElsewhereFull: (t) => `Sent from another tab: “${t}”. This tab had no edits of its own, so its field was cleared and Enter sends nothing; Up recalls it`,
	// (Fix round 5, Codex 008-01, ruling R8-A: Up in a field settled by another tab's send puts the words back as an ordinary
	// unsent draft; the settlement's "Enter sends nothing" must go from every surface, and the line says what Send will now do)
	recalled: "Recalled · Send sends it again",
	recalledFull: "Recalled into this field: Send (or Enter) sends these words again as a new message, with a new request",
	notSent: (short) => `Not sent. Another tab sent ${short}`,
	notSentFull: (t) => `Not sent: this tab's draft differs from what another tab sent (“${t}”), so it was not sent; it stays here and Send sends it as a new request`,
	// (R7-A rule 3, Codex 007-02: a conflict this tab found at its save: the other tab's draft is kept, never replaced silently)
	parkedNotice: "Another tab's draft kept as unsent",
	parkedNoticeFull: "Another tab changed this draft while you edited here: its draft is kept above as an unsent draft from another tab, with its chips; Restore to draft brings it back once this draft is empty",
	// (a parked entry on show and nothing else to say: it does not hold Send off, so the way out with a draft here is to send or clear it)
	parkedIdle: "Unsent draft from another tab kept",
	parkedOccupied: "Send or clear yours to restore it",
	parkedFull: "An unsent draft from another tab is kept above. Restore to draft brings it back (text, chips and guests left out) into an empty draft: send or clear this draft first, or discard the kept one",
	restoreOffParked: (what) => `Restore to draft is off while the draft holds ${what}: send or clear it first, or discard the kept draft`,
	restoreParkedWhat: "Put the other tab's draft back into the field, with its chips and the guests it left out; press Send to send it",
	conflict: "Draft not saved: another tab changed it",
	conflictFull: (n) => `Not saved: another tab changed this draft while you edited here, and ${n} unsent drafts are already kept (the most kept). Both drafts stay where they are; discard a kept one and this draft is saved at your next change`,
	// Task 26 (R7-B, Codex 007-03): Up from the transcript left a line of the generated "About:" shape out, and says so
	leftOut: (short) => `Left out: ${short}`,
	leftOutFull: (t) => `Left out of the recalled message: “${t}” (the console may have written it: it has the shape of its own About line). Put it back inserts it as plain text, with no guest chips`,
};
/** Task 26: words quoted in a line, cut to `n` characters (newlines shown as ↵, format characters escaped visibly, final review
 *  2 C1), so the line keeps to its two lines; the whole text goes in the title. */
const quoteShort = (t, n = 14) => { const v = visibleName(String(t ?? "").replace(/\r?\n/g, " ↵ ")); return `“${v.length > n ? `${v.slice(0, n - 1).trimEnd()}…` : v}”`; };
const quoteFull = (t) => visibleName(String(t ?? "").replace(/\r?\n/g, " ↵ "));
/** Task 26 fix round 2: a revision no stored draft can carry (not a revision id's shape, and not null): a page holding it has no
 *  revision of what storage holds, so its next own write always compares as "moved" and parks a different stored draft. */
const NO_REV = "\u0000none";
/** Task 26: the kept messages that hold Send off (withdrawn or refused sends: ruling T22-K); a parked draft does not. */
const blockingKept = (d) => d.kept.filter((k) => k.why !== "parked");
/** Task 26: the kept entry on show: a send's kept message first (it holds Send off), else the oldest parked draft. */
const shownKeptOf = (d) => blockingKept(d)[0] ?? d.kept[0] ?? null;
/** Final review 2 (A3): what clearing an occupied draft means: "field" when only text occupies it, else "draft" (chips are not in
 *  the field). `what` is drafts.js occupiedWords' result. */
const clearWhat = (what) => (what === "text" ? "field" : "draft");
/** Task 22: the short state word of the submitted message's read-only line (above the field). */
const SENT_WORD = { sending: "sending", queued: "queued", unknown: "unknown", withdrawn: "withdrawn", refused: "not sent", parked: "other tab" };

/** The sign-out marker (final review C3: TRI-6, SEC-1): clearDrafts writes a stamp here ({ at, id }: its time and a fresh random
 *  id) before it removes the drafts, so OTHER open tabs (a storage event) stop writing drafts too, and a tab that missed the event
 *  still refuses to write. An ordinary removal of the drafts key (the last draft emptied) is not mistaken for a sign-out.
 *  Task 18 carry (final re-review, ruling FR-RR): the wall clock no longer decides. A page counts as signed out only when the marker
 *  holds a well-formed stamp that is NOT the value it held when this page started (START_MARKER): a stamp written since, whatever
 *  its time says, so a backwards clock step cannot make a fresh page think it is signed out, and a junk or stale value never stops
 *  a session's drafts or wipes a pending send's Check and Retry. Once seen, it holds for the page (stopWriting latches `closed`).
 *  The marker is cleared at sign-in: the page's first answered authenticated request (core.js hooks.signedIn) removes it while it
 *  still holds the start value, so the next sign-out's stamp is new to every page. */
const SIGNED_OUT_KEY = "vmh-signed-out";
/** A well-formed sign-out stamp (raw JSON text) → true. */
function isStamp(raw) {
	if (typeof raw !== "string") return false;
	try { const m = JSON.parse(raw); return !!m && typeof m === "object" && Number.isFinite(m.at) && typeof m.id === "string" && m.id.length >= 8; } catch { return false; }
}
/** The marker's value when this page started (null: none, or storage blocked); null again once sign-in has cleared it. */
let START_MARKER = (() => { try { return localStorage.getItem(SIGNED_OUT_KEY); } catch { return null; } })();
// localStorage is reached only inside these calls (its getter itself throws when site data is blocked); drafts.js catches.
const store = { getItem: (k) => localStorage.getItem(k), setItem: (k, v) => localStorage.setItem(k, v), removeItem: (k) => localStorage.removeItem(k) };
const drafts = createDrafts(store, () => Date.now());

/** conversation → { text, ctx, left, pending?, kept, ended, accepted? }: this page's copy of each draft (loaded from storage on first
 *  use). Task 25: `kept` is the list of kept messages (oldest first; the first is the one on show), `ended` the ended ids. */
const mem = new Map();
/** conversation → "accepted" (the last send was added to the conversation), "discarded" (the owner discarded a kept message:
 *  ruling T22-K), "ended" (Task 25: another tab discarded or restored the kept message on show), and since Task 26 "elsewhere"
 *  (another tab's send cleared this field), "notsent" (another tab sent something else; this draft stays), "parked" (another tab's
 *  draft kept as unsent) and "recalled" (Up put the last accepted instruction back: from "elsewhere", R8-A, or from this tab's own
 *  "accepted", atlas-composer fix), until the owner types again. A storage event that drops a non-open conversation's draft drops
 *  its outcome too (R8-B). (A refusal or a withdrawal is kept with the draft since Task 22: draft.kept.) */
const outcome = new Map();
/** Task 26: conversation → the words of another tab's accepted send, for the "elsewhere" and "notsent" outcomes (their lines). */
const elsewhereText = new Map();
/** Task 26: the request ids of the sends made on THIS page (send()), so an accepted marker this page wrote is never taken for
 *  another tab's send. A page that reloaded while its send was out holds it as any tab does (its field is empty then). */
const mine = new Set();
/** conversation → the request id of the POST out now. A pending send without one here is unknown. */
const inflight = new Map();
/** conversation → a Check in flight (true) or its result note (string). */
const checks = new Map();
/** conversation → the recall record Up brings back (Task 24, drafts.js ownRecall / entryRecall / newerRecall): { typed, ctx, entry?,
 *  own? }. Never a wire text: the owner's own text, and for a send made from this page its own chips (rebuilt and judged as chips). */
const lastSent = new Map();
/** Conversations whose pending send storage refused to hold (Task 18 carry, final re-review FR-RR): it lives only in this page's
 *  memory, so another tab's storage write must never drop it (that would lose Check and Retry and re-enable Send with a new id).
 *  Task 25: likewise a kept message storage refused to hold (the copy is kept; the kept set is still merged from storage). */
const unsaved = new Set();
/** conversation → a lookup of the pending send's request id started by the stream (Task 18): { again } while it runs (`again`: a
 *  newer user entry arrived meanwhile, so it asks once more when it ends). One at a time per conversation. */
const lookups = new Map();

let conv = null; // the conversation the composer writes to
let P = null, PLACEHOLDER = ""; // #prompt and its usual placeholder
let saveTimer = 0, saveConv = null; // the save due SAVE_MS after input, and its conversation
let saveFailed = false; // the last write was refused: "draft not saved"
let closed = false; // signed out: nothing is written any more

/** A stored pending send as this page takes it: one that was still "sending" when its page went away is unknown now; a queued one
 *  stays queued (the agent had it, and that is durable). */
const loaded = (p) => ({ ...p, state: p.state === "queued" ? "queued" : "unknown" });
/** A conversation's draft (this page's copy). */
function draftOf(c) {
	let d = mem.get(c);
	if (!d) {
		const s = drafts.get(c);
		d = s ? { text: s.text, ctx: s.ctx, left: s.left ?? [], rev: s.rev ?? null, ...(s.pending ? { pending: loaded(s.pending) } : {}), kept: s.kept ?? [], ended: s.ended ?? [], ...(s.accepted ? { accepted: s.accepted } : {}) }
			: { text: "", ctx: [], left: [], rev: null, kept: [], ended: [] };
		mem.set(c, d);
	}
	return d;
}
/** Was the console signed out (in any tab) since this page started? A well-formed stamp other than the start value (above); storage
 *  that throws: no. */
const signedOutBy = (raw) => raw !== null && raw !== START_MARKER && isStamp(raw);
function signedOutSince() {
	try { return signedOutBy(localStorage.getItem(SIGNED_OUT_KEY)); } catch { return false; }
}
/** Sign-in (core.js hooks.signedIn, the page's first answered authenticated request; runs once): a marker still holding the value
 *  it had at this page's start is stale (an earlier session's sign-out) and is removed. A marker written since is left alone. */
function onSignedIn() {
	hooks.signedIn = () => {};
	try { if (START_MARKER !== null && localStorage.getItem(SIGNED_OUT_KEY) === START_MARKER) localStorage.removeItem(SIGNED_OUT_KEY); } catch { /* blocked storage: nothing to clear */ }
	START_MARKER = null;
}
/**
 * Task 25 (Codex 005-05, ruling R5-E): take the stored kept set and ended ids (`stored`: the conversation's stored draft, or null)
 * into this page's draft `d` (drafts.js mergeKept: nothing kept here or there is lost unless it is ended; nothing ended comes back).
 * → { changed, ended }: `changed` when the kept set on this page changed; `ended` when a kept message this page held went because
 * another tab ended it (so the line can say so).
 */
function adoptKept(d, stored) {
	const before = d.kept.map((k) => k.id), m = mergeKept(d, stored ?? {});
	d.kept = m.kept; d.ended = m.ended;
	const after = new Set(m.kept.map((k) => k.id));
	return { changed: before.length !== after.size || before.some((id) => !after.has(id)), ended: before.some((id) => !after.has(id)) };
}
/** Write a conversation's draft now (and repaint the "draft not saved" line). Never after a sign-out, in this tab or another.
 *  Task 25: storage's kept set and ended ids are taken in first (adoptKept), so this page shows what it writes; the store merges
 *  again as it writes. The pending send is this page's own. Final review 2 (A1, ST-1): the text and chips are this page's own only
 *  while the owner changed them here since the last successful save (`d.dirty`); otherwise the stored text, chips and left-out
 *  guests are written back as they are (a missing entry = an empty draft, so a draft another tab emptied is never resurrected), with
 *  the fleet's renames applied to the stored chips. Clean again only once a write succeeded: a refused write keeps the owner's
 *  change to try again.
 *  Task 26 (R7-A, Codex 007-02): before this page writes its OWN text it compares the stored revision with the one whose content
 *  its field holds (`d.rev`). Moved, and the stored draft is another non-empty draft: a conflict. The stored draft is parked as one
 *  kept, unsent entry (drafts.js parkDraft: never twice, never empty) and the line says so ("parked"); at the parking cap nothing is
 *  written over it: this page's draft stays unsaved (dirty) and the line says why (`d.conflict`). Send's clear (`d.sendClear`, the
 *  draft that was sent) is never a conflict: it empties the stored draft only while storage holds this page's own revision or exactly
 *  what was sent, and otherwise leaves the other tab's draft stored. The revision moves only when the written content differs from
 *  the stored one. (A check before the write, not atomic: two truly simultaneous writes stay the residual R6-H.) */
function persist(c) {
	if (closed || c === null) return;
	if (signedOutSince()) { stopWriting(); return; }
	const d = draftOf(c), stored = drafts.get(c);
	adoptKept(d, stored);
	const sRev = stored?.rev ?? null, have = d.rev ?? null, sContent = stored ? { text: stored.text, ctx: stored.ctx, left: stored.left ?? [] } : null;
	let own = Boolean(d.dirty), refused = false;
	if (d.sendClear) own = sRev === have || sameDraft(sContent, d.sendClear); // (not this page's revision and not what was sent: leave it)
	else if (own && sRev !== have && !emptyDraft(sContent) && !sameDraft(sContent, d)) {
		const pk = parkDraft(d.kept, sContent, Date.now(), crypto.randomUUID());
		if (pk.parked) { d.kept = pk.kept; outcome.set(c, "parked"); }
		else if (pk.reason === "cap") { own = false; refused = true; }
		// ("duplicate": the stored draft is already kept, unsent: this page's own is written)
	}
	const text = own ? d.text : stored?.text ?? "", ctx = own ? d.ctx : renamed(stored?.ctx ?? []), left = own ? d.left ?? [] : stored?.left ?? [];
	// (the revision moves only when the content written differs from the stored content; a carried write keeps the stored one)
	const rev = own && !sameDraft(sContent, { text, ctx, left }) ? crypto.randomUUID() : sRev;
	saveFailed = !drafts.put(c, { text, ctx, left, at: Date.now(), ...(rev ? { rev } : {}), ...(d.pending ? { pending: d.pending } : {}), kept: d.kept, ended: d.ended, ...(d.accepted ? { accepted: d.accepted } : {}) });
	if (!saveFailed) {
		if (own) { d.rev = rev; d.dirty = false; d.conflict = false; }
		else if (refused) d.conflict = true; // (still dirty: written at the next change once the conflict can be kept)
		else if (!d.dirty && sameDraft(sContent, d)) d.rev = sRev; // (the field holds what storage holds: that revision is this page's)
		d.sendClear = null; // (Send's clear was decided: written, or the other tab's draft left stored)
	}
	// (Task 18 carry: a pending send storage refused lives only in this page's memory: onStorage never drops it; Task 25: nor a
	// kept message storage refused)
	if (saveFailed && (d.pending || d.kept.length)) unsaved.add(c); else unsaved.delete(c);
	paintState();
}
/** Write the save that is due, if any. */
function flushSave() {
	clearTimeout(saveTimer); saveTimer = 0;
	const c = saveConv; saveConv = null;
	if (c !== null) persist(c);
}
/** Save a conversation's draft SAVE_MS from now (a save due for another conversation is written first). */
function scheduleSave(c) {
	if (saveConv !== null && saveConv !== c) flushSave();
	clearTimeout(saveTimer); saveConv = c;
	saveTimer = setTimeout(flushSave, SAVE_MS);
}
/** The field's text into the open conversation's draft (also a value set by code, which fires no input event). A change marks the
 *  draft dirty (final review 2, A1: the owner changed it here, so the next save writes it). */
function syncField() {
	if (conv === null || !P || readOnlyLine(conv)) return;
	const d = draftOf(conv);
	if (d.text !== P.value) { d.text = P.value; d.dirty = true; d.edited = true; d.sendClear = null; } // (Task 26: typed after Send: the owner's own text)
}

// ---- chips against the fleet (Task 20) -----------------------------------------------------------------------------------------
/** Task 24 (ruling R5-B): the fleet read the composer waits on (its own request, or one already in flight that loadFleet shares),
 *  or null. Only a draft with guest chips and no current fleet answer asks for one (checkGuests); one attempt per trigger. */
let guestRead = null;
/** Is the fleet answer current: a VM list read on this page load answered and no later read failed (model.js vmsError)? */
const fleetCurrent = () => fleet.loadedAt > 0 && !fleet.vmsError;
/** The composer's fleet answer for chipMark: "current", "checking" (its read is out) or "unchecked" (none current, none out). */
const guestCheck = () => (fleetCurrent() ? "current" : guestRead ? "checking" : "unchecked");
/** What a chip says beside its name now (drafts.js chipMark over the fleet model's rows; "removed" only once the fleet was read;
 *  Task 24: "not checked" for a guest chip no current answer could judge). */
const markOf = (c) => chipMark(c, fleet.rows, fleet.loadedAt > 0, guestCheck());
/** Does a draft hold a guest chip (one with a uuid: the only kind the fleet can judge)? */
const hasGuest = (d) => d.ctx.some((c) => c.uuid);
/** Task 24: is Send held while the composer's fleet read is out ("checking guests…")? Only for a draft with guest chips. */
const checkingGuests = (d) => hasGuest(d) && guestCheck() === "checking";
/**
 * Task 24 (Codex hypothesis 2, ruling R5-B): a draft with guest chips does not wait for some view to read the fleet. When the open
 * conversation's draft has guest chips (restored from storage, recalled, restored from a kept message, or added by Ask) and no fleet
 * answer is current, ask for one: loadFleet() shares a read already in flight, so none is issued twice. Called at those points only,
 * never from a paint (a paint-driven retry would poll a failing agent). Nothing while the page is hidden (no requests while hidden):
 * becoming visible asks again. Its end repaints: a good answer judges the chips (removed, replaced) as today; a failed one leaves
 * them "not checked".
 */
function checkGuests(c) {
	if (c === null || c !== conv || readOnlyLine(c) || guestRead || fleetCurrent() || !hasGuest(draftOf(c))) return;
	if (document.visibilityState === "hidden") return;
	const me = loadFleet().catch(() => { /* recorded by model.js (vmsError, "vmh:fleet-failed"); the chips say "not checked" */ })
		.finally(() => { if (guestRead === me) guestRead = null; paintChips(); paintState(); });
	guestRead = me;
}
/** Does a draft hold a chip whose guest has left the fleet? Such a draft is not sent until the owner removes the chip. */
const hasRemoved = (d) => d.ctx.some((c) => markOf(c) === "removed");
/** A guest renamed in Xen Orchestra keeps its chip (the uuid) and takes its current name; a removed one keeps the name it had.
 *  → true when a name changed. The pending send's own chips are never touched (its text was fixed when it was sent). */
function followRenames(d) {
	const next = renamed(d.ctx), changed = next.some((c, i) => c !== d.ctx[i]);
	d.ctx = next;
	return changed; // (final review 2, A1: a rename followed from the fleet is not the owner's change: the draft is not marked dirty)
}
/** Chips `list` with each guest's current fleet name (a new array; an unchanged chip is the same object). */
function renamed(list) {
	return list.map((c) => {
		const r = c.uuid ? fleet.byUuid.get(c.uuid) : null;
		return !r || typeof r.name !== "string" || !r.name || r.name === c.name ? c : { ...c, name: r.name };
	});
}

// ---- state ---------------------------------------------------------------------------------------------------------------------
/** The send state of a conversation: "idle" | "sending" | "queued" | "accepted" | "unknown", or (Task 22) "withdrawn" | "refused":
 *  a submitted message that was not delivered and is kept, read-only, until the owner takes it back with Restore to draft. */
export function sendState(c) {
	const d = draftOf(c);
	if (d.pending) return inflight.get(c) === d.pending.request_id ? "sending" : d.pending.state === "queued" ? "queued" : "unknown";
	const k = blockingKept(d)[0];
	if (k) return k.why === "withdrawn" ? "withdrawn" : "refused";
	if (outcome.get(c) === "accepted") return "accepted";
	return d.kept.length ? "parked" : "idle"; // (Task 26: another tab's draft kept, unsent; it holds nothing off)
}
/** Task 22 (Codex hypothesis 4): the message a conversation's submitted line shows: the pending send, else a kept one (Task 25: the
 *  oldest kept message; the others follow one at a time as each is ended. Task 26: a send's kept message before a parked draft). */
const submittedOf = (d) => d.pending ?? shownKeptOf(d);

/** The bar's line for a state and a Check result `ck` (true: a Check is out; a string: its result), leading with the LATEST
 *  outcome (Task 22, Codex 004-06): a Check result replaces the state's explanation rather than being appended after it.
 *  → { text, full, wrap, bad }: Task 26: `full` is the line's whole text for its title (the quoted words in full), `wrap` lets one
 *  of the Task 26 lines take the bar's second line, `bad` gives it the warning colour. */
function lineFor(state, ck, d) {
	const one = (text, extra = {}) => ({ text, full: text, wrap: false, bad: false, ...extra });
	if (state === "sending") return one(LINES.sending);
	// (5d: a failed Check, "Check failed: <error>", FOLLOWS the outcome, which leads: the raw error may be long and the line is one
	// line cut by an ellipsis; the whole line is its title and Check's and Retry's description)
	if (state === "queued") return one(ck === true ? LINES.checking : ck === LINES.stillQueued ? ck : typeof ck === "string" ? `${LINES.queued} · ${ck}` : LINES.queued);
	if (state === "unknown") return one(ck === true ? LINES.checking : ck === LINES.notFound ? ck : ck === LINES.signIn ? LINES.unknownSignIn : typeof ck === "string" ? `${LINES.unknown} · ${ck}` : LINES.unknown);
	// (ruling T22-K: while a message is kept, a typed next draft cannot be sent; the reason leads, in visible text. Task 26: only a
	// send's kept message holds Send off; a parked draft from another tab does not)
	const bk = blockingKept(d)[0];
	let kept = bk ? (bk.why === "withdrawn" ? LINES.withdrawn : `Not sent: ${bk.note ?? "refused"} · draft kept`) : null;
	// (Task 25: two tabs may each have kept a message; one shows at a time and the line counts the others)
	const more = d.kept.length - 1;
	if (kept && more > 0) kept += ` · ${more} more kept message${more === 1 ? "" : "s"}`;
	// (the reason alone once the draft is occupied, Task 24: text, chips or guests left out; the kept line above the field still says
	// "withdrawn" or "not sent")
	if (kept) { const what = occupiedWords(d); return one(what ? LINES.keptBlocksOccupied(what) : kept); }
	// (Task 26: this page's draft could not be saved without overwriting another tab's: said until a save succeeds)
	if (d.conflict) return { text: LINES.conflict, full: LINES.conflictFull(d.kept.filter((k) => k.why === "parked").length), wrap: true, bad: true };
	// (atlas-composer fix, ruling R8-B, second guard: an outcome whose line says Send or Enter WILL send something ("recalled",
	// "notsent") is never shown over a draft with nothing to send (no text, no chips, no guests left out); the empty field's own line
	// shows instead. Outcomes that report a finished send ("Added to conversation", "Sent from another tab") stay true over an empty
	// field and are kept. The mirror case: "elsewhere" says Enter sends nothing, which is false over a draft that holds something, so
	// it is not shown then either; every path that fills the field already retires it, this only guards against one that does not.)
	const claimsSend = (x) => x === "recalled" || x === "notsent", raw = outcome.get(conv), empty = emptyDraft(d);
	const o = (claimsSend(raw) && empty) || (raw === "elsewhere" && !empty) ? undefined : raw;
	if (state === "accepted") return one(LINES.accepted);
	// (Task 26, R7-A: another tab's accepted send, said against THIS page's draft: the same one cleared, or a different one kept)
	if (o === "recalled") return { text: LINES.recalled, full: LINES.recalledFull, wrap: true, bad: false };
	if (o === "elsewhere") return { text: LINES.sentElsewhere, full: LINES.sentElsewhereFull(quoteFull(elsewhereText.get(conv))), wrap: true, bad: false };
	if (o === "notsent") return { text: LINES.notSent(quoteShort(elsewhereText.get(conv))), full: LINES.notSentFull(quoteFull(elsewhereText.get(conv))), wrap: true, bad: true };
	if (o === "parked") return { text: LINES.parkedNotice, full: LINES.parkedNoticeFull, wrap: true, bad: false };
	if (o === "discarded") return one(LINES.discarded);
	if (o === "ended") return one(LINES.endedElsewhere);
	// (Task 26: a parked draft on show and nothing newer to say: how to get it back; with a draft here, send or clear it first)
	if (d.kept.length) return { text: occupiedWords(d) ? LINES.parkedOccupied : LINES.parkedIdle, full: LINES.parkedFull, wrap: true, bad: false };
	return one("");
}

/** Paint the bar for the open conversation: the submitted message's line, the state line, Check, Retry and Restore to draft, "draft not
 *  saved", the send button. */
function paintState() {
	if (!P || conv === null) return;
	const state = sendState(conv), ro = Boolean(readOnlyLine(conv)), d = draftOf(conv);
	// (Task 20: a removed guest's chip blocks the send, with the reason as text; an Ask past the cap names what was left out.)
	const block = !ro && hasRemoved(d) ? LINES.removed : null;
	// (Task 24, ruling R5-B: while the composer's own fleet read is out, a guest draft waits ("checking guests…", Send off); if no
	// current answer could judge its chips, it says so and Send stays on)
	const hold = !ro && !block && checkingGuests(d) ? LINES.checkingGuests : null;
	const failedRead = Boolean(fleet.vmsError);
	const unchecked = !ro && !block && !hold && d.ctx.some((c) => markOf(c) === "not checked") ? LINES.notChecked(failedRead) : null;
	const omit = ro ? null : omissionLine(d.ctx.length, d.left?.length ?? 0);
	const form = $("#composer"), line = $("#send-line"), chk = $("#send-check"), rty = $("#send-retry"), again = $("#send-again"), dl = $("#draft-line"), hint = $("#composer-hint");
	form.dataset.send = state;
	const ck = checks.get(conv);
	// (Task 22: no send out (idle, accepted, withdrawn, refused): the outcome leads, then the DRAFT's own conditions; only those may
	// wrap the line (ruling T20-W). While a send is out the draft's conditions wait: Send is off anyway.)
	const out = !d.pending;
	const head = lineFor(state, ck, d);
	let text = head.text, full = head.full;
	if (out) { text = [text, block, hold, unchecked, omit].filter(Boolean).join(" · "); full = [full, block, hold, unchecked, omit].filter(Boolean).join(" · "); }
	// (final review D2, A11Y-2: #send-line and #draft-line are role="status": a text written again, even the same text, may be
	// read out again, so each is written only when it changes; persist() repaints after every debounced save.)
	if (line.textContent !== text) line.textContent = text;
	if (line.title !== full) line.title = full;
	// (fix round 1, Minor 1: when the line is cut (a Task 26 line whose quoted words or reasons are longer than its two lines), the whole
	// text is also an sr-only description of #send-line and of Send, so a keyboard or screen-reader user reaches every word, as
	// #recall-omit-full does for the left-out line)
	const lf = $("#send-line-full"), long = full !== text ? full : "";
	if (lf && lf.textContent !== long) lf.textContent = long;
	const ld = long ? "send-line-full" : null;
	if (ld) { if (line.getAttribute("aria-describedby") !== ld) line.setAttribute("aria-describedby", ld); } else if (line.hasAttribute("aria-describedby")) line.removeAttribute("aria-describedby");
	const sd = long ? "send-why send-line-full" : "send-why", sb = $("#send");
	if (sb && sb.getAttribute("aria-describedby") !== sd) sb.setAttribute("aria-describedby", sd); // (Task 22: the whole line on hover too; keyboard users get it through aria-describedby. Task 26: the quoted words in full)
	if (line.hidden !== !text) line.hidden = !text;
	// (fix round 1: only the draft's own line, a removed chip's reason or the omission, may wrap; send states stay one line, C5)
	// (T22-K: the kept message's reason may wrap too: no send is out, so the bar may take its second line, as for the draft's own)
	const keptWhy = Boolean(blockingKept(d).length && occupiedWords(d));
	// (final review 2, C3: the sign-in note after a Retry's 401 may wrap too: it is the one action the owner must take, and cut by the
	// ellipsis at the default dock width it was seen only on hover)
	line.classList.toggle("wrap", (out && Boolean(block || hold || unchecked || omit || keptWhy || head.wrap)) || (state === "unknown" && ck === LINES.signIn));
	line.classList.toggle("bad", state === "unknown" || state === "withdrawn" || state === "refused" || (typeof ck === "string" && ck !== LINES.stillQueued) || Boolean((block || unchecked) && out) || (out && head.bad));
	// (final review D5, A11Y-5: the focused element is read BEFORE the hides: Chrome moves the focus of an element that is hidden to
	// the body at once, so after the hide document.activeElement is already <body> and can no longer say which button had it.)
	const was = document.activeElement, had = was === chk || was === rty || was === again;
	chk.hidden = state !== "unknown" && state !== "queued";
	rty.hidden = state !== "unknown"; // (queued: the agent has it; a Retry would only name the same submission)
	again.hidden = ro || Boolean(d.pending) || !d.kept.length; // (Task 26: a parked draft is restored the same way)
	sendRowFocus(was, had, state, [chk, rty]);
	// (Task 22: while a Check is out Check and Retry are aria-disabled, not disabled: a disabled button drops the keyboard focus,
	// and Check must keep it so its result is read where the owner is; a click meanwhile does nothing, check() refuses it.)
	for (const b of [chk, rty]) { const v = ck === true ? "true" : "false"; if (b.getAttribute("aria-disabled") !== v) b.setAttribute("aria-disabled", v); }
	dl.hidden = !saveFailed || ro;
	if (dl.textContent !== LINES.draftFailed) dl.textContent = LINES.draftFailed;
	if (hint) hint.hidden = !line.hidden || !dl.hidden;
	// (ruling T22-K: a kept message is never dropped implicitly: Send is off while one is shown; Edit or Discard ends it)
	$("#send").disabled = ro || state === "sending" || state === "queued" || state === "unknown" || Boolean(block) || Boolean(hold) || blockingKept(d).length > 0;
	// (5e, Codex review 005 evidence, Observation 9: when a removed chip, the guest check (Task 24) or a kept message holds Send off,
	// its description says why, as the line does on screen; with unchecked guests Send is on and its description says they could not
	// be checked; empty otherwise, and while a send is out the line itself is the reason)
	const sw = $("#send-why"), why = ro || d.pending ? "" : block ? `Send is off: ${LINES.removed}` : hold ? `Send is off: ${LINES.checkingGuests}`
		: blockingKept(d).length ? (occupiedWords(d) ? LINES.keptBlocksWhy(occupiedWords(d)) : `Send is off: ${LINES.keptBlocks}`)
		: unchecked ? LINES.notCheckedWhy(failedRead) : "";
	if (sw && sw.textContent !== why) sw.textContent = why;
	paintSubmitted(ro ? null : submittedOf(d), state, d);
	paintOmit();
}

/**
 * Task 22 (Codex hypothesis 4): the submitted message, read-only, above the field: its state word and its text (the typed part;
 * the chips' About line is in the title). The field itself holds only the NEXT draft from the moment of Send, so nothing already
 * delivered can ride along in a later Send. Shown while a send is out (sending, queued, unknown) and while a withdrawn or refused
 * one is kept. It takes the field's first line (the field loses a row while it shows: grow), so the composer keeps ONE height
 * across the send states (final review C5, ruling T20-W). The text is a read-only input: one line, keyboard-focusable, its whole
 * text scrollable with the arrow keys and read out whole; line breaks shown as ↵.
 */
let boxShown = false;
/**
 * The send row's focus (final review D5, A11Y-5; fix/atlas-d5-retry-focus). A keyboard or screen-reader user who pressed Retry,
 * Check or Restore to draft must never be left on the page's body when a state change hides the button they are on (Chrome drops
 * the focus of a hidden element to <body> at once, and the owner loses their place). So when `was` (the element focused before the
 * paint's hides; `had`: it was one of the row's buttons) is now hidden, the focus is moved deliberately:
 *   - the send accepted: to the field (the next thing to do is write);
 *   - otherwise to the next control still on show in the row (`acts`: Check, Retry), e.g. Check while the send is queued;
 *   - none on show (a Retry's POST is out: "Sending…" hides both): to the field, and the place is remembered (`parkedAt`). When that
 *     send comes back unknown or queued (a Retry's 401, ruling R5-A, or another lost reply), the focus goes back to the button it
 *     came from (or the other one on show), but ONLY if it is still in the field, the field's text is unchanged, the
 *     conversation is the same and no click or key reached the field meanwhile (review Minor 1: its pointerdown and keydown clear
 *     `parkedAt`): an owner who started typing, clicked in the field or moved elsewhere meanwhile is never pulled away.
 * Wording, states and which buttons show are unchanged; this only decides where a dropped focus lands.
 */
let parkedAt = null; // { conv, id, value } while a Retry's POST is out with the focus parked in the field, else null
function sendRowFocus(was, had, state, acts) {
	const field = P ?? $("#prompt");
	if (had && was.hidden) {
		const next = state === "accepted" ? null : acts.find((b) => !b.hidden) ?? null;
		if (next) { next.focus({ preventScroll: true }); return; }
		field?.focus({ preventScroll: true });
		parkedAt = state === "sending" && conv !== null && field ? { conv, id: was.id, value: field.value } : null;
		return;
	}
	if (!parkedAt || state === "sending") return;
	const p = parkedAt; parkedAt = null;
	if (p.conv !== conv || !field || document.activeElement !== field || field.value !== p.value) return;
	const back = [acts.find((b) => b.id === p.id), ...acts].find((b) => b && !b.hidden);
	back?.focus({ preventScroll: true });
}
/** Task 25: the id of the kept message on show (its Edit, Restore to draft and Discard act on THIS one, even if a storage event
 *  changes the kept set between the paint and the click), or null. */
let shownKept = null;
function paintSubmitted(p, state, d) {
	const box = $("#sent-box"), word = $("#sent-state"), field = $("#sent-text");
	if (!box || !word || !field) return;
	const show = Boolean(p);
	// (final review D5, A11Y-5: read where the focus is BEFORE Edit and Discard may be hidden below: Chrome drops a hidden element's
	// focus to <body> at once, so a later read could no longer tell that it was in the box)
	const was = document.activeElement, had = box.contains(was);
	if (show) {
		// (Task 26: a kept entry's word is its own kind, whatever the bar's state: a parked draft can be on show beside "accepted")
		const w = d?.pending ? SENT_WORD[state] ?? state : SENT_WORD[p.why] ?? state;
		if (word.textContent !== w) word.textContent = w;
		// (final review 2, C1: format characters, a right-to-left override among them, are shown as visible escapes, never applied)
		const typed = typedOf(p), v = visibleName(typed.replace(/\r?\n/g, " ↵ ")), tt = visibleName(p.text);
		if (field.value !== v) field.value = v;
		if (field.title !== tt) field.title = tt;
	} else if (field.value) field.value = "";
	// Ruling T22-K: a KEPT message (withdrawn or refused) has Edit and Discard on its line. Edit is off (aria-disabled, so it keeps a
	// keyboard focus and its description is read) while the draft is occupied; the description says why.
	// Task 24 (ruling R5-D, P5-C extended): "occupied" is text, chips or guests left out past the cap (drafts.js occupiedWords), not
	// the text alone, so neither button can merge the kept message's chips into chips an Ask put on the draft; ONE reason for both,
	// naming what occupies it.
	const kept = Boolean(p && d && !d.pending), parked = kept && p.why === "parked";
	shownKept = kept ? p.id : null;
	const ed = $("#sent-edit"), ds = $("#sent-discard"), why = $("#sent-edit-why");
	// (Task 26: a parked draft is off for the same reason, worded for it: Send is on beside it, so sending this draft is a way out)
	const what = kept && d ? occupiedWords(d) : null, off = what ? (parked ? LINES.restoreOffParked(what) : LINES.restoreOff(what)) : "";
	if (ed) { ed.hidden = !kept; const v = what ? "true" : "false"; if (ed.getAttribute("aria-disabled") !== v) ed.setAttribute("aria-disabled", v); const t = off || (parked ? LINES.restoreParkedWhat : "Put the kept message and its chips back in the field"); if (ed.title !== t) ed.title = t; }
	if (why && why.textContent !== off) why.textContent = off;
	if (ds) ds.hidden = !kept;
	// Ruling P5-C: Restore to draft (Send again until Task 24) is off exactly like Edit while the draft is occupied (aria-disabled, so
	// it keeps a keyboard focus and its description is read; restoreKept() refuses a click or Enter meanwhile), with the same reason;
	// otherwise its description says what it does.
	const ag = $("#send-again"), agWhy = $("#send-again-why");
	const restoreWhat = parked ? LINES.restoreParkedWhat : LINES.restoreWhat;
	if (ag) { const v = what ? "true" : "false"; if (ag.getAttribute("aria-disabled") !== v) ag.setAttribute("aria-disabled", v); const t = off || restoreWhat; if (ag.title !== t) ag.title = t; }
	if (agWhy) { const t = kept ? off || restoreWhat : ""; if (agWhy.textContent !== t) agWhy.textContent = t; }
	// (Task 26: the read-only line names a parked draft for what it is; its title has the words as before)
	const lbl = parked ? "Unsent draft from another tab (read only)" : "Submitted message (read only)";
	if (field.getAttribute("aria-label") !== lbl) field.setAttribute("aria-label", lbl);
	if (box.hidden !== !show) box.hidden = !show;
	if (had && (!show || was.hidden)) P.focus({ preventScroll: true });
	if (boxShown !== show) { boxShown = show; grow(); }
}

/**
 * Task 26 (Codex 007-03, ruling R7-B): the line Up left out of a TRANSCRIPT recall (no structured provenance: drafts.js recallSplit),
 * shown above the field while the recalled draft is there: "Left out: “About: …”" (cut; the whole line and "the console may have
 * written it" in its description) and "Put it back". Memory only: a reload shows the stored draft without it. The line is
 * transcript text: shown as text with format characters escaped, never as markup.
 */
function paintOmit() {
	const box = $("#recall-omit"), txt = $("#recall-omit-text"), full = $("#recall-omit-full");
	if (!box || !txt || !full || conv === null) return;
	const d = draftOf(conv), show = Boolean(d.omit) && !readOnlyLine(conv);
	const t = show ? LINES.leftOut(quoteShort(d.omit, 24)) : "", f = show ? LINES.leftOutFull(quoteFull(d.omit)) : "";
	if (txt.textContent !== t) txt.textContent = t;
	if (txt.title !== f) txt.title = f;
	if (full.textContent !== f) full.textContent = f;
	const had = box.contains(document.activeElement);
	if (box.hidden !== !show) box.hidden = !show;
	if (had && !show) P?.focus({ preventScroll: true });
}
/** Task 26 (R7-B): "Put it back": the left-out line goes back at the top of the field as plain text (its own line), with no chip
 *  and no guest identity restored; the owner's change (saved as typing is). */
function putBack() {
	if (conv === null || !P || readOnlyLine(conv)) return;
	syncField();
	const d = draftOf(conv), line = d.omit;
	if (!line) return;
	d.text = P.value = P.value ? `${line}\n${P.value}` : line;
	d.omit = null; d.dirty = true; d.edited = true; d.sendClear = null;
	outcome.delete(conv);
	scheduleSave(conv); paintOmit(); paintState(); grow();
	P.focus({ preventScroll: true }); P.setSelectionRange(P.value.length, P.value.length);
}
/** The context chips of the open conversation, each with its remove button and its mark (Task 20: "name shared by N guests",
 *  "removed", "identity unknown"), then the omission line when an Ask named more guests than fit ("Not included: a, b, c and N
 *  more", ruling P5-D; a tab stop with the full list as its description). Names are set as text. */
function paintChips() {
	const row = $("#composer-ctx");
	if (!row || conv === null) return;
	const d = draftOf(conv), om = d.left?.length ?? 0, ow = omittedWords((d.left ?? []).map((c) => visibleName(c.name)));
	row.hidden = (!d.ctx.length && !om) || Boolean(readOnlyLine(conv));
	// (Task 20: a fleet read repaints the chips; one that changes nothing on show rebuilds nothing, so a keyboard focus on a × is
	// never dropped by a routine refresh. A real rebuild puts the focus back on the same chip's ×, or on the field if it went.)
	const sig = JSON.stringify([om, ow, d.ctx.map((c) => [chipKey(c), c.name, markOf(c)])]);
	if (row.dataset.sig === sig) return;
	row.dataset.sig = sig;
	const had = document.activeElement?.closest?.("#composer-ctx .ctx-chip")?.dataset.key ?? null;
	const hadOmit = document.activeElement?.classList?.contains("ctx-more") && row.contains(document.activeElement);
	const chip = (c) => {
		// (final review 2, C1: the name as the About line carries it: format characters escaped visibly, never applied)
		const mark = markOf(c), k = chipKey(c), name = visibleName(c.name), full = mark ? `${name} · ${mark}` : name;
		return h("span", { class: `ctx-chip${mark === "removed" ? " removed" : ""}`, "data-key": k, "data-uuid": c.uuid ?? null, "data-mark": mark ?? null },
			h("span", { class: "ctx-name", title: full, text: name }), // (title: A11Y-7, a long name is cut with an ellipsis)
			mark ? h("span", { class: "ctx-mark", text: ` · ${mark}` }) : null, // (never cut: it says what the name alone cannot)
			h("button", { type: "button", class: "ctx-x", "aria-label": `remove ${full} from the context`, title: `remove ${name}`, text: "×", onclick: () => removeChip(k) }));
	};
	row.replaceChildren(...(d.ctx.length || om ? [h("span", { class: "ctx-label", text: "about" })] : []), ...d.ctx.map(chip),
		// Ruling P5-D: the omission line names the left-out guests (as text), is a tab stop (reachable by keyboard without hover), and
		// its accessible description (a hidden span beside it) and title list them all.
		...(ow ? [h("span", { class: "ctx-more", tabindex: "0", role: "note", "aria-label": ow.short, "aria-describedby": "ctx-omit-full", title: ow.full, text: ow.short }),
			h("span", { class: "sr-only", id: "ctx-omit-full", text: ow.full })] : []));
	if (hadOmit) (row.querySelector(".ctx-more") ?? P)?.focus({ preventScroll: true });
	if (had !== null) {
		const x = [...row.querySelectorAll(".ctx-chip")].find((e) => e.dataset.key === had)?.querySelector(".ctx-x");
		(x ?? P)?.focus({ preventScroll: true });
	}
}
/** Remove the chip with this key (drafts.js chipKey). The last chip gone, the guests left out go too (nothing is left to send). */
function removeChip(k) {
	if (conv === null) return;
	const d = draftOf(conv);
	d.ctx = d.ctx.filter((x) => chipKey(x) !== k);
	if (!d.ctx.length) d.left = [];
	d.dirty = true; d.edited = true; // (A1: the owner's change)
	outcome.delete(conv);
	scheduleSave(conv); paintChips(); paintState();
	P.focus({ preventScroll: true });
}

/** The field's measuring copy: an unseen textarea of the same class and width (shell.css .composer-measure), so measuring the
 *  text never changes the live field's size, and the transcript above it (whose scroll place a shrink-then-grow could clamp)
 *  never moves while the owner types. */
let M = null;
/** Grow the field with its text: MIN_ROWS to MAX_ROWS lines (the rows attribute; no inline style on the field). A hidden field
 *  measures nothing and keeps its rows until it is shown and focused or typed in. */
function grow() {
	if (!P) return;
	// (Task 22: while the submitted line shows it stands in for the field's first row, so the field has one row fewer)
	const lift = boxShown ? 1 : 0;
	if (!P.value) { P.rows = MIN_ROWS - lift; return; }
	if (!P.clientWidth) return;
	if (!M) {
		M = h("textarea", { class: `${P.className} composer-measure`, rows: "1", tabindex: "-1", "aria-hidden": "true", disabled: true });
		P.after(M);
	}
	const cs = getComputedStyle(P);
	M.style.setProperty("width", cs.width); // (the CSSOM, allowed by the CSP; the copy is never seen)
	M.value = P.value;
	const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5;
	const pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
	const need = Math.ceil((M.scrollHeight - pad) / lh - 0.05);
	// Final review C5 (A11Y-12, Codex 003-05): the field never takes more than a quarter of the window's height (at least MIN_ROWS),
	// so on a short window or at 200 % zoom a long draft leaves the transcript usable room; past that the field scrolls.
	const cap = Math.max(MIN_ROWS, Math.min(MAX_ROWS, Math.floor((innerHeight * 0.25 - pad) / lh)));
	P.rows = Math.max(MIN_ROWS - lift, Math.min(cap - lift, need));
}

// ---- the open conversation -----------------------------------------------------------------------------------------------------
/**
 * Point the composer at a conversation (chat.js calls it through hooks.setComposerFor whenever one opens). The field's text is
 * kept in the conversation it was typed in (saved at once on a switch); the new conversation's draft, chips and send state are
 * shown. A read-only conversation (incident-*, explain-*) disables the field and the button, with its line as the placeholder.
 */
export function setComposerFor(name) {
	if (!P) return;
	syncField();
	// Leaving a conversation saves its draft at once (a save still due for it, or a value set by code that fired no input event).
	if (conv !== null && conv !== name) { if (saveConv === conv) flushSave(); else persist(conv); }
	conv = name;
	const line = readOnlyLine(name);
	P.disabled = Boolean(line);
	P.placeholder = line ?? PLACEHOLDER;
	P.value = line ? "" : draftOf(name).text;
	followRenames(draftOf(name));
	checkGuests(name); // (Task 24: a draft restored from storage with guest chips asks for its own fleet read)
	paintChips(); paintState(); grow();
}

// ---- sends ---------------------------------------------------------------------------------------------------------------------
// (typedOf, the typed part of a pending or kept message, moved to drafts.js in Task 24: recall and restore share it)

/** Send the open conversation's draft (Enter, the send button). Nothing happens while a send of it is out, queued or unknown. */
async function send() {
	const c = conv;
	if (c === null || readOnlyLine(c)) return;
	syncField();
	const d = draftOf(c);
	if (d.pending) { paintState(); return; } // one at a time: Check or Retry the one already out
	if (blockingKept(d).length) { paintState(); return; } // (ruling T22-K: never drops a kept message; Edit or Discard it first. Task 26: a parked draft does not hold it)
	// Task 20: never with a removed guest's chip (Enter reaches here even though the button is off); the line says why.
	followRenames(d);
	if (hasRemoved(d)) { paintChips(); paintState(); return; }
	// Task 24 (ruling R5-B): nor while the composer's fleet read is out ("checking guests…"); a failed read leaves Send on.
	if (checkingGuests(d)) { paintChips(); paintState(); return; }
	const text = d.text.trim(), ctx = d.ctx.map((x) => ({ ...x })), left = (d.left ?? []).map((x) => ({ ...x }));
	if (!text) return;
	outcome.delete(c); checks.delete(c);
	// (Task 26: the pending send keeps the guests left out past the cap and its own send time, so its accepted marker names exactly
	// what was sent and orders by when it was sent)
	d.pending = { request_id: crypto.randomUUID(), text: wireText(ctx, text), ctx, ...(left.length ? { left } : {}), at: Date.now(), state: "sending" };
	mine.add(d.pending.request_id);
	// Task 22 (Codex hypothesis 4): the field clears to an empty NEXT draft at once, chips and the left-out count with it (they
	// travel with the submitted message, shown read-only above the field). (A kept message never reaches here: ruling T22-K.)
	// Nothing typed from now on can be mistaken for, or sent again with, what was submitted.
	// (A1: the owner's change. Task 26, R7-A: written as Send's clear: the stored draft empties only while it is still this page's own
	// revision or exactly what was sent; another tab's different draft stays stored, persist)
	d.sendClear = { text, ctx, left };
	d.conflict = false; // (the conflicted draft is sent: its "not saved" line no longer applies)
	d.text = ""; d.ctx = []; d.left = []; d.dirty = false; d.edited = false; d.omit = null;
	if (c === conv) { P.value = ""; paintChips(); grow(); }
	// (final review 2, D3, Codex 006-03, the lead's ruling: Up recalls the last instruction the agent ACCEPTED, so nothing is recorded
	// here: accept() records it once delivered. A withdrawn, refused, kept or discarded attempt has its own controls (Edit, Restore to
	// draft, Discard) and is never offered by Up as well.)
	await post(c);
}

/** POST a conversation's pending send (a first send or a Retry: the same request id and text) and settle it from the answer.
 *  `again`: this POST is a Retry (Task 25, ruling R5-A: a 401 then says nothing about the first attempt). */
async function post(c, again = false) {
	const d = draftOf(c), p = d.pending;
	if (!p || inflight.has(c)) return;
	p.state = "sending"; inflight.set(c, p.request_id);
	persist(c); // stored with its request id BEFORE the POST: a reload while it is out shows it as unknown
	let failure = null, reply = null;
	try { reply = await sendMessage(p.text, { conv: c, requestId: p.request_id, timeoutMs: POST_TIMEOUT_MS }); }
	catch (e) { failure = e ?? new Error("failed"); }
	if (inflight.get(c) === p.request_id) inflight.delete(c);
	if (draftOf(c).pending?.request_id !== p.request_id) return; // settled meanwhile (a lookup found its entry)
	// Task 18: the agent answered; its reply says what became of THIS request id (accepted only with its entry).
	if (!failure) { settleFrom(c, p, reply); return; }
	if (failure instanceof ApiError && failure.status === 401 && again) {
		// Task 25 (Codex 005 hypothesis 1, ruling R5-A): a Retry's 401 is the sign-in, not this message: the first attempt may have
		// been recorded before the session ended. The send stays unknown, stored as it was (the same request id and text); Check,
		// once signed in, settles it from the agent's own record of that id. Never "not sent", never a new request id.
		p.state = "unknown";
		checks.set(c, LINES.signIn);
	} else if (failure instanceof ApiError && failure.status >= 400 && failure.status < 500) {
		// The agent answered and refused it: definitely not recorded (a first attempt's 4xx, or a Retry's 400, 403, 404 or 413,
		// which depend only on the message and the conversation, so the first attempt got the same answer). Task 22: the submitted
		// message is kept (read-only, with the reason) and Restore to draft puts it back in the field; a later send of it gets a new
		// request id. Task 25: a kept message has its own id (and its source request id, so a copy another tab made is one).
		delete d.pending;
		keepMessage(d, p, "refused", String(failure.message).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200));
	} else p.state = "unknown";
	persist(c);
}

/** A conversation's pending send arrived (as transcript entry `entry`): the submitted line goes and the bar says "Added to
 *  conversation". The field and its chips are the NEXT draft since Send (Task 22) and are left exactly as they are. Up's record
 *  takes the send's typed text and own chips with its entry id (Task 24), whichever of this reply and the stream's echo came first. */
function accept(c, entry) {
	const d = draftOf(c), p = d.pending;
	if (!p) return;
	if (inflight.get(c) === p.request_id) inflight.delete(c);
	delete d.pending;
	checks.delete(c);
	// (Task 25: stored, so another tab holding the same pending send can say "Added to conversation". Task 26, item 1: the marker
	// names what was sent (the typed words, the chips, the guests left out) and its send time; the newer of two markers stands)
	const m = { rid: p.request_id, at: Number.isFinite(p.at) ? p.at : Date.now(), text: typedOf(p), ctx: p.ctx.map((x) => ({ ...x })), left: (p.left ?? []).map((x) => ({ ...x })), ...(Number.isSafeInteger(entry) && entry > 0 ? { entry } : {}) };
	const newer = newerMarker(d.accepted ?? null, m) === m;
	d.accepted = newerMarker(d.accepted ?? null, m);
	endSentParked(d, m); // (Task 26: a parked copy of exactly this instruction is delivered now: never offered again)
	// (Task 25: "delivered" ends too: a kept copy of this request id, which another tab may hold after refusing an earlier attempt of
	// it, ends in every tab, so the delivered instruction is never offered to send again)
	d.ended = endKept(d, p.request_id).ended; d.kept = d.kept.filter((k) => k.rid !== p.request_id);
	lastSent.set(c, newerRecall(lastSent.get(c), ownRecall(p, entry)));
	// (Task 26, R7-A: a send made on another page (this page took it from storage and its lookup or Check settled it) is said against
	// THIS page's draft, exactly as a storage event would say it)
	// (fix round 1, Minor 2: an older send that settles late never speaks over the newer accepted send, as onStorage's rule; its
	// submitted line goes, and an empty draft that showed it says it was added)
	if (mine.has(p.request_id)) outcome.set(c, "accepted");
	else if (newer) acceptedElsewhere(c, d, m, p.request_id);
	else if (emptyDraft(d)) outcome.set(c, "accepted");
	persist(c);
}
/** Task 26 (R7-A): an accepted send `m` (a marker with its words) ends every PARKED entry holding exactly that instruction
 *  (drafts.js sameDraft: words, chips, guests left out), in this page and, through `ended`, in every tab: a delivered instruction is
 *  never offered again as an unsent draft from another tab (Restore, then Send, would send it twice). A marker without words ends
 *  nothing. */
function endSentParked(d, m) {
	if (typeof m?.text !== "string") return;
	for (const k of d.kept.filter((x) => x.why === "parked" && sameDraft({ text: typedOf(x), ctx: x.ctx, left: x.left }, m))) endOne(d, k.id);
}
/**
 * Task 26 (R7-A rules 1 and 2, Codex 007-01): another tab's send `m` (an accepted marker) was accepted; say what that means for THIS
 * page's draft `d` of conversation `c`. `had`: the request id of the pending send this page showed (taken from storage), or null.
 *   - Up recalls it (R6-U: the last accepted instruction), with its own chips (cleanChip: judged like any chip).
 *   - The same draft (drafts.js sameDraft: text, chips and guests left out), or (fix round 1, ruling T26-C1) a CLEAN draft (`d.edited`
 *     false: not edited on this page since it was loaded from storage or last cleared, so an inherited copy, whatever its text): the
 *     field and chips clear IN MEMORY ONLY (this page
 *     writes nothing: storage may hold a next draft another tab typed since); a save still due is dropped; "Sent from another tab".
 *     Enter then sends nothing. (The comparison is of the draft's content: one the owner typed here identically is the same
 *     instruction, already sent.)
 *   - A different draft EDITED here (text, chips or guests left out): kept as it is; "Not sent. Another tab sent “…”"; Send stays on.
 *   - An empty draft: "Added to conversation" when this page showed that very send (as Task 25), else nothing to say.
 * A marker stored before Task 26 names no words: then only the Task 25 rule applies.
 */
function acceptedElsewhere(c, d, m, had) {
	if (c === conv) syncField();
	endSentParked(d, m);
	if (typeof m.text === "string") lastSent.set(c, newerRecall(lastSent.get(c), { typed: m.text, ctx: (m.ctx ?? []).map(cleanChip).filter(Boolean), own: true, ...(m.entry ? { entry: m.entry } : {}) }));
	if (typeof m.text !== "string" || emptyDraft(d)) { if (had === m.rid) outcome.set(c, "accepted"); return; }
	elsewhereText.set(c, m.text);
	// (fix round 1, ruling T26-C1: a CLEAN draft, not edited on this page since it was loaded or last cleared, is an inherited copy of
	// the shared draft (a prefix, say, of what the other tab went on to type) and follows the settlement whatever its text; only a
	// draft EDITED here that differs from the send is "Not sent")
	if (d.edited && !sameDraft(d, m)) { outcome.set(c, "notsent"); return; }
	d.text = ""; d.ctx = []; d.left = []; d.dirty = false; d.edited = false; d.sendClear = null; d.omit = null;
	if (saveConv === c) { clearTimeout(saveTimer); saveTimer = 0; saveConv = null; }
	const st = drafts.get(c);
	// (fix round 2: the empty field now holds what storage holds only when storage is empty too, or holds exactly the sent draft (which
	// may be overwritten: it was delivered). Otherwise storage still holds ANOTHER draft, for instance this page's own unsent one, which
	// the line no longer shows: this page then holds no revision of it (NO_REV, equal to no stored revision, null included), so its next
	// write takes the conflict path and parks that draft as an unsent entry instead of overwriting it silently.)
	d.rev = emptyDraft(st) || sameDraft(st, m) ? st?.rev ?? null : NO_REV;
	outcome.set(c, "elsewhere");
	if (c === conv && P) { P.value = ""; paintChips(); grow(); }
}

/** A send the agent reports withdrawn (ended before it was ever placed): not delivered, and its request id cannot deliver it.
 *  Task 22: the pending send goes; its text and chips are kept read-only ("Withdrawn before delivery · draft kept", stored with
 *  the draft) until the owner presses Restore to draft (or Edit), which puts them in the field for a NEW request (a new id at the
 *  next Send). */
function withdraw(c) {
	const d = draftOf(c), p = d.pending;
	if (!p) return;
	if (inflight.get(c) === p.request_id) inflight.delete(c);
	delete d.pending;
	keepMessage(d, p, "withdrawn");
	checks.delete(c);
	persist(c);
}
/** Task 25: keep pending send `p` of draft `d` as a kept message ("withdrawn" or "refused", with `note`): its OWN new id (never the
 *  request id), its source request id and the time. A kept message of the same source request id already here (another tab kept it
 *  first and this page took it from storage) is not doubled. */
function keepMessage(d, p, why, note) {
	if (d.kept.some((k) => k.rid === p.request_id)) return;
	d.kept = [...d.kept, { id: crypto.randomUUID(), rid: p.request_id, at: Date.now(), text: p.text, ctx: p.ctx, why, ...(note ? { note } : {}) }];
}
/** Task 25: end kept message `id` of draft `d` (drafts.js endKept: it leaves the set; its id and source request id are ended, so no
 *  tab's copy of it comes back). */
function endOne(d, id) { const e = endKept(d, id); d.kept = e.kept; d.ended = e.ended; }
/** Discard (ruling T22-K): the explicit removal of the kept message on show (Task 25: by its id); the line then says "Kept message
 *  discarded". The kept set is read from storage first, so a message another tab already ended is not acted on twice. */
function discardKept(c, id) {
	const d = draftOf(c);
	if (d.pending) return;
	adoptKept(d, drafts.get(c));
	if (!d.kept.some((k) => k.id === id)) { paintState(); return; } // (ended meanwhile, in another tab: nothing to discard)
	endOne(d, id);
	outcome.set(c, "discarded");
	persist(c);
	if (c === conv) P.focus({ preventScroll: true });
}
/**
 * Restore to draft ("Send again" until Task 24) and Edit (ruling T22-K): a withdrawn or refused message back into the field, on the
 * owner's click only, which ends the kept state. It is never sent from here: the owner reads it and presses Send, which makes a NEW
 * request id. Ruling P5-C, extended by R5-D (Codex 005-04): only into an UNOCCUPIED draft (no text, no chips, no guests left out:
 * drafts.js occupiedWords); otherwise it does nothing (both buttons are aria-disabled and say why), so a kept message is never merged
 * with another draft's text or chips (one Send would carry two instructions, or the kept guest could land among the guests left out
 * past the cap). On an empty draft the field takes the kept message's OWN text (no generated About line) and its OWN chips, nothing
 * else. Task 25: it restores the kept message on show by ITS id (`id`) and ends that id, so no other tab can restore or keep it
 * again; when the kept set changed under it (another tab ended or added one), it only repaints and the owner sees the new state first.
 */
function restoreKept(c, id) {
	const d = draftOf(c);
	if (d.pending || c !== conv) return;
	syncField();
	// (Task 25: the kept set is read from storage first: a message another tab already ended is never restored here)
	if (adoptKept(d, drafts.get(c)).changed) { paintState(); return; }
	const k = d.kept.find((x) => x.id === id);
	if (!k) { paintState(); return; }
	if (occupiedWords(d)) { paintState(); return; }
	// (final review 2, T1 and D2: the kept message carries its chips, so exactly the line wireText wrote for them goes (typedOf); the
	// owner's own text, an "About: …" line they typed included, comes back exactly as typed)
	d.text = typedOf(k);
	// (Task 26: a parked draft brings back the guests it left out past the cap too: its omission state intact)
	d.ctx = k.ctx.map((x) => ({ ...x })); d.left = k.why === "parked" ? (k.left ?? []).map((x) => ({ ...x })) : []; d.dirty = true; d.edited = true; d.omit = null; // (A1: the owner's change)
	endOne(d, id); // (Task 25: ended in every tab; the owner's next Send makes a new request id)
	outcome.delete(c);
	P.value = d.text;
	followRenames(d); checkGuests(c); // (Task 24: restored guest chips are judged like any chip, with a fleet read if none is current)
	// (Task 25: written AT ONCE, not after the 300 ms save delay: until the ended id is in storage, another tab could still restore the
	// same kept message, and a hidden tab's timers may run much later)
	persist(c); paintChips(); paintState(); grow(); // (a save still due later writes the same again: harmless)
	P.focus({ preventScroll: true }); P.setSelectionRange(P.value.length, P.value.length);
}
/**
 * Settle pending send `p` of conversation `c` from the agent's record of its OWN request id (`view`: the POST's reply, Check's or a
 * lookup's answer; drafts.js sendOutcome). → the outcome. "accepted" settles it; "queued" marks it queued; "withdrawn" refuses it;
 * "unknown" makes it unknown, except that a stream lookup's "unknown" leaves a queued send queued (its answer may be older than
 * the admission). Check's answer is `firm` (no POST is out while Check runs): there "unknown" also demotes a queued send, so a send
 * whose record the agent no longer has (a reset or restored agent volume) gets Retry back instead of staying queued with no way
 * out. Nothing happens when `p` is no longer the conversation's pending send (settled meanwhile).
 */
function settleFrom(c, p, view, firm = false) {
	const out = sendOutcome(view);
	if (draftOf(c).pending?.request_id !== p.request_id) return out;
	if (out === "accepted") accept(c, view?.entry);
	else if (out === "withdrawn") withdraw(c);
	else if (out === "queued" || (p.state === "queued" && !firm)) { p.state = "queued"; persist(c); }
	else { p.state = "unknown"; persist(c); }
	return out;
}
/** Ask the agent what became of a pending send's request id (GET …/requests/<id>; CHECK_TIMEOUT_MS). A conversation the agent
 *  does not know (404) has not got it: unknown. Other failures reject. */
async function lookup(c, p) {
	try { return await api(`/api/conversations/${encodeURIComponent(c)}/requests/${encodeURIComponent(p.request_id)}`, { timeoutMs: CHECK_TIMEOUT_MS }); }
	catch (e) { if (e instanceof ApiError && e.status === 404) return { state: "unknown" }; throw e; }
}

/** Check: ask the agent for the send's own request id. Its entry → accepted; queued → "still queued"; withdrawn → not sent; not
 *  known → the line says so and Retry stays offered. */
async function check(c) {
	const p = draftOf(c).pending;
	if (!p || inflight.has(c) || checks.get(c) === true) return;
	checks.set(c, true); paintState();
	let view = null, err = null;
	try { view = await lookup(c, p); }
	catch (e) { err = String(e?.message ?? e).replace(/[\u0000-\u001f\u007f]/g, " "); }
	if (draftOf(c).pending?.request_id !== p.request_id) { checks.delete(c); if (c === conv) paintState(); return; } // settled meanwhile
	if (err) { checks.set(c, `Check failed: ${err}`); if (c === conv) paintState(); return; }
	const out = settleFrom(c, p, view, true);
	if (out === "accepted" || out === "withdrawn") return; // (accept and withdraw repaint through persist)
	checks.set(c, out === "queued" ? LINES.stillQueued : LINES.notFound);
	if (c === conv) paintState();
}

/** A new user entry reached conversation `c`'s stream while a send is pending: ask the agent once whether the send's request id
 *  now maps to an entry (one lookup at a time; a newer entry during one asks again when it ends). Never settles by the entry's
 *  text; a failed lookup changes nothing (Check stays offered). */
async function lookupFromStream(c) {
	const run = lookups.get(c);
	if (run) { run.again = true; return; }
	const me = { again: false };
	lookups.set(c, me);
	try {
		do {
			me.again = false;
			const p = draftOf(c).pending;
			if (!p) break;
			let view = null;
			try { view = await lookup(c, p); } catch { break; }
			if (draftOf(c).pending?.request_id !== p.request_id) continue; // settled or replaced meanwhile: done, unless a newer entry asked again
			const out = settleFrom(c, p, view);
			if (out === "accepted" || out === "withdrawn") break;
		} while (me.again);
	} finally { if (lookups.get(c) === me) lookups.delete(c); }
}

/** Retry: the same request id and text again (Task 25: marked as a Retry, so a 401 leaves it unknown). */
function retry(c) {
	if (!draftOf(c).pending || inflight.has(c)) return;
	checks.delete(c);
	post(c, true);
}

/**
 * A transcript entry of conversation `c` that chat.js has just shown (or kept for its view): remember the last user message (Up).
 * chat.js tells the subscribers (chat-logic onEntries) only once per id, so a reconnect's replay does nothing here either. Whether a
 * user entry settles a pending send is asked of the agent by the send's request id (lookupFromStream, once per batch), never judged
 * from the entry's text. Task 24 (Codex 005-03, ruling R5-D): an entry is recalled as its text WITHOUT any leading About line and
 * with no chips (the CLI's, MCP's, another tab's, or a reload's backlog: transcript text never mints chips); the echo of this page's
 * own send keeps the own record with its chips (drafts.js newerRecall, by entry id).
 */
export function noteUserEntry(c, e) {
	if (e?.role === "user" && e.kind !== "pi.compaction" && typeof e.text === "string") lastSent.set(c, newerRecall(lastSent.get(c), entryRecall(e)));
}
/** A batch of new entries of conversation `c` (chat-logic onEntries): note each, and when the batch holds a user entry while a send
 *  of `c` is pending, start one lookup of that send's request id. */
function onNewEntries(c, list) {
	let user = false;
	for (const e of list) { noteUserEntry(c, e); if (e?.role === "user" && e.kind !== "pi.compaction") user = true; }
	if (user && draftOf(c).pending) lookupFromStream(c);
}

// ---- askAbout (fleet selection bar, inspector, the 3D card, incident reports, explanations) ---------------------------------------
/**
 * Add these guests (`{ uuid, name }`, Task 20) or scopes (a plain string such as "the host": an incident's or explanation's words,
 * no guest identity) as context chips of the draft, show the Agent pane and focus the field; `text`, when given, goes into the field
 * after what is there. From a read-only conversation the question goes to ops. Never sends: the owner reads it and sends it (the
 * chips become the message's first line, "About: web-01 (uuid …), the host"). One chip per guest (two guests sharing a name are
 * two); past CTX_MAX the guests left out are counted and shown, never dropped silently.
 */
export function askAbout(names, text) {
	const list = Array.isArray(names) ? names.map(askChip).filter(Boolean) : [];
	if (!list.length || !P) return;
	setDockMode("agent");
	// I4: a read-only conversation (incident-*, explain-*) has a disabled composer: the question goes to ops instead. Judged by the
	// composer itself (what the owner sees) as well as by the open conversation's name.
	if (P.disabled || readOnlyLine(currentConversation())) openConversation("ops");
	const c = conv, d = draftOf(c);
	followRenames(d);
	const add = addChips(d.ctx, list, d.left); // (fix round 1: the guests left out earlier stay counted across later Asks)
	d.ctx = add.ctx; d.left = add.left; d.dirty = true; d.edited = true; // (the left-out guests by key: a repeat Ask never counts one twice; A1: the owner's change)
	if (typeof text === "string" && text) { const v = P.value.trim(); P.value = v ? `${v}\n${text}` : text; }
	syncField();
	checkGuests(c); // (Task 24: added guest chips with no current fleet answer ask for one)
	outcome.delete(c);
	scheduleSave(c); paintChips(); paintState(); grow();
	P.focus(); P.setSelectionRange(P.value.length, P.value.length);
}

/** Stop writing drafts on this page and forget its copies (a sign-out here or in another tab). */
function stopWriting() {
	closed = true;
	clearTimeout(saveTimer); saveTimer = 0; saveConv = null;
	mem.clear();
}
/** Sign-out (shell.js, before the logout POST): forget every draft, here and in storage, tell the other tabs (the marker), and
 *  write nothing more. */
export function clearDrafts() {
	stopWriting();
	try { localStorage.setItem(SIGNED_OUT_KEY, JSON.stringify({ at: Date.now(), id: crypto.randomUUID() })); } catch { /* blocked storage: no drafts were stored either */ }
	drafts.clearAll();
}
/**
 * Another tab changed the stored drafts (a storage event; final review C3, ST-9). A sign-out there stops this page's writes. Any
 * other change: this page's copies of conversations with no send of ITS OWN out now (and no pending send that storage refused, which
 * only this page holds: Task 18 carry) are dropped (read from storage again when next
 * used), so a stale pending send held here is never written back over the other tab's accepted state. The open conversation keeps
 * the field's text (unsaved typing is never replaced) but takes its pending send from storage: gone there, it is gone here.
 * Task 25 (Codex 005-05, ruling R5-E): every conversation this page keeps (the open one, one with its own send out, one storage
 * refused) takes the stored kept set and ended ids (adoptKept), whatever its pending send, so an idle tab or one with its own send
 * out sees another tab's kept messages and their ends. The open one repaints: the kept message with Send off and its reason, or
 * "Kept message ended in another tab".
 * Task 26 (R7-A): a NEWER accepted marker is taken in. Another page's send is said against this page's draft (acceptedElsewhere:
 * "Sent from another tab", "Not sent. Another tab sent …", or, for an empty draft that showed that send, "Added to conversation"). A
 * send made on THIS page that another page settled (its lookup or Check) reads "Added to conversation" here, as Task 25 said it.
 */
function onStorage(ev) {
	if (ev.key === SIGNED_OUT_KEY) { if (signedOutBy(ev.newValue)) stopWriting(); return; } // (junk or the stale start value: ignored)
	if (closed || (ev.key !== DRAFT_KEY && ev.key !== null)) return; // (key null: the whole store was cleared)
	for (const c of [...mem.keys()]) {
		// (this page's own send is out, or a pending send storage never held, Task 18 carry: its pending state is this page's)
		const own = inflight.has(c) || unsaved.has(c);
		// (atlas-composer fix, ruling R8-B: a non-open conversation's draft is dropped here and read from storage again on return,
		// so its outcome goes with it: a line kept from before ("Recalled · Send sends it again", "Sent from another tab", …) would
		// describe a field that may no longer exist (another tab cleared or rewrote it). The line on return is built afresh.)
		if (c !== conv && !own) { mem.delete(c); outcome.delete(c); elsewhereText.delete(c); continue; }
		const d = mem.get(c), stored = drafts.get(c);
		const kc = adoptKept(d, stored);
		let changed = kc.changed;
		if (kc.ended && !d.kept.length) outcome.set(c, "ended");
		const had = d.pending?.request_id ?? null;
		if (!own) {
			const want = stored?.pending ? loaded(stored.pending) : null;
			if (had !== (want?.request_id ?? null)) {
				if (want) d.pending = want; else delete d.pending;
				checks.delete(c);
				changed = true;
			}
		}
		// (Task 26, R7-A: a NEWER accepted marker that this page did not write: another tab's send was accepted; said against this
		// page's draft (acceptedElsewhere). Task 25's "Added to conversation" for the pending send this page showed is its empty case.)
		const m = stored?.accepted ?? null;
		if (m && m.rid !== d.accepted?.rid && newerMarker(d.accepted ?? null, m) === m) {
			d.accepted = m;
			if (!mine.has(m.rid)) acceptedElsewhere(c, d, m, had);
			else if (had === m.rid) {
				// (this page's own send, settled by another page's lookup or Check: its submitted line went, so say where it went, and
				// Up recalls it, as this page's own accept() would have)
				outcome.set(c, "accepted");
				if (typeof m.text === "string") lastSent.set(c, newerRecall(lastSent.get(c), { typed: m.text, ctx: (m.ctx ?? []).map(cleanChip).filter(Boolean), own: true, ...(m.entry ? { entry: m.entry } : {}) }));
			}
			endSentParked(d, m);
			changed = true;
		}
		if (changed && c === conv) paintState();
	}
}

// ---- start ---------------------------------------------------------------------------------------------------------------------
/** Wire the composer (app.js calls it before initChat, which opens the first conversation through hooks.setComposerFor). */
export function initComposer() {
	P = $("#prompt");
	PLACEHOLDER = P.placeholder;
	hooks.setComposerFor = setComposerFor;
	hooks.askAbout = askAbout;
	hooks.signedIn = onSignedIn; // (Task 18 carry: the sign-out marker is cleared at sign-in)
	onEntries(onNewEntries);
	$("#composer").addEventListener("submit", (ev) => { ev.preventDefault(); send(); });
	P.addEventListener("keydown", (ev) => {
		if (ev.isComposing) return;
		if (ev.key === "Enter" && !ev.shiftKey && !ev.altKey && !ev.ctrlKey && !ev.metaKey) { ev.preventDefault(); $("#composer").requestSubmit(); return; }
		// Up in an empty field recalls the last message sent in this conversation (once there is something, Up moves the caret).
		// Task 24 (Codex 005-03, ruling R5-D): only into an UNOCCUPIED draft (no text, no chips, no guests left out), so a recall is
		// never merged with chips an Ask put there; it restores the owner's own text (never a generated About line or a uuid from
		// one) and, for a send made from this page, rebuilds its own chips from their uuids, judged like any chip (removed or
		// replaced blocks Send; with no current fleet answer the composer asks for one).
		if (ev.key === "ArrowUp" && !P.value && !ev.shiftKey && !ev.altKey && !ev.ctrlKey && !ev.metaKey && conv !== null && lastSent.has(conv)) {
			syncField();
			const d = draftOf(conv), rec = lastSent.get(conv);
			if (occupiedWords(d) || !rec?.typed) return;
			ev.preventDefault();
			P.value = d.text = rec.typed;
			d.ctx = rec.ctx.map(cleanChip).filter(Boolean); d.left = []; d.dirty = true; d.edited = true; // (A1: the owner's change)
			// (Task 26, R7-B: a line left out of a transcript recall is shown, with "Put it back"; structured recall leaves none out)
			d.omit = typeof rec.omitted === "string" && rec.omitted ? rec.omitted : null;
			followRenames(d); checkGuests(conv);
			// (Fix round 5, R8-A: the field is no longer settled. The "elsewhere" guidance said Enter sends nothing; it gives way to
			// "Recalled · Send sends it again" on the line, its title and both descriptions (all built from lineFor). Typing instead
			// of Up already retires it: the input listener deletes the outcome. Atlas-composer fix: the same for this tab's OWN accepted
			// send: "Added to conversation" described the field Send had just cleared, not the recalled words now in it, so
			// "accepted" becomes "recalled" too (and sendState goes back to idle). Other outcomes are left as they were.)
			const was = outcome.get(conv);
			if (was === "elsewhere" || was === "accepted") outcome.set(conv, "recalled");
			scheduleSave(conv); paintChips(); paintState(); grow();
			P.setSelectionRange(P.value.length, P.value.length);
		}
	});
	P.addEventListener("input", () => {
		if (conv === null || readOnlyLine(conv)) return;
		syncField();
		const dd = draftOf(conv);
		if (dd.omit && !P.value) { dd.omit = null; paintOmit(); } // (Task 26: the field emptied: the recall's left-out line goes with it)
		if (outcome.get(conv) !== undefined) { outcome.delete(conv); paintState(); } // a new draft: the last send's line goes
		else if (draftOf(conv).kept.length) paintState(); // (T22-K: typing beside a kept message: Send's reason and Edit's state follow)
		scheduleSave(conv); grow();
	});
	P.addEventListener("focus", grow); // a field shown after it was filled while hidden
	// (final review D5, review Minor 1: a click or any key in the field while a Retry's POST is out means the owner has taken the
	// field, even if its text is unchanged (a caret moved, a selection made): the focus parked there is no longer handed back to
	// Retry when the send comes back unknown; sendRowFocus)
	const unpark = () => { parkedAt = null; };
	P.addEventListener("pointerdown", unpark);
	P.addEventListener("keydown", unpark);
	$("#send-check").addEventListener("click", () => { if (conv !== null) check(conv); });
	$("#send-retry").addEventListener("click", () => { if (conv !== null && checks.get(conv) !== true) retry(conv); });
	// (Task 24: Restore to draft and Edit do the same thing under the same rule; both are kept, as the review's wording asks)
	// (Task 25: each acts on the kept message on show, by its id)
	$("#send-again").addEventListener("click", () => { if (conv !== null && shownKept) restoreKept(conv, shownKept); });
	$("#sent-edit")?.addEventListener("click", () => { if (conv !== null && shownKept) restoreKept(conv, shownKept); });
	$("#sent-discard")?.addEventListener("click", () => { if (conv !== null && shownKept) discardKept(conv, shownKept); });
	$("#recall-putback")?.addEventListener("click", putBack); // (Task 26, R7-B)
	// (ruling T22-K: the read-only submitted line is a text input inside the form; Enter there must never submit it, in any state)
	$("#sent-text")?.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); ev.stopPropagation(); } });
	// A save still due when the page goes away (a reload within 300 ms of typing) is written now.
	addEventListener("pagehide", () => { if (saveTimer) flushSave(); });
	addEventListener("storage", onStorage); // another tab: a sign-out, or drafts it wrote (C3)
	// Task 20: a fleet read landed: the open draft's chips are judged again (removed, shared, renamed) and Send with them.
	document.addEventListener("vmh:fleet", () => {
		if (conv === null || readOnlyLine(conv)) return;
		if (followRenames(draftOf(conv))) scheduleSave(conv);
		paintChips(); paintState();
	});
	// Task 24 (ruling R5-B): a fleet read failed (model.js vmsError): the open draft's guest chips are no longer judged against the
	// latest answer, so they say "not checked" once no read is out (no new read is asked for here: only the trigger points ask).
	document.addEventListener("vmh:fleet-failed", () => { if (conv !== null && !readOnlyLine(conv)) { paintChips(); paintState(); } });
	// (no requests while hidden: a guest draft whose check was skipped then asks once the page is shown again)
	document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && conv !== null) checkGuests(conv); });
}
