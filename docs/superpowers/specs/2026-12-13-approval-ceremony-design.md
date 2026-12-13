# Broker-served approval ceremony and signed audit trail (roadmap 3.2)

Status: design, 2026-12-13. Roadmap: `docs/superpowers/specs/2026-12-10-agent-improvement-roadmap.md`, item 3.2. Closes the
security audit's finding F01 (`~/security-audit-skill/xcp-ng-manager/run-1/FIX-PASS-1.md`, held for the owner since 2026-12-01).

## Intent

Today the owner approves a plan in the console, which the agent container serves: the container renders the card, runs the
page's `navigator.credentials` call and relays the challenge and the signature between the browser and the broker. Since
Wave 0.3 the broker binds the challenge to the plan's content digest and the card shows its first 8 hex, but the container
draws that card and that hex too. A container taken over (its model reads guest text another agent may write) could show
plan A and spend the owner's Touch ID on plan B. Roadmap 3.2 takes the container out of the approval path entirely: the
**broker** shows the plan from its own record and runs the ceremony itself. Alongside it, every finished plan goes into a
**signed, hash-chained audit trail** that proves, with the owner's own passkey signatures, who approved what.

Owner's choice (2026-12-13): **a broker approval page in the browser** (not a native Mac app).

## Goals

- Approving a plan (and registering a passkey) happens only on pages the broker serves from `http://localhost:8471`, which
  render the plan from the broker's own record. The container can no longer start or relay an approval ceremony.
- Existing passkeys keep working (they are bound to RP ID `localhost`, not to a port): no re-registration.
- Every plan that ends (done, failed, denied, expired, interrupted, refused at run time) is appended to an audit chain:
  each record names the plan's content digest, how it was approved (the owner's passkey assertion kept whole, or the policy
  rule), and the outcome; records are hash-chained and signed by a broker key; a verifier re-checks the chain, the broker
  signatures AND every owner assertion against the registered passkey public keys.
- The chain head is anchored where a rewrite would show: once a day in LOG.md and in the daily digest.

## Non-goals

- Approving from the phone or from another machine (the broker stays bound to the loopback address).
- Changing who may approve or which verbs need Touch ID.
- Backfilling plans finished before deploy (the chain starts with a genesis record that counts them).
- A native Mac app (owner's choice).

## Anti-goals

- Any approve path left through the container (a fallback "just in case" defeats the purpose).
- The broker page reachable from the LAN, or serving any secret.
- Breaking the existing passkeys, or the owner losing the ability to approve during the change-over.
- An audit trail the broker can rewrite silently.

## Constraints

- RP ID stays `localhost`; WebAuthn origin for the new ceremonies is exactly `http://localhost:8471`. The old origin
  (`http://localhost:8470`) is refused for approval and registration once this ships.
- Docker Desktop's proxy lets containers reach every Mac loopback port (accepted residual): the container CAN fetch the
  broker's page and its JSON. That is acceptable only because approving needs a user-verified assertion from the owner's
  authenticator in the owner's browser at origin :8471, which a container cannot produce. Nothing on the new routes may
  change state without such an assertion, except deny (already possible for the container today; harmless).
- Pages served without the bearer token carry no secrets and no site values in static files; plan data comes from JSON
  routes at run time. Strict CSP (`default-src 'self'`, no inline script or style, `frame-ancestors 'none'`), `X-Frame-Options:
  DENY`, `Cache-Control: no-store`, and an `Origin`/`Sec-Fetch-Site` check on every POST.
- Plan content shown on the page is the broker's canonical rendering of the record the digest covers (id, verb, resolved
  arguments, summary) plus the FULL digest; guest-supplied text is rendered as text only.
- Tests: broker self-test (routes, ceremony with software-generated assertions, chain, verifier), agent tests and console
  tests for the removed path; only the owner can run the first real Touch ID.

## Approaches considered

1. **Broker approval page in the browser (CHOSEN by the owner).** The console card links to `/approve/<plan>` on the broker;
   same passkeys; smallest change.
