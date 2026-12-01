# Profile-Guided Optimization (PGO) Demonstrator Using GCC

A small Flask + HTML/CSS/JavaScript dashboard that runs a **real** GCC PGO workflow on bundled C++
sample programs and reports what actually happened: compiler flags, median run times, percentage
difference, and an assembly comparison. Nothing is simulated. Every number comes from `g++`, the
compiled binaries, and `objdump` running on your machine.

> **PGO gives no guarantee of a speedup.** Depending on the program, the training input, and your CPU,
> the PGO build can be faster, indistinguishable, or slower. The dashboard reports whichever it measures
> and labels differences smaller than the measured noise as *inconclusive*.

---

## 1. Pipeline

| # | Step | What runs |
|---|------|-----------|
| 1 | Baseline compile | `g++ -O2 -std=c++17 -c sample.cpp -o obj_base/prog.o` then link to `bin/baseline` |
| 2 | Baseline run | 1 untimed warm-up + N timed runs of `bin/baseline <args>` |
| 3 | Instrumented compile | `g++ -O2 -std=c++17 -fprofile-generate=<PROFILE_DIR> -c ... -o obj_pgo/prog.o`, link with the same flag |
| 4 | Profile training run | `bin/instrumented <args>` once → `.gcda` files appear in `<PROFILE_DIR>` |
| 5 | PGO compile | `g++ -O2 -std=c++17 -fprofile-use=<PROFILE_DIR> -Wmissing-profile -c ... -o obj_pgo/prog.o`, link to `bin/pgo` |
| 6 | PGO run | 1 untimed warm-up + N timed runs of `bin/pgo <args>` (same args) |
| 7 | Compare | `objdump -d -C -M intel --no-show-raw-insn` on both binaries, hot function extracted and diffed |

Optional: **Re-run interleaved** alternates baseline/PGO executions (flipping which goes first each
round) to reduce drift from CPU frequency changes or background load.

### Why the object path is reused (important GCC detail)
GCC derives the `.gcda` file name from the **object file path**. If step 3 and step 5 wrote objects to
different paths, `-fprofile-use` would look for a profile that does not exist. The app therefore compiles
with `-c` to the same `obj_pgo/prog.o` in both steps. If GCC still cannot match the profile (missing
file, or source changed since profiling) the app **fails the step** instead of reporting a fake PGO result.

### Profile directory management
* Created fresh per run at `workspace/<run-id>/profile/`.
* Deleted and recreated before instrumenting; `.gcda` files are cleared again before the training run so
  the profile reflects exactly one training execution (gcov data otherwise accumulates across runs).
* Passed to GCC via `-fprofile-generate=DIR` and `-fprofile-use=DIR`.
* Removed on **Reset**, on server start, and when old workspaces expire (1 hour / 12 workspaces max).

### Fair-comparison rules
* Identical input arguments for baseline, instrumented, and PGO binaries (defined server-side per workload preset).
* Identical flags except the `-fprofile-*` ones.
* Every binary prints a `checksum=`; a mismatch with the baseline fails the step.
* Medians (robust to outliers) plus mean, min, max, standard deviation, and MAD are reported.
* Two metrics: **process wall time** (measured by the server around the whole process) and
  **in-program kernel time** (measured by the program around just the hot loop).

### How a verdict is decided
`improvement % = (baseline median − PGO median) / baseline median × 100` (positive = PGO faster).
The result is *faster* / *slower* only if the difference exceeds **max(2%, 2 × the larger relative MAD)**
of the two binaries; otherwise it is *inconclusive*.

---

## 2. Requirements

* **Linux** (tested on Ubuntu 24.04 with GCC 13.3) or **Windows via WSL2**
* **GNU g++** with libgcov (the standard `g++` packages include it), **binutils** (`objdump`, `size`)
* **Python 3.9+**
* A modern browser. Chart.js is loaded from the jsDelivr CDN (see *Offline charts*).

