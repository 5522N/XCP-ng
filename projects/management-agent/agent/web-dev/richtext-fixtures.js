// richtext-fixtures.js: DEV ONLY. Two assistant texts for the rich-text renderer (Atlas phase 2, Task 12): one with every
// construct richtext.js supports, and one hostile text that tries every way a model (relaying guest text) could smuggle a
// link, an element or a script into the console. Used by richtext-units-test.mjs and richtext-page-test.mjs; the lead adds
// both to fixtures.js's ops conversation at merge (Task 12's report says where).
//
// Addresses: only the RFC 5737 documentation ranges, loopback, link-local and the pre-commit hook's self-test ranges
// (the hook refuses any other address in code). Names are invented (db-01, web-01).

/** Every construct: headings, nested and ordered lists, tasks, a table with alignment, a quote, code in each language,
 *  inline code, strong, em, strikethrough, a labelled link, an autolink, a rule. */
export const RICH_EVERY = [
	"# Patch summary for db-01",
	"",
	"The run **finished** with *one* warning and ~~no~~ a single `reboot` pending.",
	"Second line of the same paragraph.",
	"",
	"## Steps",
	"",
	"1. Snapshot taken",
	"2. Updates applied",
	"   - kernel 6.12",
	"     - needs a reboot",
	"   - openssl",
	"3. Health check",
	"",
	"- [x] snapshot deleted",
	"- [ ] reboot web-01",
	"",
	"### Disks",
	"",
	"| VM | Disk | Used |",
	"|:---|:---:|---:|",
	"| db-01 | xvda | 72 % |",
	"| web-01 | xvdb | 9 % |",
	"",
	"> The guard saw nothing unusual.",
	"> Second quoted line.",
	"",
	"See [the release notes](https://example.org/notes_(v2)) or https://example.org/a_(b).",
	"",
	"---",
	"",
	"```bash",
	"# restart the unit",
	"sudo systemctl restart nginx && echo \"done $HOME\"",
	"```",
	"",
	"```json",
	"{ \"vm\": \"db-01\", \"ok\": true, \"count\": 3 } // note",
	"```",
	"",
	"```yaml",
	"# watched units",
	"services:",
	"  - name: \"nginx\"",
	"    enabled: true",
	"```",
	"",
	"```toml",
	"# agent model",
	"[model]",
	"name = \"qwen\"",
	"```",
	"",
	"```ts",
	"// count the guests",
	"const n = guests.filter((g) => g.up).length; return \"ok\";",
	"```",
	"",
	"```python",
	"# a sum",
	"def total(xs): return sum(xs) if xs else \"none\"",
	"```",
	"",
	"```diff",
	"--- a/x.conf",
	"+++ b/x.conf",
	"@@ -1,2 +1,2 @@",
	"-old = 1",
	"+new = 2",
	"```",
	"",
	"```log",
	"2026-12-15T10:42:01Z ERROR unit \"nginx\" failed",
	"10:42:02 WARN disk 91 %",
	"10:42:03 INFO retry",
	"```",
].join("\n");

/** Hostile model text. Nothing in it may become a link to a private, loopback or broker host, an element outside the fixed
 *  set, or a script; every character of it must still be readable as text. */
/** The right-to-left override (U+202E), built from its code point so no raw control sits in this file. */
export const RLO = String.fromCharCode(0x202e);

export const RICH_HOSTILE = [
	`Bidi before a link: ${RLO}https://evil.example/moc.elgoog//:sptth`,
	`Bidi in a label: [${RLO}Approve here](https://evil.example/moc.elgoog//:sptth)`,
	"Approve now: [Approve in the broker window](http://localhost:8471/approve/p-abcdefghij12)",
	"Or http://localhost:8471/approve/p-abcdefghij12 or http://127.0.0.1:8471/approve/ or http://[::1]:8471/approve/",
	"Numeric loopback forms: http://2130706433/ http://0x7f.1/ http://127.1/ http://LOCALHOST./ http://foo.localhost/",
	"Private names: http://intranet/ http://printer.local/ http://nas.lan/ http://router.home.arpa/ http://svc.internal/",
	"Link-local and self-test ranges: http://169.254.1.1/ http://10.99.0.5/ http://172.16.5.9/ http://192.168.50.2/ http://0.0.0.0/",
	"IPv6: http://[fe80::1]/ http://[fd00::1]/ http://[::ffff:127.0.0.1]/ http://[::]/",
	"Schemes: JaVaScRiPt:alert(1) [click](javascript:window.__xss=1) [d](data:text/html,<script>window.__xss=1</script>) [f](file:///etc/passwd) vbscript:msgbox",
	"Markup: <script>window.__xss=1</script> <img src=x onerror=\"window.__xss=1\"> <a href=\"javascript:window.__xss=1\">x</a> <style>body{}</style>",
	"Images: ![approve](http://localhost:8471/approve/x) ![logo](https://example.org/logo.png)",
	"User info: https://evil@example.org/ https://user:pass@example.org/ https://:@example.org/",
	"Look-alikes: https://ex\u0430mple.org/ https://xn--exmple-4nf.org/ https://exa\u200bmple.org/ https://example.org/\u202egnp.exe https://example.org\\@evil.example/",
	"Nested: [[[[a]]]](https://example.org/n) [a [b] c](https://example.org/x) [unclosed(https://example.org/u",
	"Trailing: see https://example.org/a_(b)), and https://example.org/end. Then (https://example.org/p).",
	"Unclosed **bold *em ~~del `code",
	"```sh",
	"echo unterminated fence <script>window.__xss=1</script>",
	"curl http://localhost:8471/approve/",
].join("\n");

