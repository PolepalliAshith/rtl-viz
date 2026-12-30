// RTL Viewer — zoomable schematic: block -> RTL -> gate.
import { localCall, setFiles, getFiles, EXAMPLES, setProgressCallback } from './browser-engine.js';
import ELK from 'elkjs/lib/elk.bundled.js';
import { parseGDS, parseDEF, buildPhysicalFromNetlist, mountPhysicalView } from './physical-view.js';
import { mountSynthView, mountLintView, mountCTSView, mountSTAView } from './flow-views.js';
import { parseVCD, mountWaveView } from './wave-view.js';
import { exportVCD } from './sim.mjs';

const $ = (s) => document.querySelector(s);
const NS = 'http://www.w3.org/2000/svg';
const elk = new ELK();

// ------------------------------------------------------------------ state
const S = {
  design: null, // payload from rtl_load / visualize_rtl
  stack: [], // [{module, level, focus, highlight, title, fromNode}]
  view: null, // current view json
  layout: null, // node id -> {x,y,w,h,node}
  cache: new Map(),
  tf: { x: 0, y: 0, k: 1 },
  fitK: 1,
  sel: null,
  matches: [],
  matchIdx: -1,
  diveCharge: 0,
  upCharge: 0,
  busy: false,
  pdkId: 'sky130',
  utilPct: 65,
  sdcText: '',
  physData: null,
  vcdData: null,
  physInstance: null,
};

// ------------------------------------------------------------------ host bridge (100% client-side)
const app = {
  connect: async () => {},
  getHostCapabilities: () => ({}),
  getHostContext: () => ({ theme: localStorage.getItem('rtlviz-theme') || 'light' }),
  callServerTool: async ({ name, arguments: args }) => localCall(name, args),
};
let caps = {};
function applyCtx(ctx) {
  if (!ctx?.theme) return;
  document.documentElement.dataset.theme = ctx.theme;
}
setProgressCallback((msg) => {
  showOverlay(`<div class="msg"><span class="spinner"></span>${esc(msg)}</div>`);
});

async function callTool(name, args) {
  const r = await app.callServerTool({ name, arguments: args });
  const sc = r?.structuredContent;
  if (!sc) throw new Error(r?.content?.[0]?.text || 'No result');
  if (sc.error) throw new Error(sc.error);
  return sc;
}

// ------------------------------------------------------------------ helpers
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const tw = (s, px = 11) => String(s || '').length * px * 0.6;
function el(tag, attrs = {}, parent) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
}
function text(parent, x, y, s, cls, anchor = 'middle', extra = {}) {
  const t = el('text', { x, y, class: cls, 'text-anchor': anchor, 'dominant-baseline': 'central', ...extra }, parent);
  t.textContent = s;
  return t;
}
let hintTimer;
function hint(msg, ms = 1600) {
  const h = $('#hint'); h.textContent = msg; h.classList.add('show');
  clearTimeout(hintTimer); hintTimer = setTimeout(() => h.classList.remove('show'), ms);
}
function showOverlay(html) { $('#overlay').innerHTML = html || ''; }
const shortType = (t) => (t || '').replace(/^\$_?/, '').replace(/_$/, '');
const cur = () => S.stack[S.stack.length - 1];

function pm(name) {
  if (!name || !name.startsWith('$paramod')) return name;
  const parts = name.split('\\').slice(1);
  const base = parts.shift();
  const ps = parts.map((p) => {
    const m = /^([^=]+)=(s?)(\d+)'([01xz]+)$/.exec(p);
    if (!m) return p;
    if (/[xz]/.test(m[4]) || m[4].length > 52) return `${m[1]}=${m[3]}'b${m[4]}`;
    let v = parseInt(m[4], 2);
    if (m[2] && m[4][0] === '1') v -= 2 ** m[4].length;
    return `${m[1]}=${v}`;
  });
  return `${base} #(${ps.join(', ')})`;
}
// ------------------------------------------------------------------ symbol catalogue
const RTL_SYM = {
  $add: '+', $sub: '−', $mul: '×', $div: '÷', $mod: '%', $divfloor: '÷', $modfloor: '%', $pow: '**', $neg: '−', $pos: '+',
  $eq: '==', $ne: '!=', $eqx: '===', $nex: '!==', $lt: '<', $le: '≤', $gt: '>', $ge: '≥',
  $shl: '<<', $shr: '>>', $sshl: '<<<', $sshr: '>>>', $shift: '>>', $shiftx: '>>x',
  $logic_not: '!', $logic_and: '&&', $logic_or: '||',
  $reduce_and: '&/', $reduce_or: '|/', $reduce_xor: '^/', $reduce_xnor: '~^/', $reduce_bool: '|/',
  $lut: 'LUT', $sop: 'SOP', $alu: 'ALU', $macc: 'MAC', $lcu: 'LCU', $fa: 'FA', $tribuf: 'TRI', $bweqx: '≡', $bwmux: 'MUX',
  $mem: 'MEM', $mem_v2: 'MEM', $memrd: 'RD', $memrd_v2: 'RD', $memwr: 'WR', $memwr_v2: 'WR', $meminit: 'INIT', $meminit_v2: 'INIT',
  $print: 'print', $check: 'check', $assert: 'assert', $assume: 'assume', $cover: 'cover',
};
const BITOPS = { $and: 'and', $or: 'or', $xor: 'xor', $xnor: 'xnor', $not: 'not',
  $_AND_: 'and', $_OR_: 'or', $_XOR_: 'xor', $_XNOR_: 'xnor', $_NAND_: 'nand', $_NOR_: 'nor', $_NOT_: 'not', $_BUF_: 'buf',
  $_ANDNOT_: 'andnot', $_ORNOT_: 'ornot' };
const isMux = (t) => /^\$(_N?MUX\d*_|mux|pmux|bmux|_MUX4_|_MUX8_|_MUX16_)$/.test(t) || t === '$bwmux';
const isSeq = (t) => /dff|dlatch|_SR_|^\$sr$|^\$mem|_FF_|_DFF|_DLATCH/i.test(t || '');
const CLKPINS = new Set(['CLK', 'C', 'E_CLK', 'RD_CLK', 'WR_CLK']);

// ------------------------------------------------------------------ geometry per node
function geom(n) {
  const nin = n.pinsIn.length, nout = n.pinsOut.length;
  const ports = []; // {id, side, x, y}
  const P = (pin, side, x, y) => ports.push({ id: pin.id, pin, side, x, y });
  let w, h, shape;
  switch (n.kind) {
    case 'in': case 'inout': case 'stub_in': {
      w = Math.max(44, tw(n.label, 11) + 26); h = 22; shape = n.kind === 'stub_in' ? 'stub' : 'portIn';
      if (n.kind === 'stub_in') w = Math.min(w, 170);
      n.pinsOut.forEach((p) => P(p, 'EAST', w, h / 2)); break;
    }
    case 'out': case 'stub_out': {
      w = Math.max(44, tw(n.label, 11) + 26); h = 22; shape = n.kind === 'stub_out' ? 'stub' : 'portOut';
      if (n.kind === 'stub_out') w = Math.min(w, 170);
      n.pinsIn.forEach((p) => P(p, 'WEST', 0, h / 2)); break;
    }
    case 'const': {
      w = Math.max(26, tw(n.label, 9.5) + 12); h = 16; shape = 'const';
      n.pinsOut.forEach((p) => P(p, 'EAST', w, h / 2)); break;
    }
    case 'inst': {
      const maxIn = Math.max(0, ...n.pinsIn.map((p) => tw(pinName(p), 9.5)));
      const maxOut = Math.max(0, ...n.pinsOut.map((p) => tw(pinName(p), 9.5)));
      w = Math.max(130, tw(n.label, 12) + 40, tw(pm(n.type), 10.5) + 40, maxIn + maxOut + 46);
      const rows = Math.max(nin, nout, 1);
      h = Math.max(64, 44 + rows * 18);
      shape = 'inst';
      const y0 = 44;
      n.pinsIn.forEach((p, i) => P(p, 'WEST', 0, y0 + i * 18 + 4));
      n.pinsOut.forEach((p, i) => P(p, 'EAST', w, y0 + i * 18 + 4));
      break;
    }
    case 'cloud': {
      const maxIn = Math.max(0, ...n.pinsIn.map((p) => tw(p.name, 9.5)));
      const maxOut = Math.max(0, ...n.pinsOut.map((p) => tw(p.name, 9.5)));
      w = Math.max(150, maxIn + maxOut + 50, tw(n.label, 11) + 40);
      const rows = Math.max(nin, nout, 1);
      h = Math.max(70, 50 + rows * 15);
      shape = 'cloud';
      const sp = (cnt, i) => 46 + i * 15 + (rows - cnt) * 7.5;
      n.pinsIn.forEach((p, i) => P(p, 'WEST', 0, sp(nin, i)));
      n.pinsOut.forEach((p, i) => P(p, 'EAST', w, sp(nout, i)));
      break;
    }
    default: { // cell / gate
      const t = n.type || '';
      const gate = n.kind === 'gate';
      if (isMux(t)) {
        shape = 'mux';
        const data = n.pinsIn.filter((p) => p.id !== 'S');
        const sel = n.pinsIn.filter((p) => p.id === 'S');
        w = gate ? 26 : 34; h = Math.max(gate ? 40 : 50, data.length * (gate ? 16 : 20) + 16);
        data.forEach((p, i) => P(p, 'WEST', 0, (h / (data.length + 1)) * (i + 1)));
        sel.forEach((p) => P(p, 'SOUTH', w / 2, h - (h * 0.2) / 2 - 1));
        n.pinsOut.forEach((p) => P(p, 'EAST', w, h / 2));
      } else if (isSeq(t)) {
        shape = 'ff';
        w = gate ? 46 : 64; h = Math.max(gate ? 44 : 54, (Math.max(nin, nout) + 1) * (gate ? 12 : 14));
        const data = n.pinsIn.filter((p) => !CLKPINS.has(p.id));
        const clk = n.pinsIn.filter((p) => CLKPINS.has(p.id));
        const all = [...data, ...clk];
        all.forEach((p, i) => P(p, 'WEST', 0, (h / (all.length + 1)) * (i + 1)));
        n.pinsOut.forEach((p, i) => P(p, 'EAST', w, (h / (nout + 1)) * (i + 1)));
      } else if (BITOPS[t]) {
        shape = BITOPS[t];
        const one = shape === 'not' || shape === 'buf';
        w = one ? (gate ? 30 : 36) : gate ? 40 : 48; h = one ? (gate ? 22 : 26) : Math.max(gate ? 28 : 34, nin * 14);
        n.pinsIn.forEach((p, i) => P(p, 'WEST', 0, one ? h / 2 : (h / (nin + 1)) * (i + 1)));
        n.pinsOut.forEach((p) => P(p, 'EAST', w, h / 2));
      } else {
        shape = 'box';
        const sym = RTL_SYM[t] || shortType(t);
        const named = nin > 2 || nout > 1;
        const pinW = named ? Math.max(0, ...n.pinsIn.map((p) => tw(p.name, 8.5))) + Math.max(0, ...n.pinsOut.map((p) => tw(p.name, 8.5))) + 10 : 0;
        w = Math.max(gate ? 40 : 46, tw(sym, 14) + 18, pinW + tw(sym, 12) + 8);
        h = Math.max(gate ? 30 : 40, (Math.max(nin, nout) + 1) * 13);
        n.pinsIn.forEach((p, i) => P(p, 'WEST', 0, (h / (nin + 1)) * (i + 1)));
        n.pinsOut.forEach((p, i) => P(p, 'EAST', w, (h / (nout + 1)) * (i + 1)));
      }
    }
  }
  return { w: Math.round(w), h: Math.round(h), shape, ports };
}
const pinName = (p) => (p.width > 1 ? `${p.name}[${p.width - 1}:0]` : p.name);

