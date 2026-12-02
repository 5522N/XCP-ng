// xo-setup.mjs: first-run account and server setup for the Xen Orchestra instance on the VM "xo".
// Runs ON the XO VM (node xo-setup.mjs) and talks to the local xo-server over its JSON-RPC
// WebSocket API using the xo-lib client shipped in the source checkout.
//
// Input (stdin, one JSON object; never on a command line, so secrets stay out of `ps` and logs):
//   { adminEmail, adminPassword, agentEmail, agentPassword, xcpPassword }
// Steps (each one is idempotent, so the script can be re-run safely):
//   1. sign in as the owner if that account exists, otherwise as the default admin@admin.net/admin;
//   2. create the owner's admin account and the agent's admin account if missing;
//   3. sign in as the owner and delete the default admin@admin.net account;
//   4. sign in as the agent (before the host is registered; F19), then register the XCP-ng host cfg.host
//      (SITE_DOM0 from site.conf; root, with dom0's certificate VERIFIED: allowUnauthorized false, F2) if not
//      registered, and wait until it is connected; an entry registered before 2026-12-02 with allowUnauthorized
//      true is switched to verifying first (disable, set, read back, enable). Before registering,
//      the owner's and the agent's accounts are proven by their sign-ins with the Keychain passwords (each
//      session's account id must be the one account carrying that email), and any other XO account stops the
//      run: an admin made while the factory login was live would otherwise get control of the host;
//   5. in the agent's session from step 4, create an API token (described "claude-agent hand-over").
// Output: progress on stderr (no secrets); stdout carries exactly one line, "TOKEN <value>", which
// the Mac-side wrapper (scripts/xo-setup.sh) captures straight into the macOS Keychain without displaying it.
//
// TLS: xo-server's certificate is the self-signed autoCert one, so certificate checks are turned
// off for this process only (NODE_TLS_REJECT_UNAUTHORIZED, set by the caller); it only ever
// connects to localhost.
// dom0's TLS (security finding F2, 2026-12-02): XO used to be registered with allowUnauthorized: true, so it sent
// root's password to whatever answered TLS on dom0's address at every (re)connection. Now the entry always verifies
// dom0's certificate. xo-server trusts dom0's own self-signed certificate through NODE_EXTRA_CA_CERTS, which
// scripts/xo-setup.sh installs (xo-dom0-trust.sh ensure-setup) BEFORE this script runs; without that trust the
// connection fails at the TLS handshake and the password is not sent.
import { readFileSync } from 'node:fs'

const mod = await import('/opt/xo/xen-orchestra/packages/xo-lib/dist/index.js')
const Xo = mod.default?.default ?? mod.default // dist is CommonJS with an ES default export
const log = (...a) => console.error('[xo-setup]', ...a)
const cfg = JSON.parse(readFileSync(0, 'utf8'))
for (const k of ['host', 'label', 'adminEmail', 'adminPassword', 'agentEmail', 'agentPassword', 'xcpPassword']) {
  if (!cfg[k]) throw new Error(`missing ${k} in input`)
}
const URL_ = 'https://localhost'
const DEFAULT = { email: 'admin@admin.net', password: 'admin' }

// Open a connection and sign in; returns the client or null if the credentials are refused.
async function connect(credentials) {
  const xo = new Xo({ url: URL_ })
  await xo.open()
  try {
    await xo.signIn(credentials)
    return xo
  } catch (e) {
    log(`sign-in as ${credentials.email} refused: ${e?.message ?? e}`) // error text carries no password
    await xo.close()
    return null
  }
}

// The XO id of the account a session is signed in as (F19). The API method session.getUser answers it; xo-lib
// also keeps the signed-in user as `xo.user`. Neither source is in this repository to check against, so take
// the first that gives an id and fail closed when none does.
async function sessionUserId(xo) {
  const fromServer = await xo.call('session.getUser').catch(() => null)
  const id = fromServer?.id ?? xo.user?.id
  if (id === undefined || id === null || id === '') throw new Error('cannot tell which XO account this session belongs to')
  return String(id)
}

// An XO id for a message (F19): ids are XO-generated, but an account made by someone else is reported without
// any text it could carry to a terminal; anything but a short hex/dash id is replaced by a placeholder.
const printableId = id => (/^[0-9a-f-]{1,64}$/i.test(String(id)) ? String(id) : '<unprintable id>')

// 1. Sign in as the owner if it already exists (re-run), otherwise as the default admin.
let xo = await connect({ email: cfg.adminEmail, password: cfg.adminPassword })
if (xo) log('signed in as the owner (re-run)')
else {
  xo = await connect(DEFAULT)
  if (!xo) throw new Error('neither the owner nor the default admin can sign in')
  log('signed in as the default admin')
}

// 2. Create the two named admin accounts when they do not exist yet.
const users = await xo.call('user.getAll')
for (const [email, password, who] of [
  [cfg.adminEmail, cfg.adminPassword, 'owner'],
  [cfg.agentEmail, cfg.agentPassword, 'agent'],
]) {
  if (users.some(u => u.email === email)) log(`${who} account already exists`)
  else {
    await xo.call('user.create', { email, password, permission: 'admin' })
    log(`${who} account created (admin)`)
  }
}
await xo.close()

// 3. As the owner, delete the default admin (an account cannot delete itself).
xo = await connect({ email: cfg.adminEmail, password: cfg.adminPassword })
if (!xo) throw new Error('owner sign-in failed after creation')
const def = (await xo.call('user.getAll')).find(u => u.email === DEFAULT.email)
if (def) {
  await xo.call('user.delete', { id: def.id })
  log('default admin@admin.net deleted')
} else log('default admin already gone')

