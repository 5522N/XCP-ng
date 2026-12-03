#!/usr/bin/python3 -I
# model-digest.py: pin the agent model's files in the agent's own Ollama store, and check them after a fail-closed stop
# (finding F23, rv-agent's answer relayed by the team lead, 2026-12-02).
#
# Why: ollama-guarded.sh stops the agent's Ollama the moment pf stops guarding it, but in the (at most ~1 s) window before
# that, anything on this Mac, or the agent container through Docker Desktop's proxy, could have reached Ollama's full API
# and replaced the agent's model (/api/create or /api/pull under the same name) with one that obeys someone else. So after
# any fail-closed stop, Ollama is not served again until the model's files are shown to be the ones recorded while the
# guard was known good.
#
# Usage (run by the owner's account; Python's standard library only):
#   model-digest.py record <models-dir> <model> <store.json>   pin <model>: the sha256 of its manifest file (set-model.sh
#                                                               runs this after a successful switch; or by hand at deploy)
#   model-digest.py verify <models-dir> <store.json>           exit 0 only if the pinned model's manifest still has the
#                                                               recorded sha256 AND every blob it names hashes to its own
#                                                               name (sha256-<hex>); otherwise exit 1 with one clear line
#   model-digest.py --selftest
#
# What it proves: the manifest pins every layer by digest, so an unchanged manifest plus blobs that match their digests
# means the model Ollama will load is byte-for-byte the recorded one. Verify reads every blob (the whole model, many GiB:
# tens of seconds), which is why it runs only after a fail-closed stop, not at every start.
# Limits: the store file is owner-writable; it protects against the container and other accounts (which cannot write the
# owner's files), not against the owner's own account. It pins ONE model: the one the agent uses (model.conf).
import hashlib, json, os, re, stat, sys, tempfile, time

NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*(/[A-Za-z0-9][A-Za-z0-9._-]*){0,2}(:[A-Za-z0-9][A-Za-z0-9._-]*)?$")


def manifest_path(models: str, model: str) -> str:
    """Where Ollama keeps <model>'s manifest: manifests/<host>/<namespace>/<name>/<tag>, with Ollama's defaults
    (host registry.ollama.ai, namespace library, tag latest). Refuses names that could leave the store (no '..')."""
    if not NAME_RE.match(model) or ".." in model:
        raise ValueError(f"not a model name: {model!r}")
    name, _, tag = model.partition(":")
    parts = name.split("/")
    if len(parts) == 1:
        parts = ["registry.ollama.ai", "library", parts[0]]
    elif len(parts) == 2:
        parts = ["registry.ollama.ai", *parts]
    return os.path.join(models, "manifests", *parts, tag or "latest")


def sha256_file(fn: str) -> str:
    h = hashlib.sha256()
    with open(fn, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 22), b""):
            h.update(chunk)
    return h.hexdigest()


def record(models: str, model: str, store: str) -> str:
    mp = manifest_path(models, model)
    entry = {"model": model, "manifest_sha256": sha256_file(mp), "recorded_at": time.strftime("%Y-%m-%dT%H:%M:%S")}
    os.makedirs(os.path.dirname(os.path.abspath(store)), exist_ok=True)
    tmp = store + ".new"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(entry, f)
        f.write("\n")
    os.replace(tmp, store)  # atomic: a reader sees the old pin or the new one, never half a file
    return f"recorded {model}: manifest sha256 {entry['manifest_sha256'][:16]}…"


def verify(models: str, store: str) -> tuple[bool, str]:
    try:
        entry = json.load(open(store, encoding="utf-8"))
        model, want = entry["model"], entry["manifest_sha256"]
    except (OSError, ValueError, KeyError, TypeError) as e:
        return False, f"no usable pinned digest in {store} ({type(e).__name__}); pin it with set-model.sh or model-digest.py record"
    try:
        mp = manifest_path(models, model)
        if not stat.S_ISREG(os.lstat(mp).st_mode):
            return False, f"{model}: the manifest is a symlink or not a regular file"
        got = sha256_file(mp)
    except (OSError, ValueError) as e:
        return False, f"{model}: manifest unreadable ({e})"
    if got != want:
        return False, f"{model}: manifest CHANGED since it was pinned (sha256 {got[:16]}… vs recorded {want[:16]}…)"
    try:
        m = json.load(open(mp, encoding="utf-8"))
        digests = [l["digest"] for l in [m.get("config") or {}, *(m.get("layers") or [])] if l.get("digest")]
    except (OSError, ValueError, AttributeError, TypeError) as e:
        return False, f"{model}: manifest is not readable JSON ({e})"
    if not digests:
        return False, f"{model}: the manifest names no blobs"
    for d in digests:
        algo, _, hexd = d.partition(":")
        if algo != "sha256" or not re.fullmatch(r"[0-9a-f]{64}", hexd):
            return False, f"{model}: unexpected digest {d[:80]!r} in the manifest"
        bp = os.path.join(models, "blobs", f"sha256-{hexd}")
        try:
            # rv-agent (2026-12-02): a blob must be a regular file of the store itself. A symlink could point the check at
            # a good copy elsewhere while Ollama follows a different path later, or at a device/FIFO that never ends;
            # lstat does not follow it.
            if not stat.S_ISREG(os.lstat(bp).st_mode):
                return False, f"{model}: blob sha256-{hexd[:16]}… is a symlink or not a regular file"
            if sha256_file(bp) != hexd:
                return False, f"{model}: blob sha256-{hexd[:16]}… does not match its name (changed on disk)"
        except OSError as e:
            return False, f"{model}: blob sha256-{hexd[:16]}… unreadable ({e})"
    return True, f"{model}: manifest and {len(digests)} blob(s) match the pinned digest"


