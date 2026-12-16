"""Downloads one file and keeps it only when its SHA-256 is the expected one: fetch.py SHA256 URL FILE."""
import hashlib
import os
import sys
import urllib.request

expected, url, target = sys.argv[1:]
digest = hashlib.sha256()
with urllib.request.urlopen(url, timeout=60) as source, open(target + ".part", "wb") as file:
    while part := source.read(1 << 20):
        digest.update(part)
        file.write(part)
if digest.hexdigest() != expected:
    sys.exit(f"{url} has SHA-256 {digest.hexdigest()}, expected {expected}.")
os.rename(target + ".part", target)
