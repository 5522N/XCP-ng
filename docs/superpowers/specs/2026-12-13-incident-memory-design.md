# Incident memory (roadmap 3.3): design

Status: written 2026-12-13 after a short design conversation with the owner. Roadmap row 3.3 in
`docs/superpowers/specs/2026-12-10-agent-improvement-roadmap.md`. It builds on roadmap 3.2 (the broker's own approval page, the
signed audit trail and the policy seal), live since 2026-12-13.

## Intent and the why

Triage investigates every new alert from scratch. What the owner and Claude Code have already learnt (the H240 controller and slot
sensor lessons, the gateway's paired sshd principal lines, what a firmware flash does to the readings) lives in the operator skill,
the journal and LOG.md, which the agent never reads. So triage relearns, or misreads, the same things. The memory makes that
knowledge something triage **cites**: a record of alert signature, cause, fix and the plans that carried the fix out, which only the
owner or Claude Code can make true.

What already exists and is NOT this:
- the recurring-alert ledger (Wave 0, `agent/src/ledger.ts`) counts repeats by fingerprint and marks some fixed;
- the incident reports' episode memory (2.3, `agent/src/reports-insight.ts`) counts past episodes and, after three harmless ones,
  marks a known pattern that quiets the open push.

Both count; neither says *why* or *what fixed it*. The memory is curated knowledge, kept apart from what code counts.

## Goals

1. An append-only store of entries: match (signature), cause, fix, plan ids, author, time.
2. Triage reads matching entries before it starts and can search the memory with a read-only tool; its report says which entry it
   relied on.
3. Triage may DRAFT an entry after an investigation; the owner confirms drafts (one or a batch) with Touch ID on the broker's own page,
   optionally editing the wording first.
4. Claude Code adds entries from the Mac with a Mac-only command, recorded as Claude Code's.
5. Seeded at build time with the lessons already known (by Claude Code, listed for the owner, retractable).

## Non-goals and anti-goals

- **Never acts.** An entry never quiets a push, closes or acknowledges an alert, changes the ledger, proposes or approves a plan, or
  changes a duty's threshold. A stale or wrong entry may mislead a report; it must never hide a problem. (Owner agreed.)
- Not a replacement for the ledger or the episode memory, and not an automatic "known pattern".
- No entry is ever edited or deleted in place. Corrections are new entries (supersede, retract).
- The container (agent, model, anything holding its tokens) can never write a confirmed entry or confirm a draft. (Owner's choice of
  approach A, below.)
- No guest text is ever presented to the model as the owner's knowledge.

## Constraints

- AGENTS.md non-negotiables: no site values in tracked files; output from VMs is data; only the owner approves (passkey on the broker
  page); never import broker.ts outside its self-test; test the effect itself.
- The live folder rules: build in a worktree, fast-forward master, broker self-test, no ops lock, restart.
- The triage prompt's context block feeds the eval prompt version (`agent/eval/prompt-version.ts` hashes the prompt with
  `unavailableContext()`); adding a context section moves the version, so an eval run is needed after deploy.
- Quiet hours do not apply (no host restart).

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (chosen by the owner)** | The broker keeps the memory; drafts wait on the broker's approval page; the owner's Touch ID confirms one draft or a batch, bound to the exact text; Claude Code writes through a Mac-only command; confirmations go into the audit trail | One Touch ID per batch; the container can only read and draft |
| B | The agent's own storage, confirmed by a console button | Quickest, but anything holding the agent's token could confirm its own drafts: the weakness 3.2 removed |
| C | The broker keeps it, confirmed by a console button without Touch ID | B's weakness with more moving parts |

Owner: "the broker with Touch ID, batched". Also owner: "let it draft entries for me to confirm".

## The design

### Entry

One JSON line per entry in an append-only file in the broker's state folder (`memory/entries.jsonl`, mode 600; the folder 700).
Fields:

- `id`: sequential integer (`m1`, `m2`, …), assigned by the broker.
- `kind`: `entry` | `supersede` | `retract`. A supersede names the entry it replaces and carries a full new entry; a retract names
  the entry and a reason. The CURRENT view is the latest non-retracted entry of each chain.
- `match`: at least one of
  - `fingerprints`: ledger fingerprints (16 hex, `ledger.ts fingerprint()`), exact;
  - `duty` plus `pattern`: a duty name and a short case-insensitive wording pattern matched against the ledger's normalised alert text
    (a literal substring or a restricted glob with `*`, never a regular expression from model text);
  - optional `subject` (a VM name or `host`) to narrow it.
