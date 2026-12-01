#!/usr/bin/env python3
"""
Profile-Guided Optimization (PGO) Demonstrator using GCC
=========================================================

Flask backend that drives a *real* GCC PGO workflow:

    1. g++ -O2                         -> baseline binary
    2. run baseline N times            -> median runtime
    3. g++ -O2 -fprofile-generate=DIR  -> instrumented binary
    4. run instrumented binary once    -> .gcda profile files in DIR
    5. g++ -O2 -fprofile-use=DIR       -> PGO binary (same DIR, same object path)
    6. run PGO binary N times          -> median runtime
    7. objdump both binaries           -> assembly comparison

Nothing in here is simulated: every number returned to the browser is
produced by executing GCC / the compiled binaries / objdump on this machine.

SECURITY MODEL
--------------
* The browser can NOT submit source code or commands. It can only choose:
    - a sample id          (whitelisted in SAMPLES below)
    - a workload preset    (whitelisted per sample)
    - a number of runs     (integer, clamped to MIN_RUNS..MAX_RUNS)
    - a pipeline step name (whitelisted in DEPENDS)
* All subprocesses are launched with an argument list (never shell=True),
  with a scrubbed environment, a timeout, and in a per-run workspace
  directory whose name is a server-generated random hex id.
* The server binds to 127.0.0.1 by default.
"""

import difflib
import os
import platform
import re
import shlex
import shutil
import signal
import statistics
import subprocess
import threading
import time
import uuid
from pathlib import Path

from flask import Flask, jsonify, render_template, request
from werkzeug.exceptions import HTTPException

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
BASE_DIR = Path(__file__).resolve().parent
SAMPLES_DIR = BASE_DIR / "samples"
WORKSPACE_ROOT = BASE_DIR / "workspace"

COMPILE_TIMEOUT = 120      # seconds for any single compiler / linker command
RUN_TIMEOUT = 30           # seconds for any single execution of a binary
TOOL_TIMEOUT = 30          # seconds for objdump / size / --version calls
MAX_OUTPUT_CHARS = 20000   # truncate stdout/stderr returned to the browser
MIN_RUNS, MAX_RUNS, DEFAULT_RUNS = 3, 25, 9
WARMUP_RUNS = 1            # untimed warm-up executions before each benchmark
MAX_WORKSPACES = 12        # old workspaces beyond this are deleted
WORKSPACE_TTL = 3600       # seconds before an idle workspace is purged
MAX_ASM_LINES = 4000       # cap on disassembly lines returned per binary
NOISE_FLOOR_PCT = 2.0      # differences below this are always "inconclusive"

# Flags shared by all three builds. Only -fprofile-* differ between them.
COMMON_FLAGS = ["-O2", "-std=c++17"]

# Compiler is chosen by the *server operator* (env var), never by the browser.
CXX = os.environ.get("PGO_CXX") or shutil.which("g++")
OBJDUMP = shutil.which("objdump")
SIZE_TOOL = shutil.which("size")

# Whitelisted sample programs. Workload arguments are defined here, so every
# binary (baseline, instrumented, PGO) always receives identical input.
# Each sample prints:  checksum=<hex>  and  kernel_ms=<float>
SAMPLES = {
    "branch_classifier": {
        "title": "Skewed Branch Classifier",
        "file": "branch_classifier.cpp",
        "focus": ["classify_records"],
        "summary": "Classifies 32-bit records with a branch ladder whose outcomes are "
                   "heavily skewed (~90% / 8% / 2% / <0.5%).",
        "why": "Branch probabilities let GCC place the common path as fall-through code "
               "and move the rare handlers out of the hot loop.",
        "args_help": "records, passes, seed",
        "presets": {
            "small":  ["1000000", "20", "12345"],
            "medium": ["2000000", "80", "12345"],
            "large":  ["4000000", "150", "12345"],
        },
    },
    "vm_interpreter": {
        "title": "Bytecode Interpreter",
        "file": "vm_interpreter.cpp",
        "focus": ["run_vm"],
        "summary": "A tiny register VM runs a pseudo-random instruction stream where "
                   "ADD / XOR / MUL dominate and DIV / MOD / TRAP are rare.",
        "why": "Interpreter dispatch is a classic PGO target: block layout and switch "
               "lowering depend on which opcodes are actually hot.",
        "args_help": "program length, passes, seed",
        "presets": {
            "small":  ["1000000", "10", "777"],
            "medium": ["1000000", "40", "777"],
            "large":  ["2000000", "60", "777"],
        },
    },
    "virtual_dispatch": {
        "title": "Polymorphic Dispatch",
        "file": "virtual_dispatch.cpp",
        "focus": ["sum_weights"],
        "summary": "Calls a virtual method over a shuffled array of shapes where one "
                   "concrete type (Rect) accounts for ~80% of the objects.",
        "why": "Value profiling can reveal the dominant call target so GCC can "
               "speculatively devirtualize and inline it (indirect call promotion).",
        "args_help": "objects, passes, seed",
        "presets": {
            "small":  ["500000", "20", "2024"],
            "medium": ["1000000", "40", "2024"],
            "large":  ["1500000", "100", "2024"],
        },
    },
}

