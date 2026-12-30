// Commercial-Grade RTL-to-GDSII Visual Flow Views:
//   1. Synth / QoR Dashboard (PDK selector, area/power calibration, OpenLane/SDC export)
//   2. Lint / DRC / CDC Structural Verification Dashboard (click-to-locate findings)
//   3. CTS (Real clock domain extraction + H-Tree / Mesh / Spine visualizer)
//   4. STA (PDK-calibrated timing, SDC parser/editor, slack histogram, OpenSTA ASCII report)
// Zero external dependencies.

import {
  PDKS,
  getPDK,
  parseSDC,
  generateSDC,
  generateOpenLaneConfig,
  extractClockDomains,
  analyzeDesignChecks,
  analyzeTiming,
  formatOpenSTAReport,
  shortType,
} from './eda-core.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function downloadText(filename, text, mime = 'text/plain') {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.download = filename;
  a.href = url;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const OSS_PIPELINE = [
  { id: 'block', label: '1. Block', tool: 'Verilog / SV', desc: 'Hierarchy & clouds' },
  { id: 'rtl', label: '2. RTL', tool: 'Yosys / Slang', desc: 'Word operators' },
  { id: 'gate', label: '3. Gate', tool: 'Yosys + ABC', desc: 'Mapped gates' },
  { id: 'lint', label: '4. Lint/CDC', tool: 'Verilator / DRC', desc: 'Structural checks' },
  { id: 'wave', label: '5. Wave', tool: 'Icarus / GTKWave', desc: 'Live sim & VCD' },
  { id: 'synth', label: '6. QoR', tool: 'Yosys + PDK', desc: 'Area, power & SDC' },
  { id: 'floorplan', label: '7. Floorplan', tool: 'OpenROAD / DEF', desc: '2D die & ruler' },
  { id: 'cts', label: '8. CTS', tool: 'TritonCTS', desc: 'Clock domains' },
  { id: 'sta', label: '9. STA', tool: 'OpenSTA / SDC', desc: 'Timing & slack' },
  { id: 'layout3d', label: '0. 3D/GDS', tool: 'KLayout / Magic', desc: '3D stack & clip' },
];