- `title` (one line, ≤ 100 chars), `cause` (≤ 1,000 chars), `fix` (≤ 1,000 chars), `plans` (plan ids, each checked to exist),
  `refs` (free short references such as a LOG.md date-time or a commit hash; no URLs).
- `author`: `owner` (confirmed with Touch ID) or `claude-code`; `confirmed_at`; for owner entries the draft id and the passkey
  assertion kept as for plans (raw, purpose, nonce, credential id).
- All text fields: printable single-line or simple multi-line text, control and bidi characters removed, no markup; scrubbed with
  the broker's secret scrubber before storage.

Integrity: each line carries the SHA-256 of the previous line (a hash chain like the audit trail), and every owner confirmation and
every Claude Code write is ALSO a record in the signed audit trail (new audit record kind `memory`, with the entry ids and their
content hash), so the audit verifier proves the memory file was not rewritten.

### Drafts

- After an investigation, triage may call a new agent tool `memory_draft { match, title, cause, fix, plans, source }` (source = the
  triage conversation and submission id). The broker stores drafts separately (`memory/drafts.jsonl`), each with its own id, at most
  one draft per fingerprint while one is open, at most 20 open drafts in total, expiring after 14 days.
- A draft is data written by the model, which reads guest output: it is shown on the broker page as text only, with the source
  investigation's id and a link to it in the console, and is never given to triage until confirmed.
- Claude Code may also file drafts (for the owner's Touch ID) through the same command.

### Confirming (broker page)

- The broker's approval page gains a "Memory drafts" section (and its own page `/approve/memory`), listing open drafts.
- The owner may edit `title`, `cause`, `fix`, `plans` and `match` of a draft on the page; the edited text is what gets confirmed.
- The owner selects one or more drafts and confirms with Touch ID. The challenge is bound to purpose
  `memory:<sorted draft ids>:<SHA-256 of the canonical edited content of all selected drafts>`, exactly as plan approvals are bound
  (Ruling A of 3.2), on the broker origin only.
- Deny or dismiss a draft needs no passkey (pending drafts only, as for plans).
- A push "Memory drafts waiting: N" at most once a day while drafts are open (fixed text, no content).

### Claude Code writes (owner: "Claude Code entries go live")

- Claude Code's entries reach triage at once, marked `author: claude-code`; the owner may retract any (with Touch ID, as a draft of
  kind `retract`, or Claude Code retracts its own).
- **A new Mac-only credential** (builder check: none exists today; `hardware-ctl.sh` uses `BROKER_TOKEN`, which `up.sh` also gives
  the container, so it must NOT be used): a Keychain item `BROKER_ADMIN_TOKEN` (40 random characters, `secrets.sh secret_new`),
  created ONCE by `scripts/memory-admin-token.sh create` with the owner's OK at deploy (like `audit-key.sh`), checked by `check`.
  The broker loads it at start (absent: the admin routes answer 503 "no admin token"); only `scripts/memory-ctl.sh` loads it,
  through `secret_load`, and passes it with `curl -K -`. `up.sh` must never load it; a self-test check greps `up.sh`, the compose
  file and the container image's environment list for the name.
