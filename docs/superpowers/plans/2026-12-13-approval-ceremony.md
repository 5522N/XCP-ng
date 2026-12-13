# Broker-served approval ceremony and signed audit trail Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Take the agent container out of the approval path (the broker serves the plan and runs the passkey ceremony at
`http://localhost:8471`) and record every finished plan in a hash-chained, broker-signed audit trail whose approvals carry the
owner's own passkey signatures, re-verifiable against the plan's content digest.

**Architecture:** `broker/webauthn.ts` gains derivable challenges (`SHA-256(purpose + "\n" + nonce)`) and per-route origins;
a new `broker/audit.ts` builds, signs (Ed25519, Keychain `BROKER_AUDIT_KEY`), appends and verifies the chain; a tokenless
`/approve/` page (static files in `broker/approve-web/`) and `/ceremony/` JSON routes in `broker.ts`; the agent console links
to it and shows the audit; a final task (deploy 2) removes the old console path.

**Tech Stack:** Node TypeScript (broker, agent), browser WebAuthn, `node:crypto` (P-256 verify, Ed25519 sign), zsh for the key script.

**Spec:** `docs/superpowers/specs/2026-12-13-approval-ceremony-design.md` (Rulings A-I bind; F is the owner's: anchors stay on the Mac).

## Global Constraints

- AGENTS.md binds every task. NEVER import `broker/broker.ts` or `agent/src/main.ts`; never run `node broker.ts` except `--selftest`.
- Nothing live in tests: no Keychain read (the audit key in tests is generated in memory), no real passkey; the self-test makes software P-256 assertions with a test credential in a temp store.
- RP ID `localhost`. New ceremonies: origin exactly `http://localhost:8471`. Until Task 5 ships the console path keeps origin `http://localhost:8470` on its own routes only.
- Challenge = `SHA-256(purpose + "\n" + nonce)`, nonce 32 random bytes; approval purpose `approve:<plan id>:<digest>` with the digest from `planDigest` (`broker/plans.ts:120`, canonical JSON `canonicalJson` at :107).
- Tokenless routes (`/approve/*`, `/ceremony/*`) are routed BEFORE the bearer-token check, require `Host: localhost:8471` exactly, and every POST requires `Origin: http://localhost:8471` and `Sec-Fetch-Site: same-origin`; headers: CSP `default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`, `X-Frame-Options: DENY`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`. Nothing on them changes state without a verified assertion, except deny.
- Audit record: `{ v:1, seq, at, prev, plan, verb, digest, summary, resolved, approval, outcome, exit, final_line, finished_at, late?, hash, sig }`; `approval` = `{ via:"passkey", credential, purpose, nonce, authenticatorData, clientDataJSON, signature }` | `{ via:"policy", rule }` | `{ via:"none" }`; `final_line` scrubbed, ≤ 300 chars; `hash` = SHA-256 hex of `canonicalJson` of the record without `hash`/`sig`; `sig` = Ed25519 over the hash bytes, base64url. Store `~/.local/share/vmh000-xcpng/audit/chain.jsonl` (mode 600) + `audit/key.pub`.
- Anchors stay on the Mac (owner): daily head `seq`+`hash` in LOG.md and the digest; no push.
- No site values in tracked files; British English; 24-hour times; Intersect house style for the page (vendored tokens, light/dark, no new colours or fonts).

## Review Focus

1. A tokenless route reached from a container or another site (wrong Host, missing/foreign Origin, `Sec-Fetch-Site: cross-site`, a framed page) — refused with no state change — Task 3.
2. An assertion for plan A's digest replayed on plan B, on A after its content changed, or twice — refused; and the audit verifier rejects a record whose approval signature was produced for another purpose — Tasks 1, 2.
3. A crash between a plan's final status and its audit append, or a chain file cut mid-line — late replay appends once, in order; a torn last line is reported, never silently dropped — Task 2.
4. The owner can still approve at every moment of the change-over (stage 1 both paths; stage 2 only the broker page) and passkey registration never breaks for existing passkeys — Tasks 3, 5.
5. A plan or summary holding hostile text (guest-written words, markup, RTL marks) renders as text on the broker page and in the audit view — Tasks 3, 4.

---

### Task 1: Derivable challenges and per-route origins (`broker/webauthn.ts`)

**Files:** Modify `broker/webauthn.ts`, its self-test section in `broker/broker.ts` (or a new `broker/webauthn-selftest.ts` run by the self-test).
- Produces: `assertionOptions(purpose: string, origin: string)` → `{ publicKey, nonce }`; `verifyAssertion(a, purpose, origin): { credential: Credential; purpose: string; nonce: string; raw: { authenticatorData: string; clientDataJSON: string; signature: string } }`; `challengeFor(purpose: string, nonce: string): string` (exported, base64url); `verifyStoredAssertion(raw, credential, purpose, nonce, origin): boolean` (pure: the audit verifier uses it; checks challenge equality, origin, type `webauthn.get`, RP ID hash, UP+UV flags, signature); registration likewise takes the origin. Constants `ORIGIN_BROKER = "http://localhost:8471"`, `ORIGIN_CONSOLE` (the current default).
- [ ] Failing self-test cases with software P-256 assertions: accepted at the right origin; wrong origin; wrong purpose; challenge reused; UV flag missing; `challengeFor` deterministic; `verifyStoredAssertion` true for a kept assertion and false for any changed byte, purpose or nonce. Existing callers keep working (console origin on its routes).
- [ ] Implement; SELFTEST PASS; commit `approval: derivable WebAuthn challenges and per-route origins (roadmap 3.2)`.

### Task 2: Audit chain (`broker/audit.ts`) and the key script

**Files:** Create `broker/audit.ts`, `broker/audit-selftest.ts`, `projects/xcpng-migration/scripts/audit-key.sh` (+ `audit-key-test.sh` with a scratch Keychain, as `ilo-bios-account-test.sh` does); modify `broker/plans.ts` (one hook `onPlanFinal(p)` called from EVERY place a plan's status becomes final — enumerate them in the report), `broker/broker.ts` (load the key at start through the secret loader; `GET /v1/audit` → `{ head:{seq,hash}, count, records: last 20, verify?: … }`; daily anchor line to LOG.md at the digest hour), `AGENTS.md` rows.
- Produces: `buildRecord(plan, prev, seq, now): Omit<AuditRecord,"hash"|"sig">`; `sealRecord(r, privateKey): AuditRecord`; `appendRecord(file, r)` (one line, fsync); `readChain(file): { records: AuditRecord[]; torn: string | null }`; `verifyChain(records, pubKey, credentials, anchors): { ok: true; head } | { ok: false; seq: number; why: string }`; `genesisRecord(planDir)`; `replayLate(planDir, file)`; `parseAnchors(logmdText): { seq, hash, at }[]`; anchor LOG line text `**HH:MM Audit anchor** (broker): seq <n> hash <first 16 hex>`.
- The plan record must keep the verified assertion's `raw`, `purpose`, `nonce`, `credential` at approval (Task 1's return value) so the audit can include them.
- `audit-key.sh create|check`: Ed25519 via `openssl genpkey` or Node; private key into the Keychain through `secrets.sh` (never printed), public key to `audit/key.pub`; refuses if the item exists; `check` proves the pair matches by signing and verifying a fixed string.
- [ ] Failing tests: chain of mixed records verifies; edited field, removed record, reordered records, swapped approval, bad owner signature, bad broker signature, a hash not matching an anchor → each named by seq and why; torn last line reported; late replay appends missing finals once in order and names a `gap` for a missing file; genesis counts; every final transition calls the hook once (stub plans).
- [ ] Implement; SELFTEST PASS; key script tests; commit.

### Task 3: Broker approval page and `/ceremony/` routes (stage 1)

**Files:** Create `broker/approve-web/{index.html,approve.js,approve.css,passkeys.html,passkeys.js}` (copy the Intersect tokens the console vendors; no CDN); modify `broker/broker.ts` (tokenless branch before `tokenOk`, static file serving with fixed file list, the `/ceremony/` routes: `GET plans`, `GET plans/<id>`, `POST plans/<id>/options`, `POST plans/<id>/approve`, `POST plans/<id>/deny`, `GET passkeys`, `POST passkeys/{register-options,register,test-options,test}`), `broker/plans.ts` (approve with the broker-origin ceremony; reuse the existing approve logic, digest re-check and quiet-hours answers).
- The page: list of waiting plans; one plan's view (verb in words, summary, every resolved argument as a labelled row, the FULL digest with its first 8 hex set large for cross-checking with the console card, expiry, owner-day hints from the existing views); Approve → options → `navigator.credentials.get` → approve → the broker's answer shown; Deny; a footer with the audit head (seq, 16 hex) and the last verify result. Everything rendered with `textContent`.
- [ ] Failing self-test cases (HTTP against the self-test server): Host/Origin/Sec-Fetch-Site refusals; headers present; static file list exact (no path traversal, no directory listing); no token needed for the page, but every `/v1/` route still needs it; approve with a software assertion at :8471 approves and the plan record keeps the raw assertion; the same assertion on another plan or after a content change refused; deny works; registration (extra passkey needs an existing assertion); the console path still works (stage 1). A headless-Chrome check like `ui-test.mjs` loads the page under its CSP with no console errors (light and dark screenshots to the SDD workspace).
- [ ] Implement; SELFTEST PASS; commit.

### Task 4: Agent: links, audit view, CLI, MCP, digest anchor

**Files:** Modify `agent/web/approvals.js` (card: "Approve in the broker window (recommended)" link to `http://localhost:8471/approve/<id>` + the 8-hex; console approve still present in stage 1), `agent/web/passkeys.js` (link to the broker's passkey page), console Audit view (host tab or its own key: head, count, last records with outcome and how approved, verify result; text only), `agent/cli.ts` (`audit`, `audit verify` — verify runs in the CLI on the Mac reading `chain.jsonl`, `key.pub`, the credential store and LOG.md anchors with Task 2's `verifyChain` imported from `broker/audit.ts`, which must not import broker.ts), `agent/src/mcp.ts` (`agent_audit`: head, count, verify result, last records without assertions), digest (facts: chain head and the day's records count), tests in tools/cli/digest suites and `ui-test.mjs`.
- [ ] Failing tests; implement; all agent suites + web tests + `.githooks/pre-commit --all`; commit.

### Task 5: Stage 2 — remove the console path (deploy 2, only after the owner's first Touch ID on the broker page)

**Files:** Modify `broker/broker.ts` (remove `/v1/plans/<id>/approve-options`, `/approve` and `/v1/webauthn/*`: 410 with fixed text "approve in the broker window: http://localhost:8471/approve/"), `broker/webauthn.ts` (drop `ORIGIN_CONSOLE`; only `ORIGIN_BROKER`), `agent/src/ui.ts` (remove `/api/approvals/<id>/approve-options|approve` and `/api/webauthn/*` relays), `agent/web/approvals.js`, `agent/web/passkeys.js` (no ceremony code left; link only), tests, `AGENTS.md`.
- Commit on the same branch AFTER Task 4, so deploy 1 can fast-forward to Task 4's head and deploy 2 to Task 5's.
- [ ] Failing tests: old routes 410; no `navigator.credentials` anywhere in `agent/web/`; the console origin refused by every ceremony; deny from the console still works; all suites; commit `approval: stage 2, the console approve path removed (roadmap 3.2)`.

### Deploys (controller; owner present)

1. Deploy 1 = Task 4 head: self-test, no locks, restart, `up.sh`; owner's OK → `audit-key.sh create` + `check`; broker restarted to load it; the genesis record written; `cli.ts audit verify` OK. The owner approves one real plan on the broker page.
2. Deploy 2 = Task 5 head, after that Touch ID succeeds.
