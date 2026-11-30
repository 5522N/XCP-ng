// xo-backup.mjs: set up and drive Xen Orchestra backups for vmh000. Runs ON the XO VM against the local
// xo-server with the checkout's own xo-lib (same pattern as xo-rotate.mjs), signed in with the agent
// token. Input on stdin, one JSON object: { token, action, ...args }. Output: JSON on the last line.
//
// Actions:
//   setup    idempotent: remote "vmh000-local (RAID 10)" = file:///mnt/xo-backups (a 500 GiB disk of the
//            xo VM, on the host's own array: guards against mistakes and bad patches, NOT against losing
//            the host; interim until the owner's NAS arrives); job "nightly guests (local)": incremental
//            ("delta") backup of the guests named in cfg.guests (SITE_GUESTS in site.conf) at 01:00 Europe/London, 7 kept, a full every 7th
//            run, report on failure; job "XO config + pool metadata (local)" at 00:30, 14 kept. The xo VM
//            itself is not in the VM job (it would back up its own backup disk); its configuration is
//            covered by the metadata job and it can be rebuilt from xo-vm/.
//   run      { job: "vm" | "metadata" } run that job's schedule now and wait for it to finish
//   list     backups on the remote, per VM
//   restore  { vmUuid } restore that VM's newest backup to Local storage as "[restore test] <name>"
//            with the tag "restore-test" and fresh MAC addresses; does NOT start it (the caller removes
//            its network first, so the copy can never clash with the live VM)
import { readFileSync } from 'node:fs'

const mod = await import('/opt/xo/xen-orchestra/packages/xo-lib/dist/index.js')
const Xo = mod.default?.default ?? mod.default
const cfg = JSON.parse(readFileSync(0, 'utf8'))
const xo = new Xo({ url: 'https://localhost' })
await xo.open()
await xo.signIn({ token: cfg.token })
const call = (m, p = {}) => xo.call(m, p)
const out = o => console.log(JSON.stringify(o))

const REMOTE = 'vmh000-local (RAID 10)'
const VMJOB = 'nightly guests (local)'
const MDJOB = 'XO config + pool metadata (local)'
const TZ = 'Europe/London'

const objects = await call('xo.getAllObjects')   // small lab: fetch all, filter here
const all = Object.values(objects)
const byName = (type, name) => all.find(o => o.type === type && o.name_label === name)

async function findRemote() {
  return (await call('remote.getAll')).find(r => r.name === REMOTE)
}
async function findJob(kind, name) {
  const jobs = await call(kind === 'vm' ? 'backupNg.getAllJobs' : 'metadataBackup.getAllJobs')
  return jobs.find(j => j.name === name)
}
async function scheduleOf(jobId) {
  return (await call('schedule.getAll')).find(s => s.jobId === jobId)
}

if (cfg.action === 'setup') {
  let remote = await findRemote()
  if (!remote) remote = await call('remote.create', { name: REMOTE, url: 'file:///mnt/xo-backups' })
  const test = await call('remote.test', { id: remote.id })
  if (!Array.isArray(cfg.guests) || cfg.guests.length === 0) throw new Error('setup needs guests (SITE_GUESTS in site.conf)')
  const vms = cfg.guests.map(n => byName('VM', n)?.id)
  if (vms.includes(undefined)) throw new Error('guest VM not found')
  const pool = all.find(o => o.type === 'pool')

  let vmJob = await findJob('vm', VMJOB)
  if (!vmJob) {
    await call('backupNg.createJob', {
      name: VMJOB,
      mode: 'delta',
      vms: { id: { __or: vms } },
      remotes: { id: remote.id },
      schedules: { s1: { cron: '0 1 * * *', timezone: TZ, enabled: true, name: 'nightly 01:00' } },
      settings: {
        '': { reportWhen: 'failure', fullInterval: 7, concurrency: 1, timezone: TZ },
        s1: { exportRetention: 7 },
      },
    })
    vmJob = await findJob('vm', VMJOB)
  }
  let mdJob = await findJob('md', MDJOB)
  if (!mdJob) {
    await call('metadataBackup.createJob', {
      name: MDJOB,
      xoMetadata: true,
      pools: { id: pool.id },
      remotes: { id: remote.id },
      schedules: { s1: { cron: '30 0 * * *', timezone: TZ, enabled: true, name: 'nightly 00:30' } },
      settings: { '': { reportWhen: 'failure' }, s1: { retentionXoMetadata: 14, retentionPoolMetadata: 14 } },
    })
    mdJob = await findJob('md', MDJOB)
  }
  out({ remote: remote.id, remoteTest: test, vmJob: vmJob.id, vmSchedule: (await scheduleOf(vmJob.id))?.id,
        mdJob: mdJob.id, mdSchedule: (await scheduleOf(mdJob.id))?.id, vms })
} else if (cfg.action === 'run') {
  const [kind, name] = cfg.job === 'vm' ? ['vm', VMJOB] : ['md', MDJOB]
  const job = await findJob(kind, name)
  const schedule = await scheduleOf(job.id)
  const t0 = Date.now()
  await call(kind === 'vm' ? 'backupNg.runJob' : 'metadataBackup.runJob', { id: job.id, schedule: schedule.id })
  // runJob may return before the work ends: wait for this run's log to finish.
  let log
  for (let i = 0; i < 720; i++) {
    const logs = Object.values(await call('backupNg.getAllLogs', {}))
    log = logs.filter(l => l.jobId === job.id && l.start >= t0 - 5000).sort((a, b) => b.start - a.start)[0]
    if (log && log.end !== undefined) break
    await new Promise(r => setTimeout(r, 5000))
  }
  const tasks = (log?.tasks ?? []).map(t => ({ data: t.data?.id ?? t.data?.type, status: t.status,
    message: t.result?.message, size: t.tasks?.flatMap(x => x.tasks ?? []).reduce((s, x) => s + (x.result?.size ?? 0), 0) }))
  out({ job: name, status: log?.status, seconds: log ? Math.round((log.end - log.start) / 1000) : null, tasks })
} else if (cfg.action === 'list') {
  const remote = await findRemote()
  const b = (await call('backupNg.listVmBackups', { remotes: [remote.id] }))[remote.id] ?? {}
  out(Object.fromEntries(Object.entries(b).map(([vm, list]) => [vm, list.map(x => ({ id: x.id, mode: x.mode, size: x.size, timestamp: new Date(x.timestamp).toISOString() }))])))
} else if (cfg.action === 'restore') {
  const remote = await findRemote()
  const list = ((await call('backupNg.listVmBackups', { remotes: [remote.id] }))[remote.id] ?? {})[cfg.vmUuid] ?? []
  const newest = list.sort((a, b) => b.timestamp - a.timestamp)[0]
  if (!newest) throw new Error('no backup for that VM')
  const sr = byName('SR', 'Local storage')
  const id = await call('backupNg.importVmBackup', { id: newest.id, sr: sr.id,
    settings: { vmNamePrefix: '[restore test] ', additionalVmTag: 'restore-test', newMacAddresses: true } })
  out({ restoredVm: id, fromBackup: newest.id, timestamp: new Date(newest.timestamp).toISOString() })
} else {
  throw new Error(`unknown action ${cfg.action}`)
}
await xo.close()
process.exit(0)
