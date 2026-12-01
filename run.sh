#!/usr/bin/env bash
# Convenience launcher: creates a virtualenv, installs Flask, starts the server.
set -euo pipefail
cd "$(dirname "$0")"
command -v g++ >/dev/null || echo "WARNING: g++ not found on PATH (install GCC, see README)"
[ -d .venv ] || python3 -m venv .venv
. .venv/bin/activate
pip install -q -r requirements.txt
exec python app.py
