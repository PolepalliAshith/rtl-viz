// Industry-Standard VCD Waveform Viewer (pure Canvas 2D, zero dependencies).
// Parses IEEE 1364 .vcd files (GTKWave/iverilog/Verilator/CocoTB) and renders
// interactive multi-radix digital waveforms with cursor, delta-T marker, zoom/pan,
// signal filtering, VCD export, and live gate-level simulation controls.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ------------------------------------------------------------------ IEEE 1364 VCD Parser
export function parseVCD(text, title = 'Uploaded VCD') {
  const signals = [];
  const byCode = new Map(); // idCode -> [signal]
  const scopeStack = [];
  let timescale = '1ns';
  let curTime = 0;
  let endTime = 0;
  let inDefs = true;

  // Header parsing
  const headerEndIdx = text.indexOf('$enddefinitions');
  const headerPart = headerEndIdx >= 0 ? text.slice(0, headerEndIdx) : text;
  const bodyPart = headerEndIdx >= 0 ? text.slice(headerEndIdx) : '';

  const tsMatch = /\$timescale\s+([^\s$]+(?:\s+[^\s$]+)?)\s+\$end/.exec(headerPart);
  if (tsMatch) timescale = tsMatch[1].replace(/\s+/g, '');

  const tokRe = /\$(scope|upscope|var|end)\b|\S+/g;
  const tokens = headerPart.match(tokRe) || [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '$scope') {
      const name = tokens[i + 2];
      if (name) scopeStack.push(name);
      while (i < tokens.length && tokens[i] !== '$end') i++;
    } else if (t === '$upscope') {
      scopeStack.pop();
      while (i < tokens.length && tokens[i] !== '$end') i++;
    } else if (t === '$var') {
      const width = Math.max(1, parseInt(tokens[i + 2], 10) || 1);
      const code = tokens[i + 3];
      const refParts = [];
      let j = i + 4;
      while (j < tokens.length && tokens[j] !== '$end') refParts.push(tokens[j++]);
      const name = refParts.join(' ').replace(/\s*\[\d+(?::\d+)?\]$/, '');
      if (code && name) {
        const sig = { id: `${scopeStack.join('.')}.${name}`, name, scope: scopeStack.join('.'), width, changes: [] };
        signals.push(sig);
        if (!byCode.has(code)) byCode.set(code, []);
        byCode.get(code).push(sig);
      }
      i = j;
    }
  }

  if (!signals.length) throw new Error('No $var signals found in VCD file.');

  // Body value changes
  const lines = bodyPart.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (inDefs) {
      if (line.includes('$end')) inDefs = false;
      continue;
    }
    if (line.startsWith('$')) continue;
    if (line.startsWith('#')) {
      const t = Number(line.slice(1));
      if (Number.isFinite(t)) {
        curTime = t;
        if (t > endTime) endTime = t;
      }
      continue;
    }
    const c0 = line[0];
    if (c0 === 'b' || c0 === 'B' || c0 === 'r' || c0 === 'R') {
      const sp = line.indexOf(' ');
      if (sp > 1) {
        const val = line.slice(1, sp).toLowerCase();
        const code = line.slice(sp + 1).trim();
        const list = byCode.get(code);
        if (list) {
          for (const sig of list) {
            const norm = c0 === 'r' || c0 === 'R' ? val : val.padStart(sig.width, val[0] === 'x' || val[0] === 'z' ? val[0] : '0').slice(-sig.width);
            const prev = sig.changes[sig.changes.length - 1];
            if (!prev || prev[1] !== norm) sig.changes.push([curTime, norm]);
          }
        }
      }
    } else if ('01xXzZ'.includes(c0)) {
      const val = c0.toLowerCase();
      const code = line.slice(1).trim();
      const list = byCode.get(code);
      if (list) {
        for (const sig of list) {
          const prev = sig.changes[sig.changes.length - 1];
          if (!prev || prev[1] !== val) sig.changes.push([curTime, val]);
        }
      }
    }
  }

  return {
    source: 'vcd',
    title,
    timescale,
    endTime: Math.max(endTime, 10),
    signals: signals.slice(0, 200),
  };
}