// ------------------------------------------------------------------ layout
async function layoutView(v) {
  const geoms = new Map();
  const children = v.nodes.map((n) => {
    const g = geom(n);
    geoms.set(n.id, g);
    const lc = n.kind === 'in' || n.kind === 'inout' || n.kind === 'stub_in'
      ? 'FIRST'
      : n.kind === 'out' || n.kind === 'stub_out'
        ? 'LAST'
        : undefined;
    const partition = lc === 'FIRST' ? 0 : lc === 'LAST' ? 2 : 1;
    return {
      id: n.id, width: g.w, height: g.h,
      layoutOptions: {
        'elk.portConstraints': 'FIXED_POS',
        'elk.partitioning.partition': String(partition),
        ...(lc ? { 'elk.layered.layering.layerConstraint': lc } : {}),
      },
      ports: g.ports.map((p) => ({ id: `${n.id}::${p.id}`, x: p.x - 1, y: p.y - 1, width: 2, height: 2, layoutOptions: { 'elk.port.side': p.side } })),
    };
  });
  const edges = v.edges.map((e) => ({ id: e.id, sources: [`${e.src}::${e.srcPin}`], targets: [`${e.dst}::${e.dstPin}`] }));
  const big = v.nodes.length > 600;
  const graph = {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'RIGHT',
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.partitioning.activate': 'true',
      'elk.spacing.nodeNode': '26',
      'elk.layered.spacing.nodeNodeBetweenLayers': big ? '44' : '64',
      'elk.spacing.edgeNode': '16',
      'elk.spacing.edgeEdge': '9',
      'elk.layered.spacing.edgeNodeBetweenLayers': '16',
      'elk.layered.spacing.edgeEdgeBetweenLayers': '9',
      'elk.layered.nodePlacement.strategy': big ? 'LINEAR_SEGMENTS' : 'BRANDES_KOEPF',
      'elk.layered.nodePlacement.bk.fixedAlignment': 'BALANCED',
      'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
      'elk.layered.thoroughness': big ? '3' : '12',
      'elk.separateConnectedComponents': 'false',
      'elk.padding': '[top=36,left=36,bottom=36,right=36]',
    },
    children, edges,
  };
  const res = await elk.layout(graph);
  const pos = new Map();
  for (const c of res.children) pos.set(c.id, { x: c.x, y: c.y, w: c.width, h: c.height, g: geoms.get(c.id) });
  // Ensure strict left/right alignment for input and output columns
  let minInX = Infinity, maxOutRight = -Infinity;
  for (const n of v.nodes) {
    const p = pos.get(n.id);
    if (!p) continue;
    if (n.kind === 'in' || n.kind === 'inout' || n.kind === 'stub_in') minInX = Math.min(minInX, p.x);
    if (n.kind === 'out' || n.kind === 'stub_out') maxOutRight = Math.max(maxOutRight, p.x + p.w);
  }
  if (Number.isFinite(minInX)) {
    for (const n of v.nodes) {
      if (n.kind === 'in' || n.kind === 'inout' || n.kind === 'stub_in') {
        const p = pos.get(n.id);
        if (p) p.x = minInX;
      }
    }
  }
  if (Number.isFinite(maxOutRight)) {
    for (const n of v.nodes) {
      if (n.kind === 'out' || n.kind === 'stub_out') {
        const p = pos.get(n.id);
        if (p) p.x = maxOutRight - p.w;
      }
    }
  }
  const routes = new Map();
  for (const e of res.edges || []) routes.set(e.id, e.sections || []);
  // Re-anchor edge endpoints if input/output columns shifted horizontally
  for (const e of v.edges) {
    const secs = routes.get(e.id);
    if (!secs?.length) continue;
    const sp = pos.get(e.src);
    const dp = pos.get(e.dst);
    const sPort = portAbsPos(sp, e.srcPin, true);
    const dPort = portAbsPos(dp, e.dstPin, false);
    const first = secs[0];
    const last = secs[secs.length - 1];
    if (Math.abs(first.startPoint.x - sPort.x) > 0.5 || Math.abs(first.startPoint.y - sPort.y) > 0.5) {
      first.startPoint = { x: sPort.x, y: sPort.y };
    }
    if (Math.abs(last.endPoint.x - dPort.x) > 0.5 || Math.abs(last.endPoint.y - dPort.y) > 0.5) {
      last.endPoint = { x: dPort.x, y: dPort.y };
    }
  }
  return { pos, routes, width: res.width, height: res.height };
}

function portAbsPos(posEntry, pinId, isSrc) {
  if (!posEntry) return { x: 0, y: 0 };
  const port = posEntry.g?.ports?.find((p) => p.id === pinId);
  if (port) return { x: posEntry.x + port.x, y: posEntry.y + port.y };
  return { x: isSrc ? posEntry.x + posEntry.w : posEntry.x, y: posEntry.y + posEntry.h / 2 };
}

function orthoSection(a, b) {
  const dx = b.x - a.x;
  if (dx >= 12) {
    const mx = a.x + dx / 2;
    return [{ startPoint: a, bendPoints: [{ x: mx, y: a.y }, { x: mx, y: b.y }], endPoint: b }];
  }
  const stub = 18;
  const my = (a.y + b.y) / 2 + (Math.abs(a.y - b.y) < 12 ? 32 : 0);
  return [{
    startPoint: a,
    bendPoints: [{ x: a.x + stub, y: a.y }, { x: a.x + stub, y: my }, { x: b.x - stub, y: my }, { x: b.x - stub, y: b.y }],
    endPoint: b,
  }];
}

function routePathD(secs) {
  let d = '';
  for (const s of secs) {
    d += `M${s.startPoint.x},${s.startPoint.y}`;
    for (const b of s.bendPoints || []) d += `L${b.x},${b.y}`;
    d += `L${s.endPoint.x},${s.endPoint.y}`;
  }
  return d;
}

function updateEdgeElement(g, e, secs) {
  if (!g || !secs?.length) return;
  const d = routePathD(secs);
  g.querySelectorAll('path.wire, path.wire-hit').forEach((p) => p.setAttribute('d', d));
  const s0 = secs[0];
  const p1 = (s0.bendPoints && s0.bendPoints[0]) || s0.endPoint;
  const mx = s0.startPoint.x + Math.min(14, (p1.x - s0.startPoint.x) / 2), my = s0.startPoint.y;
  const tick = g.querySelector('path.bustick');
  if (tick) tick.setAttribute('d', `M${mx - 3},${my + 4}L${mx + 3},${my - 4}`);
  const bw = g.querySelector('text.buswidth');
  if (bw) { bw.setAttribute('x', mx + 1); bw.setAttribute('y', my - 8); }
  const nl = g.querySelector('text.netlabel');
  if (nl) {
    const lx = s0.startPoint.x + 6, ly = s0.startPoint.y - (e.width > 1 ? 16 : 6);
    nl.setAttribute('x', lx + (e.width > 1 ? 10 : 0));
    nl.setAttribute('y', ly);
  }
}

// ------------------------------------------------------------------ rendering
function render(v, L) {
  const vp = $('#viewport');
  vp.innerHTML = '';
  const gE = el('g', { class: 'edges' }, vp);
  const gN = el('g', { class: 'nodes' }, vp);
  const nodeById = new Map(v.nodes.map((n) => [n.id, n]));

  for (const e of v.edges) {
    const secs = L.routes.get(e.id);
    if (!secs || !secs.length) continue;
    let d = '';
    for (const s of secs) {
      d += `M${s.startPoint.x},${s.startPoint.y}`;
      for (const b of s.bendPoints || []) d += `L${b.x},${b.y}`;
      d += `L${s.endPoint.x},${s.endPoint.y}`;
    }
    const g = el('g', { class: 'edge', 'data-id': e.id, 'data-s': e.src, 'data-d': e.dst, 'data-src': `${e.src}::${e.srcPin}` }, gE);
    el('path', { d, class: `wire${e.width > 1 ? ' bus' : ''}` }, g);
    el('path', { d, class: 'wire-hit' }, g);
    const s0 = secs[0];
    const p1 = (s0.bendPoints && s0.bendPoints[0]) || s0.endPoint;
    if (e.width > 1) {
      const mx = s0.startPoint.x + Math.min(14, (p1.x - s0.startPoint.x) / 2), my = s0.startPoint.y;
      el('path', { d: `M${mx - 3},${my + 4}L${mx + 3},${my - 4}`, class: 'bustick', stroke: 'var(--bus)', 'stroke-width': 1.2 }, g);
      text(g, mx + 1, my - 8, String(e.width), 'buswidth');
    }
    if (e.label) {
      const lx = s0.startPoint.x + 6, ly = s0.startPoint.y - (e.width > 1 ? 16 : 6);
      text(g, lx + (e.width > 1 ? 10 : 0), ly, e.label, 'netlabel', 'start');
    }
    const title = el('title', {}, g);
    title.textContent = `${e.label || '(unnamed net)'}${e.width > 1 ? ` [${e.width} bits]` : ''}\n${nameOf(nodeById.get(e.src))}.${e.srcPin.replace(/^o:/, '')} → ${nameOf(nodeById.get(e.dst))}.${e.dstPin.replace(/^i:/, '')}`;
  }

  for (const n of v.nodes) {
    const p = L.pos.get(n.id);
    if (!p) continue;
    const g = el('g', { class: `node n-${kindClass(n)}${n.seq || (n.type && isSeq(n.type)) ? ' seq' : ''}`, 'data-id': n.id, transform: `translate(${p.x},${p.y})` }, gN);
    drawNode(g, n, p);
    const tt = el('title', {}, g);
    tt.textContent = tooltip(n);
  }
  applyHighlights();
}