# Step dependency graph. Keys double as the whitelist of runnable steps.
DEPENDS = {
    "baseline_build":   [],
    "baseline_run":     ["baseline_build"],
    "instrument_build": [],
    "profile_run":      ["instrument_build"],
    "pgo_build":        ["profile_run"],
    "pgo_run":          ["pgo_build", "baseline_run"],
    "compare":          ["pgo_run"],
    "rebench":          ["pgo_run"],
}
STEP_ORDER = ["baseline_build", "baseline_run", "instrument_build",
              "profile_run", "pgo_build", "pgo_run", "compare"]

RUN_ID_RE = re.compile(r"^[0-9a-f]{16}$")

app = Flask(__name__, static_folder="static", template_folder="templates")
app.json.sort_keys = False

# One heavy step at a time: concurrent benchmarks would distort each other.
EXEC_LOCK = threading.Lock()
RUNS = {}                          # run_id -> state dict
RUNS_LOCK = threading.Lock()


class StepError(Exception):
    """A pipeline step failed in an expected, reportable way."""

    def __init__(self, message, commands=None, hint=None):
        super().__init__(message)
        self.message = message
        self.commands = commands or []
        self.hint = hint


# ---------------------------------------------------------------------------
# Subprocess helpers
# ---------------------------------------------------------------------------
def safe_env():
    """Minimal environment: no inherited CXXFLAGS, GCOV_PREFIX, LD_PRELOAD..."""
    env = {"PATH": os.environ.get("PATH", ""), "LC_ALL": "C", "LANG": "C"}
    if os.name == "nt":
        env["SYSTEMROOT"] = os.environ.get("SYSTEMROOT", "")
    return env


def clip(text):
    if len(text) <= MAX_OUTPUT_CHARS:
        return text
    return text[:MAX_OUTPUT_CHARS] + "\n... [output truncated]"


def run_cmd(argv, cwd, timeout, workdir=None):
    """
    Run `argv` (a list, never a shell string) with a timeout.
    Returns a dict describing the execution. Never raises for non-zero exit.
    """
    shown = shlex.join(argv)
    if workdir:
        shown = shown.replace(str(workdir), "$WORKDIR")
    kwargs = {"start_new_session": True} if os.name != "nt" else {}
    t0 = time.perf_counter()
    try:
        proc = subprocess.Popen(argv, cwd=str(cwd), stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, env=safe_env(),
                                text=True, errors="replace", **kwargs)
    except OSError as exc:
        raise StepError(f"Could not start {os.path.basename(argv[0])}: {exc}")

    timed_out = False
    try:
        out, err = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
        try:
            if os.name != "nt":
                os.killpg(proc.pid, signal.SIGKILL)   # kill the whole group
            else:
                proc.kill()
        except OSError:
            pass
        out, err = proc.communicate()
    elapsed = time.perf_counter() - t0
    return {
        "cmd": shown,
        "returncode": proc.returncode,
        "stdout": clip(out or ""),
        "stderr": clip(err or ""),
        "seconds": round(elapsed, 4),
        "timed_out": timed_out,
        "_wall_ms": elapsed * 1000.0,
    }


def public_cmd(c):
    """Strip private keys (leading underscore) before sending to the browser."""
    return {k: v for k, v in c.items() if not k.startswith("_")}


def run_tool(argv, cwd, timeout=TOOL_TIMEOUT):
    """Run a helper tool; returns the result dict."""
    return run_cmd(argv, cwd, timeout)


def require_ok(cmd, commands, what, hint=None):
    """Raise StepError if a command failed or timed out."""
    if cmd["timed_out"]:
        raise StepError(f"{what} timed out.", commands, hint)
    if cmd["returncode"] != 0:
        first = (cmd["stderr"].strip().splitlines() or ["(no error output)"])[0]
        raise StepError(f"{what} failed (exit code {cmd['returncode']}): {first}",
                        commands, hint)


# ---------------------------------------------------------------------------
# Workspace / run management
# ---------------------------------------------------------------------------
def purge_workspaces(max_age=None, keep=None):
    """Delete old workspaces. Only touches directories we created (hex ids)."""
    WORKSPACE_ROOT.mkdir(exist_ok=True)
    now = time.time()
    entries = []
    for p in WORKSPACE_ROOT.iterdir():
        if p.is_dir() and RUN_ID_RE.match(p.name):
            entries.append((p.stat().st_mtime, p))
    entries.sort(reverse=True)
    for idx, (mtime, p) in enumerate(entries):
        too_old = max_age is not None and now - mtime > max_age
        too_many = keep is not None and idx >= keep
        if max_age == 0 or too_old or too_many:
            shutil.rmtree(p, ignore_errors=True)
            with RUNS_LOCK:
                RUNS.pop(p.name, None)


