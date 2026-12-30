// Physical & 3D Layout Extension for RTL Visualizer.
// Supports both:
//   1. Synthesized die floorplan + multi-layer CMOS stackup derived from Yosys netlists
//   2. Real binary GDSII (.gds / .gdsii) stream parsing and 2D/3D rendering
// Zero external dependencies (pure Canvas 2D + software 3D projector).

const LAYER_PALETTE = [
  { id: 'sub', name: 'Substrate', color: '#334155', z: 0.0, h: 0.6, alpha: 0.92 },
  { id: 'diff', name: 'Active / OD', color: '#16a34a', z: 0.65, h: 0.35, alpha: 0.88 },
  { id: 'poly', name: 'Poly Gate', color: '#dc2626', z: 1.05, h: 0.35, alpha: 0.92 },
  { id: 'm1', name: 'Metal 1', color: '#3b82f6', z: 1.7, h: 0.4, alpha: 0.85 },
  { id: 'm2', name: 'Metal 2', color: '#06b6d4', z: 2.5, h: 0.4, alpha: 0.85 },
  { id: 'm3', name: 'Metal 3', color: '#eab308', z: 3.3, h: 0.42, alpha: 0.85 },
  { id: 'm4', name: 'Metal 4', color: '#a855f7', z: 4.15, h: 0.45, alpha: 0.85 },
  { id: 'pad', name: 'IO Pads', color: '#f97316', z: 4.75, h: 0.5, alpha: 0.95 },
];

const GDS_COLORS = [
  '#3b82f6', '#16a34a', '#dc2626', '#eab308', '#a855f7',
  '#06b6d4', '#f97316', '#ec4899', '#14b8a6', '#84cc16',
  '#6366f1', '#f43f5e',
];

function shadeHex(hex, factor) {
  const c = hex.replace('#', '');
  const r = Math.min(255, Math.max(0, Math.round(parseInt(c.slice(0, 2), 16) * factor)));
  const g = Math.min(255, Math.max(0, Math.round(parseInt(c.slice(2, 4), 16) * factor)));
  const b = Math.min(255, Math.max(0, Math.round(parseInt(c.slice(4, 6), 16) * factor)));
  return `rgb(${r},${g},${b})`;
}

