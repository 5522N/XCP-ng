// xo-rotate.mjs: change Xen Orchestra passwords for password rotation. Runs ON the XO VM
// (node xo-rotate.mjs) against the local xo-server, with the checkout's own xo-lib.
//
// Input (stdin, one JSON object, never on a command line):
//   { token,                                   // agent API token used to sign in (admin)
//     users:  [ { email, newPassword } ],      // XO accounts whose password to set
//     server: { host, newPassword } | null }   // XO's stored root password for an XCP-ng host
// What it does:
//   - users: user.set {id, password} for each, then proves it by signing in afresh with the new value;
//   - server: server.disable, server.set {id, password}, server.enable (XO refuses to change a
//     connected server's password), then waits until the server shows status "connected".
// Output: one line per item on stdout, "OK <what>" or "FAILED <what>: <reason>" (no secrets);
// exit code 0 only if every item is OK. TLS checks are off for this localhost-only connection
// (NODE_TLS_REJECT_UNAUTHORIZED=0 set by the caller), as in xo-setup.mjs.
import { readFileSync } from 'node:fs'

const mod = await import('/opt/xo/xen-orchestra/packages/xo-lib/dist/index.js')
const Xo = mod.default?.default ?? mod.default
const cfg = JSON.parse(readFileSync(0, 'utf8'))
const URL_ = 'https://localhost'
let failed = 0
const ok = what => console.log(`OK ${what}`)
const bad = (what, e) => { failed++; console.log(`FAILED ${what}: ${e?.message ?? e}`) }

async function session(credentials) {
  const xo = new Xo({ url: URL_ })
  await xo.open()
  await xo.signIn(credentials)
  return xo
}
const sleep = ms => new Promise(r => setTimeout(r, ms))

const admin = await session({ token: cfg.token })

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

if (cfg.server) {
  const what = `server ${cfg.server.host}`
  try {
    const s = (await admin.call('server.getAll')).find(x => x.host === cfg.server.host)
    if (!s) throw new Error('no such server')
    // XO refuses to change a connected server's password ("require disconnecting the server"),
    // so: disconnect, set, reconnect. VMs are unaffected; XO only loses its view for a few seconds.
    await admin.call('server.disable', { id: s.id })
    await admin.call('server.set', { id: s.id, password: cfg.server.newPassword })
    await admin.call('server.enable', { id: s.id })
    let status
    for (let i = 0; i < 30; i++) {
      await sleep(2000)
      status = (await admin.call('server.getAll')).find(x => x.id === s.id)?.status
      if (status === 'connected') break
    }
    if (status !== 'connected') throw new Error(`status ${status} after reconnect`)
    ok(what)
  } catch (e) { bad(what, e) }
}

await admin.close()
process.exit(failed ? 1 : 0)