def ws_dir(run_id):
    if not RUN_ID_RE.match(run_id):
        raise KeyError(run_id)
    return WORKSPACE_ROOT / run_id


def get_run(run_id):
    with RUNS_LOCK:
        run = RUNS.get(run_id)
    if run is None or not RUN_ID_RE.match(run_id):
        raise KeyError(run_id)
    return run


def layout(run_id):
    """All paths used by one run. Everything lives under workspace/<id>/."""
    w = ws_dir(run_id)
    return {
        "ws": w,
        "src": SAMPLES_DIR / SAMPLES[get_run(run_id)["sample"]]["file"],
        "obj_base": w / "obj_base" / "prog.o",
        # NOTE: instrument and PGO builds MUST use the same object path.
        # GCC derives the .gcda file name from the object path, so using the
        # same path is what lets -fprofile-use find the profile that
        # -fprofile-generate wrote.
        "obj_pgo": w / "obj_pgo" / "prog.o",
        "bin_base": w / "bin" / "baseline",
        "bin_instr": w / "bin" / "instrumented",
        "bin_pgo": w / "bin" / "pgo",
        "profile": w / "profile",
        "cwd": w / "run",       # cwd for executing binaries (keeps stray files contained)
    }


def make_dirs(p):
    for key in ("obj_base", "obj_pgo", "bin_base", "bin_instr", "bin_pgo"):
        p[key].parent.mkdir(parents=True, exist_ok=True)
    p["cwd"].mkdir(parents=True, exist_ok=True)


def rel_to_project(path):
    try:
        return str(Path(path).relative_to(BASE_DIR))
    except ValueError:
        return str(path)


def list_gcda(profile_dir):
    files = []
    if profile_dir.exists():
        for f in sorted(profile_dir.rglob("*.gcda")):
            files.append({"name": str(f.relative_to(profile_dir)), "bytes": f.stat().st_size})
    return files


# ---------------------------------------------------------------------------
# Statistics
# ---------------------------------------------------------------------------
def stats(values):
    """Robust summary statistics for a list of timings (ms)."""
    if not values:
        return None
    med = statistics.median(values)
    mad = statistics.median([abs(v - med) for v in values])
    return {
        "n": len(values),
        "median": round(med, 3),
        "mean": round(statistics.fmean(values), 3),
        "min": round(min(values), 3),
        "max": round(max(values), 3),
        "stdev": round(statistics.stdev(values), 3) if len(values) > 1 else 0.0,
        "mad": round(mad, 3),
        "rel_mad_pct": round(100.0 * mad / med, 2) if med else 0.0,
    }


def compare_stats(base, pgo):
    """Percent difference of PGO vs baseline (positive = PGO faster)."""
    out = {}
    for key in ("wall", "kernel"):
        b, p = base.get(key), pgo.get(key)
        if not b or not p or not b["median"]:
            continue
        diff = 100.0 * (b["median"] - p["median"]) / b["median"]
        noise = max(NOISE_FLOOR_PCT, 2.0 * max(b["rel_mad_pct"], p["rel_mad_pct"]))
        if abs(diff) < noise:
            verdict = "inconclusive"
        else:
            verdict = "faster" if diff > 0 else "slower"
        out[key] = {
            "baseline_median": b["median"],
            "pgo_median": p["median"],
            "improvement_pct": round(diff, 2),
            "speedup": round(b["median"] / p["median"], 3) if p["median"] else None,
            "noise_threshold_pct": round(noise, 2),
            "verdict": verdict,
        }
    return out


# ---------------------------------------------------------------------------
# Benchmark helpers
# ---------------------------------------------------------------------------
CHECKSUM_RE = re.compile(r"^checksum=([0-9a-fA-F]+)\s*$", re.M)
KERNEL_RE = re.compile(r"^kernel_ms=([0-9.]+)\s*$", re.M)


def execute_once(binary, args, cwd):
    """Run a binary once with the sample's workload and parse its output."""
    c = run_cmd([str(binary), *args], cwd, RUN_TIMEOUT)
    if c["timed_out"]:
        raise StepError(f"{Path(binary).name} exceeded the {RUN_TIMEOUT}s execution timeout.",
                        [public_cmd(c)], "Choose the 'small' workload preset.")
    if c["returncode"] != 0:
        raise StepError(f"{Path(binary).name} exited with code {c['returncode']}.", [public_cmd(c)])
    m_sum, m_ker = CHECKSUM_RE.search(c["stdout"]), KERNEL_RE.search(c["stdout"])
    if not m_sum or not m_ker:
        raise StepError(f"{Path(binary).name} produced unexpected output.", [public_cmd(c)])
    return {"wall_ms": c["_wall_ms"], "kernel_ms": float(m_ker.group(1)),
            "checksum": m_sum.group(1).lower(), "cmd": c["cmd"]}


