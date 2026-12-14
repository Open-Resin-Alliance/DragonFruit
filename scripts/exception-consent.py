"""Report which copyright holders have consented to LICENSE-EXCEPTION.

Usage: exception-consent.py MANIFEST COMMENTS

Prints two lines: "<n> <total> <missing names, | separated>".
A holder counts as consented when the manifest records a consent, or when a
comment posted by one of that holder's accounts contains the agreed phrase.
"""

import json
import sys


def main(manifest_path, comments_path):
    with open(manifest_path, encoding="utf-8") as fh:
        manifest = json.load(fh)
    with open(comments_path, encoding="utf-8") as fh:
        comments = json.load(fh)
    if isinstance(comments, dict):
        comments = [comments]
    comments = [c for c in comments if isinstance(c, dict) and "login" in c]

    phrase = manifest["phrase"]
    missing = []
    for holder in manifest["holders"]:
        if holder.get("consented"):
            continue
        accounts = {a.lower() for a in holder.get("accounts", [])}
        if any(
            c["login"].lower() in accounts and phrase in (c["body"] or "")
            for c in comments
        ):
            continue
        missing.append(holder["name"])

    print(len(manifest["holders"]) - len(missing), len(manifest["holders"]), "|".join(missing))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
