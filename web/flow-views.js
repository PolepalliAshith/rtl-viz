// Unified RTL-to-GDSII Visual Flow Suite:
//   - Synthesis & Flow Overview (pipeline stepper, cell mix chart, module area table, OSS tool map)
//   - CTS (Clock Tree Synthesis H-tree / spine visualizer with skew & buffer estimates)
//   - STA (Static Timing Analysis critical paths DAG analyzer with live clock period slider)
// Zero external dependencies.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const shortType = (t) => (t || '').replace(/^\$_?/, '').replace(/_$/, '');
const isSeq = (t) => /dff|dlatch|_SR_|^\$sr$|^\$mem|_FF_|_DFF|_DLATCH/i.test(t || '');

const OSS_PIPELINE = [
  { id: 'block', label: 'RTL Spec', tool: 'Verilog / SV', desc: 'Architecture & hierarchy' },
  { id: 'rtl', label: 'Elaboration', tool: 'Yosys / Slang', desc: 'Word-level operators' },
  { id: 'gate', label: 'Synthesis', tool: 'Yosys + ABC', desc: 'Logic opt & mapping' },
  { id: 'synth', label: 'QoR / Area', tool: 'Yosys stat', desc: 'Gates, FFs & power est.' },
  { id: 'floorplan', label: 'Floorplan', tool: 'OpenROAD', desc: 'Die, IO pads & P&R' },
  { id: 'cts', label: 'CTS', tool: 'OpenROAD TritonCTS', desc: 'Balanced clock tree' },
  { id: 'sta', label: 'STA', tool: 'OpenSTA', desc: 'Critical paths & slack' },
  { id: 'layout3d', label: 'GDSII / 3D', tool: 'KLayout / Magic', desc: 'Signoff & 3D stack' },
];