def check_checksum(run, checksum, label):
    """All binaries must compute the same answer for the same input."""
    ref = run.get("checksum")
    if ref is None:
        run["checksum"] = checksum
    elif ref != checksum:
        raise StepError(f"{label} output differs from the baseline (checksum {checksum} vs "
                        f"{ref}). A valid optimization must not change program output.")


def benchmark(run, binary, label, args, cwd, runs):
    """WARMUP_RUNS untimed runs, then `runs` timed runs. Returns raw samples."""
    for _ in range(WARMUP_RUNS):
        w = execute_once(binary, args, cwd)
        check_checksum(run, w["checksum"], label)
    wall, kernel = [], []
    for _ in range(runs):
        r = execute_once(binary, args, cwd)
        check_checksum(run, r["checksum"], label)
        wall.append(r["wall_ms"])
        kernel.append(r["kernel_ms"])
    return wall, kernel, w["cmd"]


def bench_result(wall, kernel, cmd):
    return {
        "command": cmd.replace(str(WORKSPACE_ROOT), "workspace"),
        "wall_samples_ms": [round(v, 3) for v in wall],
        "kernel_samples_ms": [round(v, 3) for v in kernel],
        "wall": stats(wall),
        "kernel": stats(kernel),
    }


# ---------------------------------------------------------------------------
# Pipeline steps
# ---------------------------------------------------------------------------
def build(run, p, compile_flags, link_flags, obj, binary, what):
    """Compile (-c) then link. Two commands keep the object path explicit."""
    cmds = []
    c1 = run_cmd([CXX, *compile_flags, "-c", str(p["src"]), "-o", str(obj)],
                 p["ws"], COMPILE_TIMEOUT, p["ws"])
    cmds.append(public_cmd(c1))
    require_ok(c1, cmds, f"{what}: compilation")
    c2 = run_cmd([CXX, *link_flags, str(obj), "-o", str(binary)],
                 p["ws"], COMPILE_TIMEOUT, p["ws"])
    cmds.append(public_cmd(c2))
    require_ok(c2, cmds, f"{what}: linking")
    return cmds


def step_baseline_build(run, p):
    make_dirs(p)
    cflags = [*COMMON_FLAGS]
    cmds = build(run, p, cflags, ["-O2"], p["obj_base"], p["bin_base"], "Baseline build")
    return {"flags": cflags, "commands": cmds,
            "binary_bytes": p["bin_base"].stat().st_size}


def step_baseline_run(run, p):
    args = SAMPLES[run["sample"]]["presets"][run["preset"]]
    run["checksum"] = None   # baseline defines the reference answer
    wall, kernel, cmd = benchmark(run, p["bin_base"], "Baseline", args, p["cwd"], run["runs"])
    return {"args": args, **bench_result(wall, kernel, cmd)}


def step_instrument_build(run, p):
    make_dirs(p)
    # Proper profile-directory management: start from a clean, empty directory.
    shutil.rmtree(p["profile"], ignore_errors=True)
    p["profile"].mkdir(parents=True)
    gen = f"-fprofile-generate={p['profile']}"
    cflags = [*COMMON_FLAGS, gen]
    cmds = build(run, p, cflags, ["-O2", gen], p["obj_pgo"], p["bin_instr"], "Instrumented build")
    return {"flags": [f.replace(str(p["ws"]), "$WORKDIR") for f in cflags],
            "profile_dir": rel_to_project(p["profile"]),
            "commands": cmds, "binary_bytes": p["bin_instr"].stat().st_size}


def step_profile_run(run, p):
    args = SAMPLES[run["sample"]]["presets"][run["preset"]]
    # Fresh profile directory so the profile reflects exactly ONE training run
    # (gcov data from repeated runs would otherwise be merged/accumulated).
    for f in p["profile"].rglob("*.gcda"):
        f.unlink()
    r = execute_once(p["bin_instr"], args, p["cwd"])
    check_checksum(run, r["checksum"], "Instrumented binary")
    files = list_gcda(p["profile"])
    if not files:
        raise StepError("The instrumented binary ran but wrote no .gcda profile files.",
                        hint="Check that the profile directory is writable and that "
                             "GCC's libgcov is installed.")
    return {"args": args, "command": r["cmd"].replace(str(WORKSPACE_ROOT), "workspace"),
            "wall_ms": round(r["wall_ms"], 3), "kernel_ms": r["kernel_ms"],
            "profile_dir": rel_to_project(p["profile"]), "gcda_files": files,
            "profile_bytes": sum(f["bytes"] for f in files)}