macOS note: `g++` there is Apple clang, which does not support GCC's `-fprofile-use` workflow the same
way, and macOS `objdump` is LLVM's. Install GCC (`brew install gcc`) and start with `PGO_CXX=g++-14`
(your version); the compile/benchmark steps work but the assembly parser targets GNU `objdump`, so
Linux/WSL2 is the supported environment.

### Install prerequisites

```bash
# Debian / Ubuntu / WSL2
sudo apt update && sudo apt install -y g++ binutils python3 python3-venv python3-pip

# Fedora / RHEL
sudo dnf install -y gcc-c++ binutils python3 python3-pip

# Arch
sudo pacman -S gcc binutils python python-pip
```

## 3. Run it locally

```bash
cd pgo-demonstrator
python3 -m venv .venv
source .venv/bin/activate          # Windows/WSL: same command inside WSL
pip install -r requirements.txt
python app.py
```

Open **http://127.0.0.1:5000** in your browser.

Optional environment variables (set by *you*, the server operator; never by the browser):

| Variable | Default | Purpose |
|----------|---------|---------|
| `PGO_CXX`  | `g++` from `PATH` | Compiler to use, e.g. `PGO_CXX=g++-13` |
| `PGO_HOST` | `127.0.0.1` | Bind address. Keep it on localhost. |
| `PGO_PORT` | `5000` | Port |

### Offline charts (optional)
By default the page loads Chart.js 4.4.7 from `cdn.jsdelivr.net`. To work fully offline, download it once:

```bash
mkdir -p static/vendor
curl -L -o static/vendor/chart.umd.min.js https://cdn.jsdelivr.net/npm/chart.js@4.4.7/dist/chart.umd.min.js
```
If that file exists the app uses it automatically.

### Run the tests
```bash
python -m unittest discover -s tests -v
```
They execute the real pipeline for all three samples and check correctness properties (profile files
written, profile applied without warnings, matching outputs, input validation). They deliberately do not
assert a speedup.

---

## 4. Using the dashboard

1. Pick a **program**, **workload size** (small / medium / large) and number of **timed runs** (3–25) in the top bar.
   Changing any of them clears the previous results because they would no longer match.
2. Select **Run full pipeline** (always starts from a fresh workspace), or run steps individually on the
   **Compilation pipeline** page. Running a step automatically runs what it depends on; re-running a step
   discards results derived from it.
3. Browse the sections:
   * **Overview** – live pipeline status strip and the headline result.
   * **Source code** – the exact sample being compiled, its hot function and workload arguments.
   * **Compilation pipeline** – every command that was executed, compiler output, durations, step-time chart.
   * **Profile generation** – profile directory, instrumentation flags, `.gcda` files, instrumentation cost chart.
   * **Optimization** – PGO flags, profile-match status, binary sizes, and the list of optimizer flags that
     *your* GCC enables with `-fprofile-use` (read from `g++ -O2 -Q --help=optimizers`).
   * **Benchmark results** – medians, % difference, verdict, statistics table, bar and per-run line charts,
     wall/kernel metric switch, interleaved re-run.
   * **Assembly comparison** – side-by-side and unified diffs of the hot function, `.cold` fragments,
     instruction/branch/call counts, `.text` sizes.
   * **About PGO** – background and how to read the results.

### Sample programs (`samples/`)
| File | Hot function | What PGO may exploit |
|------|--------------|----------------------|
| `branch_classifier.cpp` | `classify_records` | Skewed branch ladder (≈90/8/2/<0.5 %) |
| `vm_interpreter.cpp` | `run_vm` | Skewed opcode mix in a switch-based interpreter |
| `virtual_dispatch.cpp` | `sum_weights` | One dominant dynamic type → indirect call promotion |

Each program takes `<size> <passes> <seed>`, generates its input deterministically (so every run sees
identical data), times only the hot loop, and prints `checksum=…` and `kernel_ms=…`.

