#!/usr/bin/env python3
"""Copy the license notices for Go modules linked into a companion binary."""
import json
import shutil
import subprocess
import sys
from pathlib import Path

out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)
mods = json.loads(subprocess.check_output(["go", "list", "-m", "-json", "tailscale.com"]))
used = {mods["Path"]: mods["Dir"]}
for line in sys.stdin:
    if not line.strip():
        continue
    name, folder = line.strip().split("\t", 1)
    used[name] = folder


def copy_notices(owner, source):
    source = Path(source)
    dest = out / owner.replace("/", "_")
    files = sorted(p for p in source.iterdir() if p.is_file() and p.name.lower().startswith(("license", "notice", "copying", "patents", "copyright", "authors")))
    if not files:
        raise RuntimeError(f"No license notice found for {owner}")
    dest.mkdir(exist_ok=True)
    for file in files:
        shutil.copyfile(file, dest / file.name)


copy_notices("go-stdlib", subprocess.check_output(["go", "env", "GOROOT"], text=True).strip())
for owner, directory in sorted(used.items()):
    copy_notices(owner, directory)