def parse_flag_table(text):
    """Parse `g++ -Q --help=optimizers` output into {flag: 'enabled'|'disabled'}."""
    table = {}
    for line in text.splitlines():
        m = re.match(r"^\s+(-\S+)\s+\[?(enabled|disabled)\]?\s*$", line)
        if m:
            table[m.group(1)] = m.group(2)
    return table


def flags_enabled_by_pgo(p):
    """Ask THIS GCC which optimizer flags -fprofile-use switches on at -O2."""
    try:
        a = run_tool([CXX, "-O2", "-Q", "--help=optimizers"], p["ws"])
        b = run_tool([CXX, "-O2", f"-fprofile-use={p['profile']}", "-Q", "--help=optimizers"], p["ws"])
        if a["returncode"] or b["returncode"]:
            return []
        ta, tb = parse_flag_table(a["stdout"]), parse_flag_table(b["stdout"])
        return sorted(f for f, v in tb.items() if v == "enabled" and ta.get(f) == "disabled")
    except StepError:
        return []


PROFILE_PROBLEM_RE = re.compile(
    r"profile count data file not found|missing-profile|coverage-mismatch|"
    r"profile data may be (?:corrupted|incompletely)|control flow checksum mismatch|"
    r"no profile can be merged|corrupted profile", re.I)


def step_pgo_build(run, p):
    if not list_gcda(p["profile"]):
        raise StepError("The profile directory is empty - run profile generation first.")
    use = f"-fprofile-use={p['profile']}"
    cflags = [*COMMON_FLAGS, use, "-Wmissing-profile"]
    cmds = build(run, p, cflags, ["-O2"], p["obj_pgo"], p["bin_pgo"], "PGO build")
    warnings = cmds[0]["stderr"].strip()
    if PROFILE_PROBLEM_RE.search(warnings):
        raise StepError("GCC could not apply the collected profile, so this binary would not "
                        "be a real PGO build.", cmds,
                        "The compiler output below explains the mismatch.")
    return {"flags": [f.replace(str(p["ws"]), "$WORKDIR") for f in cflags],
            "profile_dir": rel_to_project(p["profile"]),
            "commands": cmds, "compiler_warnings": warnings,
            "binary_bytes": p["bin_pgo"].stat().st_size,
            "flags_enabled_by_pgo": flags_enabled_by_pgo(p)}


def step_pgo_run(run, p):
    args = SAMPLES[run["sample"]]["presets"][run["preset"]]
    wall, kernel, cmd = benchmark(run, p["bin_pgo"], "PGO binary", args, p["cwd"], run["runs"])
    res = {"args": args, **bench_result(wall, kernel, cmd)}
    base = run["steps"]["baseline_run"]
    res["comparison"] = compare_stats(base, res)
    return res


def step_rebench(run, p):
    """
    Optional extra benchmark that alternates baseline / PGO executions (and
    flips which goes first every iteration) to reduce drift from thermal
    throttling, turbo, or background load.
    """
    args = SAMPLES[run["sample"]]["presets"][run["preset"]]
    for b in (p["bin_base"], p["bin_pgo"]):          # warm-up both
        for _ in range(WARMUP_RUNS):
            check_checksum(run, execute_once(b, args, p["cwd"])["checksum"], b.name)
    bw, bk, pw, pk = [], [], [], []
    cmds = {}
    for i in range(run["runs"]):
        order = [("base", p["bin_base"]), ("pgo", p["bin_pgo"])]
        if i % 2:
            order.reverse()
        for tag, binary in order:
            r = execute_once(binary, args, p["cwd"])
            check_checksum(run, r["checksum"], binary.name)
            cmds[tag] = r["cmd"]
            (bw if tag == "base" else pw).append(r["wall_ms"])
            (bk if tag == "base" else pk).append(r["kernel_ms"])
    base, pgo = bench_result(bw, bk, cmds["base"]), bench_result(pw, pk, cmds["pgo"])
    return {"baseline": base, "pgo": pgo, "comparison": compare_stats(base, pgo)}


# --- Disassembly -----------------------------------------------------------
FUNC_RE = re.compile(r"^([0-9a-f]+) <(.+)>:$")
INSN_RE = re.compile(r"^\s*([0-9a-f]+):\t(.*)$")
JUMP_RE = re.compile(r"^((?:bnd|notrack)\s+)?(j\w+|call)\s+([0-9a-f]+) <(.+)>$")
PADDING_RE = re.compile(r"^(nop|nopw|nopl|data16|cs nop|xchg\s+ax,ax|int3)\b")


