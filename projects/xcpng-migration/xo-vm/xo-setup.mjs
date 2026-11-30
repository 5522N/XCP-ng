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
//   4. register the XCP-ng host cfg.host (SITE_DOM0 from site.conf; root, self-signed certificate allowed) if not registered;
//   5. sign in as the agent and create an API token (described "claude-agent hand-over").
// Output: progress on stderr (no secrets); stdout carries exactly one line, "TOKEN <value>", which
// the Mac-side wrapper (scripts/xo-setup.sh) captures straight into the macOS Keychain without displaying it.
//
// TLS: xo-server's certificate is the self-signed autoCert one, so certificate checks are turned
// off for this process only (NODE_TLS_REJECT_UNAUTHORIZED, set by the caller); it only ever
// connects to localhost.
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

// 4. Register the XCP-ng host.
const servers = await xo.call('server.getAll')
if (servers.some(s => s.host === cfg.host)) log(`server ${cfg.host} already registered`)
else {
  await xo.call('server.add', {
    label: cfg.label,
    host: cfg.host,
    username: 'root',
    password: cfg.xcpPassword,
    allowUnauthorized: true, // XCP-ng's own self-signed certificate
    autoConnect: true,
  })
  log(`server ${cfg.host} (${cfg.label}) registered`)
}
await xo.close()

// 5. As the agent, create its API token. Ask for half a year; if that exceeds the server's
//    maxTokenValidity, fall back to the server default.
xo = await connect({ email: cfg.agentEmail, password: cfg.agentPassword })
if (!xo) throw new Error('agent sign-in failed')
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