### Adding your own sample
Custom code is **not** accepted from the browser (see Security). To add one as the operator:
1. Put `yourprog.cpp` in `samples/`. Use an `extern "C" __attribute__((noinline))` hot function so its symbol
   name is predictable, take `<size> <passes> <seed>` arguments, and print `checksum=<hex>` and `kernel_ms=<float>`.
2. Add an entry to the `SAMPLES` dict in `app.py` (title, file, `focus` function names, and workload `presets`).
3. Restart the server. Tune the presets so a run takes roughly 0.1–1.5 s.

---

## 5. Security model

* The browser can only choose a **sample id**, a **preset name**, a **run count**, and a whitelisted **step name**.
  It cannot submit source code, flags, paths, or commands. Sample ids, presets and steps are looked up in
  server-side whitelists; run ids must match `^[0-9a-f]{16}$` and are generated by the server.
* All subprocesses use argument lists (**no shell**), a scrubbed environment (no inherited `CXXFLAGS`,
  `LD_PRELOAD`, `GCOV_PREFIX`, …), timeouts (compile 120 s, execute 30 s, tools 30 s) and, on POSIX, their own
  process group that is killed on timeout.
* Work happens in `workspace/<run-id>/`; output returned to the browser is size-capped.
* Only one heavy step executes at a time (a lock), so benchmarks do not disturb each other.
* The server binds to `127.0.0.1` and sends a restrictive Content-Security-Policy. It is a **local teaching
  tool**, not a hardened multi-user service. Do not expose it to untrusted networks.

## 6. API (used by the front end)

| Method & path | Purpose |
|---------------|---------|
| `GET /api/env` | Compiler/objdump detection, limits, step graph |
| `GET /api/samples` | Whitelisted samples and presets |
| `GET /api/samples/<id>/source` | Source text of a sample |
| `POST /api/runs` | Create a run `{sample, preset, runs}` → run id + fresh workspace |
| `GET /api/runs/<id>` | Results of all completed steps |
| `POST /api/runs/<id>/steps/<step>` | Execute one step (`baseline_build`, `baseline_run`, `instrument_build`, `profile_run`, `pgo_build`, `pgo_run`, `compare`, `rebench`) |
| `DELETE /api/runs/<id>` | Delete the workspace and profile directory |

## 7. Getting trustworthy numbers

* Close heavy applications; on a laptop, plug in power. On Linux, a fixed CPU governor helps
  (`sudo cpupower frequency-set -g performance`).
* Use more timed runs and the **large** workload for small effects; use **Re-run interleaved** to cancel drift.
* Expect run-to-run variation of a few percent, and more on VMs, shared hosts, or single-core machines.
  Repeating the whole pipeline can legitimately give different verdicts for the same program.

## 8. Troubleshooting

| Symptom | Fix |
|---------|-----|
| "GCC is not available" banner | Install `g++`; on macOS install GCC and set `PGO_CXX`. |
| "GCC could not apply the collected profile" | The profile did not match the code (e.g. stale profile). Use **Reset** and run again. |
| "exceeded the 30s execution timeout" | Choose a smaller workload preset. |
| Charts missing | The CDN is unreachable; follow *Offline charts*. |
| `Address already in use` | `PGO_PORT=5001 python app.py` |
| Assembly step fails | Install `binutils` (GNU `objdump`). |

## 9. Project layout

```
pgo-demonstrator/
├── app.py                  Flask backend: real GCC pipeline, benchmarking, objdump parsing
├── requirements.txt
├── README.md
├── samples/                bundled C++ programs (the only code that can be compiled)
├── templates/index.html    dashboard page (8 sections)
├── static/css/style.css
├── static/js/app.js        UI logic, API calls, Chart.js charts
├── tests/test_pipeline.py  smoke tests that run the real pipeline
└── workspace/              per-run build output + profile dirs (auto-created, auto-cleaned)
```