def objdump_full(binary, cwd):
    """Like objdump_binary but without the output clip (we parse the whole text)."""
    for extra in (["-M", "intel"], []):
        argv = [OBJDUMP, "-d", "-C", "--no-show-raw-insn", *extra, str(binary)]
        try:
            proc = subprocess.run(argv, cwd=str(cwd), capture_output=True, text=True,
                                  errors="replace", timeout=TOOL_TIMEOUT, env=safe_env())
        except subprocess.TimeoutExpired:
            raise StepError("objdump timed out.")
        except OSError as exc:
            raise StepError(f"Could not start objdump: {exc}")
        if proc.returncode == 0:
            return proc.stdout, shlex.join(argv).replace(str(WORKSPACE_ROOT), "workspace")
    raise StepError("objdump failed to disassemble the binary.")


def extract_functions(text, focus):
    """Return {symbol: [(addr, instruction_text), ...]} for focus functions."""
    funcs, cur = {}, None
    for line in text.splitlines():
        m = FUNC_RE.match(line)
        if m:
            name = m.group(2)
            # keep "foo", "foo.cold", "foo.part.0", "foo.constprop.0", ...
            cur = name if name.split(".")[0] in focus else None
            if cur:
                funcs[cur] = []
            continue
        if cur:
            m = INSN_RE.match(line)
            if m:
                funcs[cur].append((int(m.group(1), 16), m.group(2).strip()))
    return funcs


def render_function(name, insns):
    """
    Turn raw objdump lines into readable, diff-friendly assembly:
    absolute addresses removed, local jump targets replaced by .L labels,
    alignment padding (nop) dropped.
    """
    addrs = {a for a, _ in insns}
    targets = set()
    for _, t in insns:
        m = JUMP_RE.match(t)
        if m and m.group(2).startswith("j") and int(m.group(3), 16) in addrs:
            targets.add(int(m.group(3), 16))
    labels = {a: f".L{i}" for i, a in enumerate(sorted(targets), 1)}

    lines, counts = [f"{name}:"], {"instructions": 0, "cond_branches": 0,
                                   "jumps": 0, "calls": 0, "rets": 0}
    for addr, text in insns:
        if addr in labels:
            lines.append(f"{labels[addr]}:")
        if PADDING_RE.match(text):
            continue
        m = JUMP_RE.match(text)
        if m:
            prefix, mnem, taddr, sym = m.group(1) or "", m.group(2), int(m.group(3), 16), m.group(4)
            target = labels.get(taddr) if mnem.startswith("j") and taddr in labels else sym
            text = f"{prefix}{mnem:<6} {target}"
        else:
            text = re.sub(r"#\s*[0-9a-f]+ <", "# <", text)      # drop absolute comment addrs
            parts = text.split(None, 1)
            text = f"{parts[0]:<6} {parts[1]}" if len(parts) > 1 else parts[0]
        lines.append("    " + text)
        mnem = text.split()[0] if text.split()[0] not in ("bnd", "notrack") else text.split()[1]
        counts["instructions"] += 1
        if mnem.startswith("call"):
            counts["calls"] += 1
        elif mnem == "jmp":
            counts["jumps"] += 1
        elif mnem.startswith("j"):
            counts["cond_branches"] += 1
        elif mnem.startswith("ret"):
            counts["rets"] += 1
    return lines, counts


def disassemble(binary, focus, cwd):
    text, cmd = objdump_full(binary, cwd)
    funcs = extract_functions(text, focus)
    if not funcs:
        raise StepError(f"Focus function(s) {focus} not found in {Path(binary).name}.")
    # Main symbol first, then .cold / .part fragments, each ordered by address.
    ordered = sorted(funcs.items(), key=lambda kv: (kv[0] not in focus, kv[1][0][0] if kv[1] else 0))
    all_lines, per_func = [], []
    for name, insns in ordered:
        lines, counts = render_function(name, insns)
        if all_lines:
            all_lines.append("")
        all_lines.extend(lines)
        per_func.append({"name": name, **counts})
    return {"lines": all_lines[:MAX_ASM_LINES], "truncated": len(all_lines) > MAX_ASM_LINES,
            "functions": per_func, "command": cmd}


def build_diff(a, b):
    sm = difflib.SequenceMatcher(None, a, b, autojunk=False)
    out, added, removed = [], 0, 0
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            out.extend([" ", l] for l in a[i1:i2])
        else:
            out.extend(["-", l] for l in a[i1:i2])
            out.extend(["+", l] for l in b[j1:j2])
            removed += i2 - i1
            added += j2 - j1
    return out, {"added": added, "removed": removed, "similarity_pct": round(100 * sm.ratio(), 1)}


def section_sizes(binary, cwd):
    """text/data/bss from `size` (optional)."""
    if not SIZE_TOOL:
        return None
    c = run_tool([SIZE_TOOL, str(binary)], cwd)
    lines = c["stdout"].strip().splitlines()
    if c["returncode"] == 0 and len(lines) >= 2:
        parts = lines[1].split()
        if len(parts) >= 3 and all(x.isdigit() for x in parts[:3]):
            return {"text": int(parts[0]), "data": int(parts[1]), "bss": int(parts[2])}
    return None