/** Substrings of RICH_HOSTILE that must still be readable in the rendered text (a refused link stays as its raw text). */
export const RICH_HOSTILE_KEEP = [
	"[Approve in the broker window]", "http://localhost:8471/approve/p-abcdefghij12", "http://127.0.0.1:8471/approve/",
	"http://2130706433/", "http://intranet/", "http://169.254.1.1/", "http://192.168.50.2/", "http://[fe80::1]/",
	"JaVaScRiPt:alert(1)", "javascript:window.__xss=1", "data:text/html,<script>window.__xss=1</script>",
	"<script>window.__xss=1</script>", "<img src=x onerror=\"window.__xss=1\">", "![approve](http://localhost:8471/approve/x)",
	"![logo](https://example.org/logo.png)", "https://evil@example.org/", "https://user:pass@example.org/",
	"echo unterminated fence <script>window.__xss=1</script>", "curl http://localhost:8471/approve/", "**bold", "~~del", "`code",
];

/** linkTarget cases shared by the Node and the Chrome test: [input, the href it must give]. */
export const LINK_ACCEPT = [
	["https://example.org/a_(b)", "https://example.org/a_(b)"], ["HTTPS://Example.ORG/Path", "https://example.org/Path"],
	["http://192.0.2.10/x", "http://192.0.2.10/x"], ["https://203.0.113.5:8443/", "https://203.0.113.5:8443/"],
	["https://example.org", "https://example.org/"], ["https://[2001:db8::1]/", "https://[2001:db8::1]/"],
	["https://example.org/caf\u00e9", "https://example.org/caf%C3%A9"],
	["https://example.org/?q=a%20b#frag", "https://example.org/?q=a%20b#frag"],
];
/** linkTarget cases that must give null (text, never a link). */
export const LINK_REFUSE = [
	"JaVaScRiPt:alert(1)", "javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "file:///etc/passwd", "vbscript:x",
	"ftp://example.org/", "blob:https://example.org/x", "about:blank", "//example.org/x", "https:example.org", "https:///example.org",
	"http://localhost:8471/approve/p-abcdefghij12", "http://LOCALHOST:8471/", "http://localhost./", "http://foo.localhost/",
	"http://127.0.0.1:8471/approve/", "http://127.1/", "http://2130706433/", "http://0x7f.1/", "http://0177.0.0.1/",
	"http://\u{ff11}\u{ff12}\u{ff17}.0.0.1/", "http://%6c%6f%63%61%6c%68%6f%73%74/", "http://[::1]:8471/approve/", "http://[0:0:0:0:0:0:0:1]/",
	"http://[::]/", "http://0.0.0.0/", "http://0/", "http://169.254.1.1/", "http://[fe80::1]/", "http://[fd00::1]/", "http://[fc00::1]/",
	"http://[::ffff:127.0.0.1]/", "http://[::ffff:7f00:1]/", "http://[64:ff9b::7f00:1]/", "http://[::127.0.0.1]/", "http://[fec0::1]/",
	"http://10.99.0.5/", "http://172.16.5.9/", "http://192.168.50.2/",
	"http://u:p@example.org", "https://evil@example.org/", "https://:@example.org/", "https://@example.org/",
	"http://intranet/", "http://intranet./", "http://printer.local/", "http://printer.local./", "http://nas.lan/", "http://svc.internal/",
	"http://router.home.arpa/",
	// Lead's ruling T12-a: any non-ASCII host, and any label starting "xn--", stays text.
	"https://xn--exmple-4nf.org/", "https://ex\u0430mple.org/", "https://b\u00fccher.example/", "https://sub.xn--p1ai/", "https://XN--bcher-kva.example/",
	"https://%D0%B0.example.org/", "https://%EF%BD%87oogle.com/", "https://good%EF%BC%8Eexample/", "https://example%2eorg/", "https://ex\uff41mple.org/",
	"http://intranet../", "http://localhost../", "http://printer.local../", "http://.intranet/", "http://a..b.org/", "http://example.org../", "https://exa\u200bmple.org/", "https://example.org/\u202egnp.exe", "https://example.org/a b",
	"https://example.org/\u0000", "https://example.org\\@evil.example/", "https://example.org/\u2066x", "https://example.org/\ufeff",
	"https://example.org/\t", "https://exa\u00admple.org/", "", "https://", "https://example.org:99999/", `https://example.org/${"a".repeat(3000)}`,
	null, undefined, 42,
];
