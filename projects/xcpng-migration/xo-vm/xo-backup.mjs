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
//            setup does NOT change a job that already exists (E140, 2026-12-01): it compares the VM job's VM selection,
//            schedule (cron, time zone) and retention with the wanted ones and lists every difference in "drift", then
//            exits with status 3, so a guest added to SITE_GUESTS later is reported instead of silently left out.
//            Bringing the job in line (backupNg.editJob) is left to the owner: its parameters were not verified here.
//   run      { job: "vm" | "metadata" } run that job's schedule now and wait for it to finish (up to 1 h); exits 3
//            with status "still running after 1 h" if it has not finished, and fails clearly if setup was not run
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
  // Drift of an existing VM job from what this setup would create (E140). Read-only: nothing is edited.
  const vmSchedule = await scheduleOf(vmJob.id)
  const drift = []
  const sel = vmJob.vms?.id
  const have = (typeof sel === 'string' ? [sel] : Array.isArray(sel?.__or) ? sel.__or : []).slice().sort()
  const want = vms.slice().sort()
  if (JSON.stringify(have) !== JSON.stringify(want)) {
    const name = id => all.find(o => o.id === id)?.name_label ?? id
    drift.push({ field: 'vms', job: have.map(name), wanted: want.map(name),
      missing: want.filter(v => !have.includes(v)).map(name), extra: have.filter(v => !want.includes(v)).map(name) })
  }
  if (!vmSchedule) drift.push({ field: 'schedule', job: null, wanted: '0 1 * * * ' + TZ })
  else if (vmSchedule.cron !== '0 1 * * *' || vmSchedule.timezone !== TZ)
    drift.push({ field: 'schedule', job: `${vmSchedule.cron} ${vmSchedule.timezone}`, wanted: '0 1 * * * ' + TZ })
  const retention = vmSchedule ? vmJob.settings?.[vmSchedule.id]?.exportRetention : undefined
  if (retention !== 7) drift.push({ field: 'exportRetention', job: retention ?? null, wanted: 7 })
  out({ remote: remote.id, remoteTest: test, vmJob: vmJob.id, vmSchedule: vmSchedule?.id,
        mdJob: mdJob.id, mdSchedule: (await scheduleOf(mdJob.id))?.id, vms, drift })
  if (drift.length) {
    console.error(`setup: the existing job "${VMJOB}" differs from the wanted one (see "drift"); it was NOT changed`)
    await xo.close()
    process.exit(3)
  }
} else if (cfg.action === 'run') {
  const [kind, name] = cfg.job === 'vm' ? ['vm', VMJOB] : ['md', MDJOB]
  const job = await findJob(kind, name)
  if (!job) throw new Error(`no backup job "${name}": run setup first`)
  const schedule = await scheduleOf(job.id)
  if (!schedule) throw new Error(`the backup job "${name}" has no schedule: run setup first`)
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
  // The wait ended without the run finishing (E140): say so and fail, never report a running job as a result.
  if (!log || log.end === undefined) {
    out({ job: name, status: 'still running after 1 h', started: log ? new Date(log.start).toISOString() : null })
    await xo.close()
    process.exit(3)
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