def step_compare(run, p):
    if not OBJDUMP:
        raise StepError("objdump was not found on PATH (install binutils).")
    focus = SAMPLES[run["sample"]]["focus"]
    base = disassemble(p["bin_base"], focus, p["ws"])
    pgo = disassemble(p["bin_pgo"], focus, p["ws"])
    diff, dsum = build_diff(base["lines"], pgo["lines"])
    return {
        "focus": focus,
        "baseline": base, "pgo": pgo,
        "diff": diff, "diff_summary": dsum,
        "sizes": {
            "baseline": {"file_bytes": p["bin_base"].stat().st_size, "sections": section_sizes(p["bin_base"], p["ws"])},
            "pgo": {"file_bytes": p["bin_pgo"].stat().st_size, "sections": section_sizes(p["bin_pgo"], p["ws"])},
        },
    }


STEP_FUNCS = {
    "baseline_build": step_baseline_build,
    "baseline_run": step_baseline_run,
    "instrument_build": step_instrument_build,
    "profile_run": step_profile_run,
    "pgo_build": step_pgo_build,
    "pgo_run": step_pgo_run,
    "compare": step_compare,
    "rebench": step_rebench,
}


def downstream_of(step):
    """All steps that (transitively) depend on `step`."""
    result, changed = set(), True
    while changed:
        changed = False
        for s, deps in DEPENDS.items():
            if s not in result and (step in deps or result.intersection(deps)):
                result.add(s)
                changed = True
    return result


# ---------------------------------------------------------------------------
# Environment info
# ---------------------------------------------------------------------------
_ENV_CACHE = {}


def environment():
    if _ENV_CACHE:
        return _ENV_CACHE
    info = {
        "platform": platform.platform(),
        "machine": platform.machine(),
        "python": platform.python_version(),
        "cpu_count": os.cpu_count(),
        "compiler_path": CXX, "compiler_version": None, "is_gcc": False,
        "objdump_path": OBJDUMP, "ready": False, "problems": [],
    }
    if os.name == "nt":
        info["problems"].append("Windows is not supported natively. Use WSL2 or a Linux/macOS machine with GNU g++.")
    if not CXX:
        info["problems"].append("g++ was not found on PATH. Install GCC (see README).")
    else:
        try:
            c = run_tool([CXX, "--version"], BASE_DIR, 15)
            first = (c["stdout"] or c["stderr"]).strip().splitlines()
            info["compiler_version"] = first[0] if first else "unknown"
            txt = (c["stdout"] + c["stderr"]).lower()
            info["is_gcc"] = c["returncode"] == 0 and "clang" not in txt
            if not info["is_gcc"]:
                info["problems"].append(
                    "The compiler on PATH is not GNU GCC (macOS 'g++' is usually Apple clang). "
                    "Install GCC (e.g. `brew install gcc`) and start the app with "
                    "PGO_CXX=g++-14 (use your installed version).")
        except StepError as exc:
            info["problems"].append(str(exc))
    if not OBJDUMP:
        info["problems"].append("objdump was not found (install binutils) - assembly comparison needs it.")
    info["ready"] = bool(CXX) and info["is_gcc"] and not (os.name == "nt")
    _ENV_CACHE.update(info)
    return info


# ---------------------------------------------------------------------------
# HTTP API
# ---------------------------------------------------------------------------
def error_json(message, status, **extra):
    return jsonify({"ok": False, "error": message, **extra}), status


@app.after_request
def security_headers(resp):
    resp.headers["X-Content-Type-Options"] = "nosniff"
    resp.headers["Cache-Control"] = "no-store"
    resp.headers["Content-Security-Policy"] = (
        "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; "
        "style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'")
    return resp


@app.get("/")
def index():
    return render_template("index.html")


@app.get("/api/env")
def api_env():
    return jsonify({"ok": True, **environment(),
                    "depends": DEPENDS, "order": STEP_ORDER,
                    "chart_vendored": (BASE_DIR / "static" / "vendor" / "chart.umd.min.js").is_file(),
                    "limits": {"min_runs": MIN_RUNS, "max_runs": MAX_RUNS, "default_runs": DEFAULT_RUNS,
                               "run_timeout_s": RUN_TIMEOUT, "compile_timeout_s": COMPILE_TIMEOUT,
                               "warmup_runs": WARMUP_RUNS, "noise_floor_pct": NOISE_FLOOR_PCT}})


@app.get("/api/samples")
def api_samples():
    items = []
    for sid, s in SAMPLES.items():
        items.append({"id": sid, "title": s["title"], "file": s["file"], "focus": s["focus"],
                      "summary": s["summary"], "why": s["why"], "args_help": s["args_help"],
                      "presets": s["presets"]})
    return jsonify({"ok": True, "samples": items})