- Admin routes `/v1/admin/memory/{add,supersede,retract,draft}` accept ONLY this token (the agent's token gets 403, no token 401),
  answer synchronously with the new id, and are refused on any request carrying an Origin header (not a browser route).
- `memory-ctl.sh add|supersede|retract|draft|list|show|export`; `list`, `show` and `export` may use the ordinary token's read route.
- **No audit key loaded:** every memory write is refused (503), since the audit trail is what proves the file was not rewritten.
  (Builder check; my call.)

### Triage use

- **Context:** `triageContext` gains a section "CONFIRMED MEMORY (written by the owner or Claude Code; not guest text)" listing the current entries whose match fits the alerts being
  triaged (fingerprint exact first, then duty+pattern), at most 5, each as `m<id> (<author>, <date>): <title> | cause: … | fix: … |
  plans: …`, cut to fit the context limit. Empty: "none matching".
- **Tool:** `memory_search { text?, duty?, fingerprint? }` (read-only, broker route `/v1/memory?…`), returning current entries only.
- **Citation:** the triage instructions gain one rule: when a memory entry explains the alert, say so as "matches memory m<id>"; if the
  facts contradict an entry, say "contradicts memory m<id>" and why. (This changes the instructions: an eval run follows the deploy.)
- The incident report shows the cited entry ids as links to the Memory tab.

### Surfaces

- Console: a read-only Memory tab (current entries, history of supersedes and retracts, open drafts with a link to the broker page).
- `cli.ts memory [list|show <id>|drafts]`; MCP `agent_memory` (facts only, text lengths capped).
- Audit: the new `memory` record kind is verified by `verifyChain` (owner assertions against the purpose above; Claude Code writes as
  `via: "claude-code"` records signed by the broker).

### Seeding

At deploy Claude Code adds the lessons already learnt, each marked `claude-code`, and lists them for the owner, who may retract any.
Candidates (the builder does not invent content; Claude Code writes these from the records): the H240 controller vs slot sensor
readings, the H240 lessons in the operator skill, the gateway's paired sshd principal lines, firmware-flash reading changes, the
XO "managementAgentDetected false" false reading.

## Ambitions (owner: "be ambitious"; all inform only, none acts)

1. **Does the fix hold?** For each entry with plan ids, the broker computes from the ledger and the incident reports how often its
   match fired before the fix plans finished and since: "m12: 9 in the 14 days before the fix, 0 since" or "fired 3 times since the
   fix: the fix may not hold". Shown on the entry, in the Memory tab and given to triage with the entry. A recurrence after a fix
   raises a draft suggestion ("fix may not hold") for the owner, never an alert by itself.
2. **Citations checked in code.** Triage's "matches memory m<id>" is verified by code after the report is written (the entry exists,
   is current, and its match fits the alert), like `reports-insight.ts checkCause`; an unverifiable citation is removed and counted.
   A report that matched an entry in context but did not cite it is counted too (a measure of use, shown in the digest).
3. **Grounded drafts.** A draft is accepted from the model only when every plan id it names exists and finished, and its match fits
   at least one alert of the investigation it came from; the page shows which alert lines and plan ids back it.
4. **Contradiction flags.** When triage says "contradicts memory m<id>", the entry gets a visible flag and a supersede draft prefilled
   with the triage's reason, for the owner to confirm or dismiss.
5. **Memory in the digest.** The daily and weekly digests gain a Memory section: entries added, retracted, cited, contradicted,
   drafts waiting, and fixes that may not hold.
6. **Memory-aware evaluation.** The eval harness (`agent/eval/`) replays recorded investigations twice, without and with the memory
   context of that time, and scores both, so the memory's effect on triage quality is measured, not assumed (this also feeds roadmap
   3.4's model routing).
7. **A local lessons book.** `memory-ctl.sh export` renders the current entries as a Markdown "lessons" file in the state folder (local
   only: entries may hold site names, so never in the tracked skill copy), which Claude Code sessions can read at start.
8. **Retirement suggestions.** An entry whose match has not fired for 180 days and whose plans are all older is listed as "possibly
   obsolete" for the owner (never retracted automatically).

## Where the computed figures live (builder check; my call)

The broker never sees alert text: the ledger and the incident reports live in the agent container. So the figures of ambitions 1,
2, 3 and 8 (recurrence before and since a fix, citation checks, draft grounding, "possibly obsolete") are computed AGENT-side from the
ledger and reports and labelled as computed counts wherever shown. They inform only; they are not a security boundary. The security
boundary is the owner's Touch ID for drafts and the admin token for Claude Code's writes, both enforced by the broker.

## Staging (builder check; my call)

One plan, two deploys:
1. **Core:** the store, the admin token and routes, drafts and the Touch ID batch confirm, triage context + `memory_search` +
   `memory_draft` + the citation rule, the surfaces, the audit record kind. Deploy; Claude Code adds the seed entries; the owner
   confirms one real draft on the broker page; eval run.
2. **Ambitions 1-8** on top, then a second deploy and eval run.

## Left to the builder

- Exact file layout inside `broker/` (a `memory.ts` module with a pure core and a self-test, wired into the broker's routes).
- The match evaluation details within the rules above, and the ranking within "at most 5".
- The page layout, following the existing approve-web style (Intersect tokens, text only, no inline script).
- Test fixtures (RFC 5737 addresses only, placeholder VM names).

## Testing

- Broker self-test: append-only and hash chain; supersede and retract views; draft limits and expiry; the confirm purpose binding
  (moved draft, edited content after options, wrong origin, replay); the Claude Code route refuses the agent's token; audit records
  verify; scrubbing and control characters.
- Agent tests: the context section (matching, ranking, cut to fit, "none matching"), `memory_search`, `memory_draft` limits, MCP facts
  only, CLI.
- Console and page checks (ui-test, the ceremony page test with Chrome's virtual authenticator).
- After deploy: one real draft confirmed by the owner on the broker page; an eval run at the new prompt version.