// ------------------------------------------------------------------ Radix Formatting
function formatBusVal(bits, radix) {
  if (!bits) return '?';
  if (/[xz]/i.test(bits)) return bits.length <= 8 ? bits.toUpperCase() : bits.toUpperCase().slice(0, 6) + '…';
  if (bits.length === 1) return bits;
  try {
    const u = BigInt('0b' + bits);
    if (radix === 'bin') return bits;
    if (radix === 'dec') return u.toString(10);
    if (radix === 'sdec') {
      const signBit = 1n << BigInt(bits.length - 1);
      const s = u >= signBit ? u - (1n << BigInt(bits.length)) : u;
      return s.toString(10);
    }
    const hexDigits = Math.ceil(bits.length / 4);
    return '0x' + u.toString(16).toUpperCase().padStart(hexDigits, '0');
  } catch {
    return bits;
  }
}

function valueAtTime(sig, t) {
  const ch = sig.changes;
  if (!ch.length) return 'x'.repeat(sig.width);
  let lo = 0, hi = ch.length - 1, ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ch[mid][0] <= t) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return ch[ans][1];
}

// ------------------------------------------------------------------ Interactive Canvas Waveform Viewer
export function mountWaveView(container, waveData, { onUploadVCD, onRunSim, onExportVCD } = {}) {
  container.innerHTML = '';
  container.classList.add('show', 'flow-wrap');

  let radix = 'hex';
  let filter = '';
  let viewStart = 0;
  let viewEnd = Math.max(10, waveData.endTime || 160);
  let cursorT = viewStart;
  let markerT = null;
  let scrollY = 0;

  container.innerHTML = `
    <div class="flow-inner" style="height:100%;">
      <div class="flow-toolbar">
        <b>${esc(waveData.title || 'Waveform Viewer')}</b>
        <label class="phys-btn">Upload .vcd<input id="wvFile" type="file" accept=".vcd,.dump" style="display:none" /></label>
        <button id="wvExport" class="phys-btn">Export .vcd</button>
        ${onRunSim ? `
          <select id="wvMode" title="Stimulus pattern">
            <option value="mixed">Stimulus: Edge + Random</option>
            <option value="counter">Stimulus: Counter</option>
            <option value="edge">Stimulus: Corner Cases</option>
          </select>
          <button id="wvRun" class="primary">Run Sim</button>
        ` : ''}
        <select id="wvRadix" title="Number radix">
          <option value="hex">Hex</option>
          <option value="dec">Unsigned</option>
          <option value="sdec">Signed</option>
          <option value="bin">Binary</option>
        </select>
        <input id="wvFilter" type="text" placeholder="Filter signals…" style="width:130px" />
        <button id="wvFit" class="phys-btn" title="Fit full timeline">⤢ Fit</button>
        <span id="wvCursorInfo" style="margin-left:auto;font-family:ui-monospace,Menlo,monospace;font-size:11px;color:var(--fg2);"></span>
      </div>
      <div class="flow-canvas-box" style="flex:1;min-height:380px;position:relative;">
        <canvas id="wvCanvas"></canvas>
      </div>
    </div>
  `;

  const canvas = container.querySelector('#wvCanvas');
  const cursorInfo = container.querySelector('#wvCursorInfo');
  const LABEL_W = 220;
  const HEADER_H = 26;
  const ROW_H = 28;

  const visibleSignals = () => {
    const q = filter.trim().toLowerCase();
    return q ? waveData.signals.filter((s) => s.name.toLowerCase().includes(q) || (s.scope || '').toLowerCase().includes(q)) : waveData.signals;
  };

  const draw = () => {
    const box = canvas.parentElement.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = Math.max(400, Math.floor(box.width));
    const H = Math.max(300, Math.floor(box.height));
    if (canvas.width !== W * dpr || canvas.height !== H * dpr) {
      canvas.width = W * dpr;
      canvas.height = H * dpr;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const dark = document.documentElement.dataset.theme === 'dark';
    const bg = dark ? '#11141a' : '#ffffff';
    const bgAlt = dark ? '#171b23' : '#f8fafc';
    const border = dark ? '#2a303c' : '#e2e8f0';
    const fg = dark ? '#e2e8f0' : '#1e293b';
    const fg2 = dark ? '#94a3b8' : '#64748b';
    const colBit = dark ? '#34d399' : '#059669';
    const colBus = dark ? '#60a5fa' : '#2563eb';
    const colBusFill = dark ? 'rgba(59,130,246,0.16)' : 'rgba(37,99,235,0.08)';
    const colX = '#ef4444';
    const colZ = '#f59e0b';

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    const waveW = Math.max(60, W - LABEL_W);
    const span = Math.max(1, viewEnd - viewStart);
    const tToX = (t) => LABEL_W + ((t - viewStart) / span) * waveW;
    const xToT = (x) => viewStart + ((x - LABEL_W) / waveW) * span;

    // Header ruler
    ctx.fillStyle = dark ? '#1b2029' : '#f1f5f9';
    ctx.fillRect(0, 0, W, HEADER_H);
    ctx.strokeStyle = border;
    ctx.beginPath(); ctx.moveTo(0, HEADER_H); ctx.lineTo(W, HEADER_H); ctx.stroke();

    // Time ticks
    const targetTicks = Math.max(4, Math.floor(waveW / 90));
    const rawStep = span / targetTicks;
    const pow10 = Math.pow(10, Math.floor(Math.log10(Math.max(1e-6, rawStep))));
    const step = [1, 2, 5, 10].map((m) => m * pow10).find((s) => s >= rawStep) || pow10 * 10;
    const firstTick = Math.ceil(viewStart / step) * step;

    ctx.font = '10.5px ui-monospace, Menlo, monospace';
    ctx.fillStyle = fg2;
    for (let t = firstTick; t <= viewEnd + step * 0.01; t += step) {
      const x = tToX(t);
      if (x < LABEL_W || x > W) continue;
      ctx.strokeStyle = dark ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.06)';
      ctx.beginPath(); ctx.moveTo(x, HEADER_H); ctx.lineTo(x, H); ctx.stroke();
      ctx.strokeStyle = border;
      ctx.beginPath(); ctx.moveTo(x, HEADER_H - 6); ctx.lineTo(x, HEADER_H); ctx.stroke();
      ctx.fillText(`${Math.round(t * 100) / 100}`, x + 3, HEADER_H - 8);
    }

    ctx.fillStyle = fg2;
    ctx.font = '600 10.5px -apple-system, system-ui, sans-serif';
    ctx.fillText(`Signal (${waveData.timescale || '1ns'})`, 8, 16);
    ctx.fillText('Value @ Cursor', LABEL_W - 86, 16);

    const sigs = visibleSignals();
    const maxScroll = Math.max(0, sigs.length * ROW_H - (H - HEADER_H));
    scrollY = Math.max(0, Math.min(maxScroll, scrollY));

    ctx.save();
    ctx.beginPath(); ctx.rect(0, HEADER_H, W, H - HEADER_H); ctx.clip();

    sigs.forEach((sig, idx) => {
      const y = HEADER_H + idx * ROW_H - scrollY;
      if (y + ROW_H < HEADER_H || y > H) return;

      if (idx % 2 === 1) {
        ctx.fillStyle = bgAlt;
        ctx.fillRect(0, y, W, ROW_H);
      }
      ctx.strokeStyle = border;
      ctx.lineWidth = 0.7;
      ctx.beginPath(); ctx.moveTo(0, y + ROW_H); ctx.lineTo(W, y + ROW_H); ctx.stroke();

      // Left label + live value at cursor
      const dirTag = sig.dir === 'input' ? '▸ ' : sig.dir === 'output' ? '◂ ' : '';
      const nameStr = `${dirTag}${sig.name}${sig.width > 1 ? `[${sig.width - 1}:0]` : ''}`;
      ctx.font = '11px ui-monospace, Menlo, monospace';
      ctx.fillStyle = fg;
      ctx.fillText(nameStr.length > 18 ? nameStr.slice(0, 17) + '…' : nameStr, 8, y + 18);

      const curVal = formatBusVal(valueAtTime(sig, cursorT), radix);
      ctx.fillStyle = /[xz]/i.test(curVal) ? colX : sig.width > 1 ? colBus : colBit;
      ctx.textAlign = 'right';
      ctx.fillText(curVal.length > 12 ? curVal.slice(0, 11) + '…' : curVal, LABEL_W - 8, y + 18);
      ctx.textAlign = 'left';

      // Draw waveform segments
      const ch = sig.changes;
      if (!ch.length) return;
      const topY = y + 5;
      const botY = y + ROW_H - 5;
      const midY = (topY + botY) / 2;

      ctx.save();
      ctx.beginPath(); ctx.rect(LABEL_W, y, waveW, ROW_H); ctx.clip();

      if (sig.width === 1) {
        ctx.lineWidth = 1.6;
        for (let i = 0; i < ch.length; i++) {
          const [t0, v0] = ch[i];
          const t1 = i + 1 < ch.length ? ch[i + 1][0] : waveData.endTime;
          if (t1 < viewStart || t0 > viewEnd) continue;
          const x0 = Math.max(LABEL_W, tToX(t0));
          const x1 = Math.min(W, tToX(t1));
          const levelY = v0 === '1' ? topY : v0 === '0' ? botY : midY;
          ctx.strokeStyle = v0 === 'x' ? colX : v0 === 'z' ? colZ : colBit;
          ctx.beginPath();
          if (i > 0 && t0 >= viewStart && t0 <= viewEnd) {
            const prevV = ch[i - 1][1];
            const prevY = prevV === '1' ? topY : prevV === '0' ? botY : midY;
            ctx.moveTo(x0, prevY);
            ctx.lineTo(x0, levelY);
          } else {
            ctx.moveTo(x0, levelY);
          }
          ctx.lineTo(x1, levelY);
          ctx.stroke();
        }
      } else {
        ctx.lineWidth = 1.3;
        ctx.font = '10px ui-monospace, Menlo, monospace';
        for (let i = 0; i < ch.length; i++) {
          const [t0, v0] = ch[i];
          const t1 = i + 1 < ch.length ? ch[i + 1][0] : waveData.endTime;
          if (t1 < viewStart || t0 > viewEnd) continue;
          const x0 = Math.max(LABEL_W, tToX(t0));
          const x1 = Math.min(W, tToX(t1));
          const segW = x1 - x0;
          const hasX = /x/i.test(v0), hasZ = /z/i.test(v0);
          const stroke = hasX ? colX : hasZ ? colZ : colBus;
          const bevel = Math.min(4, segW / 3);
          ctx.fillStyle = hasX ? 'rgba(239,68,68,0.18)' : colBusFill;
          ctx.strokeStyle = stroke;
          ctx.beginPath();
          ctx.moveTo(x0, midY);
          ctx.lineTo(x0 + bevel, topY);
          ctx.lineTo(x1 - bevel, topY);
          ctx.lineTo(x1, midY);
          ctx.lineTo(x1 - bevel, botY);
          ctx.lineTo(x0 + bevel, botY);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();

          if (segW > 26) {
            const lbl = formatBusVal(v0, radix);
            const maxChars = Math.max(1, Math.floor((segW - 10) / 6.2));
            ctx.fillStyle = fg;
            ctx.textAlign = 'center';
            ctx.fillText(lbl.length > maxChars ? lbl.slice(0, maxChars - 1) + '…' : lbl, (x0 + x1) / 2, midY + 3.5);
            ctx.textAlign = 'left';
          }
        }
      }
      ctx.restore();
    });
    ctx.restore();

    // Vertical divider
    ctx.strokeStyle = border;
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(LABEL_W, 0); ctx.lineTo(LABEL_W, H); ctx.stroke();

    // Cursor & Marker lines
    const cx = tToX(cursorT);
    if (cx >= LABEL_W && cx <= W) {
      ctx.strokeStyle = '#f59e0b';
      ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.moveTo(cx, 0); ctx.lineTo(cx, H); ctx.stroke();
    }
    if (markerT !== null) {
      const mx = tToX(markerT);
      if (mx >= LABEL_W && mx <= W) {
        ctx.strokeStyle = '#ec4899';
        ctx.setLineDash([4, 3]);
        ctx.lineWidth = 1.4;
        ctx.beginPath(); ctx.moveTo(mx, 0); ctx.lineTo(mx, H); ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    const u = waveData.timescale || '1ns';
    cursorInfo.textContent = markerT !== null
      ? `T=${cursorT.toFixed(1)}  M=${markerT.toFixed(1)}  ΔT=${(cursorT - markerT).toFixed(1)} (${u})`
      : `Cursor: ${cursorT.toFixed(1)} (${u})  •  Shift+Click to set ΔT marker`;
  };

  // Controls
  container.querySelector('#wvFile').onchange = async (ev) => {
    const f = ev.target.files?.[0];
    if (!f || !onUploadVCD) return;
    onUploadVCD(await f.text(), f.name);
    ev.target.value = '';
  };
  container.querySelector('#wvExport').onclick = () => onExportVCD?.(waveData);
  const runBtn = container.querySelector('#wvRun');
  const modeSel = container.querySelector('#wvMode');
  if (runBtn && onRunSim) runBtn.onclick = () => onRunSim(modeSel?.value || 'mixed');
  container.querySelector('#wvRadix').onchange = (ev) => { radix = ev.target.value; draw(); };
  container.querySelector('#wvFilter').oninput = (ev) => { filter = ev.target.value; scrollY = 0; draw(); };
  container.querySelector('#wvFit').onclick = () => { viewStart = 0; viewEnd = Math.max(10, waveData.endTime || 160); draw(); };

  // Pointer interaction (click = cursor, shift+click = marker, drag = pan)
  let drag = null;
  canvas.addEventListener('pointerdown', (ev) => {
    const r = canvas.getBoundingClientRect();
    const x = ev.clientX - r.left;
    if (x < LABEL_W) return;
    const waveW = Math.max(60, r.width - LABEL_W);
    const t = viewStart + ((x - LABEL_W) / waveW) * (viewEnd - viewStart);
    if (ev.shiftKey) { markerT = Math.max(0, t); draw(); return; }
    cursorT = Math.max(0, t);
    drag = { x: ev.clientX, s0: viewStart, e0: viewEnd, moved: false };
    try { canvas.setPointerCapture(ev.pointerId); } catch {}
    draw();
  });
  canvas.addEventListener('pointermove', (ev) => {
    if (!drag) return;
    const dx = ev.clientX - drag.x;
    if (Math.abs(dx) > 4) drag.moved = true;
    if (!drag.moved) return;
    const r = canvas.getBoundingClientRect();
    const waveW = Math.max(60, r.width - LABEL_W);
    const dt = (-dx / waveW) * (drag.e0 - drag.s0);
    const span = drag.e0 - drag.s0;
    viewStart = Math.max(0, drag.s0 + dt);
    viewEnd = viewStart + span;
    draw();
  });
  const endD = () => { drag = null; };
  canvas.addEventListener('pointerup', endD);
  canvas.addEventListener('pointercancel', endD);

  canvas.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const r = canvas.getBoundingClientRect();
    const x = ev.clientX - r.left;
    if (x < LABEL_W || ev.shiftKey) {
      scrollY += ev.deltaY;
      draw();
      return;
    }
    const waveW = Math.max(60, r.width - LABEL_W);
    const frac = (x - LABEL_W) / waveW;
    const pivot = viewStart + frac * (viewEnd - viewStart);
    const factor = ev.deltaY < 0 ? 0.8 : 1.25;
    const newSpan = Math.max(2, Math.min(Math.max(20, waveData.endTime * 4), (viewEnd - viewStart) * factor));
    viewStart = Math.max(0, pivot - frac * newSpan);
    viewEnd = viewStart + newSpan;
    draw();
  }, { passive: false });

  const ro = new ResizeObserver(() => draw());
  ro.observe(canvas.parentElement);
  draw();
  requestAnimationFrame(() => draw());

  return { destroy: () => ro.disconnect() };
}
