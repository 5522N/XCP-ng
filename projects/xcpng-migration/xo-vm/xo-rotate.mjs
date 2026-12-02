// xo-rotate.mjs: change Xen Orchestra passwords for password rotation, and keep XO's XCP-ng server entry verifying
// dom0's TLS certificate. Runs ON the XO VM (node xo-rotate.mjs) against the local xo-server, with the checkout's own
// xo-lib.
//
// Input (stdin, one JSON object, never on a command line):
//   { token,                                   // agent API token used to sign in (admin); or instead:
//     auth:   [ {token} | {email, password} ], // sign-in methods tried in order (xo-dom0-trust.sh, setup mode)
//     users:  [ { email, newPassword } ],      // XO accounts whose password to set
//     server: { host, newPassword?, phase?, reenable?, allowNoSignIn? } | null }
// What it does:
//   - users: user.set {id, password} for each, then proves it by signing in afresh with the new value;
//   - server, phase "verify" (the default): make the entry for `host` verify dom0's certificate and, with newPassword,
//     store the new root password in the same step. Disconnect (server.disable: XO refuses to change a connected
//     server's password or TLS setting), server.set {allowUnauthorized: false[, password]}, read the entry back
//     and stop unless it now verifies, then server.enable and wait for status "connected". Without newPassword and
//     with an entry that already verifies and is connected, nothing is changed.
//   - server, phase "disable": the step before xo-server is restarted to load dom0's certificate (xo-dom0-trust.sh).
//     An entry that does NOT verify is disconnected (server.disable), because the restart would otherwise reconnect
//     it with verification off and send root's password unchecked once more. Prints "DISABLED_BY_US" when it did.
//     reenable: true in the following "verify" call enables an entry that is disabled (it was disabled by that
//     step); without it a disabled entry is left as the owner left it.
// Security (finding F2, 2026-12-02): the root password is sent to XO only together with allowUnauthorized: false,
// and the entry is never enabled unless it reads back as verifying, so XO logs in to dom0 only after checking its
// certificate (xo-server trusts dom0's own certificate through NODE_EXTRA_CA_CERTS, set by xo-trust-dom0.sh). If
// that trust is missing, the TLS handshake fails and XO shows the host disconnected: no password leaves XO.
// Output: one line per item on stdout, "OK <what>" or "FAILED <what>: <reason>" (no secrets);
// exit code 0 only if every item is OK. TLS checks are off for this localhost-only connection to xo-server
// (NODE_TLS_REJECT_UNAUTHORIZED=0 set by the caller), as in xo-setup.mjs.
import { readFileSync } from 'node:fs'

// XO_ROTATE_TEST_LIB: the test harness (scripts/dom0-tls-test.sh) swaps in a fake xo-lib that simulates XO's server
// entry; it is never set on the XO VM, where the checkout's own xo-lib is used.
const mod = await import(process.env.XO_ROTATE_TEST_LIB || '/opt/xo/xen-orchestra/packages/xo-lib/dist/index.js')
const Xo = mod.default?.default ?? mod.default
const cfg = JSON.parse(readFileSync(0, 'utf8'))
const URL_ = 'https://localhost'
let failed = 0
const ok = what => console.log(`OK ${what}`)
const bad = (what, e) => { failed++; console.log(`FAILED ${what}: ${e?.message ?? e}`) }

async function session(credentials) {
  const xo = new Xo({ url: URL_ })
  await xo.open()
  try {
    await xo.signIn(credentials)
  } catch (e) {
    await xo.close().catch(() => {})
    throw e
  }
  return xo
}
// Under the test harness (fake xo-lib) every wait is cut to a few milliseconds; on the XO VM they are as written.
const sleep = ms => new Promise(r => setTimeout(r, process.env.XO_ROTATE_TEST_LIB ? 5 : ms))
// An entry verifies dom0's certificate unless allowUnauthorized is truthy: xen-api connects with
// rejectUnauthorized: !allowUnauthorized, so false and absent both mean "verify".
const verifies = s => !s.allowUnauthorized