// ------------------------------------------------------------------ 1. Synthesis & Flow Overview
export function mountSynthView(container, summary, modName, { onNavigateStage, onSelectModule } = {}) {
  container.innerHTML = '';
  container.classList.add('show', 'flow-wrap');

  const stats = summary?.stats || {};
  const mstat = stats[modName] || { gates: 0, flops: 0, instances: 0, rtlCells: 0, types: {} };
  const totalGates = summary?.totalGates || mstat.gates || 0;
  const allMods = Object.entries(stats);
  const totalFlops = allMods.reduce((a, [, x]) => a + (x.flops || 0), 0);
  const combGates = Math.max(0, totalGates - totalFlops);

  // Classify RTL cell types across design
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
  const areaUm2 = totalGates * 1.8 + totalFlops * 7.2;
  const dieSide = Math.sqrt(Math.max(100, areaUm2 / 0.65));
  const estDynMw = (totalGates * 0.0012 + totalFlops * 0.009).toFixed(2);
  const estLeakUw = (totalGates * 0.04 + totalFlops * 0.16).toFixed(1);

  container.innerHTML = `
    <div class="flow-inner">
      <div class="flow-section">
        <h3>RTL-to-GDSII Open-Source Flow</h3>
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
        <div class="kpi"><span class="k-val">${totalGates}</span><span class="k-lbl">Total Gates (est.)</span></div>
        <div class="kpi"><span class="k-val">${totalFlops}</span><span class="k-lbl">Flip-Flops</span></div>
        <div class="kpi"><span class="k-val">${combGates}</span><span class="k-lbl">Comb. Cells</span></div>
        <div class="kpi"><span class="k-val">${dieSide.toFixed(0)}×${dieSide.toFixed(0)} µm</span><span class="k-lbl">Est. Die @ 65% util</span></div>
        <div class="kpi"><span class="k-val">${estDynMw} mW</span><span class="k-lbl">Est. Dynamic Power</span></div>
        <div class="kpi"><span class="k-val">${estLeakUw} µW</span><span class="k-lbl">Est. Leakage</span></div>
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
        </div>

        <div class="flow-card">
          <h4>Module Area Breakdown</h4>
          <div class="flow-table-wrap">
            <table class="flow-table">
              <thead><tr><th>Module</th><th>Inst</th><th>RTL</th><th>Gates</th><th>FFs</th><th>Est. µm²</th></tr></thead>
              <tbody>
                ${allMods.sort((a, b) => (b[1].gates || 0) - (a[1].gates || 0)).map(([m, x]) => `
                  <tr data-mod="${esc(m)}" class="${m === modName ? 'cur' : ''}">
                    <td class="link">${esc(m)}</td>
                    <td>${x.instances}</td>
                    <td>${x.rtlCells}</td>
                    <td>${x.gates}</td>
                    <td>${x.flops}</td>
                    <td>${(x.gates * 1.8 + x.flops * 7.2).toFixed(0)}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  `;

  container.querySelectorAll('.flow-step').forEach((btn) => {
    btn.onclick = () => onNavigateStage?.(btn.dataset.stage);
  });
  container.querySelectorAll('.flow-table tr[data-mod]').forEach((tr) => {
    tr.onclick = () => onSelectModule?.(tr.dataset.mod);
  });
}

// ------------------------------------------------------------------ 2. CTS — Clock Tree Synthesis Visualizer
export function mountCTSView(container, view, summary, modName) {
  container.innerHTML = '';
  container.classList.add('show', 'flow-wrap');

  const mstat = summary?.stats?.[modName] || { gates: 0, flops: 0 };
  const sinkCount = Math.max(4, mstat.flops || view?.nodes?.filter((n) => n.seq || isSeq(n.type)).length || 8);
  const clkPort = (view?.ports || []).find((p) => /clk|clock/i.test(p.name))?.name || 'clk';

  let topology = 'htree';
  let levels = Math.max(1, Math.min(4, Math.ceil(Math.log2(Math.max(2, sinkCount)) / 2)));

  container.innerHTML = `
    <div class="flow-inner">
      <div class="flow-toolbar">
        <b>Clock Tree Synthesis (CTS) — <code>${esc(clkPort)}</code> in <code>${esc(modName)}</code></b>
        <label>Topology
          <select id="ctsTopo">
            <option value="htree">Balanced H-Tree</option>
            <option value="spine">Central Spine</option>
          </select>
        </label>
        <label>Buffer Levels
          <input id="ctsLvl" type="range" min="1" max="4" value="${levels}" />
          <span id="ctsLvlVal">${levels}</span>
        </label>
      </div>
      <div class="flow-kpis" id="ctsKpis"></div>
      <div class="flow-canvas-box"><canvas id="ctsCanvas"></canvas></div>
    </div>
  `;

  const canvas = container.querySelector('#ctsCanvas');
  const kpis = container.querySelector('#ctsKpis');
  const topoSel = container.querySelector('#ctsTopo');
  const lvlRange = container.querySelector('#ctsLvl');
  const lvlVal = container.querySelector('#ctsLvlVal');

  const draw = () => {
    const bufCount = Math.pow(4, levels) - 1;
    const estSkewPs = topology === 'htree' ? Math.round(14 + levels * 6) : Math.round(32 + levels * 14);
    const estLatencyPs = Math.round(45 * levels + 18);
    const clkPowerUw = (sinkCount * 4.2 + bufCount * 11.5).toFixed(1);

    kpis.innerHTML = `
      <div class="kpi"><span class="k-val">${sinkCount}</span><span class="k-lbl">Clock Sinks (FFs)</span></div>
      <div class="kpi"><span class="k-val">${bufCount}</span><span class="k-lbl">Est. Clock Buffers</span></div>
      <div class="kpi"><span class="k-val">${estLatencyPs} ps</span><span class="k-lbl">Insertion Delay</span></div>
      <div class="kpi"><span class="k-val">${estSkewPs} ps</span><span class="k-lbl">Est. Max Skew</span></div>
      <div class="kpi"><span class="k-val">${clkPowerUw} µW</span><span class="k-lbl">Clock Power Est.</span></div>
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

    // Die frame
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

        // Buffer node at center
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
    } else {
      // Central spine topology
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

    // Legend
    ctx.font = '11px -apple-system, system-ui, sans-serif';
    ctx.fillStyle = dark ? '#cbd5e1' : '#334155';
    ctx.fillText('● Clock Root (Orange)   ● Buffer Stage (Blue)   ● FF Sink (Green)', pad + 8, H - 10);
  };

  topoSel.onchange = () => { topology = topoSel.value; draw(); };
  lvlRange.oninput = () => { levels = Number(lvlRange.value); lvlVal.textContent = String(levels); draw(); };

  const ro = new ResizeObserver(() => draw());
  ro.observe(canvas.parentElement);
  draw();
  return { destroy: () => ro.disconnect() };
}