const kindClass = (n) => ({ in: 'port', out: 'port', inout: 'port', stub_in: 'stub', stub_out: 'stub' })[n.kind] || n.kind;
function nameOf(n) {
  if (!n) return '?';
  if (n.kind === 'inst') return n.label;
  if (n.kind === 'cell' || n.kind === 'gate') return n.label || shortType(n.type);
  return n.label || n.id;
}
function tooltip(n) {
  if (n.kind === 'inst') return `${n.label} : ${pm(n.type)}${n.module ? '\nDouble-click or zoom in to enter' : ' (black box)'}`;
  if (n.kind === 'cloud') return `${n.label} — ${n.count} RTL cells\n${Object.entries(n.types).map(([t, c]) => `${shortType(t)}×${c}`).join('  ')}\nDouble-click or zoom in to see RTL`;
  if (n.kind === 'cell') return `${n.type}${n.width ? ` (${n.width} bit)` : ''}${n.label ? ` ${n.label}` : ''}${n.src ? `\n${baseName(n.src.file)}:${n.src.line}` : ''}${n.gates ? `\n${n.gates} gates — double-click or zoom in` : ''}`;
  if (n.kind === 'gate') return `${n.type}${n.src ? `\n${baseName(n.src.file)}:${n.src.line}` : ''}`;
  return `${n.kind} ${n.label}${n.width > 1 ? ` [${n.width}]` : ''}`;
}
const baseName = (f) => String(f || '').split('/').pop();

function drawNode(g, n, p) {
  const { w, h } = p;
  const geo = p.g;
  switch (geo.shape) {
    case 'portIn': {
      el('path', { class: 'body', d: `M0,0H${w - 9}L${w},${h / 2}L${w - 9},${h}H0Z` }, g);
      text(g, (w - 9) / 2, h / 2, n.label + (n.width > 1 ? ` [${n.width}]` : ''), '', 'middle');
      break;
    }
    case 'portOut': {
      el('path', { class: 'body', d: `M0,${h / 2}L9,0H${w}V${h}H9Z` }, g);
      text(g, 9 + (w - 9) / 2, h / 2, n.label + (n.width > 1 ? ` [${n.width}]` : ''), '', 'middle');
      break;
    }
    case 'stub': {
      el('rect', { class: 'body', width: w, height: h, rx: h / 2 }, g);
      text(g, w / 2, h / 2, trunc(n.label, Math.floor(w / 5.8)), '', 'middle');
      break;
    }
    case 'const': {
      el('rect', { class: 'body', width: w, height: h, rx: 3 }, g);
      text(g, w / 2, h / 2, n.label, '', 'middle');
      break;
    }
    case 'inst': {
      el('rect', { class: 'body', width: w, height: h, rx: 7 }, g);
      el('path', { d: `M0,36H${w}`, stroke: 'var(--inst)', 'stroke-opacity': 0.35 }, g);
      text(g, 10, 13, n.label, 'title', 'start');
      text(g, 10, 27, pm(n.type) + (n.blackbox ? ' (black box)' : ''), 'subt', 'start');
      if (n.module) {
        // magnifier glyph = can dive
        const gx = w - 20, gy = 12;
        el('circle', { cx: gx, cy: gy, r: 5, fill: 'none', stroke: 'var(--inst)', 'stroke-width': 1.6 }, g);
        el('path', { d: `M${gx + 3.5},${gy + 3.5}l4,4`, stroke: 'var(--inst)', 'stroke-width': 1.8 }, g);
      }
      for (const port of geo.ports) {
        const left = port.side === 'WEST';
        text(g, left ? 7 : w - 7, port.y, pinName(port.pin), 'pin', left ? 'start' : 'end');
        el('path', { d: `M${port.x - (left ? 0 : 4)},${port.y}h4`, stroke: 'var(--inst)', 'stroke-width': 2 }, g);
      }
      break;
    }
    case 'cloud': {
      el('rect', { class: 'body', width: w, height: h, rx: 18 }, g);
      text(g, w / 2, 14, n.label, 'title', 'middle');
      const ty = Object.entries(n.types).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([t, c]) => `${RTL_SYM[t] || BITOPS[t] || shortType(t)}${c > 1 ? '×' + c : ''}`).join('  ');
      text(g, w / 2, 28, `${n.count} cells: ${ty}`, 'subt', 'middle');
      for (const port of geo.ports) {
        const left = port.side === 'WEST';
        text(g, left ? 8 : w - 8, port.y, trunc(port.pin.name || '', 22), 'pin', left ? 'start' : 'end');
      }
      break;
    }
    case 'mux': {
      el('path', { class: 'body', d: `M0,0L${w},${h * 0.2}V${h * 0.8}L0,${h}Z` }, g);
      const data = geo.ports.filter((q) => q.side === 'WEST');
      data.forEach((q, i) => text(g, 5, q.y, data.length === 2 ? String(i) : q.id, 'pin', 'start'));
      if (n.kind === 'cell' && n.width > 1) text(g, w / 2, h / 2, String(n.width), 'w', 'middle');
      break;
    }
    case 'ff': {
      el('rect', { class: 'body', width: w, height: h, rx: 3 }, g);
      for (const q of geo.ports) {
        if (CLKPINS.has(q.id)) {
          el('path', { class: 'clk', d: `M0,${q.y - 5}L7,${q.y}L0,${q.y + 5}` }, g);
          if (n.type && /_N[A-Z]*_|_N_/.test(n.type) && /DFF_N|DFFE_N|SDFF_N|DLATCH_N/.test(n.type)) el('circle', { class: 'bubble', cx: -3, cy: q.y, r: 3 }, g);
        } else text(g, q.side === 'WEST' ? 4 : w - 4, q.y, q.id, 'pin', q.side === 'WEST' ? 'start' : 'end');
      }
      const lbl = n.kind === 'gate' ? shortType(n.type).replace(/^(S?DFFE?|DLATCH|ADFFE?|ALDFFE?|DFFSRE?|SDFFC?E)_.*/, '$1') : shortType(n.type).toUpperCase();
      text(g, w / 2, n.kind === 'gate' ? 8 : 10, lbl, n.kind === 'gate' ? 'sym' : 'pin', 'middle', { style: 'font-weight:600' });
      if (n.kind === 'cell' && n.width) text(g, w / 2, h - 8, `${n.width}b`, 'w', 'middle');
      break;
    }
    case 'and': case 'nand': case 'andnot': {
      const bw = geo.shape === 'nand' ? w - 6 : w;
      el('path', { class: 'body', d: `M0,0H${bw - h / 2}A${h / 2},${h / 2} 0 0 1 ${bw - h / 2},${h}H0Z` }, g);
      if (geo.shape === 'nand') el('circle', { class: 'bubble', cx: w - 3, cy: h / 2, r: 3 }, g);
      if (geo.shape === 'andnot') { const q = geo.ports.find((x) => x.id === 'B'); if (q) el('circle', { class: 'bubble', cx: 3, cy: q.y, r: 3 }, g); }
      widthTag(g, n, w, h);
      break;
    }
    case 'or': case 'nor': case 'xor': case 'xnor': case 'ornot': {
      const inv = geo.shape === 'nor' || geo.shape === 'xnor';
      const x0 = geo.shape.startsWith('x') ? 5 : 0;
      const bw = inv ? w - 6 : w;
      const c = (bw - x0) * 0.22;
      el('path', { class: 'body', d: `M${x0},0Q${x0 + (bw - x0) * 0.6},0 ${bw},${h / 2}Q${x0 + (bw - x0) * 0.6},${h} ${x0},${h}Q${x0 + c},${h / 2} ${x0},0Z` }, g);
      if (x0) el('path', { d: `M0,0Q${c},${h / 2} 0,${h}`, fill: 'none', class: 'gpin' }, g);
      // input stubs reaching the curved back
      for (const q of geo.ports.filter((x) => x.side === 'WEST')) {
        const t = q.y / h; const bx = x0 + 2 * t * (1 - t) * c;
        if (bx > 1) el('path', { d: `M0,${q.y}H${bx}`, class: 'gpin' }, g);
      }
      if (inv) el('circle', { class: 'bubble', cx: w - 3, cy: h / 2, r: 3 }, g);
      if (geo.shape === 'ornot') { const q = geo.ports.find((x) => x.id === 'B'); if (q) el('circle', { class: 'bubble', cx: 3, cy: q.y, r: 3 }, g); }
      widthTag(g, n, w, h);
      break;
    }
    case 'not': case 'buf': {
      const bw = geo.shape === 'not' ? w - 6 : w;
      el('path', { class: 'body', d: `M0,0L${bw},${h / 2}L0,${h}Z` }, g);
      if (geo.shape === 'not') el('circle', { class: 'bubble', cx: w - 3, cy: h / 2, r: 3 }, g);
      widthTag(g, n, w, h);
      break;
    }
    default: { // box
      el('rect', { class: 'body', width: w, height: h, rx: n.kind === 'gate' ? 3 : 8 }, g);
      const sym = RTL_SYM[n.type] || shortType(n.type);
      const named = n.pinsIn.length > 2 || n.pinsOut.length > 1;
      text(g, w / 2, h / 2 - (n.kind === 'cell' && n.width ? 4 : 0), sym, 'sym', 'middle', sym.length > 3 ? { style: 'font-size:10px' } : {});
      if (n.kind === 'cell' && n.width) text(g, w / 2, h / 2 + 10, `${n.width}b`, 'w', 'middle');
      if (named) for (const q of geo.ports) text(g, q.side === 'WEST' ? 3 : w - 3, q.y, q.id, 'pin', q.side === 'WEST' ? 'start' : 'end');
    }
  }
  // dive affordance for RTL cells with gates
  if (n.kind === 'cell' && n.gates > 1) {
    el('circle', { cx: w - 1, cy: 1, r: 6.5, fill: 'var(--bg)', stroke: 'var(--cell)', 'stroke-width': 1.2 }, g);
    text(g, w - 1, 1.5, n.gates > 99 ? '∞' : String(n.gates), 'w', 'middle', { style: 'font-size:7px;font-weight:700;fill:var(--cell)' });
  }
}
function widthTag(g, n, w, h) { if (n.kind === 'cell' && n.width > 1) text(g, w * 0.4, h / 2, String(n.width), 'w', 'middle'); }
const trunc = (s, n) => (String(s).length > n ? String(s).slice(0, n - 1) + '…' : String(s));