// Sign in with the first method that works. `auth` (a list) wins over the single `token`.
const methods = Array.isArray(cfg.auth) && cfg.auth.length ? cfg.auth : [{ token: cfg.token }]
let admin = null
for (const m of methods) {
  try { admin = await session(m); break } catch { /* next method; the error text could name the account */ }
}
if (!admin) {
  // Setup mode only (xo-dom0-trust.sh passes allowNoSignIn only while XO's setup hold is on): the owner's account
  // does not exist yet, so xo-setup.mjs has not registered the host, and no entry can hold our root password.
  if (cfg.server?.allowNoSignIn && cfg.server.newPassword === undefined && !(cfg.users ?? []).length) {
    ok(`server ${cfg.server.host}: no owner sign-in on a fresh XO (setup hold), so no entry holds the root password`)
    process.exit(0)
  }
  console.log('FAILED sign-in to XO: every method was refused')
  process.exit(1)
}

for (const { email, newPassword } of cfg.users ?? []) {
  try {
    const u = (await admin.call('user.getAll')).find(x => x.email === email)
    if (!u) throw new Error('no such user')
    await admin.call('user.set', { id: u.id, password: newPassword })
    await sleep(1500) // stay clear of XO's sign-in throttling
    const t = await session({ email, password: newPassword }) // proof: a fresh sign-in
    await t.close()
    ok(`user ${email}`)
  } catch (e) { bad(`user ${email}`, e) }
}

const entry = async id => (await admin.call('server.getAll')).find(x => x.id === id)

if (cfg.server) {
  const { host, newPassword, phase = 'verify', reenable = false } = cfg.server
  const what = `server ${host}`
  try {
    const s = (await admin.call('server.getAll')).find(x => x.host === host)
    if (!s) {
      // Nothing registered yet (fresh setup): nothing to disable or verify. A new password needs an entry.
      if (newPassword !== undefined) throw new Error('no such server')
      ok(`${what}: not registered`)
    } else if (phase === 'disable') {
      if (verifies(s)) ok(`${what}: already verifies dom0's certificate`)
      else if (s.enabled === false && s.status === 'disconnected') ok(`${what}: already disabled`)
      else {
        await admin.call('server.disable', { id: s.id })
        ok(`${what}: DISABLED_BY_US until xo-server trusts dom0's certificate`)
      }
    } else if (phase === 'verify') {
      if (newPassword === undefined && verifies(s) && s.status === 'connected') {
        ok(`${what}: already verifies dom0's certificate and is connected`)
      } else {
        const wasEnabled = s.enabled !== false
        // XO refuses to change a connected server's password or TLS setting ("require disconnecting the server"),
        // so: disconnect, set, read back, reconnect. VMs are unaffected; XO only loses its view for a few seconds.
        if (s.status !== 'disconnected' || s.enabled !== false) await admin.call('server.disable', { id: s.id })
        const props = { id: s.id, allowUnauthorized: false }
        if (newPassword !== undefined) props.password = newPassword
        await admin.call('server.set', props)
        const back = await entry(s.id)
        // Fail closed: never enable an entry that would log in without checking dom0's certificate. It stays
        // disabled (XO shows the host offline; the VMs run on) until this is run again successfully.
        if (!back || !verifies(back)) throw new Error('the entry still has allowUnauthorized set after server.set; left DISABLED')
        if (wasEnabled || reenable) {
          await admin.call('server.enable', { id: s.id })
          let now
          for (let i = 0; i < 30; i++) {
            await sleep(2000)
            now = await entry(s.id)
            if (now?.status === 'connected') break
          }
          if (now?.status !== 'connected') {
            throw new Error(`status ${now?.status} after reconnect (if the error is about the certificate, xo-server ` +
              'does not trust dom0 yet: run scripts/xo-dom0-trust.sh ensure)')
          }
          if (!verifies(now)) throw new Error('connected, but the entry reads back with allowUnauthorized set')
          ok(`${what}: verifies dom0's certificate, connected${newPassword !== undefined ? ', new password stored' : ''}`)
        } else {
          ok(`${what}: verifies dom0's certificate${newPassword !== undefined ? ', new password stored' : ''}; left disabled as it was`)
        }
      }
    } else throw new Error(`unknown phase ${phase}`)
  } catch (e) { bad(what, e) }
}

await admin.close()
process.exit(failed ? 1 : 0)
