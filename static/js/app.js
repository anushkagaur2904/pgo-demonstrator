/* ==========================================================================
   PGO Demonstrator - front-end logic
   Everything displayed here is returned by the Flask API, which in turn gets
   it from real g++ / objdump / benchmark executions. No numbers are made up
   in the browser.
   ========================================================================== */
(() => {
  'use strict';

  /* ----------------------------- Small helpers --------------------------- */
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtMs = (v) => (v == null ? '-' : v >= 1000 ? (v / 1000).toFixed(3) + ' s' : v.toFixed(1) + ' ms');
  const fmtPct = (v) => (v > 0 ? '+' : '') + v.toFixed(2) + '%';
  const fmtBytes = (n) => (n >= 1048576 ? (n / 1048576).toFixed(2) + ' MiB' : n >= 1024 ? (n / 1024).toFixed(1) + ' KiB' : n + ' B');

  const COLORS = { base: '#4a5e8c', pgo: '#0a7f72', instr: '#c47f12', other: '#6b5b95' };

  /* Pipeline step metadata (display only; the server owns the real logic). */
  const STEPS = [
    { id: 'baseline_build', title: 'Baseline compile', color: COLORS.base,
      blurb: 'Plain optimized build with no profile information.',
      plan: 'g++ -O2 -std=c++17 -c <sample>.cpp -o obj_base/prog.o\ng++ -O2 obj_base/prog.o -o bin/baseline' },
    { id: 'baseline_run', title: 'Baseline run', color: COLORS.base,
      blurb: 'Warm-up, then the chosen number of timed runs.',
      plan: 'bin/baseline <workload arguments>   (repeated)' },
    { id: 'instrument_build', title: 'Instrumented compile', color: COLORS.instr,
      blurb: 'Adds counters and points GCC at a fresh profile directory.',
      plan: 'g++ -O2 -std=c++17 -fprofile-generate=$WORKDIR/profile -c <sample>.cpp -o obj_pgo/prog.o\ng++ -O2 -fprofile-generate=$WORKDIR/profile obj_pgo/prog.o -o bin/instrumented' },
    { id: 'profile_run', title: 'Profile training run', color: COLORS.instr,
      blurb: 'Runs the instrumented binary once on the same workload; writes .gcda files.',
      plan: 'bin/instrumented <workload arguments>   (once)' },
    { id: 'pgo_build', title: 'PGO compile', color: COLORS.pgo,
      blurb: 'Rebuilds using the recorded profile, same object path.',
      plan: 'g++ -O2 -std=c++17 -fprofile-use=$WORKDIR/profile -Wmissing-profile -c <sample>.cpp -o obj_pgo/prog.o\ng++ -O2 obj_pgo/prog.o -o bin/pgo' },
    { id: 'pgo_run', title: 'PGO run', color: COLORS.pgo,
      blurb: 'Warm-up, then the same number of timed runs as the baseline.',
      plan: 'bin/pgo <workload arguments>   (repeated)' },
    { id: 'compare', title: 'Disassemble and compare', color: COLORS.other,
      blurb: 'objdump of both binaries, hot function extracted and diffed.',
      plan: 'objdump -d -C -M intel --no-show-raw-insn bin/baseline\nobjdump -d -C -M intel --no-show-raw-insn bin/pgo' },
  ];
  const STEP_BY_ID = Object.fromEntries(STEPS.map((s) => [s.id, s]));

  /* -------------------------------- State -------------------------------- */
  const S = {
    env: null,
    samples: [],
    sampleId: null,
    preset: 'medium',
    runs: 9,
    runId: null,
    runInfo: null,
    steps: {},          // server-confirmed results, keyed by step id
    errors: {},         // last error per step id
    running: null,      // step id being executed
    busy: false,
    banner: null,       // {title, message, hint, commands}
    metric: 'wall',
    asmMode: 'split',
    asmChangesOnly: true,
    openDetails: new Set(),
    sourceCache: {},
    charts: {},
    chartLib: false,
  };

  const done = (id) => !!(S.steps[id] && S.steps[id].ok);
  const sample = () => S.samples.find((s) => s.id === S.sampleId);

  /* -------------------------------- API ---------------------------------- */
  async function api(path, opts = {}) {
    let resp;
    try {
      resp = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
    } catch (e) {
      throw { error: 'Cannot reach the Flask server. Is it still running?', status: 0 };
    }
    let data;
    try { data = await resp.json(); } catch (e) { data = { ok: false, error: 'Unexpected response (HTTP ' + resp.status + ').' }; }
    if (!resp.ok || data.ok === false) { data.status = resp.status; throw data; }
    return data;
  }

  async function ensureRun() {
    if (S.runId) return;
    const d = await api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({ sample: S.sampleId, preset: S.preset, runs: S.runs }),
    });
    S.runId = d.run.id;
    S.runInfo = d.run;
    S.steps = {};
    S.errors = {};
  }

  async function syncRun() {
    if (!S.runId) return;
    try {
      const d = await api('/api/runs/' + S.runId);
      S.steps = d.steps;
      S.runInfo = d.run;
    } catch (e) { /* run vanished; handled on next action */ }
  }

  async function dropRun() {
    const id = S.runId;
    S.runId = null; S.runInfo = null; S.steps = {}; S.errors = {}; S.running = null;
    if (id) { try { await api('/api/runs/' + id, { method: 'DELETE' }); } catch (e) { /* ignore */ } }
  }

  /* ------------------------- Pipeline orchestration ---------------------- */
  /* All steps (transitively) required for `target`, in execution order. */
  function closure(target) {
    const need = new Set();
    (function visit(id) {
      if (need.has(id)) return;
      need.add(id);
      (S.env.depends[id] || []).forEach(visit);
    })(target);
    const order = [...S.env.order, 'rebench'];
    return order.filter((id) => need.has(id));
  }

  async function runStep(id) {
    await ensureRun();
    S.running = id;
    delete S.errors[id];
    render();
    try {
      await api('/api/runs/' + S.runId + '/steps/' + id, { method: 'POST' });
    } catch (e) {
      S.errors[id] = e;
      if (e.status === 404) { S.runId = null; S.steps = {}; }   // run expired on the server
      throw e;
    } finally {
      S.running = null;
      await syncRun();
    }
  }

  /* Run `target` plus any missing prerequisites. force=true re-runs target itself. */
  async function go(target, force) {
    if (S.busy) return;
    if (!S.env.ready) { showEnvProblem(); return; }
    S.busy = true;
    clearBanner();
    try {
      await ensureRun();
      for (const id of closure(target)) {
        if (id === target ? (force || !done(id)) : !done(id)) {
          setStatus('Running: ' + (STEP_BY_ID[id] ? STEP_BY_ID[id].title : 'Interleaved benchmark') + '...', true);
          await runStep(id);
          render();
        }
      }
      setStatus('Finished. All results above come from real GCC executions.', false);
    } catch (e) {
      showError(e);
      setStatus('Stopped because a step failed.', false);
    } finally {
      S.busy = false;
      S.running = null;
      render();
    }
  }

  async function fullPipeline() {
    if (S.busy) return;
    if (!S.env.ready) { showEnvProblem(); return; }
    await dropRun();            // fresh workspace, fresh profile directory
    render();
    await go('compare', false);
  }

  async function resetAll() {
    if (S.busy) return;
    await dropRun();
    clearBanner();
    setStatus('Workspace cleared. Nothing has been run yet.', false);
    render();
  }

  /* ----------------------------- Banner / status ------------------------- */
  function setStatus(text, busy) {
    const el = $('#status');
    el.textContent = text;
    el.classList.toggle('busy', !!busy);
  }

  function clearBanner() { S.banner = null; renderBanner(); }

  function showError(e) {
    S.banner = {
      kind: 'error',
      title: e.step ? 'Step failed: ' + (STEP_BY_ID[e.step] ? STEP_BY_ID[e.step].title : e.step) : 'Something went wrong',
      message: e.error || 'Unknown error.',
      hint: e.hint || null,
      commands: e.commands || [],
      problems: e.problems || null,
    };
    renderBanner();
  }

  function showEnvProblem() {
    S.banner = { kind: 'error', title: 'GCC is not available', message: 'This machine cannot run the pipeline yet.',
      problems: S.env.problems, commands: [] };
    renderBanner();
  }

  function renderBanner() {
    const el = $('#banner');
    const b = S.banner;
    if (!b) { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;
    el.className = 'banner' + (b.kind === 'info' ? ' info' : '');
    let html = '<div class="row"><div><strong>' + esc(b.title) + '</strong><p>' + esc(b.message) + '</p>';
    if (b.hint) html += '<p>' + esc(b.hint) + '</p>';
    if (b.problems) html += '<ul>' + b.problems.map((p) => '<li>' + esc(p) + '</li>').join('') + '</ul>';
    html += '</div><button class="btn small" data-action="dismiss">Dismiss</button></div>';
    (b.commands || []).forEach((c, i) => {
      html += '<details data-key="banner' + i + '"><summary>Command output: ' + esc(c.cmd.slice(0, 90)) + '</summary><pre>'
        + esc((c.stderr || '') + (c.stdout || '') || '(no output)') + '</pre></details>';
    });
    el.innerHTML = html;
  }

  /* ------------------------------ Chart helpers -------------------------- */
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src; s.onload = resolve; s.onerror = reject;
      document.head.appendChild(s);
    });
  }

  async function loadChartLib() {
    // Prefer a vendored copy (works offline), fall back to the CDN.
    const sources = [];
    if (S.env && S.env.chart_vendored) sources.push('/static/vendor/chart.umd.min.js');
    sources.push('https://cdn.jsdelivr.net/npm/chart.js@4.4.7/dist/chart.umd.min.js');
    for (const src of sources) {
      try { await loadScript(src); if (window.Chart) { S.chartLib = true; break; } } catch (e) { /* try next */ }
    }
    if (S.chartLib) {
      Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
      Chart.defaults.color = '#566376';
      Chart.defaults.borderColor = '#e1e6ec';
    }
  }

  function drawChart(key, canvasId, config) {
    const canvas = document.getElementById(canvasId);
    if (S.charts[key]) { S.charts[key].destroy(); delete S.charts[key]; }
    if (!canvas) return;
    if (!S.chartLib) {
      canvas.parentElement.innerHTML = '<p class="step-note">Chart.js could not be loaded (offline?). See README: "Offline charts".</p>';
      return;
    }
    config.options = Object.assign({ responsive: true, maintainAspectRatio: false, animation: { duration: 250 } }, config.options || {});
    S.charts[key] = new Chart(canvas, config);
  }

  function hideChart(key, boxId) {
    if (S.charts[key]) { S.charts[key].destroy(); delete S.charts[key]; }
    const box = document.getElementById(boxId);
    if (box) box.hidden = true;
  }

  /* ------------------------------- Rendering ----------------------------- */
  function render() {
    renderControls();
    renderFlow();
    renderOverviewResult();
    renderSourceMeta();
    renderPipeline();
    renderProfile();
    renderOptimization();
    renderBenchmark();
    renderAssembly();
    renderEnv();
    // Disable every action button while something is running.
    $$('[data-action]').forEach((b) => { b.disabled = S.busy; });
    $$('#sel-sample, #inp-runs, #seg-preset button').forEach((el) => { el.disabled = S.busy; });
  }

  function renderEnv() {
    const e = S.env;
    if (!e) return;
    $('#env-info').innerHTML = e.ready
      ? '<b>Compiler</b><br>' + esc(e.compiler_version || 'unknown') + '<br><b>Machine</b><br>' + esc(e.machine) + ', ' + e.cpu_count + ' CPU(s)'
      : '<span class="bad"><b>GCC not ready.</b></span><br>' + esc((e.problems || []).join(' '));
  }

  function renderControls() {
    const sel = $('#sel-sample');
    if (!sel.options.length) {
      sel.innerHTML = S.samples.map((s) => '<option value="' + esc(s.id) + '">' + esc(s.title) + '</option>').join('');
    }
    sel.value = S.sampleId;
    const seg = $('#seg-preset');
    const presets = Object.keys(sample().presets);
    seg.innerHTML = presets.map((p) => '<button data-preset="' + esc(p) + '" aria-pressed="' + (p === S.preset) + '">' + esc(p) + '</button>').join('');
    $('#inp-runs').value = S.runs;
    $$('#seg-metric button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.metric === S.metric)));
  }

  /* --- Step status used by flow strip and pipeline cards --- */
  function stepState(id) {
    if (S.running === id) return { cls: 'running', label: 'Running...' };
    if (done(id)) return { cls: 'done', label: 'Done in ' + S.steps[id].seconds.toFixed(2) + ' s' };
    if (S.errors[id]) return { cls: 'error', label: 'Failed' };
    return { cls: '', label: 'Not run' };
  }

  function renderFlow() {
    $('#flow').innerHTML = STEPS.map((s, i) => {
      const st = stepState(s.id);
      return '<a href="#pipeline" class="' + st.cls + '"><span class="n">Step ' + (i + 1) + '</span><span class="t">' + esc(s.title)
        + '</span><span class="s">' + esc(st.label) + '</span></a>';
    }).join('');
  }

  /* --- Verdict text shared by overview and benchmark --- */
  function verdictText(c, n) {
    if (!c) return null;
    const p = c.improvement_pct;
    const abs = Math.abs(p).toFixed(2);
    if (c.verdict === 'faster') return { cls: 'faster', big: 'PGO was ' + abs + '% faster', sub: 'Median of ' + n + ' runs; the difference is larger than the measured noise (' + c.noise_threshold_pct + '%).' };
    if (c.verdict === 'slower') return { cls: 'slower', big: 'PGO was ' + abs + '% slower', sub: 'Median of ' + n + ' runs. PGO gives no guarantee of a speedup; this program or training input did not benefit.' };
    return { cls: 'inconclusive', big: 'No measurable difference (' + fmtPct(p) + ')', sub: 'The difference is within the noise threshold of ' + c.noise_threshold_pct + '%. Try the interleaved re-run or a larger workload.' };
  }

  function currentComparison() {
    const r = S.steps.pgo_run;
    if (!r) return null;
    return r.comparison[S.metric] || r.comparison.wall;
  }

  function renderOverviewResult() {
    const el = $('#overview-result');
    const c = currentComparison();
    if (!c) {
      el.innerHTML = '<div class="empty">No results yet. Choose a program above and select <strong>Run full pipeline</strong>. '
        + 'Compiling and benchmarking usually takes between ten and a minute.</div>';
      return;
    }
    const v = verdictText(c, S.steps.pgo_run.wall.n);
    el.innerHTML = '<div class="result-head ' + v.cls + '"><div class="big">' + esc(v.big) + '</div><p>' + esc(v.sub)
      + '</p><p>Baseline median ' + fmtMs(c.baseline_median) + ' &rarr; PGO median ' + fmtMs(c.pgo_median)
      + ' (' + (S.metric === 'wall' ? 'process wall time' : 'in-program kernel time') + '). <a href="#benchmark">Full benchmark</a></p></div>';
  }

  /* --- Source --- */
  async function renderSourceMeta() {
    const s = sample();
    const args = s.presets[S.preset];
    $('#source-meta').innerHTML =
      '<div class="meta-row">'
      + '<div class="card"><h3>' + esc(s.title) + '</h3><p>' + esc(s.summary) + '</p><p>' + esc(s.why) + '</p></div>'
      + '<div class="card"><h3>Fixed inputs</h3><dl class="kv">'
      + '<dt>File</dt><dd><code>samples/' + esc(s.file) + '</code></dd>'
      + '<dt>Hot function</dt><dd><code>' + esc(s.focus.join(', ')) + '</code></dd>'
      + '<dt>Arguments</dt><dd><code>' + esc(args.join(' ')) + '</code></dd>'
      + '<dt>Meaning</dt><dd>' + esc(s.args_help) + '</dd></dl>'
      + '<p class="step-note" style="margin-top:.6rem">Baseline, instrumented and PGO binaries all receive exactly these arguments.</p></div>'
      + '</div>';
    if (!S.sourceCache[s.id]) {
      try {
        const d = await api('/api/samples/' + encodeURIComponent(s.id) + '/source');
        S.sourceCache[s.id] = d.source;
      } catch (e) { S.sourceCache[s.id] = '// Could not load source: ' + (e.error || 'unknown error'); }
    }
    if (S.sampleId === s.id && S.renderedSource !== s.id) {
      S.renderedSource = s.id;                 // highlight once per sample, not on every render
      const src = S.sourceCache[s.id];
      $('#source-code').innerHTML = highlight(src);
      $('#source-gutter').textContent = src.split('\n').map((_, i) => i + 1).join('\n');
    }
  }

  const KEYWORDS = new Set(('auto break case class const constexpr continue default do else enum extern for if inline namespace new '
    + 'noexcept override return static struct switch template typename using virtual void while size_t bool char int double unsigned '
    + 'uint8_t uint32_t uint64_t nullptr true false').split(' '));

  function highlight(src) {
    const re = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(^[ \t]*#[^\n]*)|("(?:\\.|[^"\\\n])*")|(\b\d[\w.']*\b)|([A-Za-z_]\w*)/gm;
    let out = '', last = 0, m;
    while ((m = re.exec(src))) {
      out += esc(src.slice(last, m.index));
      const t = esc(m[0]);
      if (m[1]) out += '<span class="tk-c">' + t + '</span>';
      else if (m[2]) out += '<span class="tk-p">' + t + '</span>';
      else if (m[3]) out += '<span class="tk-s">' + t + '</span>';
      else if (m[4]) out += '<span class="tk-n">' + t + '</span>';
      else out += KEYWORDS.has(m[0]) ? '<span class="tk-k">' + t + '</span>' : t;
      last = re.lastIndex;
    }
    return out + esc(src.slice(last));
  }

  /* --- Pipeline cards --- */
  function detailsBlock(key, summary, text) {
    const open = S.openDetails.has(key) ? ' open' : '';
    return '<details data-key="' + esc(key) + '"' + open + '><summary>' + esc(summary) + '</summary><pre>' + esc(text) + '</pre></details>';
  }

  function stepBody(id) {
    const r = S.steps[id];
    const err = S.errors[id];
    let html = '';
    if (!r) {
      html += '<pre class="cmd plan">' + esc(STEP_BY_ID[id].plan) + '</pre>';
      if (err) {
        html += '<pre class="cmd err">' + esc(err.error || 'Failed') + '</pre>';
        (err.commands || []).forEach((c, i) => { html += detailsBlock(id + ':e' + i, 'Output of failed command', (c.stderr || '') + (c.stdout || '')); });
      }
      return html;
    }
    (r.commands || []).forEach((c, i) => {
      html += '<pre class="cmd">$ ' + esc(c.cmd) + '</pre>';
      const out = ((c.stderr || '') + (c.stdout || '')).trim();
      if (out) html += detailsBlock(id + ':c' + i, 'Compiler output (' + out.split('\n').length + ' lines)', out);
    });
    if (r.command) html += '<pre class="cmd">$ ' + esc(r.command) + '</pre>';
    if (r.wall && r.kernel) {
      html += '<p>' + r.wall.n + ' timed runs &mdash; median <strong>' + fmtMs(r.wall.median) + '</strong> wall, '
        + fmtMs(r.kernel.median) + ' in-program kernel (min ' + fmtMs(r.wall.min) + ', max ' + fmtMs(r.wall.max) + ').</p>';
    }
    if (id === 'profile_run') {
      html += '<p>Wrote ' + r.gcda_files.length + ' profile file(s), ' + fmtBytes(r.profile_bytes) + ', in <code>' + esc(r.profile_dir) + '</code>. Training run took ' + fmtMs(r.wall_ms) + '.</p>';
    }
    if (id === 'compare') {
      html += '<p>' + r.diff_summary.added + ' lines added, ' + r.diff_summary.removed + ' removed, ' + r.diff_summary.similarity_pct + '% similar.</p>';
    }
    if (r.binary_bytes) html += '<p class="step-note">Binary size: ' + fmtBytes(r.binary_bytes) + '</p>';
    return html;
  }

  function renderPipeline() {
    $('#pipeline-steps').innerHTML = STEPS.map((s, i) => {
      const st = stepState(s.id);
      return '<article class="step ' + st.cls + '" id="step-' + s.id + '">'
        + '<div class="step-head"><span class="step-num">' + (i + 1) + '</span>'
        + '<div class="step-title">' + esc(s.title) + '<small>' + esc(s.blurb) + '</small></div>'
        + '<span class="pill ' + st.cls + '">' + esc(st.label) + '</span>'
        + '<button class="btn small" data-action="step" data-step="' + s.id + '">' + (done(s.id) ? 'Re-run' : 'Run') + '</button></div>'
        + '<div class="step-body">' + stepBody(s.id) + '</div></article>';
    }).join('');

    const finished = STEPS.filter((s) => done(s.id));
    const box = $('#box-steps');
    if (!finished.length) { hideChart('steps', 'box-steps'); return; }
    box.hidden = false;
    drawChart('steps', 'chart-steps', {
      type: 'bar',
      data: {
        labels: finished.map((s) => s.title),
        datasets: [{ label: 'Seconds', data: finished.map((s) => S.steps[s.id].seconds), backgroundColor: finished.map((s) => s.color) }],
      },
      options: { indexAxis: 'y', plugins: { legend: { display: false } }, scales: { x: { title: { display: true, text: 'seconds' } } } },
    });
  }

  /* --- Profile generation --- */
  function renderProfile() {
    const el = $('#profile-body');
    const ib = S.steps.instrument_build, pr = S.steps.profile_run;
    const dir = S.runInfo ? S.runInfo.profile_dir : 'workspace/<run id>/profile';
    let html = '<div class="meta-row"><div class="card"><h3>Profile directory</h3><dl class="kv">'
      + '<dt>Location</dt><dd><code>' + esc(dir) + '</code></dd>'
      + '<dt>Lifecycle</dt><dd>Deleted and recreated before instrumenting; cleared again before the training run.</dd>'
      + '<dt>Used by</dt><dd><code>-fprofile-generate=DIR</code> and later <code>-fprofile-use=DIR</code></dd></dl></div>';
    html += '<div class="card"><h3>Instrumentation flags</h3>'
      + (ib ? '<pre class="cmd">' + esc(ib.flags.join(' ')) + '</pre>' : '<p class="step-note">Not built yet. The build adds <code>-fprofile-generate=DIR</code> to <code>-O2</code>.</p>')
      + (ib ? '<p class="step-note">Instrumented binary: ' + fmtBytes(ib.binary_bytes) + '</p>' : '') + '</div></div>';

    if (pr) {
      html += '<div class="table-wrap"><table><caption>Profile files written by the training run (GCC mirrors the object file path under the profile directory)</caption><thead><tr><th>File (relative to profile directory)</th><th>Size</th></tr></thead><tbody>'
        + pr.gcda_files.map((f) => '<tr><td class="mono">' + esc(f.name) + '</td><td>' + fmtBytes(f.bytes) + '</td></tr>').join('')
        + '</tbody></table></div>';
      html += '<div class="stats"><div class="stat instr"><div class="k">Training run (wall)</div><div class="v">' + fmtMs(pr.wall_ms) + '</div><div class="d">single execution, arguments: ' + esc(pr.args.join(' ')) + '</div></div>'
        + '<div class="stat"><div class="k">Profile size</div><div class="v">' + fmtBytes(pr.profile_bytes) + '</div><div class="d">' + pr.gcda_files.length + ' .gcda file(s)</div></div></div>';
    } else {
      html += '<div class="empty">No profile yet. Select <strong>Generate profile data</strong> to build the instrumented binary and run it on the training workload.</div>';
    }
    el.innerHTML = html;

    const base = S.steps.baseline_run;
    if (pr) {
      $('#box-profile').hidden = false;
      const labels = ['Instrumented (1 run)'], data = [pr.wall_ms], cols = [COLORS.instr];
      if (base) { labels.unshift('Baseline (median)'); data.unshift(base.wall.median); cols.unshift(COLORS.base); }
      drawChart('profile', 'chart-profile', {
        type: 'bar',
        data: { labels, datasets: [{ label: 'ms', data, backgroundColor: cols }] },
        options: { indexAxis: 'y', plugins: { legend: { display: false } }, scales: { x: { title: { display: true, text: 'milliseconds' }, beginAtZero: true } } },
      });
    } else hideChart('profile', 'box-profile');
  }

  /* --- Optimization --- */
  function renderOptimization() {
    const el = $('#opt-body');
    const pb = S.steps.pgo_build;
    const bb = S.steps.baseline_build;
    if (!pb) {
      el.innerHTML = '<div class="empty">Not built yet. Select <strong>Build PGO binary</strong>; any missing earlier steps run automatically.</div>';
      return;
    }
    let html = '<div class="meta-row"><div class="card"><h3>Compiler flags</h3>'
      + '<dl class="kv"><dt>Baseline</dt><dd><code>-O2 -std=c++17</code></dd>'
      + '<dt>PGO</dt><dd><code>' + esc(pb.flags.join(' ')) + '</code></dd></dl>'
      + '<p class="step-note" style="margin-top:.6rem">Only the profile flags differ, so any change comes from the profile.</p></div>';
    html += '<div class="card"><h3>Profile match</h3>'
      + (pb.compiler_warnings
        ? '<p>GCC printed warnings:</p><pre class="cmd">' + esc(pb.compiler_warnings) + '</pre>'
        : '<p>GCC found and applied the profile in <code>' + esc(pb.profile_dir) + '</code>, with no missing-profile or mismatch warnings.</p>')
      + '</div></div>';

    html += '<div class="table-wrap"><table><caption>Binary size</caption><thead><tr><th>Build</th><th>File size</th><th>Difference</th></tr></thead><tbody>';
    if (bb) {
      const d = pb.binary_bytes - bb.binary_bytes;
      html += '<tr><td><span class="sw" style="background:' + COLORS.base + '"></span>Baseline</td><td>' + fmtBytes(bb.binary_bytes) + '</td><td>-</td></tr>'
        + '<tr><td><span class="sw" style="background:' + COLORS.pgo + '"></span>PGO</td><td>' + fmtBytes(pb.binary_bytes) + '</td><td>' + (d > 0 ? '+' : '') + d + ' B</td></tr>';
    } else {
      html += '<tr><td><span class="sw" style="background:' + COLORS.pgo + '"></span>PGO</td><td>' + fmtBytes(pb.binary_bytes) + '</td><td>baseline not built</td></tr>';
    }
    html += '</tbody></table></div>';

    const flags = pb.flags_enabled_by_pgo || [];
    html += '<div class="card"><h3>Optimizer flags switched on by <code>-fprofile-use</code></h3>';
    if (flags.length) {
      html += '<p>Read from this GCC with <code>g++ -O2 -Q --help=optimizers</code>, with and without <code>-fprofile-use</code>. These are disabled at plain <code>-O2</code> and enabled when a profile is supplied:</p>'
        + '<ul class="chips">' + flags.map((f) => '<li>' + esc(f) + '</li>').join('') + '</ul>';
    } else {
      html += '<p class="step-note">This GCC build did not report a flag difference.</p>';
    }
    html += '</div>';
    el.innerHTML = html;
  }

  /* --- Benchmark --- */
  function renderBenchmark() {
    const body = $('#bench-body');
    const tbl = $('#bench-table');
    const br = S.steps.baseline_run, pr = S.steps.pgo_run, rb = S.steps.rebench;
    if (!br || !pr) {
      body.innerHTML = '<div class="empty">No benchmark yet. Select <strong>Run benchmark</strong> to compile both versions and time them'
        + (br ? ' (the baseline has already been measured).' : '.') + '</div>';
      tbl.innerHTML = '';
      $('#bench-charts').hidden = true;
      hideChart('median', 'bench-charts'); hideChart('runs', 'bench-charts');
      $('#bench-charts').hidden = true;
      return;
    }
    const m = S.metric;                         // 'wall' | 'kernel'
    const key = m === 'wall' ? 'wall' : 'kernel';
    const sampKey = m === 'wall' ? 'wall_samples_ms' : 'kernel_samples_ms';
    const c = pr.comparison[key];
    const v = verdictText(c, br[key].n);

    let html = '<div class="result-head ' + v.cls + '"><div class="big">' + esc(v.big) + '</div><p>' + esc(v.sub) + '</p></div>';
    html += '<div class="stats">'
      + '<div class="stat base"><div class="k">Baseline median (-O2)</div><div class="v">' + fmtMs(c.baseline_median) + '</div><div class="d">spread &plusmn;' + br[key].rel_mad_pct + '% (MAD)</div></div>'
      + '<div class="stat pgo"><div class="k">PGO median</div><div class="v">' + fmtMs(c.pgo_median) + '</div><div class="d">spread &plusmn;' + pr[key].rel_mad_pct + '% (MAD)</div></div>'
      + '<div class="stat"><div class="k">Percentage difference</div><div class="v">' + fmtPct(c.improvement_pct) + '</div><div class="d">positive = PGO faster; speedup &times;' + c.speedup + '</div></div>'
      + '</div>';
    if (rb) {
      const rc = rb.comparison[key];
      html += '<p class="step-note">Interleaved re-run (baseline and PGO alternate, order flips each round): <strong>' + fmtPct(rc.improvement_pct)
        + '</strong> (' + esc(rc.verdict) + '). Medians ' + fmtMs(rc.baseline_median) + ' vs ' + fmtMs(rc.pgo_median) + '.</p>';
    }
    html += '<p class="step-note">Input arguments for every run: <code>' + esc(pr.args.join(' ')) + '</code>. Output checksums of all binaries matched, so the programs computed identical results.</p>';
    body.innerHTML = html;

    // ---- table ----
    const rows = [
      ['Baseline', COLORS.base, br, 'sequential'],
      ['PGO', COLORS.pgo, pr, 'sequential'],
    ];
    if (rb) { rows.push(['Baseline', COLORS.base, rb.baseline, 'interleaved']); rows.push(['PGO', COLORS.pgo, rb.pgo, 'interleaved']); }
    tbl.innerHTML = '<div class="table-wrap"><table><caption>Statistics (' + (m === 'wall' ? 'process wall time' : 'in-program kernel time') + ')</caption>'
      + '<thead><tr><th>Binary</th><th>Mode</th><th>Runs</th><th>Median</th><th>Mean</th><th>Min</th><th>Max</th><th>Std dev</th><th>MAD</th></tr></thead><tbody>'
      + rows.map(([n, col, r, mode]) => { const s = r[key];
        return '<tr><td><span class="sw" style="background:' + col + '"></span>' + n + '</td><td>' + mode + '</td><td>' + s.n + '</td><td><strong>' + fmtMs(s.median) + '</strong></td><td>'
          + fmtMs(s.mean) + '</td><td>' + fmtMs(s.min) + '</td><td>' + fmtMs(s.max) + '</td><td>' + fmtMs(s.stdev) + '</td><td>' + fmtMs(s.mad) + '</td></tr>'; }).join('')
      + '</tbody></table></div>'
      + '<div class="table-wrap"><table><caption>Compiler flags and commands</caption><thead><tr><th>Binary</th><th>Flags</th><th>Executed as</th></tr></thead><tbody>'
      + '<tr><td>Baseline</td><td class="mono">-O2 -std=c++17</td><td class="mono">' + esc(br.command) + '</td></tr>'
      + '<tr><td>PGO</td><td class="mono">' + esc((S.steps.pgo_build ? S.steps.pgo_build.flags : []).join(' ')) + '</td><td class="mono">' + esc(pr.command) + '</td></tr>'
      + '</tbody></table></div>';

    // ---- charts ----
    $('#bench-charts').hidden = false;
    const groups = ['Sequential'], bMed = [br[key].median], pMed = [pr[key].median];
    if (rb) { groups.push('Interleaved'); bMed.push(rb.baseline[key].median); pMed.push(rb.pgo[key].median); }
    drawChart('median', 'chart-median', {
      type: 'bar',
      data: { labels: groups, datasets: [
        { label: 'Baseline -O2', data: bMed, backgroundColor: COLORS.base },
        { label: 'PGO', data: pMed, backgroundColor: COLORS.pgo } ] },
      options: { scales: { y: { beginAtZero: true, title: { display: true, text: 'milliseconds (median)' } } } },
    });
    const n = br[key].n;
    drawChart('runs', 'chart-runs', {
      type: 'line',
      data: { labels: Array.from({ length: n }, (_, i) => String(i + 1)), datasets: [
        { label: 'Baseline -O2', data: br[sampKey], borderColor: COLORS.base, backgroundColor: COLORS.base, tension: 0.15, pointRadius: 3 },
        { label: 'PGO', data: pr[sampKey], borderColor: COLORS.pgo, backgroundColor: COLORS.pgo, tension: 0.15, pointRadius: 3 } ] },
      options: { scales: { y: { title: { display: true, text: 'milliseconds' } }, x: { title: { display: true, text: 'timed run' } } } },
    });
  }

  /* --- Assembly --- */
  function diffToRows(diff) {
    // Pair up consecutive removed/added blocks so both columns stay aligned.
    const rows = [];
    let i = 0;
    while (i < diff.length) {
      if (diff[i][0] === ' ') { rows.push({ l: diff[i][1], r: diff[i][1], changed: false }); i++; continue; }
      const dels = [], adds = [];
      while (i < diff.length && diff[i][0] === '-') dels.push(diff[i++][1]);
      while (i < diff.length && diff[i][0] === '+') adds.push(diff[i++][1]);
      const n = Math.max(dels.length, adds.length);
      for (let k = 0; k < n; k++) rows.push({ l: k < dels.length ? dels[k] : null, r: k < adds.length ? adds[k] : null, changed: true });
    }
    return rows;
  }

  function filterContext(rows, ctx) {
    const keep = new Array(rows.length).fill(false);
    rows.forEach((r, i) => { if (r.changed) for (let k = Math.max(0, i - ctx); k <= Math.min(rows.length - 1, i + ctx); k++) keep[k] = true; });
    const out = []; let skipped = 0;
    rows.forEach((r, i) => {
      if (keep[i]) { if (skipped) { out.push({ sep: skipped }); skipped = 0; } out.push(r); } else skipped++;
    });
    if (skipped) out.push({ sep: skipped });
    return out;
  }

  function lineClass(line) {
    if (!line) return '';
    if (/^\.L\d+:$/.test(line)) return ' lbl';
    if (/^\S.*:$/.test(line)) return ' fn';
    return '';
  }

  function renderAssembly() {
    const sumEl = $('#asm-summary'), viewEl = $('#asm-view');
    const r = S.steps.compare;
    if (!r) {
      sumEl.innerHTML = '<div class="empty">Not compared yet. Select <strong>Compare assembly</strong>; earlier steps run automatically if needed.</div>';
      viewEl.innerHTML = '';
      hideChart('asm', 'box-asm');
      return;
    }
    // Function table
    const fnRows = (label, col, d) => d.functions.map((f) =>
      '<tr><td><span class="sw" style="background:' + col + '"></span>' + label + '</td><td class="mono">' + esc(f.name) + '</td><td>' + f.instructions
      + '</td><td>' + f.cond_branches + '</td><td>' + f.jumps + '</td><td>' + f.calls + '</td></tr>').join('');
    const sz = r.sizes;
    const secs = (x) => (x.sections ? fmtBytes(x.sections.text) : '-');
    sumEl.innerHTML =
      '<div class="stats">'
      + '<div class="stat"><div class="k">Lines changed</div><div class="v">+' + r.diff_summary.added + ' / -' + r.diff_summary.removed + '</div><div class="d">' + r.diff_summary.similarity_pct + '% similar</div></div>'
      + '<div class="stat base"><div class="k">Baseline .text size</div><div class="v">' + secs(sz.baseline) + '</div><div class="d">file ' + fmtBytes(sz.baseline.file_bytes) + '</div></div>'
      + '<div class="stat pgo"><div class="k">PGO .text size</div><div class="v">' + secs(sz.pgo) + '</div><div class="d">file ' + fmtBytes(sz.pgo.file_bytes) + '</div></div></div>'
      + '<div class="table-wrap"><table><caption>Hot function fragments (a <code>.cold</code> fragment means GCC moved unlikely code out of line)</caption>'
      + '<thead><tr><th>Binary</th><th>Symbol</th><th>Instructions</th><th>Cond. branches</th><th>Jumps</th><th>Calls</th></tr></thead><tbody>'
      + fnRows('Baseline', COLORS.base, r.baseline) + fnRows('PGO', COLORS.pgo, r.pgo) + '</tbody></table></div>'
      + '<p class="step-note">Commands: <code>' + esc(r.baseline.command) + '</code></p>';

    // Chart: instructions per symbol
    $('#box-asm').hidden = false;
    const names = Array.from(new Set([...r.baseline.functions.map((f) => f.name), ...r.pgo.functions.map((f) => f.name)]));
    const val = (d, n) => { const f = d.functions.find((x) => x.name === n); return f ? f.instructions : 0; };
    drawChart('asm', 'chart-asm', {
      type: 'bar',
      data: { labels: names, datasets: [
        { label: 'Baseline -O2', data: names.map((n) => val(r.baseline, n)), backgroundColor: COLORS.base },
        { label: 'PGO', data: names.map((n) => val(r.pgo, n)), backgroundColor: COLORS.pgo } ] },
      options: { scales: { y: { beginAtZero: true, title: { display: true, text: 'instructions' } } } },
    });

    // Listing
    let html = '<div class="asm-tools"><div class="seg" role="group" aria-label="Listing mode">'
      + '<button data-asm-mode="split" aria-pressed="' + (S.asmMode === 'split') + '">Side by side</button>'
      + '<button data-asm-mode="unified" aria-pressed="' + (S.asmMode === 'unified') + '">Unified diff</button></div>'
      + '<label><input type="checkbox" id="chk-changes"' + (S.asmChangesOnly ? ' checked' : '') + '> Show only changes with context</label>'
      + (r.baseline.truncated || r.pgo.truncated ? '<span class="step-note">Listing truncated to the first lines.</span>' : '') + '</div>';

    let rows = diffToRows(r.diff);
    if (S.asmChangesOnly) rows = filterContext(rows, 3);

    if (S.asmMode === 'split') {
      html += '<div class="asm-box"><div class="asm-head"><div>Baseline (-O2)</div><div>PGO (-fprofile-use)</div></div>';
      rows.forEach((row) => {
        if (row.sep) { html += '<div class="asm-sep">' + row.sep + ' unchanged lines hidden</div>'; return; }
        const lc = row.l === row.r ? lineClass(row.l) : '';
        html += '<div class="asm-row"><div class="cell' + (row.changed ? (row.l == null ? ' empty-cell' : ' del') : '') + lc + '">' + esc(row.l == null ? '' : row.l) + '</div>'
          + '<div class="cell' + (row.changed ? (row.r == null ? ' empty-cell' : ' add') : '') + lc + '">' + esc(row.r == null ? '' : row.r) + '</div></div>';
      });
      html += '</div>';
    } else {
      html += '<div class="asm-box unified">';
      // Rebuild unified view from the raw diff, honouring the context filter.
      let flat = r.diff.map((d, i) => ({ t: d[0], s: d[1], i }));
      if (S.asmChangesOnly) {
        const keep = new Array(flat.length).fill(false);
        flat.forEach((x, i) => { if (x.t !== ' ') for (let k = Math.max(0, i - 3); k <= Math.min(flat.length - 1, i + 3); k++) keep[k] = true; });
        let skipped = 0; const out = [];
        flat.forEach((x, i) => { if (keep[i]) { if (skipped) { out.push({ sep: skipped }); skipped = 0; } out.push(x); } else skipped++; });
        if (skipped) out.push({ sep: skipped });
        flat = out;
      }
      flat.forEach((x) => {
        if (x.sep) { html += '<div class="asm-sep">' + x.sep + ' unchanged lines hidden</div>'; return; }
        const cls = x.t === '-' ? ' del' : x.t === '+' ? ' add' : lineClass(x.s);
        html += '<div class="udiff' + cls + '">' + esc(x.t + ' ' + x.s) + '</div>';
      });
      html += '</div>';
    }
    viewEl.innerHTML = html;
  }

  /* ------------------------------- Navigation ---------------------------- */
  function showSection() {
    const ids = $$('[data-section]').map((s) => s.id);
    const id = ids.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'overview';
    $$('[data-section]').forEach((s) => { s.hidden = s.id !== id; });
    $$('#nav a').forEach((a) => a.classList.toggle('active', a.getAttribute('href') === '#' + id));
    // Charts need to be visible to size correctly.
    Object.values(S.charts).forEach((c) => { try { c.resize(); } catch (e) { /* ignore */ } });
    window.scrollTo({ top: 0 });
  }

  /* -------------------------------- Events ------------------------------- */
  async function changeConfig(mutate) {
    if (S.busy) return;
    const changed = mutate();
    if (changed === false) return;
    await dropRun();            // old results no longer match the new settings
    clearBanner();
    setStatus('Settings changed. Previous results were cleared.', false);
    render();
  }

  document.addEventListener('click', (ev) => {
    const t = ev.target.closest('button, a');
    if (!t) return;
    if (t.dataset.action) {
      const a = t.dataset.action;
      if (a === 'full') fullPipeline();
      else if (a === 'reset') resetAll();
      else if (a === 'dismiss') clearBanner();
      else if (a === 'step') go(t.dataset.step, true);
      else if (a === 'upto') go(t.dataset.step, t.dataset.step === 'rebench');
    } else if (t.dataset.preset) {
      changeConfig(() => { if (S.preset === t.dataset.preset) return false; S.preset = t.dataset.preset; });
    } else if (t.dataset.metric) {
      S.metric = t.dataset.metric; render();
    } else if (t.dataset.asmMode) {
      S.asmMode = t.dataset.asmMode; renderAssembly();
    } else if (t.matches('.flow a')) {
      /* default hash navigation */
    }
  });

  document.addEventListener('change', (ev) => {
    const t = ev.target;
    if (t.id === 'sel-sample') changeConfig(() => { if (S.sampleId === t.value) return false; S.sampleId = t.value; });
    else if (t.id === 'inp-runs') {
      const lim = S.env.limits;
      let v = parseInt(t.value, 10);
      if (!Number.isFinite(v)) v = lim.default_runs;
      v = Math.min(lim.max_runs, Math.max(lim.min_runs, v));
      changeConfig(() => { if (S.runs === v) { t.value = v; return false; } S.runs = v; });
    } else if (t.id === 'chk-changes') { S.asmChangesOnly = t.checked; renderAssembly(); }
  });

  // Remember which <details> blocks the user opened, so re-rendering keeps them open.
  document.addEventListener('toggle', (ev) => {
    const d = ev.target;
    if (d.tagName === 'DETAILS' && d.dataset.key) {
      if (d.open) S.openDetails.add(d.dataset.key); else S.openDetails.delete(d.dataset.key);
    }
  }, true);

  window.addEventListener('hashchange', showSection);

  /* --------------------------------- Boot -------------------------------- */
  async function boot() {
    showSection();
    try {
      const [env, smp] = await Promise.all([api('/api/env'), api('/api/samples')]);
      S.env = env;
      S.samples = smp.samples;
      S.sampleId = S.samples[0].id;
      S.runs = env.limits.default_runs;
      $('#inp-runs').min = env.limits.min_runs;
      $('#inp-runs').max = env.limits.max_runs;
      if (!env.ready) showEnvProblem();
      render();
      setStatus(env.ready ? 'Ready. Choose a program and select Run full pipeline.' : 'GCC is not available.', false);
    } catch (e) {
      showError(e);
      return;
    }
    loadChartLib().then(render);
  }

  boot();
})();