// ------------------------------------------------------------------ 1. Synthesis & QoR Dashboard
export function mountSynthView(container, summary, modName, { pdkId = 'sky130', utilPct = 65, files = [], onChangePDK, onNavigateStage, onSelectModule } = {}) {
  container.innerHTML = '';
  container.classList.add('show', 'flow-wrap');

  let curPdk = pdkId;
  let curUtil = utilPct;

  const render = () => {
    const pdk = getPDK(curPdk);
    const stats = summary?.stats || {};
    const mstat = stats[modName] || { gates: 0, flops: 0, instances: 0, rtlCells: 0, types: {} };
    const totalGates = summary?.totalGates || mstat.gates || 0;
    const allMods = Object.entries(stats);
    const totalFlops = allMods.reduce((a, [, x]) => a + (x.flops || 0), 0);
    const combGates = Math.max(0, totalGates - totalFlops);

    const buckets = { Arithmetic: 0, Mux: 0, Logic: 0, Compare: 0, Sequential: 0, Other: 0 };
    for (const [, st] of allMods) {
      for (const [t, cnt] of Object.entries(st.types || {})) {
        if (/add|sub|mul|div|mod|neg|pow|alu|macc|fa/i.test(t)) buckets.Arithmetic += cnt;
        else if (/mux/i.test(t)) buckets.Mux += cnt;
        else if (/dff|latch|mem|sr\b/i.test(t)) buckets.Sequential += cnt;
        else if (/eq|ne|lt|le|gt|ge/i.test(t)) buckets.Compare += cnt;
        else if (/and|or|xor|xnor|not|reduce|logic|shl|shr|shift/i.test(t)) buckets.Logic += cnt;
        else buckets.Other += cnt;
      }
    }
    const maxBucket = Math.max(1, ...Object.values(buckets));
    const cellAreaUm2 = combGates * pdk.nand2AreaUm2 + totalFlops * pdk.dffAreaUm2;
    const dieAreaUm2 = cellAreaUm2 / Math.max(0.2, curUtil / 100);
    const dieSide = Math.sqrt(Math.max(25, dieAreaUm2));
    const estDynMw = ((combGates * pdk.dynUwPerGate100MHz + totalFlops * pdk.dynUwPerFlop100MHz) / 1000).toFixed(3);
    const estLeakUw = ((combGates * pdk.leakNwPerGate + totalFlops * pdk.leakNwPerFlop) / 1000).toFixed(2);

    container.innerHTML = `
      <div class="flow-inner">
        <div class="flow-toolbar">
          <b>Synthesis QoR &amp; PDK Calibration — <code>${esc(modName)}</code></b>
          <label>PDK
            <select id="qorPdk">
              ${Object.values(PDKS).map((p) => `<option value="${p.id}" ${p.id === curPdk ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
            </select>
          </label>
          <label>Target Util:
            <input id="qorUtil" type="range" min="40" max="85" step="5" value="${curUtil}" />
            <span>${curUtil}%</span>
          </label>
          <span style="margin-left:auto;display:flex;gap:6px;flex-wrap:wrap;">
            <button id="expQor" class="phys-btn">Export QoR JSON</button>
            <button id="expSdc" class="phys-btn">Export .sdc</button>
            <button id="expOl" class="phys-btn">Export OpenLane config.json</button>
          </span>
        </div>

        <div class="flow-section">
          <div class="flow-stepper">
            ${OSS_PIPELINE.map((s) => `
              <button class="flow-step ${s.id === 'synth' ? 'active' : ''}" data-stage="${s.id}">
                <span class="fs-label">${esc(s.label)}</span>
                <span class="fs-tool">${esc(s.tool)}</span>
                <span class="fs-desc">${esc(s.desc)}</span>
              </button>
            `).join('')}
          </div>
        </div>

        <div class="flow-kpis">
          <div class="kpi"><span class="k-val">${totalGates}</span><span class="k-lbl">Generic Gates</span></div>
          <div class="kpi"><span class="k-val">${totalFlops}</span><span class="k-lbl">Flip-Flops</span></div>
          <div class="kpi"><span class="k-val">${cellAreaUm2.toFixed(1)} µm²</span><span class="k-lbl">Est. StdCell Area (${pdk.id.toUpperCase()})</span></div>
          <div class="kpi"><span class="k-val">${dieSide.toFixed(1)}×${dieSide.toFixed(1)} µm</span><span class="k-lbl">Est. Die @ ${curUtil}% util</span></div>
          <div class="kpi"><span class="k-val">${estDynMw} mW</span><span class="k-lbl">Est. Dyn @ 100 MHz (${pdk.vdd}V)</span></div>
          <div class="kpi"><span class="k-val">${estLeakUw} µW</span><span class="k-lbl">Est. Leakage (pre-P&amp;R)</span></div>
        </div>

        <div class="flow-grid">
          <div class="flow-card">
            <h4>RTL Operator Mix</h4>
            <div class="bar-chart">
              ${Object.entries(buckets).map(([k, v]) => `
                <div class="bc-row">
                  <span class="bc-lbl">${esc(k)}</span>
                  <div class="bc-track"><div class="bc-fill" style="width:${(v / maxBucket) * 100}%"></div></div>
                  <span class="bc-val">${v}</span>
                </div>
              `).join('')}
            </div>
            <p style="font-size:10.5px;color:var(--fg3);margin:10px 0 0;">
              Note: Area &amp; power are pre-P&amp;R estimates calibrated to ${esc(pdk.name)} (NAND2=${pdk.nand2AreaUm2} µm², DFF=${pdk.dffAreaUm2} µm², FO4=${pdk.fo4DelayPs} ps). Run OpenLane/OpenROAD for signoff numbers.
            </p>
          </div>

          <div class="flow-card">
            <h4>Module Area Breakdown (click to open)</h4>
            <div class="flow-table-wrap">
              <table class="flow-table">
                <thead><tr><th>Module</th><th>Inst</th><th>RTL</th><th>Gates</th><th>FFs</th><th>Est. µm²</th></tr></thead>
                <tbody>
                  ${allMods.sort((a, b) => (b[1].gates || 0) - (a[1].gates || 0)).map(([m, x]) => {
                    const aUm2 = Math.max(0, x.gates - x.flops) * pdk.nand2AreaUm2 + x.flops * pdk.dffAreaUm2;
                    return `
                      <tr data-mod="${esc(m)}" class="${m === modName ? 'cur' : ''}">
                        <td class="link">${esc(m)}</td>
                        <td>${x.instances}</td>
                        <td>${x.rtlCells}</td>
                        <td>${x.gates}</td>
                        <td>${x.flops}</td>
                        <td>${aUm2.toFixed(1)}</td>
                      </tr>
                    `;
                  }).join('')}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    `;

    container.querySelector('#qorPdk').onchange = (ev) => { curPdk = ev.target.value; onChangePDK?.(curPdk, curUtil); render(); };
    container.querySelector('#qorUtil').oninput = (ev) => { curUtil = Number(ev.target.value); onChangePDK?.(curPdk, curUtil); render(); };
    container.querySelector('#expQor').onclick = () => {
      downloadText(`${modName}_qor.json`, JSON.stringify({ module: modName, pdk: pdk.name, utilizationPct: curUtil, totalGates, totalFlops, cellAreaUm2: +cellAreaUm2.toFixed(2), dieSideUm: +dieSide.toFixed(2), estDynMw: +estDynMw, estLeakUw: +estLeakUw, modules: stats }, null, 2), 'application/json');
    };
    container.querySelector('#expSdc').onclick = () => downloadText(`${modName}.sdc`, generateSDC(modName, 'clk', 10.0));
    container.querySelector('#expOl').onclick = () => downloadText('config.json', generateOpenLaneConfig(modName, files, 10.0, curPdk, curUtil), 'application/json');
    container.querySelectorAll('.flow-step').forEach((btn) => { btn.onclick = () => onNavigateStage?.(btn.dataset.stage); });
    container.querySelectorAll('.flow-table tr[data-mod]').forEach((tr) => { tr.onclick = () => onSelectModule?.(tr.dataset.mod); });
  };

  render();
  return { destroy: () => {} };
}

// ------------------------------------------------------------------ 2. Lint / DRC / CDC Dashboard
export function mountLintView(container, view, summary, modName, synthWarnings, { onLocateNode } = {}) {
  container.innerHTML = '';
  container.classList.add('show', 'flow-wrap');

  const analysis = analyzeDesignChecks(view, summary, modName, synthWarnings);
  let sevFilter = 'ALL';

  const render = () => {
    const items = sevFilter === 'ALL' ? analysis.findings : analysis.findings.filter((f) => f.severity === sevFilter);
    const sevColor = (s) => (s === 'ERROR' ? 'var(--danger)' : s === 'WARNING' ? 'var(--warn)' : 'var(--accent)');

    container.innerHTML = `
      <div class="flow-inner">
        <div class="flow-toolbar">
          <b>Structural Lint, DRC &amp; CDC Verification — <code>${esc(modName)}</code></b>
          <div class="seg" id="lintSev">
            <button data-s="ALL" class="${sevFilter === 'ALL' ? 'on' : ''}">All (${analysis.findings.length})</button>
            <button data-s="ERROR" class="${sevFilter === 'ERROR' ? 'on' : ''}">Errors (${analysis.counts.ERROR})</button>
            <button data-s="WARNING" class="${sevFilter === 'WARNING' ? 'on' : ''}">Warnings (${analysis.counts.WARNING})</button>
            <button data-s="INFO" class="${sevFilter === 'INFO' ? 'on' : ''}">Info (${analysis.counts.INFO})</button>
          </div>
          <button id="lintExport" class="phys-btn" style="margin-left:auto;">Export Report</button>
        </div>

        <div class="flow-kpis">
          <div class="kpi"><span class="k-val" style="color:${analysis.counts.ERROR ? 'var(--danger)' : 'var(--ok)'}">${analysis.counts.ERROR}</span><span class="k-lbl">Errors (Loops / X-drive / CDC)</span></div>
          <div class="kpi"><span class="k-val" style="color:${analysis.counts.WARNING ? 'var(--warn)' : 'var(--ok)'}">${analysis.counts.WARNING}</span><span class="k-lbl">Warnings (Latches / Fanout / Synth)</span></div>
          <div class="kpi"><span class="k-val">${analysis.counts.INFO}</span><span class="k-lbl">Info (Unused / Dangling)</span></div>
          <div class="kpi"><span class="k-val">${analysis.clockDomains.length}</span><span class="k-lbl">Detected Clock Domains</span></div>
          <div class="kpi"><span class="k-val" style="color:${analysis.counts.ERROR === 0 ? 'var(--ok)' : 'var(--danger)'}">${analysis.counts.ERROR === 0 ? 'PASS' : 'REVIEW'}</span><span class="k-lbl">Structural Status</span></div>
        </div>

        <div class="flow-card">
          <h4>Findings (real checks on elaborated netlist)</h4>
          ${items.length ? `
            <div class="flow-table-wrap" style="max-height:440px;">
              <table class="flow-table">
                <thead><tr><th>Severity</th><th>Category</th><th>Rule</th><th>Description</th><th>Location</th><th></th></tr></thead>
                <tbody>
                  ${items.map((f, i) => `
                    <tr>
                      <td><b style="color:${sevColor(f.severity)}">${f.severity}</b></td>
                      <td>${esc(f.category)}</td>
                      <td><code>${esc(f.rule)}</code></td>
                      <td>${esc(f.message)}</td>
                      <td>${f.src ? `${esc(String(f.src.file).split('/').pop())}:${f.src.line}` : '—'}</td>
                      <td>${f.nodeId ? `<button class="phys-btn lint-loc" data-i="${i}">Locate</button>` : ''}</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          ` : `<p style="color:var(--ok);margin:8px 0;">✓ No ${sevFilter === 'ALL' ? '' : sevFilter.toLowerCase() + ' '}structural issues found in <b>${esc(modName)}</b>.</p>`}
        </div>
      </div>
    `;

    container.querySelectorAll('#lintSev button').forEach((b) => {
      b.onclick = () => { sevFilter = b.dataset.s; render(); };
    });
    container.querySelectorAll('.lint-loc').forEach((b) => {
      b.onclick = () => {
        const f = items[Number(b.dataset.i)];
        if (f?.nodeId) onLocateNode?.(f.nodeId);
      };
    });
    container.querySelector('#lintExport').onclick = () => {
      const txt = analysis.findings.map((f) => `[${f.severity}] [${f.category}/${f.rule}] ${f.message}${f.src ? ` @ ${f.src.file}:${f.src.line}` : ''}`).join('\n') || 'No findings.';
      downloadText(`${modName}_lint_drc.rpt`, txt + '\n');
    };
  };

  render();
  return { destroy: () => {} };
}

// ------------------------------------------------------------------ 3. CTS — Clock Tree Synthesis Visualizer
export function mountCTSView(container, view, summary, modName, { pdkId = 'sky130' } = {}) {
  container.innerHTML = '';
  container.classList.add('show', 'flow-wrap');

  const pdk = getPDK(pdkId);
  const clkInfo = extractClockDomains(view, summary, modName);
  const isPureComb = clkInfo.totalFlops === 0;
  const sinkCount = isPureComb ? 0 : clkInfo.totalFlops;
  const primaryClk = clkInfo.domains[0]?.name || clkInfo.clkPorts[0] || '(none)';

  let topology = 'htree';
  let levels = Math.max(1, Math.min(4, Math.ceil(Math.log2(Math.max(4, sinkCount || 8)) / 2)));

  container.innerHTML = `
    <div class="flow-inner">
      <div class="flow-toolbar">
        <b>Clock Tree Synthesis (CTS) — <code>${esc(modName)}</code> (${pdk.id.toUpperCase()})</b>
        <label>Topology
          <select id="ctsTopo">
            <option value="htree">Balanced H-Tree</option>
            <option value="mesh">Clock Mesh</option>
            <option value="spine">Central Spine</option>
          </select>
        </label>
        <label>Buffer Levels
          <input id="ctsLvl" type="range" min="1" max="4" value="${levels}" />
          <span id="ctsLvlVal">${levels}</span>
        </label>
      </div>
      ${isPureComb ? `<div class="flow-banner">Pure combinational module (0 sequential FFs detected in <code>${esc(modName)}</code>). Showing hypothetical CTS topology preview if pipelined.</div>` : ''}
      <div class="flow-kpis" id="ctsKpis"></div>
      ${clkInfo.domains.length ? `
        <div class="flow-card">
          <h4>Detected Clock Domains</h4>
          <table class="flow-table">
            <thead><tr><th>Clock Net</th><th>Posedge FFs</th><th>Negedge FFs</th><th>Total Sinks</th><th>Est. Tree Depth</th></tr></thead>
            <tbody>
              ${clkInfo.domains.map((d) => {
                const tot = d.sinks.length || d.posedge + d.negedge;
                return `<tr><td><code>${esc(d.name)}</code></td><td>${d.posedge}</td><td>${d.negedge}</td><td><b>${tot}</b></td><td>${Math.max(1, Math.ceil(Math.log2(Math.max(2, tot)) / 2))} stages</td></tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
      ` : ''}
      <div class="flow-canvas-box"><canvas id="ctsCanvas"></canvas></div>
    </div>
  `;

  const canvas = container.querySelector('#ctsCanvas');
  const kpis = container.querySelector('#ctsKpis');
  const topoSel = container.querySelector('#ctsTopo');
  const lvlRange = container.querySelector('#ctsLvl');
  const lvlVal = container.querySelector('#ctsLvlVal');

  const draw = () => {
    const effSinks = sinkCount || Math.pow(4, levels);
    const bufCount = topology === 'mesh' ? Math.pow(4, levels) + levels * 8 : Math.pow(4, levels) - 1;
    const estSkewPs = Math.round((topology === 'mesh' ? 0.14 : topology === 'htree' ? 0.25 : 0.55) * pdk.clkBufDelayPs * levels);
    const estLatencyPs = Math.round(pdk.clkBufDelayPs * (levels + 0.5));
    const clkPowerUw = ((effSinks * pdk.dynUwPerFlop100MHz * 0.35 + bufCount * pdk.dynUwPerGate100MHz * 2.5)).toFixed(1);

    kpis.innerHTML = `
      <div class="kpi"><span class="k-val">${sinkCount}</span><span class="k-lbl">Actual FF Sinks (${esc(primaryClk)})</span></div>
      <div class="kpi"><span class="k-val">${bufCount}</span><span class="k-lbl">Est. Clock Buffers</span></div>
      <div class="kpi"><span class="k-val">${estLatencyPs} ps</span><span class="k-lbl">Est. Insertion Delay</span></div>
      <div class="kpi"><span class="k-val">${estSkewPs} ps</span><span class="k-lbl">Est. Max Skew</span></div>
      <div class="kpi"><span class="k-val">${clkPowerUw} µW</span><span class="k-lbl">Clock Network Power @ 100MHz</span></div>
    `;

    const box = canvas.parentElement.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = Math.max(300, Math.floor(box.width));
    const H = Math.max(260, Math.floor(box.height));
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const dark = document.documentElement.dataset.theme === 'dark';
    ctx.fillStyle = dark ? '#12161d' : '#f8fafc';
    ctx.fillRect(0, 0, W, H);

    const pad = 28;
    ctx.strokeStyle = dark ? '#334155' : '#cbd5e1';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(pad, pad, W - pad * 2, H - pad * 2);

    const colRoot = '#f97316';
    const colBuf = '#3b82f6';
    const colSink = '#16a34a';
    const colWire = dark ? '#60a5fa' : '#2563eb';

    if (topology === 'htree') {
      const drawH = (cx, cy, rw, rh, lvl) => {
        if (lvl === 0) {
          ctx.fillStyle = colSink;
          ctx.beginPath(); ctx.arc(cx, cy, 4.5, 0, Math.PI * 2); ctx.fill();
          return;
        }
        const x0 = cx - rw / 2, x1 = cx + rw / 2;
        const y0 = cy - rh / 2, y1 = cy + rh / 2;
        ctx.strokeStyle = colWire;
        ctx.lineWidth = Math.max(1.2, lvl * 1.1);
        ctx.beginPath();
        ctx.moveTo(x0, cy); ctx.lineTo(x1, cy);
        ctx.moveTo(x0, y0); ctx.lineTo(x0, y1);
        ctx.moveTo(x1, y0); ctx.lineTo(x1, y1);
        ctx.stroke();

        ctx.fillStyle = lvl === levels ? colRoot : colBuf;
        ctx.beginPath();
        ctx.moveTo(cx - 6, cy - 6); ctx.lineTo(cx + 8, cy); ctx.lineTo(cx - 6, cy + 6); ctx.closePath();
        ctx.fill();

        drawH(x0, y0, rw / 2, rh / 2, lvl - 1);
        drawH(x1, y0, rw / 2, rh / 2, lvl - 1);
        drawH(x0, y1, rw / 2, rh / 2, lvl - 1);
        drawH(x1, y1, rw / 2, rh / 2, lvl - 1);
      };
      drawH(W / 2, H / 2, (W - pad * 2) * 0.56, (H - pad * 2) * 0.56, levels);
    } else if (topology === 'mesh') {
      const n = levels + 3;
      const gx0 = pad + 32, gx1 = W - pad - 32;
      const gy0 = pad + 28, gy1 = H - pad - 28;
      ctx.strokeStyle = colWire;
      ctx.lineWidth = 2;
      for (let i = 0; i < n; i++) {
        const x = gx0 + (i / (n - 1)) * (gx1 - gx0);
        const y = gy0 + (i / (n - 1)) * (gy1 - gy0);
        ctx.beginPath(); ctx.moveTo(x, gy0); ctx.lineTo(x, gy1); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(gx0, y); ctx.lineTo(gx1, y); ctx.stroke();
      }
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
          const x = gx0 + (i / (n - 1)) * (gx1 - gx0);
          const y = gy0 + (j / (n - 1)) * (gy1 - gy0);
          ctx.fillStyle = (i === Math.floor(n / 2) && j === Math.floor(n / 2)) ? colRoot : (i % 2 === 0 && j % 2 === 0) ? colBuf : colSink;
          ctx.beginPath(); ctx.arc(x, y, 4.5, 0, Math.PI * 2); ctx.fill();
        }
      }
    } else {
      const sy = H / 2;
      const sx0 = pad + 40, sx1 = W - pad - 40;
      ctx.strokeStyle = colWire;
      ctx.lineWidth = 3.5;
      ctx.beginPath(); ctx.moveTo(sx0, sy); ctx.lineTo(sx1, sy); ctx.stroke();
      const ribs = Math.pow(2, levels);
      for (let i = 0; i < ribs; i++) {
        const rx = sx0 + (i / Math.max(1, ribs - 1)) * (sx1 - sx0);
        ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.moveTo(rx, pad + 26); ctx.lineTo(rx, H - pad - 26); ctx.stroke();
        ctx.fillStyle = colBuf;
        ctx.beginPath(); ctx.arc(rx, sy, 5, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = colSink;
        ctx.beginPath(); ctx.arc(rx, pad + 26, 4, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.arc(rx, H - pad - 26, 4, 0, Math.PI * 2); ctx.fill();
      }
      ctx.fillStyle = colRoot;
      ctx.beginPath(); ctx.arc(W / 2, sy, 8, 0, Math.PI * 2); ctx.fill();
    }

    ctx.font = '11px -apple-system, system-ui, sans-serif';
    ctx.fillStyle = dark ? '#cbd5e1' : '#334155';
    ctx.fillText('● Clock Root (Orange)   ● Buffer Stage (Blue)   ● FF Sink (Green)', pad + 8, H - 10);
  };

  topoSel.onchange = () => { topology = topoSel.value; draw(); };
  lvlRange.oninput = () => { levels = Number(lvlRange.value); lvlVal.textContent = String(levels); draw(); };

  const ro = new ResizeObserver(() => draw());
  ro.observe(canvas.parentElement);
  draw();
  requestAnimationFrame(() => draw());
  return { destroy: () => ro.disconnect() };
}

// ------------------------------------------------------------------ 4. Commercial STA + SDC + OpenSTA Report
export function mountSTAView(container, view, modName, { pdkId = 'sky130', sdcText = '', onUpdateSDC, onHighlightPath } = {}) {
  container.innerHTML = '';
  container.classList.add('show', 'flow-wrap');

  let curPdk = pdkId;
  let pathType = 'all';
  let curSdcText = sdcText;
  let parsedSdc = curSdcText ? parseSDC(curSdcText) : null;
  let periodPs = parsedSdc?.clocks?.[0]?.periodNs ? Math.round(parsedSdc.clocks[0].periodNs * 1000) : 2000;
  let selIdx = 0;
  let showSdcEditor = false;
  let detailMode = 'table'; // 'table' | 'report'

  // Auto-calibrate initial clock period to ~1.15x worst path if no SDC was given
  const probe = analyzeTiming(view, modName, { pdkId: curPdk, periodPs: 2000 });
  if (!parsedSdc?.clocks?.length && probe.paths[0]) {
    periodPs = Math.max(300, Math.ceil((probe.paths[0].arrivalPs * 1.2) / 100) * 100);
  }

  const nodeLbl = (nd, id) => {
    if (!nd) return id;
    if (nd.kind === 'in' || nd.kind === 'out') return `${nd.label} (${nd.kind})`;
    return nd.label || shortType(nd.type) || nd.kind;
  };

  const render = () => {
    const sta = analyzeTiming(view, modName, { pdkId: curPdk, periodPs, sdc: parsedSdc, pathType });
    if (selIdx >= sta.paths.length) selIdx = 0;
    const maxBin = Math.max(1, ...sta.histogram.map((b) => b.count));

    container.innerHTML = `
      <div class="flow-inner">
        <div class="flow-toolbar">
          <b>Static Timing Analysis — <code>${esc(modName)}</code></b>
          <select id="staPdk">
            ${Object.values(PDKS).map((p) => `<option value="${p.id}" ${p.id === curPdk ? 'selected' : ''}>${esc(p.id.toUpperCase())}</option>`).join('')}
          </select>
          <select id="staGroup">
            <option value="all" ${pathType === 'all' ? 'selected' : ''}>All Paths</option>
            <option value="reg2reg" ${pathType === 'reg2reg' ? 'selected' : ''}>Reg → Reg</option>
            <option value="in2reg" ${pathType === 'in2reg' ? 'selected' : ''}>In → Reg</option>
            <option value="reg2out" ${pathType === 'reg2out' ? 'selected' : ''}>Reg → Out</option>
            <option value="in2out" ${pathType === 'in2out' ? 'selected' : ''}>In → Out</option>
          </select>
          <label>Clock:
            <input id="staClk" type="range" min="150" max="10000" step="50" value="${sta.periodPs}" />
            <span>${(sta.periodPs / 1000).toFixed(2)} ns (${Math.round(1e6 / Math.max(1, sta.periodPs))} MHz)</span>
          </label>
          <button id="staSdcBtn" class="phys-btn ${showSdcEditor ? 'on' : ''}">SDC Constraints</button>
          <button id="staExport" class="phys-btn">Download .rpt</button>
        </div>

        ${showSdcEditor ? `
          <div class="flow-card">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
              <h4 style="margin:0;">SDC Constraints (<code>create_clock</code>, <code>set_input_delay</code>, <code>set_output_delay</code>, <code>set_clock_uncertainty</code>)</h4>
              <label class="phys-btn">Upload .sdc<input id="staSdcFile" type="file" accept=".sdc,.tcl" style="display:none" /></label>
            </div>
            <textarea id="staSdcArea" spellcheck="false" style="width:100%;height:110px;font-family:ui-monospace,Menlo,monospace;font-size:11px;background:var(--bg);color:var(--fg);border:1px solid var(--border);border-radius:6px;padding:8px;">${esc(curSdcText || generateSDC(modName, 'clk', sta.periodPs / 1000))}</textarea>
            <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:6px;">
              <button id="staSdcClear" class="phys-btn">Clear SDC</button>
              <button id="staSdcApply" class="primary">Apply SDC</button>
            </div>
          </div>
        ` : ''}

        <div class="flow-kpis">
          <div class="kpi"><span class="k-val" style="color:${sta.wnsPs >= 0 ? 'var(--ok)' : 'var(--danger)'}">${sta.wnsPs >= 0 ? '+' : ''}${(sta.wnsPs / 1000).toFixed(3)} ns</span><span class="k-lbl">WNS (Setup Slack)</span></div>
          <div class="kpi"><span class="k-val" style="color:${sta.tnsPs >= 0 ? 'var(--ok)' : 'var(--danger)'}">${(sta.tnsPs / 1000).toFixed(3)} ns</span><span class="k-lbl">TNS (${sta.failingCount} failing)</span></div>
          <div class="kpi"><span class="k-val">${sta.fmaxMhz} MHz</span><span class="k-lbl">Est. Fmax (${sta.pdk.id.toUpperCase()})</span></div>
          <div class="kpi"><span class="k-val">${sta.maxDepth}</span><span class="k-lbl">Max Logic Depth</span></div>
          <div class="kpi"><span class="k-val">${sta.totalEvaluated}</span><span class="k-lbl">Endpoints Analyzed</span></div>
        </div>

        <div class="flow-grid">
          <div class="flow-card">
            <h4>Critical Paths (sorted by worst slack)</h4>
            <div class="sta-paths">
              ${sta.paths.length ? sta.paths.map((p, i) => {
                const pct = Math.min(100, (p.arrivalPs / Math.max(sta.periodPs, p.arrivalPs, 1)) * 100);
                return `
                  <div class="sta-row ${i === selIdx ? 'sel' : ''}" data-i="${i}">
                    <div class="sta-row-top">
                      <span><code>[${p.group}]</code> ${esc(nodeLbl(p.stages[0].node, p.stages[0].id))} → ${esc(nodeLbl(p.stages[p.stages.length - 1].node, p.stages[p.stages.length - 1].id))}</span>
                      <b style="color:${p.slackPs >= 0 ? 'var(--ok)' : 'var(--danger)'}">${p.slackPs >= 0 ? '+' : ''}${p.slackPs} ps</b>
                    </div>
                    <div class="bc-track"><div class="bc-fill" style="width:${pct}%;background:${p.slackPs >= 0 ? 'var(--ok)' : 'var(--danger)'}"></div></div>
                  </div>
                `;
              }).join('') : '<p style="color:var(--fg2)">No paths match this filter.</p>'}
            </div>

            <h4 style="margin-top:14px;">Slack Distribution Histogram</h4>
            <div class="sta-hist">
              ${sta.histogram.map((b) => `
                <div class="sh-col" title="${b.lo} to ${b.hi} ps: ${b.count} path(s)">
                  <div class="sh-bar" style="height:${Math.max(4, (b.count / maxBin) * 46)}px;background:${b.hi < 0 ? 'var(--danger)' : 'var(--ok)'}"></div>
                  <span>${(b.lo / 1000).toFixed(1)}</span>
                </div>
              `).join('')}
            </div>
          </div>

          <div class="flow-card">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;gap:6px;flex-wrap:wrap;">
              <h4 style="margin:0;">Path Breakdown</h4>
              <div style="display:flex;gap:6px;">
                <div class="seg">
                  <button id="staModeTbl" class="${detailMode === 'table' ? 'on' : ''}">Table</button>
                  <button id="staModeRpt" class="${detailMode === 'report' ? 'on' : ''}">OpenSTA Report</button>
                </div>
                ${sta.paths[selIdx] && onHighlightPath ? '<button id="staHl" class="phys-btn">Highlight in Schematic</button>' : ''}
              </div>
            </div>
            ${sta.paths[selIdx] ? (detailMode === 'report'
              ? `<pre class="sta-pre">${esc(formatOpenSTAReport(sta, selIdx))}</pre>`
              : `
                <table class="flow-table">
                  <thead><tr><th>#</th><th>Node</th><th>Fanout</th><th>Incr (ps)</th><th>Arrival (ps)</th></tr></thead>
                  <tbody>
                    ${(() => {
                      let cum = 0;
                      return sta.paths[selIdx].stages.map((st, i) => {
                        cum += st.delayPs;
                        return `<tr><td>${i + 1}</td><td>${esc(nodeLbl(st.node, st.id))}</td><td>${st.fanout}</td><td>${st.delayPs}</td><td><b>${cum}</b></td></tr>`;
                      }).join('');
                    })()}
                  </tbody>
                </table>
              `
            ) : ''}
          </div>
        </div>
      </div>
    `;

    container.querySelector('#staPdk').onchange = (ev) => { curPdk = ev.target.value; render(); };
    container.querySelector('#staGroup').onchange = (ev) => { pathType = ev.target.value; selIdx = 0; render(); };
    container.querySelector('#staClk').oninput = (ev) => {
      periodPs = Number(ev.target.value);
      if (parsedSdc?.clocks?.length) parsedSdc.clocks[0].periodNs = periodPs / 1000;
      render();
    };
    container.querySelector('#staSdcBtn').onclick = () => { showSdcEditor = !showSdcEditor; render(); };
    container.querySelector('#staExport').onclick = () => downloadText(`${modName}_sta.rpt`, formatOpenSTAReport(sta, selIdx));
    container.querySelectorAll('.sta-row').forEach((row) => { row.onclick = () => { selIdx = Number(row.dataset.i); render(); }; });
    container.querySelector('#staModeTbl')?.addEventListener('click', () => { detailMode = 'table'; render(); });
    container.querySelector('#staModeRpt')?.addEventListener('click', () => { detailMode = 'report'; render(); });
    container.querySelector('#staHl')?.addEventListener('click', () => onHighlightPath?.(sta.paths[selIdx].path));
    container.querySelector('#staSdcApply')?.addEventListener('click', () => {
      curSdcText = container.querySelector('#staSdcArea').value;
      parsedSdc = parseSDC(curSdcText);
      if (parsedSdc.clocks[0]?.periodNs) periodPs = Math.round(parsedSdc.clocks[0].periodNs * 1000);
      onUpdateSDC?.(curSdcText);
      showSdcEditor = false;
      render();
    });
    container.querySelector('#staSdcClear')?.addEventListener('click', () => {
      curSdcText = ''; parsedSdc = null; onUpdateSDC?.(''); showSdcEditor = false; render();
    });
    container.querySelector('#staSdcFile')?.addEventListener('change', async (ev) => {
      const f = ev.target.files?.[0];
      if (!f) return;
      curSdcText = await f.text();
      container.querySelector('#staSdcArea').value = curSdcText;
      ev.target.value = '';
    });
  };

  render();
  return { destroy: () => {} };
}