// ------------------------------------------------------------------ binary GDSII parser
export function parseGDS(buffer) {
  const dv = new DataView(buffer);
  const len = dv.byteLength;
  const dec = new TextDecoder('ascii');
  let off = 0;

  const structures = new Map(); // name -> { elements: [], refs: [] }
  let curStr = null;
  let curEl = null;
  let dbuPerUnit = 1e-3;
  let unitMeters = 1e-6;

  const readAscii = (start, n) => {
    let s = '';
    for (let i = 0; i < n; i++) {
      const ch = dv.getUint8(start + i);
      if (ch === 0) break;
      s += String.fromCharCode(ch);
    }
    return s.trim();
  };

  // GDSII 8-byte excess-64 IBM floating point
  const readReal8 = (p) => {
    const b0 = dv.getUint8(p);
    const sign = b0 & 0x80 ? -1 : 1;
    const exp = (b0 & 0x7f) - 64;
    let mant = 0;
    for (let i = 1; i < 8; i++) mant = mant * 256 + dv.getUint8(p + i);
    if (mant === 0) return 0;
    return sign * (mant / Math.pow(2, 56)) * Math.pow(16, exp);
  };

  while (off + 4 <= len) {
    const recLen = dv.getUint16(off, false);
    if (recLen < 4 || off + recLen > len) break;
    const recType = dv.getUint8(off + 2);
    const dataStart = off + 4;
    const dataLen = recLen - 4;

    switch (recType) {
      case 0x03: // UNITS
        if (dataLen >= 16) {
          dbuPerUnit = readReal8(dataStart) || 1e-3;
          unitMeters = readReal8(dataStart + 8) || 1e-6;
        }
        break;
      case 0x05: // BGNSTR
        curStr = { name: '', elements: [], refs: [] };
        break;
      case 0x06: // STRNAME
        if (curStr) {
          curStr.name = readAscii(dataStart, dataLen);
          structures.set(curStr.name, curStr);
        }
        break;
      case 0x07: // ENDSTR
        curStr = null;
        break;
      case 0x08: // BOUNDARY
      case 0x09: // PATH
      case 0x2d: // BOX
        curEl = { type: recType === 0x09 ? 'path' : 'poly', layer: 0, datatype: 0, width: 0, xy: [] };
        break;
      case 0x0a: // SREF
        curEl = { type: 'sref', sname: '', x: 0, y: 0, angle: 0, reflect: false, mag: 1 };
        break;
      case 0x0d: // LAYER
        if (curEl && dataLen >= 2) curEl.layer = dv.getInt16(dataStart, false);
        break;
      case 0x0e: // DATATYPE
        if (curEl && dataLen >= 2) curEl.datatype = dv.getInt16(dataStart, false);
        break;
      case 0x0f: // WIDTH
        if (curEl && dataLen >= 4) curEl.width = Math.abs(dv.getInt32(dataStart, false));
        break;
      case 0x10: // XY
        if (curEl) {
          const pts = [];
          for (let i = 0; i + 8 <= dataLen; i += 8) {
            pts.push([dv.getInt32(dataStart + i, false), dv.getInt32(dataStart + i + 4, false)]);
          }
          if (curEl.type === 'sref' && pts.length) {
            curEl.x = pts[0][0]; curEl.y = pts[0][1];
          } else {
            curEl.xy = pts;
          }
        }
        break;
      case 0x12: // SNAME
        if (curEl && curEl.type === 'sref') curEl.sname = readAscii(dataStart, dataLen);
        break;
      case 0x1a: // STRANS
        if (curEl && curEl.type === 'sref' && dataLen >= 2) curEl.reflect = !!(dv.getUint16(dataStart, false) & 0x8000);
        break;
      case 0x1b: // MAG
        if (curEl && curEl.type === 'sref' && dataLen >= 8) curEl.mag = readReal8(dataStart) || 1;
        break;
      case 0x1c: // ANGLE
        if (curEl && curEl.type === 'sref' && dataLen >= 8) curEl.angle = readReal8(dataStart) || 0;
        break;
      case 0x11: // ENDEL
        if (curStr && curEl) {
          if (curEl.type === 'sref') curStr.refs.push(curEl);
          else if (curEl.xy.length >= 2) curStr.elements.push(curEl);
        }
        curEl = null;
        break;
      default:
        break;
    }
    off += recLen;
  }

  if (!structures.size) throw new Error('No GDSII structures found in file.');

  // Pick top structure (not referenced by any other)
  const referenced = new Set();
  for (const s of structures.values()) for (const r of s.refs) referenced.add(r.sname);
  let top = [...structures.values()].find((s) => !referenced.has(s.name)) || [...structures.values()][0];

  // Flatten hierarchy up to a safe polygon cap so rendering stays silky smooth
  const MAX_POLYS = 4500;
  const layerMap = new Map();
  let polyCount = 0;

  const transformPt = ([x, y], tx, ty, cos, sin, mag, reflect) => {
    const yy = reflect ? -y : y;
    const rx = (x * cos - yy * sin) * mag + tx;
    const ry = (x * sin + yy * cos) * mag + ty;
    return [rx, ry];
  };

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const addPoly = (layerId, pts, label = '') => {
    if (polyCount >= MAX_POLYS || pts.length < 3) return;
    if (!layerMap.has(layerId)) layerMap.set(layerId, []);
    layerMap.get(layerId).push({ pts, label });
    polyCount++;
    for (const [x, y] of pts) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  };

  const expandPath = (xy, w) => {
    const hw = Math.max(w / 2, 1);
    const out = [];
    for (let i = 0; i < xy.length - 1; i++) {
      const [x1, y1] = xy[i], [x2, y2] = xy[i + 1];
      const dx = x2 - x1, dy = y2 - y1;
      const d = Math.hypot(dx, dy) || 1;
      const nx = (-dy / d) * hw, ny = (dx / d) * hw;
      out.push([[x1 + nx, y1 + ny], [x2 + nx, y2 + ny], [x2 - nx, y2 - ny], [x1 - nx, y1 - ny]]);
    }
    return out;
  };

  const walk = (str, tx, ty, ang, mag, reflect, depth) => {
    if (!str || depth > 8 || polyCount >= MAX_POLYS) return;
    const rad = (ang * Math.PI) / 180;
    const cos = Math.cos(rad), sin = Math.sin(rad);
    for (const el of str.elements) {
      if (el.type === 'path') {
        const segs = expandPath(el.xy, el.width || 20);
        for (const seg of segs) addPoly(el.layer, seg.map((p) => transformPt(p, tx, ty, cos, sin, mag, reflect)));
      } else {
        addPoly(el.layer, el.xy.map((p) => transformPt(p, tx, ty, cos, sin, mag, reflect)));
      }
    }
    for (const r of str.refs) {
      const sub = structures.get(r.sname);
      if (!sub) continue;
      const [rx, ry] = transformPt([r.x, r.y], tx, ty, cos, sin, mag, reflect);
      walk(sub, rx, ry, ang + r.angle, mag * r.mag, reflect !== r.reflect, depth + 1);
    }
  };
  walk(top, 0, 0, 0, 1, false, 0);

  if (!Number.isFinite(minX)) throw new Error('GDSII file contains no drawable polygons.');
  const span = Math.max(maxX - minX, maxY - minY, 1);
  const scale = 100 / span; // normalize to ~100x100 scene units
  const sortedLayers = [...layerMap.keys()].sort((a, b) => a - b);
  const layers = sortedLayers.map((lid, idx) => ({
    id: `gds_${lid}`,
    name: `Layer ${lid}`,
    color: GDS_COLORS[idx % GDS_COLORS.length],
    z: idx * 0.72,
    h: 0.42,
    alpha: 0.86,
    visible: true,
    polys: layerMap.get(lid).map((p) => ({
      label: p.label,
      pts: p.pts.map(([x, y]) => [(x - minX) * scale, (y - minY) * scale]),
    })),
  }));

  const umScale = (unitMeters / dbuPerUnit) * 1e6;
  return {
    source: 'gds',
    title: top.name || 'GDSII Layout',
    width: (maxX - minX) * scale,
    height: (maxY - minY) * scale,
    layers,
    stats: [
      `Top: ${top.name}`,
      `${layers.length} layers`,
      `${polyCount}${polyCount >= MAX_POLYS ? '+' : ''} polygons`,
      `~${((maxX - minX) * umScale).toFixed(1)}×${((maxY - minY) * umScale).toFixed(1)} µm`,
    ],
  };
}