2. A native Mac prompt (LocalAuthentication in a small Swift app). Fully off the browser, but new keys, a signed app and far
   more to build. Not chosen.
3. Keep the ceremony in the console but render the card in a sandboxed iframe from the broker. Still leaves the container
   in control of the top-level page and the click; dropped.

## Design

### Approval page (broker)

- Static files in `projects/management-agent/broker/approve-web/` (HTML, JS, CSS in the Intersect house style, light and dark),
  served at `/approve/` and `/approve/<plan id>` WITHOUT the bearer token, plus JSON routes under `/ceremony/`:
  - `GET /ceremony/plans` — plans waiting for the owner (id, verb, summary, digest, expiry), for a list view;
  - `GET /ceremony/plans/<id>` — the canonical view of one waiting plan + full digest;
  - `POST /ceremony/plans/<id>/options` → WebAuthn assertion options (challenge bound to purpose `approve:<id>:<digest>`);
  - `POST /ceremony/plans/<id>/approve` {assertion} → verify (origin :8471, UV required, purpose match) → approve as today;
  - `POST /ceremony/plans/<id>/deny`;
  - passkey registration: `/approve/passkeys` page + `/ceremony/passkeys/*` (first passkey trust-on-first-use as today; an
    extra one needs an assertion from an existing passkey, as today).
- The page shows: verb in words, the summary, every resolved argument as a labelled row, the full digest, expiry, and for
  owner-day verbs the existing hints (quiet hours, latest start). Approve runs Touch ID; the result is shown from the
  broker's answer.
- The bearer-token routes `/v1/plans/<id>/approve-options` and `/approve` and `/v1/webauthn/*` registration are REMOVED (410
  with a fixed text naming the broker page). The container's `/api/approvals/<id>/approve*` routes are removed with them.

### Console and agent

- The console card keeps deny and shows "Approve in the broker window" — a link to `http://localhost:8471/approve/<id>`
  (opens a new tab) — plus the first 8 hex of the digest for cross-checking. The passkeys panel links to the broker's
  passkey page.
- Pushes ("Touch ID needed: …") unchanged; the console/MCP/CLI say where to approve.
- Nothing in the agent can approve (unchanged).

### Audit chain

