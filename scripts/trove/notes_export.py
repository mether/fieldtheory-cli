"""Export Apple Notes as JSON lines on stdout, for `src/trove/notes-source.ts`.

Run: uv run --quiet --with apple-notes-parser==0.2.0 python3 -I scripts/trove/notes_export.py [--fixture notes.json]

Read-only: the Notes store is copied to a private temp dir, parsed there, and the copy is
deleted before exit. Nothing is written to disk. Locked notes and Recently Deleted are
dropped, and every note is secret-scrubbed (per note, then corpus-wide) before it is printed.
"""
import json
import os
import shutil
import sqlite3
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from secret_scrub import REDACTION, scrub_secrets  # noqa: E402

STORE = os.path.expanduser("~/Library/Group Containers/group.com.apple.notes/NoteStore.sqlite")
DROP_FOLDERS = {"Recently Deleted"}


def snapshot(store):
    tmp = tempfile.mkdtemp(prefix="trove-notes-")
    os.chmod(tmp, 0o700)
    dst = os.path.join(tmp, os.path.basename(store))
    shutil.copy2(store, dst)
    for suffix in ("-wal", "-shm"):
        if os.path.exists(store + suffix):
            shutil.copy2(store + suffix, dst + suffix)
    return tmp, dst


def iso(value):
    return value.isoformat() if hasattr(value, "isoformat") else (str(value) if value else None)


def folder_of(note):
    folder = getattr(note, "folder", None)
    if folder is None:
        return None
    try:
        return note.get_folder_path() or getattr(folder, "name", None)
    except Exception:  # noqa: BLE001 - parser raises on orphaned folders
        return getattr(folder, "name", None)


def to_record(note):
    return {
        "id": getattr(note, "uuid", None),
        "title": getattr(note, "title", None) or "",
        "text": getattr(note, "content", None) or "",
        "links": list(getattr(note, "links", None) or []),
        "folder": folder_of(note),
        "created": iso(getattr(note, "creation_date", None)),
        "modified": iso(getattr(note, "modification_date", None)),
        "locked": bool(getattr(note, "is_password_protected", False)),
    }


def keep(rec):
    return rec["id"] and not rec["locked"] and rec["folder"] not in DROP_FOLDERS


def scrub(recs):
    literals = set()
    for rec in recs:
        for field in ("title", "text"):
            rec[field], _, found = scrub_secrets(rec[field])
            literals |= found
        rec["links"] = [scrub_secrets(link)[0] for link in rec["links"]]
    for rec in recs:
        for field in ("title", "text"):
            for literal in literals:
                if literal:
                    rec[field] = rec[field].replace(literal, REDACTION)
    return recs


def card_links(copy):
    """Link-preview cards keep their URL in an attachment row, not in the note text, and the parser skips them."""
    con = sqlite3.connect(f"file:{copy}?mode=ro", uri=True)
    try:
        rows = con.execute("""SELECT n.ZIDENTIFIER, a.ZURLSTRING FROM ZICCLOUDSYNCINGOBJECT a
                              JOIN ZICCLOUDSYNCINGOBJECT n ON n.Z_PK = a.ZNOTE WHERE a.ZURLSTRING IS NOT NULL""").fetchall()
    finally:
        con.close()
    out = {}
    for note_id, url in rows:
        out.setdefault(note_id, []).append(url)
    return out


def load(fixture):
    if fixture:
        return [to_plain(r) for r in json.load(open(fixture))]
    from apple_notes_parser import AppleNotesParser

    tmp, copy = snapshot(STORE)
    try:
        parser = AppleNotesParser(copy)
        parser.load_data()
        cards = card_links(copy)
        recs = [to_record(n) for n in parser.notes]
        for rec in recs:
            rec["links"] += [u for u in cards.get(rec["id"], []) if u not in rec["links"]]
        return recs
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def to_plain(rec):
    return {"id": rec.get("id"), "title": rec.get("title") or "", "text": rec.get("text") or "",
            "links": rec.get("links") or [], "folder": rec.get("folder"), "created": rec.get("created"),
            "modified": rec.get("modified"), "locked": bool(rec.get("locked"))}


def main():
    fixture = sys.argv[sys.argv.index("--fixture") + 1] if "--fixture" in sys.argv else None
    recs = load(fixture)
    kept = scrub([r for r in recs if keep(r)])
    for rec in kept:
        rec.pop("locked", None)
        sys.stdout.write(json.dumps(rec, ensure_ascii=False) + "\n")
    sys.stderr.write(f"notes: {len(recs)} read, {len(kept)} exported, {len(recs) - len(kept)} dropped\n")


if __name__ == "__main__":
    main()