// ------------------------------------------------------------------ netlist -> physical floorplan
function rectPoly(x, y, w, h) {
  return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
}

export function buildPhysicalFromNetlist(view, summary, modName) {
  const modStats = summary?.stats?.[modName] || { gates: 0, flops: 0, instances: 0, ports: [] };
  const nodes = view?.nodes || [];
  const edges = view?.edges || [];

  const inputs = nodes.filter((n) => n.kind === 'in' || n.kind === 'inout');
  const outputs = nodes.filter((n) => n.kind === 'out');
  const blocks = nodes.filter((n) => n.kind === 'inst' || n.kind === 'cloud' || n.kind === 'cell' || n.kind === 'gate');

  // Compute area weights proportional to real synthesized gate/flop counts
  const weightOf = (n) => {
    if (n.kind === 'inst' && summary?.stats?.[n.module]) {
      const s = summary.stats[n.module];
      return Math.max(4, s.gates + s.flops * 4);
    }
    if (n.kind === 'cloud') return Math.max(2, (n.count || 1) * 3);
    if (n.kind === 'cell') return Math.max(2, (n.gates || 2) + (n.width || 1));
    return 1;
  };

  const dieW = 100;
  const dieH = 74;
  const pad = 7;
  const coreX = pad + 4;
  const coreY = pad;
  const coreW = dieW - (pad + 4) * 2;
  const coreH = dieH - pad * 2;

  const layers = LAYER_PALETTE.map((l) => ({ ...l, visible: true, polys: [] }));
  const byId = Object.fromEntries(layers.map((l) => [l.id, l]));

  // Die substrate
  byId.sub.polys.push({ label: `${modName} die substrate`, pts: rectPoly(0, 0, dieW, dieH) });

  // IO pads: inputs on West edge, outputs on East edge
  const inCenters = new Map();
  inputs.forEach((n, i) => {
    const ph = Math.min(5, Math.max(1.8, (coreH - 4) / Math.max(inputs.length, 1) * 0.65));
    const y = coreY + ((i + 0.5) / Math.max(inputs.length, 1)) * coreH - ph / 2;
    byId.pad.polys.push({ label: `IN ${n.label}`, pts: rectPoly(1.5, y, 5.2, ph) });
    byId.m1.polys.push({ label: `IN ${n.label}`, pts: rectPoly(6.7, y + ph * 0.35, 4.3, ph * 0.3) });
    inCenters.set(n.id, [11, y + ph / 2]);
  });

  const outCenters = new Map();
  outputs.forEach((n, i) => {
    const ph = Math.min(5, Math.max(1.8, (coreH - 4) / Math.max(outputs.length, 1) * 0.65));
    const y = coreY + ((i + 0.5) / Math.max(outputs.length, 1)) * coreH - ph / 2;
    byId.pad.polys.push({ label: `OUT ${n.label}`, pts: rectPoly(dieW - 6.7, y, 5.2, ph) });
    byId.m1.polys.push({ label: `OUT ${n.label}`, pts: rectPoly(dieW - 11, y + ph * 0.35, 4.3, ph * 0.3) });
    outCenters.set(n.id, [dieW - 11, y + ph / 2]);
  });

  // Slice-based floorplan placement of internal blocks inside core
  const blockCenters = new Map();
  if (blocks.length) {
    const sorted = [...blocks].sort((a, b) => weightOf(b) - weightOf(a));
    const totalW = sorted.reduce((acc, n) => acc + weightOf(n), 0);
    const cols = Math.max(1, Math.min(sorted.length, Math.ceil(Math.sqrt(sorted.length * 1.35))));
    const rows = Math.ceil(sorted.length / cols);
    const gap = 2.6;
    const cellW = (coreW - gap * (cols + 1)) / cols;
    const cellH = (coreH - gap * (rows + 1)) / rows;

    sorted.forEach((n, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      const frac = Math.min(1, Math.max(0.45, Math.sqrt(weightOf(n) / (totalW / sorted.length)) * 0.78));
      const bw = Math.max(4.2, cellW * frac);
      const bh = Math.max(3.6, cellH * frac);
      const bx = coreX + gap + col * (cellW + gap) + (cellW - bw) / 2;
      const by = coreY + gap + row * (cellH + gap) + (cellH - bh) / 2;
      const label = n.label || n.type || n.id;

      // Active/OD macro footprint
      byId.diff.polys.push({ label: `${label} (Active)`, pts: rectPoly(bx, by, bw, bh) });
      // Poly gate stripes inside each block
      const stripes = Math.min(6, Math.max(2, Math.round(bw / 2.6)));
      for (let s = 0; s < stripes; s++) {
        const sx = bx + ((s + 0.5) / stripes) * bw;
        byId.poly.polys.push({ label: `${label} poly`, pts: rectPoly(sx - 0.28, by + 0.5, 0.56, bh - 1.0) });
      }
      // Power rails inside block on M1
      byId.m1.polys.push({ label: `${label} VDD/VSS`, pts: rectPoly(bx + 0.3, by + 0.3, bw - 0.6, 0.65) });
      byId.m1.polys.push({ label: `${label} VDD/VSS`, pts: rectPoly(bx + 0.3, by + bh - 0.95, bw - 0.6, 0.65) });

      blockCenters.set(n.id, [bx + bw / 2, by + bh / 2]);
    });
  }

  // Synthesize multi-layer Manhattan routing (M1/M2/M3/M4) from netlist edges
  const getCenter = (id) => inCenters.get(id) || outCenters.get(id) || blockCenters.get(id);
  const routeLayers = ['m1', 'm2', 'm3', 'm4'];
  let totalWire = 0;
  edges.slice(0, 260).forEach((e, i) => {
    const a = getCenter(e.src);
    const b = getCenter(e.dst);
    if (!a || !b) return;
    const width = e.width > 1 ? 0.65 : 0.35;
    const offset = ((i % 7) - 3) * 0.45;
    const mx = (a[0] + b[0]) / 2 + offset;
    const hLayer = routeLayers[(i % 2) * 2]; // M1 or M3 horizontal
    const vLayer = routeLayers[1 + (i % 2) * 2]; // M2 or M4 vertical
    const lbl = e.label || `${e.src} → ${e.dst}`;

    // Horizontal segment 1
    byId[hLayer].polys.push({
      label: `${lbl} (${hLayer.toUpperCase()})`,
      pts: rectPoly(Math.min(a[0], mx), a[1] - width / 2, Math.abs(mx - a[0]) + width, width),
    });
    // Vertical jog
    byId[vLayer].polys.push({
      label: `${lbl} (${vLayer.toUpperCase()})`,
      pts: rectPoly(mx - width / 2, Math.min(a[1], b[1]), width, Math.abs(b[1] - a[1]) + width),
    });
    // Horizontal segment 2
    byId[hLayer].polys.push({
      label: `${lbl} (${hLayer.toUpperCase()})`,
      pts: rectPoly(Math.min(mx, b[0]), b[1] - width / 2, Math.abs(b[0] - mx) + width, width),
    });
    totalWire += Math.abs(b[0] - a[0]) + Math.abs(b[1] - a[1]);
  });

  // Estimate physical die size (~1.8 µm² per generic gate + ~7 µm² per flop @ ~65% util)
  const totalGates = summary?.totalGates || modStats.gates || Math.max(10, blocks.length * 8);
  const totalFlops = modStats.flops || 0;
  const cellAreaUm2 = totalGates * 1.8 + totalFlops * 7.2;
  const dieSideUm = Math.sqrt(Math.max(100, cellAreaUm2 / 0.65));

  return {
    source: 'synth',
    title: `${modName} (estimated physical layout)`,
    width: dieW,
    height: dieH,
    layers: layers.filter((l) => l.polys.length > 0),
    stats: [
      `${blocks.length} blocks`,
      `${totalGates} gates / ${totalFlops} FFs`,
      `~${dieSideUm.toFixed(0)}×${dieSideUm.toFixed(0)} µm est.`,
      `WL ~${totalWire.toFixed(0)}u`,
      'Upload .gds for real silicon layout',
    ],
  };
}