@app.get("/api/samples/<sample_id>/source")
def api_sample_source(sample_id):
    s = SAMPLES.get(sample_id)               # whitelist lookup; never builds a path from input
    if not s:
        return error_json("Unknown sample.", 404)
    text = (SAMPLES_DIR / s["file"]).read_text(encoding="utf-8")
    return jsonify({"ok": True, "file": s["file"], "source": text})


@app.post("/api/runs")
def api_create_run():
    data = request.get_json(silent=True) or {}
    sample, preset = data.get("sample"), data.get("preset")
    try:
        runs = int(data.get("runs", DEFAULT_RUNS))
    except (TypeError, ValueError):
        return error_json("'runs' must be an integer.", 400)
    if sample not in SAMPLES:
        return error_json("Unknown sample program.", 400)
    if preset not in SAMPLES[sample]["presets"]:
        return error_json("Unknown workload preset.", 400)
    if not MIN_RUNS <= runs <= MAX_RUNS:
        return error_json(f"'runs' must be between {MIN_RUNS} and {MAX_RUNS}.", 400)
    env = environment()
    if not env["ready"]:
        return error_json("GCC is not available on this machine.", 503, problems=env["problems"])

    purge_workspaces(max_age=WORKSPACE_TTL, keep=MAX_WORKSPACES - 1)
    run_id = uuid.uuid4().hex[:16]
    ws_dir(run_id).mkdir(parents=True)
    with RUNS_LOCK:
        RUNS[run_id] = {"id": run_id, "sample": sample, "preset": preset, "runs": runs,
                        "created": time.time(), "steps": {}, "checksum": None}
    return jsonify({"ok": True, "run": public_run(RUNS[run_id])})


def public_run(run):
    p = layout(run["id"])
    return {"id": run["id"], "sample": run["sample"], "preset": run["preset"], "runs": run["runs"],
            "args": SAMPLES[run["sample"]]["presets"][run["preset"]],
            "profile_dir": rel_to_project(p["profile"]),
            "completed": [k for k, v in run["steps"].items() if v.get("ok")]}


@app.get("/api/runs/<run_id>")
def api_get_run(run_id):
    try:
        run = get_run(run_id)
    except KeyError:
        return error_json("Unknown run.", 404)
    return jsonify({"ok": True, "run": public_run(run), "steps": run["steps"]})


@app.delete("/api/runs/<run_id>")
def api_delete_run(run_id):
    try:
        ws = ws_dir(run_id)
        get_run(run_id)
    except KeyError:
        return error_json("Unknown run.", 404)
    with EXEC_LOCK:
        shutil.rmtree(ws, ignore_errors=True)
        with RUNS_LOCK:
            RUNS.pop(run_id, None)
    return jsonify({"ok": True})


@app.post("/api/runs/<run_id>/steps/<step>")
def api_run_step(run_id, step):
    if step not in STEP_FUNCS:
        return error_json("Unknown pipeline step.", 404)
    try:
        run = get_run(run_id)
    except KeyError:
        return error_json("Unknown or expired run. Start a new run.", 404)

    missing = [d for d in DEPENDS[step] if not run["steps"].get(d, {}).get("ok")]
    if missing:
        return error_json(f"Step '{step}' needs these steps first: {', '.join(missing)}.", 409)

    with EXEC_LOCK:                            # serialize: benchmarks must not overlap
        # Re-running a step invalidates everything computed from it.
        for s in downstream_of(step) | {step}:
            run["steps"].pop(s, None)
        t0 = time.perf_counter()
        try:
            p = layout(run_id)
            result = STEP_FUNCS[step](run, p)
            result.update({"ok": True, "step": step, "seconds": round(time.perf_counter() - t0, 3)})
        except StepError as exc:
            return jsonify({"ok": False, "step": step, "error": exc.message, "hint": exc.hint,
                            "commands": exc.commands}), 422
        run["steps"][step] = result
        try:
            os.utime(ws_dir(run_id))           # keep workspace fresh for the TTL purge
        except OSError:
            pass
    return jsonify(result)


@app.errorhandler(HTTPException)
def http_error(exc):
    return error_json(exc.description or exc.name, exc.code or 500)


@app.errorhandler(Exception)
def unexpected(exc):
    app.logger.exception("Unhandled error")
    return error_json(f"Unexpected server error: {type(exc).__name__}", 500)


if __name__ == "__main__":
    purge_workspaces(max_age=0)                # start clean: remove leftovers from old sessions
    host = os.environ.get("PGO_HOST", "127.0.0.1")
    port = int(os.environ.get("PGO_PORT", "5000"))
    env = environment()
    print(f"Compiler : {env['compiler_version']} ({env['compiler_path']})")
    for problem in env["problems"]:
        print("WARNING  :", problem)
    print(f"Open     : http://{host}:{port}")
    app.run(host=host, port=port, debug=False, threaded=True)