def selftest() -> int:
    fails = 0

    def check(name, ok):
        nonlocal fails
        print(("PASS  " if ok else "FAIL  ") + name)
        fails += 0 if ok else 1

    with tempfile.TemporaryDirectory(prefix="wp-agent-digest-") as d:
        models, store = os.path.join(d, "models"), os.path.join(d, "state", "pin.json")
        os.makedirs(os.path.join(models, "blobs"))
        blobs = {}
        for content in (b"config-json", b"weights" * 1000):
            h = hashlib.sha256(content).hexdigest()
            open(os.path.join(models, "blobs", f"sha256-{h}"), "wb").write(content)
            blobs[content] = h
        man = {"config": {"digest": "sha256:" + blobs[b"config-json"]}, "layers": [{"digest": "sha256:" + blobs[b"weights" * 1000]}]}
        mp = manifest_path(models, "qwen-test:7b")
        os.makedirs(os.path.dirname(mp))
        open(mp, "w").write(json.dumps(man))
        check("manifest path follows Ollama's layout (registry.ollama.ai/library/<name>/<tag>)",
              mp.endswith(os.path.join("manifests", "registry.ollama.ai", "library", "qwen-test", "7b")))
        check("a name with .. is refused", _raises(lambda: manifest_path(models, "../../etc:x")))
        check("verify without a pin fails closed", not verify(models, store)[0])
        record(models, "qwen-test:7b", store)
        ok, msg = verify(models, store)
        check(f"verify passes on the pinned files ({msg})", ok)
        # A replaced model (what /api/create under the same name would do): a new manifest.
        open(mp, "w").write(json.dumps({**man, "layers": man["layers"] + [{"digest": "sha256:" + "0" * 64}]}))
        ok, msg = verify(models, store)
        check(f"a changed manifest is refused ({msg})", not ok and "CHANGED" in msg)
        open(mp, "w").write(json.dumps(man))
        # A blob changed in place on disk.
        bp = os.path.join(models, "blobs", "sha256-" + blobs[b"weights" * 1000])
        open(bp, "wb").write(b"evil" * 1000)
        ok, msg = verify(models, store)
        check(f"a blob that no longer matches its name is refused ({msg})", not ok and "does not match" in msg)
        # A blob replaced by a symlink to a file with the RIGHT content: still refused (not a regular file).
        good = os.path.join(d, "elsewhere")
        open(good, "wb").write(b"weights" * 1000)
        os.remove(bp); os.symlink(good, bp)
        ok, msg = verify(models, store)
        check(f"a blob that is a symlink (even to the right bytes) is refused ({msg})", not ok and "symlink" in msg)
        os.remove(bp); os.mkfifo(bp)
        ok, msg = verify(models, store)
        check(f"a blob that is a FIFO is refused without reading it ({msg})", not ok and "not a regular file" in msg)
        os.remove(bp)
        ok, msg = verify(models, store)
        check(f"a missing blob is refused ({msg})", not ok and "unreadable" in msg)
        open(store, "w").write("{not json")
        check("a corrupt pin file is refused", not verify(models, store)[0])
    print("ALL PASS" if not fails else f"{fails} FAILED")
    return 1 if fails else 0


def _raises(f) -> bool:
    try:
        f()
    except ValueError:
        return True
    return False


if __name__ == "__main__":
    a = sys.argv[1:]
    if a == ["--selftest"]:
        sys.exit(selftest())
    if len(a) == 4 and a[0] == "record":
        try:
            print(record(a[1], a[2], a[3]))
        except (OSError, ValueError) as e:
            print(f"model-digest: could not pin {a[2]}: {e}", file=sys.stderr)
            sys.exit(1)
        sys.exit(0)
    if len(a) == 3 and a[0] == "verify":
        ok, msg = verify(a[1], a[2])
        print(msg)
        sys.exit(0 if ok else 1)
    print(__doc__ or "usage: model-digest.py record <models> <model> <store> | verify <models> <store> | --selftest", file=sys.stderr)
    sys.exit(2)