// 4. Sign in as the agent BEFORE the host is registered (F19): an account with the agent's email that does not
//    accept the Keychain password was not made by this setup, and the host must not be handed over then. The
//    session is kept for the token in step 5 (no extra sign-in: XO throttles them).
const agentXo = await connect({ email: cfg.agentEmail, password: cfg.agentPassword })
if (!agentXo) throw new Error('agent sign-in failed (checked before any host registration)')

// Register the XCP-ng host.
const servers = await xo.call('server.getAll')
const sleep = ms => new Promise(r => setTimeout(r, ms))
// Wait until the entry for cfg.host is connected; returns its last state (F2).
async function waitConnected(id, tries = 30) {
  let s
  for (let i = 0; i < tries; i++) {
    await sleep(2000)
    s = (await xo.call('server.getAll')).find(x => x.id === id)
    if (s?.status === 'connected') break
  }
  return s
}
const known = servers.find(s => s.host === cfg.host)
if (known && !known.allowUnauthorized) log(`server ${cfg.host} already registered, verifying dom0's certificate (${known.status})`)
else if (known) {
  // F2: an entry from before 2026-12-02 still logs in without checking dom0's certificate. Switch it to verifying
  // BEFORE the token is created (step 5), so a failure here stops the run before anything is stored. XO refuses
  // to change the setting on a connected entry: disable, set, read back (never enable it unverified), enable.
  log(`server ${cfg.host} registered WITHOUT certificate checks: switching it to verify dom0's certificate`)
  const wasEnabled = known.enabled !== false
  // xo-server's disconnectXenServer throws on an entry that is already disabled and disconnected: skip it then.
  if (wasEnabled || known.status !== 'disconnected') await xo.call('server.disable', { id: known.id })
  await xo.call('server.set', { id: known.id, allowUnauthorized: false })
  const back = (await xo.call('server.getAll')).find(x => x.id === known.id)
  if (!back || back.allowUnauthorized) throw new Error(`server ${cfg.host}: allowUnauthorized still set; entry left DISABLED`)
  if (wasEnabled) {
    await xo.call('server.enable', { id: known.id })
    const now = await waitConnected(known.id)
    if (now?.status !== 'connected') {
      throw new Error(`server ${cfg.host} verifies dom0 now but did not reconnect (status ${now?.status}): ` +
        'check that xo-server trusts dom0 (scripts/xo-dom0-trust.sh check), then re-run')
    }
  }
  log(`server ${cfg.host} now verifies dom0's certificate${wasEnabled ? ' and is connected' : ' (left disabled as it was)'}`)
} else {
  // F19: hand the host only to an XO where every account is ours. Each of the two accounts is proven by its
  // sign-in above with the Keychain password, not by its email: the session's account id must be the ONE account
  // carrying that email. Any other account (made while the factory admin was live) stops the run. Only the count
  // and the XO ids are reported, never the accounts' own text (an email can carry terminal control sequences).
  const ownerId = await sessionUserId(xo)
  const agentId = await sessionUserId(agentXo)
  const accounts = await xo.call('user.getAll') // fresh list, after the default admin's deletion
  for (const [email, id, who] of [
    [cfg.adminEmail, ownerId, 'owner'],
    [cfg.agentEmail, agentId, 'agent'],
  ]) {
    const byEmail = accounts.filter(u => u.email === email)
    if (byEmail.length !== 1 || String(byEmail[0].id) !== id) {
      throw new Error(`the ${who} account is not proven (${byEmail.length} account(s) carry its email, and the ` +
        `${who}'s sign-in must be the only one); the XCP-ng host was not registered`)
    }
  }
  const others = accounts.filter(u => String(u.id) !== ownerId && String(u.id) !== agentId)
  if (others.length) {
    throw new Error(`${others.length} unexpected XO account(s) besides the owner and the agent, id(s) ` +
      `${others.slice(0, 20).map(u => printableId(u.id)).join(', ')}; the XCP-ng host was not registered. ` +
      'Check and delete them in XO, then re-run')
  }
  await xo.call('server.add', {
    label: cfg.label,
    host: cfg.host,
    username: 'root',
    password: cfg.xcpPassword,
    // F2: verify dom0's certificate. It is self-signed; xo-server trusts exactly it via NODE_EXTRA_CA_CERTS
    // (xo-trust-dom0.sh), and it names dom0's address, so the connection by address verifies.
    allowUnauthorized: false,
    autoConnect: true,
  })
  log(`server ${cfg.host} (${cfg.label}) registered, verifying dom0's certificate`)
  // The run ends with the host connected, or fails here (before the token is created; a re-run finds the entry).
  const added = (await xo.call('server.getAll')).find(x => x.host === cfg.host)
  const now = added && (await waitConnected(added.id))
  if (now?.status !== 'connected') {
    throw new Error(`server ${cfg.host} registered but not connected (status ${now?.status}): check that xo-server ` +
      'trusts dom0 (scripts/xo-dom0-trust.sh check), then re-run')
  }
  log(`server ${cfg.host} connected`)
}
await xo.close()

// 5. As the agent (the session signed in at step 4), create its API token. Ask for half a year; if that exceeds
//    the server's maxTokenValidity, fall back to the server default.
xo = agentXo
let token
try {
  token = await xo.call('token.create', { description: 'claude-agent hand-over', expiresIn: '0.5 year' })
  log('agent token created (0.5 year)')
} catch (e) {
  token = await xo.call('token.create', { description: 'claude-agent hand-over' })
  log('agent token created (server default validity)')
}
await xo.close()
process.stdout.write(`TOKEN ${token}\n`)