// ------------------------------------------------------------------ pan / zoom
const wrap = $('#canvasWrap');
function setTf(t, animate = false) {
  S.tf = t;
  const vp = $('#viewport');
  vp.style.transition = animate ? 'transform .28s cubic-bezier(.3,.7,.2,1)' : 'none';
  vp.style.transform = `translate(${t.x}px,${t.y}px) scale(${t.k})`;
  vp.style.transformOrigin = '0 0';
  $('#canvas').classList.toggle('zoom-hi', t.k / S.fitK > 1.6 || t.k > 1.2);
}
function fitTo(box, pad = 30, animate = false, maxK = 2.2) {
  const r = wrap.getBoundingClientRect();
  const k = Math.min((r.width - pad * 2) / Math.max(box.w, 1), (r.height - pad * 2) / Math.max(box.h, 1), maxK);
  setTf({ k, x: r.width / 2 - (box.x + box.w / 2) * k, y: r.height / 2 - (box.y + box.h / 2) * k }, animate);
  return k;
}
function fitAll(animate = false) {
  if (!S.layout) return;
  S.fitK = fitTo({ x: 0, y: 0, w: S.layout.width, h: S.layout.height }, 24, animate, 1.6);
}
function zoomAt(cx, cy, f) {
  const t = S.tf;
  const k = Math.max(0.05, Math.min(12, t.k * f));
  setTf({ k, x: cx - (cx - t.x) * (k / t.k), y: cy - (cy - t.y) * (k / t.k) });
}
function nodeAtScreen(cx, cy) {
  if (!S.layout) return null;
  const x = (cx - S.tf.x) / S.tf.k, y = (cy - S.tf.y) / S.tf.k;
  for (const [id, p] of S.layout.pos) if (x >= p.x && x <= p.x + p.w && y >= p.y && y <= p.y + p.h) return id;
  return null;
}
function canDive(n) {
  if (!n) return false;
  return (n.kind === 'inst' && n.module) || n.kind === 'cloud' || (n.kind === 'cell' && n.gates > 0);
}

let wheelIdle;
wrap.addEventListener('wheel', (ev) => {
  if (ev.target.closest?.('#physWrap')) return;
  ev.preventDefault();
  if (S.busy || !S.layout) return;
  const cooling = Date.now() < (S.coolUntil || 0);
  const r = wrap.getBoundingClientRect();
  const cx = ev.clientX - r.left, cy = ev.clientY - r.top;
  const dy = ev.deltaMode === 1 ? ev.deltaY * 16 : ev.deltaY;
  const f = Math.exp(-dy * (ev.ctrlKey ? 0.01 : 0.0022));
  zoomAt(cx, cy, f);
  clearTimeout(wheelIdle); wheelIdle = setTimeout(() => { S.diveCharge = 0; S.upCharge = 0; ringOff(); }, 600);
  // semantic zoom: dive when a diveable node fills the view
  if (f > 1) {
    S.upCharge = 0;
    const id = nodeAtScreen(cx, cy);
    const n = id && S.view.nodes.find((x) => x.id === id);
    const p = id && S.layout.pos.get(id);
    if (n && p && canDive(n)) {
      const cover = Math.max((p.w * S.tf.k) / r.width, (p.h * S.tf.k) / r.height);
      if (cover > 0.42) {
        S.diveCharge += (f - 1) * 4;
        ring(id, Math.min(1, S.diveCharge));
        if (S.diveCharge >= 1 && !cooling) { S.diveCharge = 0; ringOff(); dive(n); }
        else hint(`Keep zooming to enter ${diveLabel(n)}`);
      }
    } else S.diveCharge = 0;
  } else if (f < 1) {
    S.diveCharge = 0; ringOff();
    if (S.stack.length > 1 && S.tf.k < S.fitK * 0.55) {
      S.upCharge += (1 - f) * 4;
      if (S.upCharge >= 1 && !cooling) { S.upCharge = 0; goUp(); }
      else hint(`Keep zooming out to go up to ${crumbLabel(S.stack[S.stack.length - 2])}`);
    }
  }
}, { passive: false });

function ring(id, frac) {
  const p = S.layout.pos.get(id);
  let r = document.getElementById('diveRing');
  if (!r) { r = el('rect', { id: 'diveRing', class: 'diveRing', rx: 10 }, $('#viewport')); }
  const per = 2 * (p.w + p.h + 12);
  r.setAttribute('x', p.x - 3); r.setAttribute('y', p.y - 3); r.setAttribute('width', p.w + 6); r.setAttribute('height', p.h + 6);
  r.setAttribute('stroke-dasharray', `${per * frac} ${per}`);
}
function ringOff() { document.getElementById('diveRing')?.remove(); }

let drag = null;
wrap.addEventListener('pointerdown', (ev) => {
  if (ev.button !== 0 || ev.target.closest?.('#physWrap')) return;
  const nodeEl = ev.target.closest?.('.node');
  if (nodeEl && S.layout?.pos?.has(nodeEl.dataset.id)) {
    const id = nodeEl.dataset.id;
    const p = S.layout.pos.get(id);
    drag = { kind: 'node', id, el: nodeEl, x: ev.clientX, y: ev.clientY, nx: p.x, ny: p.y, moved: false, target: ev.target, pid: ev.pointerId };
    return;
  }
  drag = { kind: 'pan', x: ev.clientX, y: ev.clientY, tx: S.tf.x, ty: S.tf.y, moved: false, target: ev.target, pid: ev.pointerId };
});
wrap.addEventListener('pointermove', (ev) => {
  if (!drag) return;
  const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
  if (!drag.moved && Math.hypot(dx, dy) > 3) {
    drag.moved = true;
    if (drag.kind === 'node') drag.el.classList.add('dragging');
    else wrap.classList.add('panning');
    try { wrap.setPointerCapture(drag.pid); } catch {}
  }
  if (!drag.moved) return;
  if (drag.kind === 'node') {
    const p = S.layout.pos.get(drag.id);
    if (!p) return;
    p.x = drag.nx + dx / S.tf.k;
    p.y = drag.ny + dy / S.tf.k;
    drag.el.setAttribute('transform', `translate(${p.x},${p.y})`);
    // Reroute all edges connected to this node
    const edgeEls = new Map();
    document.querySelectorAll('.edge').forEach((elE) => edgeEls.set(elE.dataset.id, elE));
    for (const e of S.view.edges) {
      if (e.src !== drag.id && e.dst !== drag.id) continue;
      const a = portAbsPos(S.layout.pos.get(e.src), e.srcPin, true);
      const b = portAbsPos(S.layout.pos.get(e.dst), e.dstPin, false);
      const secs = orthoSection(a, b);
      S.layout.routes.set(e.id, secs);
      updateEdgeElement(edgeEls.get(e.id), e, secs);
    }
  } else {
    setTf({ ...S.tf, x: drag.tx + dx, y: drag.ty + dy });
  }
});
wrap.addEventListener('pointerup', (ev) => {
  const d = drag; drag = null;
  wrap.classList.remove('panning');
  if (d?.el) d.el.classList.remove('dragging');
  if (!d || d.moved) return;
  const tgt = d.target && d.target.closest ? d.target : ev.target;
  const nodeEl = tgt.closest?.('.node');
  const edgeEl = tgt.closest?.('.edge');
  const now = Date.now();
  if (nodeEl && lastClick.id === nodeEl.dataset.id && now - lastClick.t < 400) {
    lastClick = { id: null, t: 0 };
    const n = S.view.nodes.find((x) => x.id === nodeEl.dataset.id);
    if (canDive(n)) { dive(n); return; }
  }
  lastClick = { id: nodeEl?.dataset.id || null, t: now };
  if (nodeEl) select(nodeEl.dataset.id);
  else if (edgeEl) selectNet(edgeEl.dataset.src);
  else select(null);
});
let lastClick = { id: null, t: 0 };
wrap.addEventListener('dblclick', (ev) => {
  if (ev.target.closest?.('#physWrap')) return;
  if (!ev.target.closest?.('.node') && !ev.target.closest?.('#overlay .msg')) fitAll(true);
});
wrap.addEventListener('pointerover', (ev) => {
  if (ev.target.closest?.('#physWrap')) return;
  const nodeEl = ev.target.closest?.('.node');
  if (!nodeEl || S.sel) return;
  const id = nodeEl.dataset.id;
  document.querySelectorAll('.edge').forEach((e) => {
    const on = e.dataset.s === id || e.dataset.d === id;
    e.classList.toggle('hl', on);
  });
});
wrap.addEventListener('pointerout', (ev) => { if (!S.sel && ev.target.closest?.('.node')) document.querySelectorAll('.edge.hl').forEach((e) => e.classList.remove('hl')); });

