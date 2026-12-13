// quiet-hours.ts: the owner's quiet hours for the PHYSICAL host (rule of 2026-12-12): "No server reboots/restarts between
// 21:30 and 09:00 daily - emergency shutdowns are permitted at anytime required." It applies to the host only; VMs may be
// handled at any hour. Pure functions, no state, no I/O: plans.ts decides with them whether an approved host plan may
// START now or is held until the window ends (see plans.ts quietHold and startHeld).
//
// Time is the broker process's LOCAL time (the Mac's zone, Europe/London). Every computation works on local Date fields
// (getHours, new Date(y, m, d, 9, 0)) and never adds a fixed number of hours, so the two DST change nights (a 10 h and a
// 12 h night from 22:00) come out right.
//
// Covered (they would restart or power-cycle the physical host): host_maintenance (reboot and poweroff), host_bios (roadmap
// 2.2: its start; plans.ts adds its latest-start rule) and host_firmware unless its catalogue entry is an iLO update that
// leaves the host running (method "ilo-uri", reboot not "host").
// NOT covered: host_firmware ilo-uri, host_guests_up (starts guests only), every VM verb, autopilot runbooks (rb_*), guard
// containment, and the hardware monitor's A1/A1b (emergency shutdown) and A2 (hung-host NMI then ForceRestart, which the
// owner ruled an emergency): none of those go through these functions.
//
// Override: QUIET_HOURS_OFF=1 (exactly "1") in the broker's environment switches enforcement off; for the owner only.

/** The window, as the owner gave it (local time, HH:MM). FROM is inside the window, TO is the first minute outside it. */
export const QUIET_FROM = "21:30", QUIET_TO = "09:00";
/** The hold line a held plan carries (plans.ts hold_reason) and the reason quietReason gives for a covered plan. */
export const QUIET_HOLD_TEXT = `quiet hours (${QUIET_FROM}-${QUIET_TO}): starts at ${QUIET_TO}`;
/** The longest a hold can last: from QUIET_FROM to QUIET_TO plus one hour of DST slack (11.5 h + 1 h). plans.ts honours
 *  a held_until only this close after the approval, so a damaged plan file cannot keep an approval alive for ever. */
export const QUIET_HOLD_MAX_MS = 12.5 * 3600_000;

/** Minutes after local midnight of an "HH:MM" constant. */
const minutesOf = (hhmm: string) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };
const FROM_MIN = minutesOf(QUIET_FROM), TO_MIN = minutesOf(QUIET_TO);

/** True from 21:30:00 up to (not including) 09:00:00 local time. The window crosses midnight (FROM > TO). */
export function inQuietHours(now: Date): boolean {
	const m = now.getHours() * 60 + now.getMinutes();
	return FROM_MIN > TO_MIN ? m >= FROM_MIN || m < TO_MIN : m >= FROM_MIN && m < TO_MIN;
}

/** The next 09:00 local strictly after `now` (at 09:00 exactly, the next day's). Built from local date fields: setDate
 *  moves one calendar day and keeps 09:00 local across a DST change and a month or year end. */
export function nextQuietEnd(now: Date): Date {
	const h = Math.floor(TO_MIN / 60), mi = TO_MIN % 60;
	const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, mi, 0, 0);
	if (end.getTime() <= now.getTime()) { end.setDate(end.getDate() + 1); end.setHours(h, mi, 0, 0); }
	return end;
}

/** Why a plan of `verb` with `resolved` (the plan's approved content, never the caller's raw args) must not START in quiet
 *  hours, or null when the rule does not cover it. Fail closed for host_firmware: only an entry that says exactly ilo-uri
 *  and no host reboot is let through; any other or missing method counts as a host restart. */
export function quietReason(verb: string, resolved: Record<string, unknown> | null | undefined): string | null {
	// Roadmap 2.2: a BIOS experiment reboots the host (its START only: a back-out inside a running job is the job's and runs
	// at any hour, Ruling D). Its latest-start rule (it must END before 21:30) is applied in plans.ts quietHold with bios.ts.
	if (verb === "host_maintenance" || verb === "host_bios") return QUIET_HOLD_TEXT;
	if (verb === "host_firmware") {
		const r = resolved && typeof resolved === "object" ? resolved : {};
		return r.method === "ilo-uri" && r.reboot !== "host" ? null : QUIET_HOLD_TEXT;
	}
	return null;
}

/** The owner's override: QUIET_HOURS_OFF exactly "1" (anything else, including "true", keeps quiet hours enforced). */
export function quietHoursOff(env: Record<string, string | undefined>): boolean {
	return env.QUIET_HOURS_OFF === "1";
}
