"""Report who has consented to LICENSE-EXCEPTION, and render the checklist.

Usage: exception-consent.py MANIFEST COMMENTS CHECKLIST_OUT

Prints "<n> <total> <missing names, | separated>" and writes a markdown
checklist to CHECKLIST_OUT. A holder counts as consented when the manifest
records a consent, or when a comment posted by one of that holder's accounts
contains the agreed phrase.
"""

import json
import sys
from datetime import datetime, timezone

MARKER = "<!-- exception-consent-checklist -->"


def consented(holder, comments, phrase):
    if holder.get("consented"):
        return True
    accounts = {a.lower() for a in holder.get("accounts", [])}
    return any(
        c["login"].lower() in accounts and phrase in (c["body"] or "")
        for c in comments
    )


def handle(holder):
    accounts = holder.get("accounts") or []
    if not accounts:
        return holder["name"] + " (no account)"
    return " / ".join("@" + a for a in accounts)


def render(manifest, rows):
    phrase = manifest["phrase"]
    done = sum(1 for r in rows if r["ok"])
    total = len(rows)
    lines = [
        MARKER,
        "### Exception consent",
        "",
        f"**{done} of {total}** copyright holders have consented to the "
        "additional permission in `LICENSE-EXCEPTION`.",
        "",
        "To consent, comment on this pull request:",
        "",
        "```",
        phrase,
        "```",
        "",
        "| Holder | Account | Consented |",
        "|---|---|---|",
    ]
    for r in sorted(rows, key=lambda r: (not r["ok"], -r["commits"], r["name"].lower())):
        lines.append(f"| {r['name']} | {handle(r['holder'])} | {'yes' if r['ok'] else ''} |")
    lines += [
        "",
        "<sub>Updated "
        f"{datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M UTC')}. "
        "Rewritten on every comment and push. "
        "Consent given by email is recorded in `LICENSE-EXCEPTION-CONSENT.json`.</sub>",
    ]
    return "\n".join(lines) + "\n"


def main(manifest_path, comments_path, out_path):
    with open(manifest_path, encoding="utf-8") as fh:
        manifest = json.load(fh)
    with open(comments_path, encoding="utf-8") as fh:
        comments = json.load(fh)
    if isinstance(comments, dict):
        comments = [comments]
    comments = [c for c in comments if isinstance(c, dict) and "login" in c]

    phrase = manifest["phrase"]
    rows = []
    for holder in manifest["holders"]:
        rows.append(
            {
                "name": holder["name"],
                "holder": holder,
                "commits": holder.get("commits", 0),
                "ok": consented(holder, comments, phrase),
            }
        )

    with open(out_path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(render(manifest, rows))

    missing = [r["name"] for r in rows if not r["ok"]]
    print(len(rows) - len(missing), len(rows), "|".join(missing))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], sys.argv[3])