// ------------------------------------------------------------------ interactive canvas renderer
export function mountPhysicalView(container, data, { mode = 'layout3d', onUploadGDS, onClearGDS } = {}) {
  container.innerHTML = '';
  container.classList.remove('flow-wrap');
  container.classList.add('show');
  container.style.position = '';
  container.style.width = '';
  container.style.height = '';

  const canvas = document.createElement('canvas');
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  canvas.style.display = 'block';
  canvas.style.cursor = 'grab';
  container.appendChild(canvas);

  // Floating toolbar
  const bar = document.createElement('div');
  bar.className = 'phys-bar';
  bar.innerHTML = `
    <label class="phys-btn">Upload .gds<input type="file" accept=".gds,.gdsii,.gds2" style="display:none" /></label>
    ${data.source === 'gds' ? '<button class="phys-btn phys-clear">Use Design</button>' : ''}
    ${mode === 'layout3d' ? '<label class="phys-ctrl">Z <input class="phys-explode" type="range" min="0.4" max="3.8" step="0.1" value="1.5" /></label><button class="phys-btn phys-spin" title="Auto-rotate">↻ Spin</button>' : ''}
    <button class="phys-btn phys-reset" title="Reset view">⤢ Reset</button>
  `;
  container.appendChild(bar);

  // Layer toggle strip
  const layerBox = document.createElement('div');
  layerBox.className = 'phys-layers';
  data.layers.forEach((l) => {
    const lbl = document.createElement('label');
    lbl.className = 'phys-layer-chip';
    lbl.innerHTML = `<input type="checkbox" ${l.visible !== false ? 'checked' : ''} /><span style="background:${l.color}"></span>${l.name}`;
    lbl.querySelector('input').onchange = (ev) => {
      l.visible = ev.target.checked;
      draw();
    };
    layerBox.appendChild(lbl);
  });
  container.appendChild(layerBox);

  // Stats badge
  const hud = document.createElement('div');
  hud.className = 'phys-stats';
  hud.textContent = `${data.title}  •  ${data.stats.join('  •  ')}`;
  container.appendChild(hud);

  const gdsInput = bar.querySelector('input[type="file"]');
  gdsInput.onchange = async (ev) => {
    const f = ev.target.files?.[0];
    if (!f || !onUploadGDS) return;
    const buf = await f.arrayBuffer();
    onUploadGDS(buf, f.name);
    ev.target.value = '';
  };
  bar.querySelector('.phys-clear')?.addEventListener('click', () => onClearGDS?.());

  const state = {
    // 2D pan/zoom
    panX: 0, panY: 0, zoom: 1,
    // 3D camera
    yaw: -0.68, pitch: 0.58, dist: 1.0, explode: 1.5, spin: false,
  };
  let rafId = 0;

  const isDark = () => document.documentElement.dataset.theme === 'dark';

  const draw2D = (ctx, W, H) => {
    const margin = 48;
    const baseScale = Math.min((W - margin * 2) / data.width, (H - margin * 2) / data.height);
    const s = baseScale * state.zoom;
    const ox = (W - data.width * s) / 2 + state.panX;
    const oy = (H - data.height * s) / 2 + state.panY;

    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = isDark() ? '#111419' : '#f8fafc';
    ctx.fillRect(0, 0, W, H);

    // Subtle grid
    ctx.strokeStyle = isDark() ? 'rgba(255,255,255,0.04)' : 'rgba(15,23,42,0.05)';
    ctx.lineWidth = 1;
    const step = Math.max(16, 10 * s);
    for (let x = ox % step; x < W; x += step) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); }
    for (let y = oy % step; y < H; y += step) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }

    for (const l of data.layers) {
      if (l.visible === false) continue;
      ctx.fillStyle = l.color;
      ctx.strokeStyle = shadeHex(l.color, isDark() ? 1.25 : 0.72);
      ctx.globalAlpha = l.alpha ?? 0.85;
      ctx.lineWidth = 0.9;
      for (const p of l.polys) {
        if (!p.pts.length) continue;
        ctx.beginPath();
        p.pts.forEach(([x, y], i) => {
          const sx = ox + x * s;
          const sy = oy + (data.height - y) * s;
          if (i === 0) ctx.moveTo(sx, sy);
          else ctx.lineTo(sx, sy);
        });
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
  };

  const draw3D = (ctx, W, H) => {
    ctx.clearRect(0, 0, W, H);
    const bg = ctx.createRadialGradient(W * 0.5, H * 0.4, 20, W * 0.5, H * 0.5, Math.max(W, H) * 0.75);
    if (isDark()) { bg.addColorStop(0, '#1e2430'); bg.addColorStop(1, '#0d1016'); }
    else { bg.addColorStop(0, '#ffffff'); bg.addColorStop(1, '#e8eef7'); }
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    const cx = data.width / 2;
    const cy = data.height / 2;
    const cosY = Math.cos(state.yaw), sinY = Math.sin(state.yaw);
    const cosP = Math.cos(state.pitch), sinP = Math.sin(state.pitch);
    const scale = (Math.min(W, H) * 0.68 / Math.max(data.width, data.height)) * state.dist;
    const ox = W / 2 + state.panX;
    const oy = H * 0.56 + state.panY;

    const proj = (x, y, z) => {
      const px = x - cx;
      const py = y - cy;
      const pz = z;
      const rx = px * cosY - py * sinY;
      const ry = px * sinY + py * cosY;
      const ry2 = ry * cosP - pz * sinP;
      const rz2 = ry * sinP + pz * cosP;
      const persp = 1 / Math.max(0.35, 1 + ry2 / 340);
      return [ox + rx * scale * persp, oy - rz2 * scale * persp, ry2];
    };

    const faces = [];
    for (const l of data.layers) {
      if (l.visible === false) continue;
      const z0 = l.z * state.explode;
      const z1 = (l.z + l.h) * state.explode;
      const topCol = shadeHex(l.color, 1.12);
      const sideA = shadeHex(l.color, 0.76);
      const sideB = shadeHex(l.color, 0.60);
      const strokeCol = shadeHex(l.color, 0.45);
      const alpha = l.alpha ?? 0.88;

      for (const p of l.polys) {
        const pts = p.pts;
        if (pts.length < 3) continue;
        const bot = pts.map(([x, y]) => proj(x, y, z0));
        const top = pts.map(([x, y]) => proj(x, y, z1));

        // Top face
        const avgTop = top.reduce((a, q) => a + q[2], 0) / top.length;
        faces.push({ depth: avgTop - 0.05, pts: top, fill: topCol, stroke: strokeCol, alpha });

        // Side walls
        for (let i = 0; i < pts.length; i++) {
          const j = (i + 1) % pts.length;
          const quad = [bot[i], bot[j], top[j], top[i]];
          const d = (quad[0][2] + quad[1][2] + quad[2][2] + quad[3][2]) / 4;
          const shade = Math.abs(pts[j][0] - pts[i][0]) >= Math.abs(pts[j][1] - pts[i][1]) ? sideA : sideB;
          faces.push({ depth: d, pts: quad, fill: shade, stroke: strokeCol, alpha });
        }
      }
    }

    // Painter's algorithm (back to front)
    faces.sort((a, b) => b.depth - a.depth);
    ctx.lineWidth = 0.55;
    for (const f of faces) {
      ctx.globalAlpha = f.alpha;
      ctx.fillStyle = f.fill;
      ctx.strokeStyle = f.stroke;
      ctx.beginPath();
      f.pts.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  };

  const draw = () => {
    const r = container.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = Math.max(100, Math.floor(r.width));
    const H = Math.max(100, Math.floor(r.height));
    if (canvas.width !== W * dpr || canvas.height !== H * dpr) {
      canvas.width = W * dpr;
      canvas.height = H * dpr;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (mode === 'floorplan') draw2D(ctx, W, H);
    else draw3D(ctx, W, H);
  };

  // Controls
  const explodeInput = bar.querySelector('.phys-explode');
  if (explodeInput) explodeInput.oninput = (ev) => { state.explode = Number(ev.target.value); draw(); };
  const spinBtn = bar.querySelector('.phys-spin');
  const tickSpin = () => {
    if (!state.spin) return;
    state.yaw += 0.008;
    draw();
    rafId = requestAnimationFrame(tickSpin);
  };
  if (spinBtn) {
    spinBtn.onclick = () => {
      state.spin = !state.spin;
      spinBtn.classList.toggle('on', state.spin);
      if (state.spin) tickSpin();
      else cancelAnimationFrame(rafId);
    };
  }
  bar.querySelector('.phys-reset').onclick = () => {
    state.panX = 0; state.panY = 0; state.zoom = 1;
    state.yaw = -0.68; state.pitch = 0.58; state.dist = 1.0;
    if (explodeInput) { explodeInput.value = '1.5'; state.explode = 1.5; }
    draw();
  };

  // Pointer orbit / pan / zoom
  let pdrag = null;
  canvas.addEventListener('pointerdown', (ev) => {
    pdrag = { x: ev.clientX, y: ev.clientY, btn: ev.button, shift: ev.shiftKey, yaw: state.yaw, pitch: state.pitch, px: state.panX, py: state.panY };
    canvas.style.cursor = 'grabbing';
    try { canvas.setPointerCapture(ev.pointerId); } catch {}
  });
  canvas.addEventListener('pointermove', (ev) => {
    if (!pdrag) return;
    const dx = ev.clientX - pdrag.x, dy = ev.clientY - pdrag.y;
    if (mode === 'layout3d' && pdrag.btn === 0 && !pdrag.shift) {
      state.yaw = pdrag.yaw + dx * 0.008;
      state.pitch = Math.max(0.08, Math.min(1.48, pdrag.pitch + dy * 0.008));
    } else {
      state.panX = pdrag.px + dx;
      state.panY = pdrag.py + dy;
    }
    draw();
  });
  const endDrag = () => { pdrag = null; canvas.style.cursor = 'grab'; };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const f = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
    if (mode === 'floorplan') state.zoom = Math.max(0.2, Math.min(15, state.zoom * f));
    else state.dist = Math.max(0.3, Math.min(6, state.dist * f));
    draw();
  }, { passive: false });

  const ro = new ResizeObserver(() => draw());
  ro.observe(container);
  draw();
  requestAnimationFrame(() => draw());

  return {
    destroy() {
      cancelAnimationFrame(rafId);
      ro.disconnect();
    },
  };
}