// ------------------------------------------------------------------ 3. STA — Static Timing Analysis Visualizer
const CELL_DELAY_PS = (n) => {
  const t = (n.type || n.kind || '').toLowerCase();
  if (/mul|div/.test(t)) return 260;
  if (/add|sub|alu|macc/.test(t)) return 145;
  if (/mux/.test(t)) return 62;
  if (/eq|ne|lt|le|gt|ge/.test(t)) return 95;
  if (/xor|xnor/.test(t)) return 48;
  if (/and|or|nand|nor|not|buf/.test(t)) return 32;
  if (n.kind === 'inst') return 180;
  if (n.kind === 'cloud') return Math.min(450, 40 + (n.count || 1) * 28);
  return 40;
};

export function mountSTAView(container, view, modName) {
  container.innerHTML = '';
  container.classList.add('show', 'flow-wrap');

  const nodes = view?.nodes || [];
  const edges = view?.edges || [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const adj = new Map();
  for (const e of edges) {
    if (!adj.has(e.src)) adj.set(e.src, []);
    adj.get(e.src).push(e.dst);
  }

  // Find longest DAG paths (bounded DFS with memoization to prevent cycles from looping)
  const memo = new Map();
  const dfs = (id, visiting) => {
    if (visiting.has(id)) return { delay: 0, path: [] };
    if (memo.has(id)) return memo.get(id);
    const n = byId.get(id);
    if (!n) return { delay: 0, path: [] };
    const selfDelay = n.kind === 'in' || n.kind === 'out' || n.kind === 'const' ? 0 : CELL_DELAY_PS(n);
    visiting.add(id);
    let best = { delay: 0, path: [] };
    for (const nxt of adj.get(id) || []) {
      const nxtNode = byId.get(nxt);
      if (nxtNode && (nxtNode.seq || isSeq(nxtNode.type)) && nxt !== id) {
        if (0 >= best.delay) best = { delay: 0, path: [nxt] };
        continue;
      }
      const sub = dfs(nxt, visiting);
      if (sub.delay >= best.delay) best = sub;
    }
    visiting.delete(id);
    const res = { delay: selfDelay + best.delay, path: [id, ...best.path] };
    memo.set(id, res);
    return res;
  };

  const starts = nodes.filter((n) => n.kind === 'in' || n.kind === 'stub_in' || n.seq || isSeq(n.type));
  const paths = starts
    .map((s) => dfs(s.id, new Set()))
    .filter((p) => p.path.length > 1)
    .sort((a, b) => b.delay - a.delay)
    .slice(0, 12);

  const worstDelay = paths[0]?.delay || 200;
  let clkPeriodPs = Math.max(500, Math.ceil((worstDelay * 1.15) / 100) * 100);
  let selIdx = 0;

  container.innerHTML = `
    <div class="flow-inner">
      <div class="flow-toolbar">
        <b>Static Timing Analysis (STA) — <code>${esc(modName)}</code></b>
        <label>Target Clock Period:
          <input id="staClk" type="range" min="200" max="5000" step="50" value="${clkPeriodPs}" />
          <span id="staClkVal">${(clkPeriodPs / 1000).toFixed(2)} ns (${Math.round(1e6 / clkPeriodPs)} MHz)</span>
        </label>
      </div>
      <div class="flow-kpis" id="staKpis"></div>
      <div class="flow-grid">
        <div class="flow-card">
          <h4>Top Critical Paths (estimated)</h4>
          <div id="staPaths" class="sta-paths"></div>
        </div>
        <div class="flow-card">
          <h4>Selected Path Stage Breakdown</h4>
          <div id="staDetail" class="sta-detail"></div>
        </div>
      </div>
    </div>
  `;

  const kpis = container.querySelector('#staKpis');
  const pathsEl = container.querySelector('#staPaths');
  const detailEl = container.querySelector('#staDetail');
  const clkRange = container.querySelector('#staClk');
  const clkVal = container.querySelector('#staClkVal');

  const nodeLbl = (id) => {
    const n = byId.get(id);
    if (!n) return id;
    if (n.kind === 'in' || n.kind === 'out') return `${n.label} (${n.kind})`;
    return n.label || shortType(n.type) || n.kind;
  };

  const render = () => {
    const wns = clkPeriodPs - worstDelay;
    const tns = paths.reduce((acc, p) => acc + Math.min(0, clkPeriodPs - p.delay), 0);
    const fmaxMhz = worstDelay > 0 ? Math.round(1e6 / worstDelay) : 0;

    clkVal.textContent = `${(clkPeriodPs / 1000).toFixed(2)} ns (${Math.round(1e6 / clkPeriodPs)} MHz)`;
    kpis.innerHTML = `
      <div class="kpi"><span class="k-val" style="color:${wns >= 0 ? 'var(--ok)' : 'var(--danger)'}">${wns >= 0 ? '+' : ''}${wns} ps</span><span class="k-lbl">WNS (Setup Slack)</span></div>
      <div class="kpi"><span class="k-val" style="color:${tns >= 0 ? 'var(--ok)' : 'var(--danger)'}">${tns} ps</span><span class="k-lbl">TNS</span></div>
      <div class="kpi"><span class="k-val">${worstDelay} ps</span><span class="k-lbl">Critical Delay</span></div>
      <div class="kpi"><span class="k-val">${fmaxMhz} MHz</span><span class="k-lbl">Est. Fmax</span></div>
      <div class="kpi"><span class="k-val">${paths[0]?.path.length || 0}</span><span class="k-lbl">Max Logic Depth</span></div>
    `;

    pathsEl.innerHTML = paths.length
      ? paths.map((p, i) => {
          const slack = clkPeriodPs - p.delay;
          const pct = Math.min(100, (p.delay / Math.max(clkPeriodPs, worstDelay, 1)) * 100);
          return `
            <div class="sta-row ${i === selIdx ? 'sel' : ''}" data-i="${i}">
              <div class="sta-row-top">
                <span>${esc(nodeLbl(p.path[0]))} → ${esc(nodeLbl(p.path[p.path.length - 1]))}</span>
                <b style="color:${slack >= 0 ? 'var(--ok)' : 'var(--danger)'}">${slack >= 0 ? '+' : ''}${slack} ps</b>
              </div>
              <div class="bc-track"><div class="bc-fill" style="width:${pct}%;background:${slack >= 0 ? 'var(--ok)' : 'var(--danger)'}"></div></div>
            </div>
          `;
        }).join('')
      : '<p style="color:var(--fg2)">No timing paths found at this level. Try switching to RTL or Gate level.</p>';

    pathsEl.querySelectorAll('.sta-row').forEach((row) => {
      row.onclick = () => { selIdx = Number(row.dataset.i); render(); };
    });

    const p = paths[selIdx];
    if (!p) { detailEl.innerHTML = ''; return; }
    let cum = 0;
    detailEl.innerHTML = `
      <table class="flow-table">
        <thead><tr><th>Stage</th><th>Node</th><th>Cell Delay</th><th>Arrival</th></tr></thead>
        <tbody>
          ${p.path.map((id, i) => {
            const n = byId.get(id) || {};
            const d = n.kind === 'in' || n.kind === 'out' || n.kind === 'const' ? 0 : CELL_DELAY_PS(n);
            cum += d;
            return `<tr><td>${i + 1}</td><td>${esc(nodeLbl(id))}</td><td>${d} ps</td><td><b>${cum} ps</b></td></tr>`;
          }).join('')}
        </tbody>
      </table>
    `;
  };

  clkRange.oninput = () => { clkPeriodPs = Number(clkRange.value); render(); };
  render();
  return { destroy: () => {} };
}