$('#zin').onclick = () => { const r = wrap.getBoundingClientRect(); zoomAt(r.width / 2, r.height / 2, 1.3); };
$('#zout').onclick = () => { const r = wrap.getBoundingClientRect(); zoomAt(r.width / 2, r.height / 2, 1 / 1.3); };
$('#zfit').onclick = () => fitAll(true);
$('#zup').onclick = () => goUp();
$('#zrelayout').onclick = () => { if (S.view && !S.busy) show({}); };
$('#zsvg').onclick = () => {
  const svgEl = $('#canvas');
  if (!svgEl || !S.layout) return;
  const clone = svgEl.cloneNode(true);
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  const vp = clone.querySelector('#viewport');
  const pad = 24;
  const w = Math.ceil((S.layout.width || 800) + pad * 2);
  const h = Math.ceil((S.layout.height || 600) + pad * 2);
  clone.setAttribute('width', String(w));
  clone.setAttribute('height', String(h));
  clone.setAttribute('viewBox', `${-pad} ${-pad} ${w} ${h}`);
  if (vp) vp.setAttribute('transform', 'translate(0,0) scale(1)');
  const styleTag = document.createElementNS(NS, 'style');
  const css = [...document.querySelectorAll('style')].map((s) => s.textContent).join('\n');
  styleTag.textContent = css;
  clone.insertBefore(styleTag, clone.firstChild);
  const bg = document.createElementNS(NS, 'rect');
  bg.setAttribute('x', String(-pad)); bg.setAttribute('y', String(-pad));
  bg.setAttribute('width', String(w)); bg.setAttribute('height', String(h));
  bg.setAttribute('fill', getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#ffffff');
  clone.insertBefore(bg, vp);
  const blob = new Blob([new XMLSerializer().serializeToString(clone)], { type: 'image/svg+xml' });
  const a = document.createElement('a');
  a.download = `${cur()?.module || 'schematic'}_${cur()?.level || 'block'}.svg`;
  a.href = URL.createObjectURL(blob);
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
$('#treeBtn').onclick = () => $('#tree').classList.toggle('hidden');
window.addEventListener('keydown', (ev) => {
  if (ev.target.tagName === 'INPUT' || ev.target.tagName === 'TEXTAREA' || ev.target.tagName === 'SELECT') return;
  if (ev.key === 'f' || ev.key === 'F') fitAll(true);
  else if (ev.key === 'Backspace' || ev.key === 'u') goUp();
  else if (ev.key === 'Escape') select(null);
  else if (ev.key === 'Enter' && S.sel) { const n = S.view.nodes.find((x) => x.id === S.sel); if (canDive(n)) dive(n); }
  else if (ev.key === '1') setLevel('block'); else if (ev.key === '2') setLevel('rtl'); else if (ev.key === '3') setLevel('gate');
  else if (ev.key === '4') setLevel('lint'); else if (ev.key === '5') setLevel('wave'); else if (ev.key === '6') setLevel('synth');
  else if (ev.key === '7') setLevel('floorplan'); else if (ev.key === '8') setLevel('cts'); else if (ev.key === '9') setLevel('sta');
  else if (ev.key === '0') setLevel('layout3d');
});
window.addEventListener('resize', () => { if (S.layout) fitAll(); });

// ------------------------------------------------------------------ navigation
function diveLabel(n) {
  if (n.kind === 'inst') return `${n.label} (${pm(n.type)})`;
  if (n.kind === 'cloud') return `${n.label} (RTL)`;
  return `${shortType(n.type)} gates`;
}
function crumbLabel(e) { return e.title; }

async function dive(n) {
  if (S.busy) return;
  S.busy = true;
  const c = cur();
  let next;
  if (n.kind === 'inst' && n.module) {
    const st = S.design.summary.stats[n.module];
    next = { module: n.module, level: st && st.instances > 0 ? 'block' : 'rtl', title: `${n.label}: ${pm(n.module)}`, fromNode: n.id, inst: n.label };
  } else if (n.kind === 'cloud') {
    next = { module: c.module, level: 'rtl', highlight: n.members.map((m) => `cell:${m}`), title: `${n.label}`, fromNode: n.id, inst: c.inst };
  } else if (n.kind === 'cell' && n.gates > 0) {
    next = { module: c.module, level: 'gate', focus: [n.id.slice(5)], title: `${shortType(n.type)}${n.label ? ' ' + n.label : ''} → gates`, fromNode: n.id, inst: c.inst };
  } else { S.busy = false; return; }
  // zoom into the node first for continuity
  const p = S.layout.pos.get(n.id);
  if (p) { fitTo({ x: p.x, y: p.y, w: p.w, h: p.h }, 10, true, 50); await sleep(230); }
  S.stack.push(next);
  await show({ enterFrom: 'small' });
}
async function goUp() {
  if (S.stack.length <= 1 || S.busy) return;
  S.busy = true;
  const left = S.stack.pop();
  await show({ focusNode: left.fromNode });
}
function setLevel(level) {
  if (!S.design || S.busy) return;
  const c = cur();
  if (c.level === level && !c.focus) return;
  S.stack[S.stack.length - 1] = { ...c, level, focus: undefined, highlight: undefined, title: c.focus ? `${c.inst || c.module}` : c.title };
  if (c.focus) S.stack[S.stack.length - 1].title = S.stack.length > 1 ? (S.stack[S.stack.length - 2].module === c.module ? `${c.module}` : c.title) : c.module;
  show({});
}
function navigateTo(pathEntries) {
  S.stack = pathEntries;
  show({});
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchView(c) {
  const key = JSON.stringify([c.module, c.level, c.focus || null]);
  if (S.cache.has(key)) return S.cache.get(key);
  const d = S.design;
  const sc = await callTool('rtl_get_view', { path: d.path, top: d.options?.top || undefined, include_testbenches: d.options?.includeTestbenches || undefined, defines: d.options?.defines || undefined, module: c.module, level: c.level, focus: c.focus });
  S.cache.set(key, sc.view);
  return sc.view;
}

let showSeq = 0;
async function show({ enterFrom, focusNode } = {}) {
  const seq = ++showSeq;
  const c = cur();
  S.busy = true;
  select(null, true);
  renderCrumbs(); renderLevels(); renderTree();
  const slow = setTimeout(() => showOverlay(`<div class="msg"><span class="spinner"></span>Laying out ${esc(c.module)} (${c.level})…</div>`), 250);
  const physWrap = $('#physWrap');
  const destroyPhys = () => {
    if (S.physInstance) { S.physInstance.destroy(); S.physInstance = null; }
    if (physWrap) { physWrap.className = ''; physWrap.innerHTML = ''; }
    $('#canvas').style.display = '';
    $('#hud').style.display = '';
    $('#legend').style.display = '';
  };
  if (c.level === 'synth' || c.level === 'lint' || c.level === 'wave' || c.level === 'cts' || c.level === 'sta') {
    clearTimeout(slow);
    showOverlay('');
    try {
      $('#canvas').style.display = 'none';
      $('#hud').style.display = 'none';
      $('#legend').style.display = 'none';
      physWrap.className = 'show';
      if (S.physInstance) { S.physInstance.destroy(); S.physInstance = null; }
      if (c.level === 'synth') {
        S.physInstance = mountSynthView(physWrap, S.design?.summary, c.module, {
          pdkId: S.pdkId,
          utilPct: S.utilPct,
          files: S.design?.files || [],
          onChangePDK: (pdkId, utilPct) => { S.pdkId = pdkId; S.utilPct = utilPct; },
          onNavigateStage: (st) => setLevel(st),
          onSelectModule: (m) => { S.stack = [{ module: m, level: 'block', title: m }]; show({}); },
        });
      } else if (c.level === 'wave') {
        const runSim = async (mode = 'mixed') => {
          const d = S.design;
          const sc = await callTool('rtl_simulate', {
            path: d.path,
            top: d.options?.top || undefined,
            include_testbenches: d.options?.includeTestbenches || undefined,
            defines: d.options?.defines || undefined,
            module: c.module,
            mode,
            cycles: 16,
          });
          S.vcdData = null;
          if (S.physInstance) { S.physInstance.destroy(); S.physInstance = null; }
          S.physInstance = mountWaveView(physWrap, sc.wave, {
            onUploadVCD: (txt, name) => {
              try { S.vcdData = parseVCD(txt, name); hint(`Loaded VCD: ${name}`, 2400); show({}); }
              catch (err) { hint(`VCD parse failed: ${err.message}`, 3600); }
            },
            onRunSim: (m) => runSim(m),
            onExportVCD: (w) => {
              const blob = new Blob([exportVCD(w)], { type: 'text/plain' });
              const a = document.createElement('a');
              a.download = `${c.module}.vcd`;
              a.href = URL.createObjectURL(blob);
              a.click();
              setTimeout(() => URL.revokeObjectURL(a.href), 1000);
            },
          });
        };
        if (S.vcdData) {
          S.physInstance = mountWaveView(physWrap, S.vcdData, {
            onUploadVCD: (txt, name) => {
              try { S.vcdData = parseVCD(txt, name); hint(`Loaded VCD: ${name}`, 2400); show({}); }
              catch (err) { hint(`VCD parse failed: ${err.message}`, 3600); }
            },
            onRunSim: (m) => runSim(m),
            onExportVCD: (w) => {
              const blob = new Blob([exportVCD(w)], { type: 'text/plain' });
              const a = document.createElement('a');
              a.download = `${c.module}.vcd`;
              a.href = URL.createObjectURL(blob);
              a.click();
              setTimeout(() => URL.revokeObjectURL(a.href), 1000);
            },
          });
        } else {
          await runSim('mixed');
        }
      } else {
        const baseLvl = (S.design?.summary?.stats?.[c.module]?.instances || 0) > 0 && c.level === 'cts' ? 'block' : 'rtl';
        const v = await fetchView({ module: c.module, level: baseLvl, focus: undefined });
        if (seq !== showSeq) return;
        if (c.level === 'lint') {
          S.physInstance = mountLintView(physWrap, v, S.design?.summary, c.module, S.design?.warnings || [], {
            onLocateNode: (nodeId) => {
              S.stack[S.stack.length - 1] = { ...c, level: 'rtl', focus: undefined, highlight: [nodeId] };
              show({ focusNode: nodeId });
            },
          });
        } else if (c.level === 'cts') {
          S.physInstance = mountCTSView(physWrap, v, S.design?.summary, c.module, { pdkId: S.pdkId });
        } else {
          S.physInstance = mountSTAView(physWrap, v, c.module, {
            pdkId: S.pdkId,
            sdcText: S.sdcText,
            onUpdateSDC: (t) => { S.sdcText = t; },
            onHighlightPath: (pathIds) => {
              S.stack[S.stack.length - 1] = { ...c, level: 'rtl', focus: undefined, highlight: pathIds };
              show({});
            },
          });
        }
      }
      renderStats();
    } catch (e) {
      showOverlay(`<div class="msg"><h3>Couldn't build ${esc(c.level)} view</h3><p>${esc(e.message || e)}</p></div>`);
    } finally {
      if (seq === showSeq) S.busy = false;
    }
    return;
  }
  if (c.level === 'floorplan' || c.level === 'layout3d') {
    clearTimeout(slow);
    showOverlay('');
    try {
      let data = S.physData;
      if (!data) {
        const baseLvl = (S.design?.summary?.stats?.[c.module]?.instances || 0) > 0 ? 'block' : 'rtl';
        const v = await fetchView({ module: c.module, level: baseLvl, focus: undefined });
        if (seq !== showSeq) return;
        data = buildPhysicalFromNetlist(v, S.design?.summary, c.module, { pdkId: S.pdkId, utilPct: S.utilPct });
      }
      $('#canvas').style.display = 'none';
      $('#hud').style.display = 'none';
      $('#legend').style.display = 'none';
      physWrap.className = 'show';
      if (S.physInstance) { S.physInstance.destroy(); S.physInstance = null; }
      S.physInstance = mountPhysicalView(physWrap, data, {
        mode: c.level,
        onUploadPhysical: (kind, payload, name) => {
          try {
            S.physData = kind === 'def' ? parseDEF(payload, S.pdkId) : parseGDS(payload, S.pdkId);
            hint(`Loaded ${kind.toUpperCase()}: ${name} (${S.physData.layers.length} layers)`, 2600);
            show({});
          } catch (err) {
            hint(`${kind.toUpperCase()} parse failed: ${err.message}`, 3600);
          }
        },
        onClearPhysical: () => { S.physData = null; show({}); },
      });
      renderStats();
    } catch (e) {
      showOverlay(`<div class="msg"><h3>Couldn't build physical view</h3><p>${esc(e.message || e)}</p></div>`);
    } finally {
      if (seq === showSeq) S.busy = false;
    }
    return;
  }
  destroyPhys();
  try {
    let v = await fetchView(c);
    if (seq !== showSeq) return;
    if (v.tooLarge) {
      clearTimeout(slow);
      $('#viewport').innerHTML = ''; S.view = v; S.layout = null;
      showOverlay(`<div class="msg"><h3>${esc(c.module)} is too big to draw at ${c.level} level</h3><p>${v.nodeCount} nodes. Go back to RTL level and dive into an individual operator to see its gates, or enter a sub-module.</p><button id="ovBack">← Back</button></div>`);
      $('#ovBack').onclick = () => (S.stack.length > 1 ? goUp() : setLevel('rtl'));
      return;
    }
    const L = await layoutView(v);
    if (seq !== showSeq) return;
    clearTimeout(slow); showOverlay('');
    S.view = v; S.layout = L;
    render(v, L);
    renderStats();
    if (c.highlight?.length) {
      const boxes = c.highlight.map((id) => L.pos.get(id)).filter(Boolean);
      fitAll();
      if (boxes.length) {
        const x0 = Math.min(...boxes.map((b) => b.x)), y0 = Math.min(...boxes.map((b) => b.y));
        const x1 = Math.max(...boxes.map((b) => b.x + b.w)), y1 = Math.max(...boxes.map((b) => b.y + b.h));
        fitTo({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, 60, true, 2.2);
      }
    } else if (focusNode && L.pos.get(focusNode)) {
      const p = L.pos.get(focusNode);
      fitTo({ x: p.x, y: p.y, w: p.w, h: p.h }, 10, false, 50);
      await sleep(20);
      fitAll(true);
      flash(focusNode);
    } else if (enterFrom === 'small') {
      const r = wrap.getBoundingClientRect();
      fitAll();
      const t = S.tf;
      setTf({ k: t.k * 0.25, x: r.width / 2 - (r.width / 2 - t.x) * 0.25, y: r.height / 2 - (r.height / 2 - t.y) * 0.25 });
      await sleep(16);
      setTf(t, true);
    } else fitAll();
    if (c.level === 'gate' && c.focus) hint(`${v.gateCount} gates implement ${v.focusLabel || 'this cell'} — zoom out to go back`, 2600);
  } catch (e) {
    clearTimeout(slow);
    showOverlay(`<div class="msg"><h3>Couldn't build this view</h3><p>${esc(e.message || e)}</p></div>`);
  } finally {
    if (seq === showSeq) { S.diveCharge = 0; S.upCharge = 0; S.coolUntil = Date.now() + 450; S.busy = false; }
  }
}
function flash(id) {
  const g = document.querySelector(`.node[data-id="${CSS.escape(id)}"]`);
  if (g) { g.classList.add('flash'); setTimeout(() => g.classList.remove('flash'), 2600); }
}

function applyHighlights() {
  const c = cur();
  if (!c?.highlight?.length) return;
  const hs = new Set(c.highlight);
  document.querySelectorAll('.node').forEach((g) => {
    const id = g.dataset.id;
    const n = S.view.nodes.find((x) => x.id === id);
    if (n && (n.kind === 'cell') && !hs.has(id)) g.classList.add('dim');
  });
}

// ------------------------------------------------------------------ chrome: crumbs / levels / tree / stats
function renderCrumbs() {
  const box = $('#crumbs'); box.innerHTML = '';
  S.stack.forEach((e, i) => {
    if (i) { const s = document.createElement('span'); s.className = 'sep'; s.textContent = '›'; box.appendChild(s); }
    const c = document.createElement('span');
    c.className = 'c' + (i === S.stack.length - 1 ? ' cur' : '');
    c.innerHTML = `${esc(e.title)}<span class="lvl-tag lvl-${e.level}">${e.level}</span>`;
    if (i < S.stack.length - 1) c.onclick = () => { const from = S.stack[i + 1].fromNode; S.stack = S.stack.slice(0, i + 1); show({ focusNode: from }); };
    box.appendChild(c);
  });
}
function renderLevels() {
  const c = cur();
  document.querySelectorAll('#levels button').forEach((b) => b.classList.toggle('on', !!c && b.dataset.l === c.level));
}
document.querySelectorAll('#levels button').forEach((b) => (b.onclick = () => setLevel(b.dataset.l)));
function renderStats() {
  const v = S.view; if (!v) return;
  const by = {};
  for (const n of v.nodes) by[n.kind] = (by[n.kind] || 0) + 1;
  const parts = [];
  if (by.inst) parts.push(`${by.inst} inst`);
  if (by.cloud) parts.push(`${by.cloud} logic`);
  if (by.cell) parts.push(`${by.cell} cells`);
  if (by.gate) parts.push(`${by.gate} gates`);
  $('#stats').textContent = parts.join(' · ');
  const L = $('#legend');
  const items = {
    block: [['var(--inst)', 'var(--inst-fill)', 'module'], ['var(--cloud)', 'var(--cloud-fill)', 'comb. logic'], ['var(--seq)', 'var(--seq-fill)', 'sequential']],
    rtl: [['var(--inst)', 'var(--inst-fill)', 'module'], ['var(--cell)', 'var(--cell-fill)', 'operator'], ['var(--seq)', 'var(--seq-fill)', 'register']],
    gate: [['var(--inst)', 'var(--inst-fill)', 'module'], ['var(--gate)', 'var(--gate-fill)', 'gate'], ['var(--seq)', 'var(--seq-fill)', 'flop/latch']],
  }[v.level];
  L.innerHTML = items.map(([s, f, t]) => `<span><i style="border-color:${s};background:${f}"></i>${t}</span>`).join('') + `<span style="color:var(--bus)">━ bus</span><span style="color:var(--fg3)">scroll in to dive · out to go up</span>`;
}

function renderTree() {
  const body = $('#treeBody'); body.innerHTML = '';
  if (!S.design) return;
  const stats = S.design.summary.stats;
  const curPath = S.stack.filter((e, i) => i === 0 || e.inst !== S.stack[i - 1].inst).map((e) => e.inst || e.module).join('/');
  const walk = (node, depth, pathArr, entries) => {
    const div = document.createElement('div');
    const p = [...pathArr, node.instance];
    const here = p.join('/');
    div.className = 'ti' + (here === curPath ? ' cur' : '');
    div.style.paddingLeft = `${8 + depth * 12}px`;
    const st = stats[node.module];
    const isTop = depth === 0;
    div.innerHTML = `<span class="tw">${node.children.length ? '▾' : '•'}</span>${isTop ? `<span class="inm">${esc(node.module)}</span>` : `<span class="inm">${esc(node.instance)}</span><span class="mod">${esc(pm(node.module))}</span>`}<span class="cnt">${st ? st.gates + 'g' : node.blackbox ? 'bb' : ''}</span>`;
    const myEntries = [...entries, { module: node.module, level: st && st.instances > 0 ? 'block' : 'rtl', title: isTop ? node.module : `${node.instance}: ${pm(node.module)}`, inst: isTop ? undefined : node.instance, fromNode: isTop ? undefined : `cell:${node.instance}` }];
    if (!node.blackbox) div.onclick = () => navigateTo(myEntries);
    body.appendChild(div);
    for (const ch of node.children) walk(ch, depth + 1, p, myEntries);
  };
  walk(S.design.summary.tree, 0, [], []);
}

// ------------------------------------------------------------------ selection & details
function select(id, silent) {
  S.sel = id;
  document.querySelectorAll('.node.sel').forEach((g) => g.classList.remove('sel'));
  document.querySelectorAll('.edge.hl, .edge.fanin, .edge.fanout').forEach((g) => g.classList.remove('hl', 'fanin', 'fanout'));
  const det = $('#details');
  if (!id) { det.classList.add('hidden'); return; }
  const g = document.querySelector(`.node[data-id="${CSS.escape(id)}"]`);
  g?.classList.add('sel');
  // Upstream fan-in (cyan) & downstream fan-out (orange) cone tracing
  const edges = S.view?.edges || [];
  const fanInEdges = new Set();
  const fanOutEdges = new Set();
  const seenIn = new Set([id]), qIn = [id];
  while (qIn.length && seenIn.size < 80) {
    const u = qIn.shift();
    for (const e of edges) {
      if (e.dst === u) {
        fanInEdges.add(e.id);
        if (!seenIn.has(e.src)) { seenIn.add(e.src); qIn.push(e.src); }
      }
    }
  }
  const seenOut = new Set([id]), qOut = [id];
  while (qOut.length && seenOut.size < 80) {
    const u = qOut.shift();
    for (const e of edges) {
      if (e.src === u) {
        fanOutEdges.add(e.id);
        if (!seenOut.has(e.dst)) { seenOut.add(e.dst); qOut.push(e.dst); }
      }
    }
  }
  document.querySelectorAll('.edge').forEach((e) => {
    if (e.dataset.s === id || e.dataset.d === id) e.classList.add('hl');
    else if (fanInEdges.has(e.dataset.id)) e.classList.add('fanin');
    else if (fanOutEdges.has(e.dataset.id)) e.classList.add('fanout');
  });
  const n = S.view.nodes.find((x) => x.id === id);
  if (n) showDetails(n);
}
function selectNet(srcKey) {
  select(null, true);
  document.querySelectorAll('.edge').forEach((e) => e.classList.toggle('hl', e.dataset.src === srcKey));
  const e = S.view.edges.find((x) => `${x.src}::${x.srcPin}` === srcKey);
  if (e) hint(`${e.label || 'net'}${e.width > 1 ? ` [${e.width} bits]` : ''}`, 2000);
}

function connections(n) {
  const byId = new Map(S.view.nodes.map((x) => [x.id, x]));
  const ins = S.view.edges.filter((e) => e.dst === n.id).map((e) => ({ pin: e.dstPin.replace(/^i:/, ''), net: e.label || nameOf(byId.get(e.src)), w: e.width }));
  const outs = S.view.edges.filter((e) => e.src === n.id).map((e) => ({ pin: e.srcPin.replace(/^o:/, ''), net: e.label || nameOf(byId.get(e.dst)), w: e.width }));
  return { ins, outs };
}

function showDetails(n) {
  const det = $('#details'); det.classList.remove('hidden');
  const kindName = { inst: 'Module instance', cloud: 'Logic cloud', cell: 'RTL cell', gate: 'Gate', in: 'Input port', out: 'Output port', inout: 'Inout port', const: 'Constant', stub_in: 'External input', stub_out: 'External output' }[n.kind] || n.kind;
  const title = n.kind === 'inst' ? n.label : n.kind === 'cell' || n.kind === 'gate' ? (n.label || shortType(n.type)) : n.label;
  let h = `<div class="hd"><div><div class="t">${esc(title)}</div><div class="k">${esc(kindName)}${n.type ? ' · ' + esc(pm(n.type)) : ''}</div></div><button class="x" id="detX">×</button></div><div class="acts">`;
  if (canDive(n)) h += `<button class="primary" id="actDive">${n.kind === 'cell' ? 'Show gates' : n.kind === 'cloud' ? 'Show RTL' : 'Enter module'} ↘</button>`;
  if (n.src) h += `<button id="actOpen">Open source</button>`;
  if (caps.message) h += `<button id="actAsk">Ask agent</button>`;
  if (caps.updateModelContext) h += `<button id="actCtx">Add to chat</button>`;
  h += `</div><table>`;
  const row = (k, v) => (h += `<tr><td>${esc(k)}</td><td>${v}</td></tr>`);
  if (n.kind === 'inst') {
    const st = S.design.summary.stats[n.module];
    if (st) row('Contents', `${st.instances} inst · ${st.rtlCells} RTL cells · ${st.gates} gates · ${st.flops} flops`);
  }
  if (n.kind === 'cloud') row('Cells', Object.entries(n.types).map(([t, c]) => `<span class="chip">${esc(shortType(t))}×${c}</span>`).join(''));
  if (n.width) row('Width', `${n.width} bit${n.width > 1 ? 's' : ''}`);
  if (n.gates) row('Gates', String(n.gates));
  for (const [k, v] of Object.entries(n.params || {})) if (!/_SIGNED$|^[AB]_WIDTH$|^Y_WIDTH$/.test(k) || v) row(k, esc(typeof v === 'number' ? v : String(v)));
  const { ins, outs } = connections(n);
  if (ins.length) row('Inputs', ins.map((c) => `<div><b>${esc(c.pin)}</b> ← ${esc(c.net)}${c.w > 1 ? ` <span class="chip">${c.w}</span>` : ''}</div>`).join(''));
  if (outs.length) row('Outputs', outs.map((c) => `<div><b>${esc(c.pin)}</b> → ${esc(c.net)}${c.w > 1 ? ` <span class="chip">${c.w}</span>` : ''}</div>`).join(''));
  if (n.src) row('Source', `${esc(baseName(n.src.file))}:${n.src.line}`);
  h += `</table>`;
  if (n.src) h += `<h4>Source</h4><pre id="srcPre"><div style="color:var(--fg3)">loading…</div></pre>`;
  det.innerHTML = h;
  $('#detX').onclick = () => select(null);
  $('#actDive') && ($('#actDive').onclick = () => dive(n));
  $('#actOpen') && ($('#actOpen').onclick = () => openSource(n.src));
  $('#actAsk') && ($('#actAsk').onclick = () => askAgent(n));
  $('#actCtx') && ($('#actCtx').onclick = () => addContext(n));
  if (n.src) loadSnippet(n.src);
}

async function loadSnippet(src) {
  try {
    const d = S.design;
    const sc = await callTool('rtl_read_source', { path: d.path, file: src.file, line: src.line, endLine: Math.min(src.endLine || src.line, src.line + 12), context: 3 });
    const pre = $('#srcPre'); if (!pre) return;
    pre.innerHTML = sc.lines.map((l) => `<div class="${l.hit ? 'hit' : ''}"><span class="n">${l.n}</span>${esc(l.text)}</div>`).join('');
  } catch (e) { const pre = $('#srcPre'); if (pre) pre.innerHTML = `<div style="color:var(--fg3)">${esc(e.message)}</div>`; }
}

async function openSource(src) {
  try {
    const r = await app.request({ method: 'com.google.antigravity/toggle-aux-pane', params: { tabType: 'fileView', uri: `file://${encodeURI(src.file)}` } }, z.object({ isError: z.boolean().optional() }).passthrough());
    if (r?.isError) hint('Could not open the file in a side pane here');
  } catch { hint(`${src.file}:${src.line}`, 3000); }
}

function describeForAgent(n) {
  const c = cur();
  const { ins, outs } = connections(n);
  const what = n.kind === 'inst' ? `instance '${n.label}' of module '${pm(n.type)}'` : n.kind === 'cloud' ? `a ${n.label} block (${n.count} RTL cells: ${Object.entries(n.types).map(([t, k]) => `${shortType(t)}×${k}`).join(', ')})` : `${n.kind === 'gate' ? 'gate' : 'RTL cell'} ${n.type}${n.label ? ` '${n.label}'` : ''}${n.width ? ` (${n.width}-bit)` : ''}`;
  return `In design ${S.design.path} (top ${S.design.top}), module '${c.module}' at ${c.level} level: ${what}` +
    `${n.src ? ` defined at ${n.src.file}:${n.src.line}` : ''}. Inputs: ${ins.map((x) => `${x.pin}←${x.net}`).join(', ') || 'none'}. Outputs: ${outs.map((x) => `${x.pin}→${x.net}`).join(', ') || 'none'}.`;
}
async function askAgent(n) {
  try {
    await app.sendMessage({ role: 'user', content: [{ type: 'text', text: `Explain this part of my RTL and how it works: ${describeForAgent(n)}` }] });
    hint('Sent to the conversation');
  } catch (e) { hint('Could not send: ' + e.message); }
}
async function addContext(n) {
  try {
    await app.updateModelContext({ content: [{ type: 'text', text: describeForAgent(n), _meta: { 'com.google.antigravity/ui': { label: `RTL: ${nameOf(n)}` } } }] });
    hint('Attached to your next message');
  } catch (e) { hint('Could not attach: ' + e.message); }
}

// ------------------------------------------------------------------ search
$('#search').addEventListener('input', () => doSearch());
$('#search').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && S.matches.length) {
    S.matchIdx = (S.matchIdx + 1) % S.matches.length;
    const p = S.layout.pos.get(S.matches[S.matchIdx]);
    if (p) fitTo({ x: p.x - 60, y: p.y - 60, w: p.w + 120, h: p.h + 120 }, 20, true, 2.5);
    select(S.matches[S.matchIdx]);
  } else if (ev.key === 'Escape') { ev.target.value = ''; doSearch(); }
});
function doSearch() {
  const q = $('#search').value.trim().toLowerCase();
  document.querySelectorAll('.node.match').forEach((g) => g.classList.remove('match'));
  S.matches = []; S.matchIdx = -1;
  if (!q || !S.view?.nodes) return;
  for (const n of S.view.nodes) {
    const hay = `${n.label || ''} ${n.type || ''} ${(n.pinsIn || []).map((p) => p.name).join(' ')} ${(n.pinsOut || []).map((p) => p.name).join(' ')}`.toLowerCase();
    if (hay.includes(q)) S.matches.push(n.id);
  }
  for (const id of S.matches) document.querySelector(`.node[data-id="${CSS.escape(id)}"]`)?.classList.add('match');
  hint(`${S.matches.length} match${S.matches.length === 1 ? '' : 'es'} — Enter to step`, 1200);
}

// ------------------------------------------------------------------ loading
function handleLoad(sc) {
  if (sc.recent) S.recent = sc.recent;
  if (sc.error) {
    showOverlay(`<div class="msg"><h3>Elaboration failed</h3><p>${esc(sc.error)}</p>${recentHtml()}</div>`);
    wireRecent();
    return;
  }
  if (sc.empty || !sc.summary) { welcome(); return; }
  S.design = sc;
  S.cache.clear();
  if (sc.view) S.cache.set(JSON.stringify([sc.view.module, sc.view.level, null]), sc.view);
  $('#pathInput').value = sc.path;
  const sel = $('#topSel');
  const cands = [...new Set([sc.top, ...(sc.candidates || [])])];
  sel.innerHTML = `<option value="">auto top</option>` + cands.map((m) => `<option value="${esc(m)}"${sc.options?.top === m ? ' selected' : ''}>${esc(m)}</option>`).join('');
  $('#reloadBtn').disabled = false;
  const v = sc.view;
  S.stack = [{ module: v.module, level: v.level, title: v.module, inst: undefined }];
  if (v.module !== sc.top) S.stack[0].title = v.module;
  if (sc.warnings?.length) setTimeout(() => hint(`${sc.warnings.length} note(s): ${sc.warnings[0]}`, 4000), 400);
  show({});
}
function recentHtml() {
  const r = (S.recent || []).slice(0, 6);
  if (!r.length) return '';
  return `<p style="margin-top:12px"><b>Recent</b></p><div class="recent">${r.map((x) => `<div data-p="${esc(x.path)}" data-t="${esc(x.top || '')}">${esc(x.path)}${x.top ? ` <span style="color:var(--fg3)">(${esc(x.top)})</span>` : ''}</div>`).join('')}</div>`;
}
function wireRecent() {
  document.querySelectorAll('#overlay .recent div').forEach((d) => (d.onclick = () => { $('#pathInput').value = d.dataset.p; load({ top: d.dataset.t || undefined }); }));
}
function welcome() {
  showOverlay(`<div class="msg"><h3>Visualize RTL</h3><p>Enter the path to a Verilog/SystemVerilog file, a directory, or a <code>.f</code> filelist above and press <b>Load</b>.</p><p>You start at <b>block level</b> (sub-modules and logic clouds). Scroll-zoom or double-click a block to dive in: module → RTL operators → individual gates. Zoom out to climb back up.</p>${recentHtml()}</div>`);
  wireRecent();
}
async function load({ reload = false, top } = {}) {
  const p = $('#pathInput').value.trim();
  if (!p) { $('#pathInput').focus(); return; }
  const t = top !== undefined ? top : $('#topSel').value || undefined;
  showOverlay(`<div class="msg"><span class="spinner"></span>Elaborating <b>${esc(p)}</b> with Yosys…</div>`);
  $('#loadBtn').disabled = true;
  try {
    const sc = await callTool('rtl_load', { path: p, top: t, reload });
    handleLoad(sc);
  } catch (e) {
    showOverlay(`<div class="msg"><h3>Elaboration failed</h3><p style="white-space:pre-wrap">${esc(e.message || e)}</p>${recentHtml()}</div>`);
    wireRecent();
  } finally { $('#loadBtn').disabled = false; }
}
$('#loadBtn').onclick = () => load({});
$('#reloadBtn').onclick = () => load({ reload: true });
$('#pathInput').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') load({}); });
$('#topSel').addEventListener('change', () => { if (S.design) load({}); });

// ------------------------------------------------------------------ boot (static web app)
const exSel = $('#exampleSel');
for (const name of Object.keys(EXAMPLES)) {
  const opt = document.createElement('option');
  opt.value = name;
  opt.textContent = name;
  exSel.appendChild(opt);
}
exSel.onchange = async () => {
  const name = exSel.value;
  if (!EXAMPLES[name]) return;
  setFiles(EXAMPLES[name]);
  $('#pathInput').value = name;
  await load({ top: '' });
};
$('#fileInput').onchange = async (ev) => {
  const files = [...(ev.target.files || [])];
  if (!files.length) return;
  const obj = {};
  for (const f of files) obj[f.name] = await f.text();
  setFiles(obj);
  $('#pathInput').value = files.map((f) => f.name).join(', ');
  ev.target.value = '';
  await load({ top: '' });
};
$('#dirInput').onchange = async (ev) => {
  const RTL_EXT = /\.(v|sv|vh|svh|vlog|verilog)$/i;
  const files = [...(ev.target.files || [])].filter((f) => RTL_EXT.test(f.name));
  if (!files.length) {
    showOverlay('<div class="msg"><h3>No RTL files found</h3><p>The selected folder contains no <code>.v</code>/<code>.sv</code>/<code>.vh</code>/<code>.svh</code> files.</p></div>');
    ev.target.value = '';
    return;
  }
  const obj = {};
  for (const f of files) obj[f.webkitRelativePath || f.name] = await f.text();
  const rootName = (files[0].webkitRelativePath || '').split('/')[0] || 'folder';
  setFiles(obj);
  $('#pathInput').value = `${rootName} (${files.length} files)`;
  ev.target.value = '';
  await load({ top: '' });
};
$('#pasteBtn').onclick = () => {
  const cur = getFiles();
  const first = Object.keys(cur)[0] || 'design.sv';
  $('#pasteFilename').value = first;
  $('#pasteArea').value = cur[first] || '';
  $('#pasteModal').style.display = 'flex';
};
$('#pasteCancel').onclick = () => { $('#pasteModal').style.display = 'none'; };
$('#pasteLoad').onclick = async () => {
  const fn = $('#pasteFilename').value.trim() || 'design.sv';
  const code = $('#pasteArea').value;
  setFiles({ [fn]: code });
  $('#pathInput').value = fn;
  $('#pasteModal').style.display = 'none';
  await load({ top: '' });
};
async function fetchFromUrl(rawUrl, { includeTb = false, token = '' } = {}) {
  const url = rawUrl.trim();
  if (!url) throw new Error('Enter a GitHub or raw source URL.');

  const TB_RE = /(^|[_\-.])(tb|testbench|test|tests|bench|sim)([_\-.]|$)|^tb|_tb$/i;
  const RTL_EXT = /\.(v|sv|vh|svh|vlog|verilog)$/i;
  const MAX_URL_FILES = 150;
  const apiHeaders = token ? { Authorization: `Bearer ${token.trim()}` } : {};

  // Case 1: GitHub single file URL (blob)
  const blobMatch = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/.exec(url);
  if (blobMatch) {
    const [, owner, repo, ref, filePath] = blobMatch;
    const raw = `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${filePath}`;
    const res = await fetch(raw);
    if (!res.ok) throw new Error(`Failed to fetch file (${res.status}). Make sure the repository is public.`);
    const name = filePath.split('/').pop();
    return { files: { [name]: await res.text() }, label: `${owner}/${repo}/${filePath}` };
  }

  // Case 2: GitHub repo or folder URL
  const repoMatch = /^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/tree\/([^/]+)(?:\/(.*))?)?\/?$/.exec(url);
  if (repoMatch) {
    const [, owner, repo, branchArg, subPath = ''] = repoMatch;
    let ref = branchArg;
    if (!ref) {
      const infoRes = await fetch(`https://api.github.com/repos/${owner}/${repo}`, { headers: apiHeaders });
      if (!infoRes.ok) throw new Error(`GitHub repo lookup failed (${infoRes.status}). Make sure the repo is public (or add a GitHub token).`);
      const info = await infoRes.json();
      ref = info.default_branch || 'main';
    }
    const treeRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`, { headers: apiHeaders });
    if (!treeRes.ok) throw new Error(`Failed to list repo files (${treeRes.status}).`);
    const treeData = await treeRes.json();
    const prefix = subPath ? subPath.replace(/\/+$/, '') + '/' : '';
    let candidates = (treeData.tree || [])
      .filter((e) => e.type === 'blob' && RTL_EXT.test(e.path) && (!prefix || e.path.startsWith(prefix)));
    if (!includeTb) {
      candidates = candidates.filter((e) => !TB_RE.test(e.path.split('/').pop().replace(/\.[^.]+$/, '')));
    }
    // When loading a repo root (no subfolder specified), prefer rtl/ or src/ over boards/sim/verif/examples
    if (!prefix) {
      const rtlDir = candidates.filter((e) => /^(rtl|src|hdl)\//i.test(e.path));
      if (rtlDir.length) {
        candidates = rtlDir;
      } else {
        const filtered = candidates.filter((e) => !/^(boards?|sim|verif|verification|tb|tests?|bench|examples?|fpga|syn)\//i.test(e.path));
        if (filtered.length) candidates = filtered;
      }
    }
    const totalFound = candidates.length;
    candidates = candidates.slice(0, MAX_URL_FILES);
    if (!candidates.length) throw new Error('No .v/.sv RTL files found at that GitHub path.');

    const truncNote = totalFound > MAX_URL_FILES ? ` (first ${MAX_URL_FILES} of ${totalFound}; point at a subfolder URL for better results)` : '';
    showOverlay(`<div class="msg"><span class="spinner"></span>Downloading ${candidates.length} file(s) from <b>${esc(owner)}/${esc(repo)}</b>${esc(truncNote)}…</div>`);
    const files = {};
    await Promise.all(candidates.map(async (entry) => {
      const r = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${entry.path}`);
      if (!r.ok) throw new Error(`Failed to fetch ${entry.path} (${r.status})`);
      files[entry.path] = await r.text();
    }));
    return { files, label: `${owner}/${repo}${subPath ? '/' + subPath : ''}` };
  }

  // Case 3: Direct raw file URL
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch URL (${res.status}).`);
  const name = url.split('?')[0].split('/').pop() || 'design.sv';
  return { files: { [name]: await res.text() }, label: name };
}

$('#urlBtn').onclick = () => {
  $('#urlError').style.display = 'none';
  $('#urlModal').style.display = 'flex';
  $('#urlInput').focus();
};
$('#urlCancel').onclick = () => { $('#urlModal').style.display = 'none'; };
$('#urlInput').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') $('#urlLoad').click(); });
$('#urlLoad').onclick = async () => {
  const errEl = $('#urlError');
  errEl.style.display = 'none';
  $('#urlLoad').disabled = true;
  try {
    const { files, label } = await fetchFromUrl($('#urlInput').value, {
      includeTb: $('#urlIncludeTb').checked,
      token: $('#urlToken').value,
    });
    setFiles(files);
    $('#pathInput').value = label;
    $('#urlModal').style.display = 'none';
    await load({ top: '' });
  } catch (e) {
    showOverlay('');
    errEl.textContent = String(e?.message || e);
    errEl.style.display = 'block';
  } finally {
    $('#urlLoad').disabled = false;
  }
};

$('#themeBtn').onclick = () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  localStorage.setItem('rtlviz-theme', next);
  applyCtx({ theme: next });
};
(async () => {
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  applyCtx(app.getHostContext());
  const q = new URLSearchParams(location.search);
  const urlParam = q.get('url');
  if (urlParam) {
    $('#urlInput').value = urlParam;
    try {
      const { files, label } = await fetchFromUrl(urlParam, { includeTb: q.get('tb') === '1' });
      setFiles(files);
      $('#pathInput').value = label;
      await load({ top: q.get('top') || '' });
      return;
    } catch (e) {
      showOverlay(`<div class="msg"><h3>Failed to load URL</h3><p style="white-space:pre-wrap">${esc(e?.message || e)}</p></div>`);
      return;
    }
  }
  setFiles(EXAMPLES[exSel.value]);
  await load({ top: '' });
})();
