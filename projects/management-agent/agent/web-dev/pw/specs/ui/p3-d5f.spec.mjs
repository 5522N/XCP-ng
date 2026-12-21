// p3-d5f.spec.mjs: a PORT-ONLY check (no line of ui-test.mjs prints it; listed in tools/port-only.json). Final review D5 (A11Y-5)
// says "an accepted Retry gives the focus to the field". The original check (p3-fr-de.spec.mjs, ui-test.mjs 4025-4059, kept there
// exactly as it was) presses Retry 800 ms after a "lost-reply" send; by then the stream's own lookup has PROBABLY settled the send
// already (the P3 porter's finding: Retry is hidden at that moment), so the hand-off it claims to test may never happen and the
// check can pass vacuously.
//
// This check makes the precondition real: the conversation's stream is held (dropStream "transient" for 6 s), so nothing but the
// Retry can settle the send; it waits until the send is really "unknown" with Retry shown, presses Retry from the keyboard (focus,
// then Enter), waits for "accepted", and reads the focus then and again 1,200 ms later (the original's settle). The precondition is part of the check's condition, so a run
// in which the send was never unknown cannot pass it.
//
// Marked test.fail: it is expected to fail on the console as it stands (ruling D5-F, fix queued). When the console is fixed the
// test passes, test.fail turns that into a failure, and test.fail must then be removed.
import { test, mockChecks } from "../../lib/fixtures.mjs";
import { uiHelpers } from "../../lib/ui-helpers.mjs";
import { p3 } from "./p3-helpers.mjs";

const NAME = "final review D5 (A11Y-5), strengthened: with the stream held, Retry pressed from the keyboard while the send is really unknown, the send accepted: the field has the focus, never the body";

test("final review D5 (A11Y-5), strengthened: an accepted Retry gives the focus to the field (stream held)", mockChecks(NAME), async ({ con, context, page, check }) => {
	test.fail(true, "known console defect, ruling D5-F, fix queued");
	test.info().annotations.push({ type: "known defect", description: "known console defect, ruling D5-F, fix queued" });
	const { ev } = con, h = uiHelpers(con, { context }), p = p3(con, h);
	const act = () => ev(`(() => { const a = document.activeElement; return a === document.body || !a ? "body" : a.id ? "#" + a.id : a.className; })()`);
	await con.go("#theme=atlas&tab=fleet&dock=agent&conv=ops");
	const r = {};
	// Hold the stream: a transient drop that reconnects only after 6 s, so no stream event can settle the send before Retry.
	r.dropped = await ev(`window.__mock.dropStream("ops", "transient", 6000)`);
	await ev(`window.__mock.sendMode("lost-reply")`);
	await h.t11type("d5f retry"); await h.t11submit();
	// The send is really unknown: the state word and the Retry button both say so.
	const before = await p.until(h.t11, (x) => x.send === "unknown" && x.retry === true, 4000);
	r.before = { send: before.send, retry: before.retry };
	await ev(`window.__mock.sendMode("ok")`);
	await ev(`(document.querySelector("#send-retry").focus(), true)`);
	r.retryFocused = await act();
	await page.keyboard.press("Enter");
	const after = await p.until(h.t11, (x) => x.send === "accepted", 4000);
	r.after = { send: after.send, retry: after.retry };
	r.focus = await act(); // the focus the moment "accepted" shows
	// (a measured settle: the original read the focus 1,200 ms after the click; so the verdict cannot rest on reading too early)
	await con.wait(1200);
	r.focusLater = await act();
	check(NAME, r.dropped >= 1 && r.before.send === "unknown" && r.before.retry === true && r.retryFocused === "#send-retry" && r.after.send === "accepted" && r.focus === "#prompt" && r.focusLater === "#prompt", JSON.stringify(r));
	await con.clearComposer();
});