- Store `~/.local/share/vmh000-xcpng/audit/chain.jsonl` (append-only by the broker; mode 600) and `audit/key.pub`.
- Record: `{ v:1, seq, at, prev, plan, verb, digest, summary, resolved, approval, outcome, exit, final_line, finished_at, hash, sig }`
  - `approval`: `{ via: "passkey", credential, authenticatorData, clientDataJSON, signature }` kept exactly as received, or
    `{ via: "policy", rule }`, or `{ via: "none" }` for denied/expired;
  - `final_line` scrubbed and cut to 300 characters (guest text is data);
  - `hash` = SHA-256 of the canonical JSON of the record without `hash`/`sig`; `prev` = the previous record's hash; the
    first record is a genesis record (`plan: null`, counts of plans that ended before deploy).
  - `sig` = Ed25519 signature of `hash` by the broker audit key (Keychain item `BROKER_AUDIT_KEY`, created once by a script with
    the owner's OK; the public half in `audit/key.pub`).
- Appended when a plan reaches a final state (the same place the broker writes its final LOG line); a crash between the state
  change and the append is caught at start (records missing for final plans are appended in order, marked `late: true`).
- Verifier: `GET /v1/audit` (head, count, last records), `node agent/cli.ts audit [verify]` and a broker self-test function
  `verifyChain(records, pub, credentials)`: every hash, every `prev`, every `sig`, and every passkey approval re-verified
  against the registered credential's public key with the exact challenge rule (purpose bound to the digest). Result: OK or
  the first broken seq and why.
- Anchors: once a day (with the daily digest) the head `seq` and `hash` go into LOG.md and into the digest's facts; the
  verifier compares the chain with every anchor it finds in LOG.md.

### Change-over

- Deploy order: create the audit key (owner's OK) → broker with both pages → the owner approves one harmless plan on the new
  page (e.g. a snapshot of a test VM, or deny-and-re-propose if none) → then the old routes are already gone (same deploy):
  the owner is told beforehand that approvals move to the broker page.

## Left to the builder

- Exact page layout within the house style; the list view's sorting.
- Canonical JSON function (reuse the one the plan digest uses, if it is canonical).
- How the self-test produces software assertions (a test-only P-256 key registered in a temp credential store).

## Proof before calling it done

- Broker self-test: ceremony at origin :8471 accepted, at :8470 refused; challenge for another plan or digest refused; UV
  flag required; old routes 410; no route changes state without an assertion except deny; headers (CSP, frame, cache); chain
  append for every final state; verifier catches an edited record, a removed record, a swapped approval, a bad owner
  signature; `late` replay at start.
- Agent tests: no approve path in console, MCP or CLI; links point at the broker page.
- Live: the owner's first Touch ID on the new page (only the owner can do it).

## Rulings after the builder check (2026-12-13; calls by Claude Code unless marked as the owner's)

- **A. Challenges that prove what was signed (call).** Every WebAuthn challenge becomes derivable:
  `challenge = SHA-256(purpose + "\n" + nonce)` with a random 32-byte nonce, and the purpose for an approval is
  `approve:<plan id>:<digest>`. The audit record keeps the purpose and the nonce, so the verifier recomputes the challenge,
  checks it equals the one in `clientDataJSON`, and verifies the owner's signature: the record then PROVES the owner's
  authenticator signed that plan's digest. Applies to every ceremony (register, register-extra, test) for one rule.
- **B. Origin (call).** One expected origin, `http://localhost:8471`, once the change-over is complete; during the staged
  change-over (C) both origins are accepted, each only on its own routes.
- **C. Staged change-over (call; protects the anti-goal "the owner losing the ability to approve").** Deploy 1 adds the
  broker page and the audit chain while the console path still works. The owner then approves one plan on the new page
  (Touch ID). Deploy 2 removes the console path, the old routes and origin :8470. Until deploy 2 the console card says
  "Approve in the broker window (recommended)". Deploy 2 waits for the owner's first successful Touch ID on the new page.
- **D. Tokenless reads (call).** `/approve/*` and `/ceremony/*` are routed before the bearer-token check. The JSON may carry
  VM names and plan arguments (the container already knows them; it is loopback-only); it never carries secrets, addresses
  from site.conf beyond what a plan's own arguments name, or guest text other than as text. Every tokenless route also
  checks `Host` is exactly `localhost:8471` (DNS rebinding) and refuses otherwise.
- **E. Audit key (call).** Ed25519, created by a new `scripts/audit-key.sh create` (owner's OK, once; stores the private key
  in the Keychain as `BROKER_AUDIT_KEY`, writes `audit/key.pub`); the broker loads it at start through the existing secret
  loader and holds it in memory. The broker CAN sign anything: the protection against a rewrite is the owner's passkey
  signatures inside the records (the broker cannot forge those) plus the anchors (F).
- **F. Anchors (OWNER, 2026-12-13: "Stay on Mac").** The daily anchor goes into LOG.md and the daily digest only; no push. When
  the NAS arrives, a copy there may be added (a later decision).
- **G. Scope (call).** Every plan that reaches a FINAL status gets one record, policy-approved ones included (sandbox
  create/reset and delegations: a handful a day). A plan sent back to the owner (pending again) is not final. Late replay at
  start appends records for final plans whose files still exist and are missing from the chain; a plan file already gone is
  named in a `gap` record instead.
- **H. Size (call).** No rotation now (a record is about 2-3 KB; a few thousand a year). The verifier streams the file.
- **I. Genesis (call).** The genesis record counts the plan files present at deploy by final status; anchors are read from
  the host project's LOG.md (the broker already knows that path).
