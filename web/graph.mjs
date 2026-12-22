// Turns Yosys JSON netlists into renderable schematic views at three zoom levels:
//   block : sub-module instances + connected "logic clouds" of glue logic
//   rtl   : sub-module instances + word-level RTL cells ($add, $mux, $dff ...)
//   gate  : sub-module instances + bit-level gates ($_AND_, $_DFF_P_ ...)

const MAX_NODES = 2500;

export function paramInt(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && /^[01xz]+$/i.test(v)) {
    if (/[xz]/i.test(v)) return v;
    return v.length > 52 ? v : parseInt(v, 2);
  }
  return v;
}

export function parseSrc(src, fileMap) {
  if (!src) return null;
  const first = String(src).split('|')[0];
  const m = /^(.*?):(\d+)(?:\.(\d+))?(?:-(\d+)(?:\.(\d+))?)?$/.exec(first);
  if (!m) return null;
  const file = fileMap[m[1]] || m[1];
  return { file, line: +m[2], col: m[3] ? +m[3] : 1, endLine: m[4] ? +m[4] : +m[2], key: first };
}

const srcKey = (src) => (src ? String(src).split('|')[0] : null);

function constLabel(bits) {
  // bits are LSB first; render MSB first
  const s = bits.slice().reverse().map((b) => (b === '0' || b === '1' ? b : b === 'z' ? 'z' : 'x')).join('');
  if (/^[01]+$/.test(s)) {
    if (s.length === 1) return `1'b${s}`;
    const n = BigInt('0b' + s);
    return s.length <= 4 ? `${s.length}'b${s}` : `${s.length}'h${n.toString(16)}`;
  }
  return `${s.length}'b${s}`;
}

/** Build bit -> human net name table. */
function netNames(mod) {
  const best = new Map(); // bit -> {name, idx, width, score}
  for (const [name, n] of Object.entries(mod.netnames || {})) {
    const hidden = n.hide_name || name.startsWith('$');
    const score = (hidden ? 1000 : 0) + name.length;
    n.bits.forEach((b, i) => {
      if (typeof b !== 'number') return;
      const cur = best.get(b);
      if (!cur || score < cur.score) best.set(b, { name, idx: i + (n.offset || 0), width: n.bits.length, score, hidden });
    });
  }
  return best;
}

function labelForBits(bits, names) {
  const parts = [];
  for (const b of bits) {
    if (typeof b !== 'number') { parts.push({ c: b }); continue; }
    const n = names.get(b);
    if (!n || n.hidden) { parts.push({ anon: true }); continue; }
    const last = parts[parts.length - 1];
    if (last && last.name === n.name && last.hi + 1 === n.idx) last.hi = n.idx;
    else parts.push({ name: n.name, lo: n.idx, hi: n.idx, width: n.width });
  }
  const named = parts.filter((p) => p.name);
  if (!named.length) return '';
  const fmt = (p) => (p.width === 1 ? p.name : p.lo === 0 && p.hi === p.width - 1 ? p.name : p.lo === p.hi ? `${p.name}[${p.lo}]` : `${p.name}[${p.hi}:${p.lo}]`);
  if (parts.length === 1) return fmt(parts[0]);
  if (named.length <= 3) return `{${parts.map((p) => (p.name ? fmt(p) : p.c !== undefined ? p.c : '…')).reverse().join(',')}}`;
  return `${fmt(named[named.length - 1])}…`;
}

function cellPinDirs(cell, design) {
  const dirs = { ...(cell.port_directions || {}) };
  const sub = design.modules[cell.type];
  if (sub) for (const [p, d] of Object.entries(sub.ports)) dirs[p] = d.direction;
  for (const p of Object.keys(cell.connections)) {
    if (!dirs[p]) dirs[p] = /^(Y|Q|O|OUT|Z|DOUT|RD_DATA)$/i.test(p) ? 'output' : 'input';
  }
  return dirs;
}

// Order pins sensibly: data first, then control
const PIN_ORDER = ['A', 'B', 'C', 'D', 'S', 'EN', 'E', 'CLK', 'C', 'ARST', 'SRST', 'R', 'SET', 'CLR', 'AD', 'ALOAD'];
function pinSort(a, b) {
  const ia = PIN_ORDER.indexOf(a), ib = PIN_ORDER.indexOf(b);
  if (ia >= 0 || ib >= 0) return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  return 0;
}

/** Generic graph from a module: every cell is a node. */
function rawGraph(modName, design, fileMap, kindForCell) {
  const mod = design.modules[modName];
  if (!mod) throw new Error(`Unknown module ${modName}`);
  const names = netNames(mod);
  const nodes = new Map();
  const drivers = new Map(); // bit -> {node, pin}
  const sinks = []; // {node, pin, bits}

  for (const [pname, p] of Object.entries(mod.ports)) {
    const id = `port:${pname}`;
    const w = p.bits.length;
    if (p.direction === 'input' || p.direction === 'inout') {
      nodes.set(id, { id, kind: p.direction === 'inout' ? 'inout' : 'in', label: pname, width: w, pinsIn: [], pinsOut: [{ id: 'Y', name: pname, width: w }] });
      p.bits.forEach((b) => typeof b === 'number' && drivers.set(b, { node: id, pin: 'Y' }));
    } else {
      nodes.set(id, { id, kind: 'out', label: pname, width: w, pinsIn: [{ id: 'A', name: pname, width: w }], pinsOut: [] });
      sinks.push({ node: id, pin: 'A', bits: p.bits });
    }
  }

  for (const [cname, cell] of Object.entries(mod.cells)) {
    const id = `cell:${cname}`;
    const dirs = cellPinDirs(cell, design);
    const isInst = !!design.modules[cell.type] || !cell.type.startsWith('$');
    const params = {};
    for (const [k, v] of Object.entries(cell.parameters || {})) params[k] = paramInt(v);
    const pinsIn = [], pinsOut = [];
    for (const pin of Object.keys(cell.connections).sort(pinSort)) {
      const bits = cell.connections[pin];
      const pd = { id: pin, name: pin, width: bits.length };
      if (dirs[pin] === 'output') {
        pinsOut.push(pd);
        bits.forEach((b) => typeof b === 'number' && drivers.set(b, { node: id, pin }));
      } else {
        pinsIn.push(pd);
        sinks.push({ node: id, pin, bits });
        if (dirs[pin] === 'inout') bits.forEach((b) => typeof b === 'number' && !drivers.has(b) && drivers.set(b, { node: id, pin }));
      }
    }
    const pretty = cname.startsWith('$') ? '' : cname;
    nodes.set(id, {
      id,
      kind: isInst ? 'inst' : kindForCell,
      type: cell.type,
      label: pretty,
      module: isInst && design.modules[cell.type] ? cell.type : undefined,
      blackbox: isInst && !design.modules[cell.type] ? true : undefined,
      params,
      width: paramInt(cell.parameters?.Y_WIDTH) || paramInt(cell.parameters?.WIDTH) || undefined,
      src: parseSrc(cell.attributes?.src, fileMap),
      srcKey: srcKey(cell.attributes?.src),
      pinsIn,
      pinsOut,
    });
  }

  // Edges grouped by (driver pin -> sink pin)
  const edges = new Map();
  let constN = 0;
  for (const s of sinks) {
    const groups = new Map();
    const consts = [];
    s.bits.forEach((b, i) => {
      if (typeof b !== 'number') { consts.push(b); return; }
      const d = drivers.get(b);
      if (!d) { consts.push('x'); return; }
      const k = `${d.node}\u0000${d.pin}`;
      if (!groups.has(k)) groups.set(k, { d, bits: [] });
      groups.get(k).bits.push(b);
    });
    if (consts.length) {
      const id = `const:${constN++}`;
      const allSame = consts.length === s.bits.length;
      const label = allSame ? constLabel(s.bits) : consts.every((c) => c === '0') ? "0" : consts.every((c) => c === '1') ? "1" : constLabel(consts);
      nodes.set(id, { id, kind: 'const', label, width: consts.length, pinsIn: [], pinsOut: [{ id: 'Y', name: '', width: consts.length }], owner: s.node });
      edges.set(`${id}>${s.node}.${s.pin}`, { id: `${id}>${s.node}.${s.pin}`, src: id, srcPin: 'Y', dst: s.node, dstPin: s.pin, width: consts.length, label: '' });
    }
    for (const { d, bits } of groups.values()) {
      const id = `${d.node}.${d.pin}>${s.node}.${s.pin}`;
      edges.set(id, { id, src: d.node, srcPin: d.pin, dst: s.node, dstPin: s.pin, width: bits.length, label: labelForBits(bits, names), bits });
    }
  }
  return { nodes, edges: [...edges.values()], mod };
}

const SEQ_RE = /dff|dlatch|\$mem|\$sr\b|_SR_|_DLATCH|_FF_/i;

/** Collapse non-instance cells into connected "logic clouds". */
function toBlock(g) {
  const isLogic = (n) => n.kind === 'cell';
  const parent = new Map();
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent.set(a, b); };
  for (const n of g.nodes.values()) if (isLogic(n)) parent.set(n.id, n.id);
  for (const e of g.edges) if (parent.has(e.src) && parent.has(e.dst)) union(e.src, e.dst);
  // constants owned by logic belong to the same cloud
  const groupOf = new Map();
  for (const n of g.nodes.values()) {
    if (isLogic(n)) groupOf.set(n.id, find(n.id));
    else if (n.kind === 'const' && parent.has(n.owner)) groupOf.set(n.id, find(n.owner));
  }
  const clouds = new Map();
  for (const [id, root] of groupOf) {
    if (!clouds.has(root)) clouds.set(root, { members: [], types: {} });
    const c = clouds.get(root);
    const n = g.nodes.get(id);
    if (n.kind === 'cell') { c.members.push(id); c.types[n.type] = (c.types[n.type] || 0) + 1; }
  }
  const cloudId = new Map();
  let k = 0;
  const out = new Map();
  for (const n of g.nodes.values()) if (!groupOf.has(n.id)) out.set(n.id, n);
  // name clouds by the outputs they drive later; create nodes now
  for (const [root, c] of clouds) {
    const id = `cloud:${k++}`;
    cloudId.set(root, id);
    const seq = Object.keys(c.types).some((t) => SEQ_RE.test(t));
    const srcLines = c.members.map((m) => g.nodes.get(m).src).filter(Boolean);
    out.set(id, {
      id, kind: 'cloud', label: seq ? 'sequential logic' : 'combinational logic', seq,
      members: c.members.map((m) => m.slice(5)), types: c.types, count: c.members.length,
      src: srcLines.sort((a, b) => a.line - b.line)[0] || null,
      pinsIn: [], pinsOut: [],
    });
  }
  const mapNode = (id) => (groupOf.has(id) ? cloudId.get(groupOf.get(id)) : id);
  const edges = new Map();
  const pinSeen = new Map();
  const addPin = (node, list, pid, name, width) => {
    const key = `${node.id}|${list}|${pid}`;
    if (pinSeen.has(key)) { const p = pinSeen.get(key); p.width = Math.max(p.width, width); return; }
    const p = { id: pid, name, width };
    pinSeen.set(key, p);
    node[list].push(p);
  };
  for (const e of g.edges) {
    const s = mapNode(e.src), d = mapNode(e.dst);
    if (s === d && s.startsWith('cloud:')) continue;
    let srcPin = e.srcPin, dstPin = e.dstPin;
    const sn = out.get(s), dn = out.get(d);
    if (s.startsWith('cloud:')) { srcPin = `o:${e.label || e.src + '.' + e.srcPin}`; addPin(sn, 'pinsOut', srcPin, e.label, e.width); }
    if (d.startsWith('cloud:')) {
      if (e.src.startsWith('const:')) continue;
      dstPin = `i:${e.label || e.src + '.' + e.srcPin}`; addPin(dn, 'pinsIn', dstPin, e.label, e.width);
    }
    const id = `${s}.${srcPin}>${d}.${dstPin}`;
    if (edges.has(id)) { edges.get(id).width = Math.max(edges.get(id).width, e.width); continue; }
    edges.set(id, { ...e, id, src: s, srcPin, dst: d, dstPin });
  }
  // drop orphan consts that fed into clouds (absorbed)
  for (const n of [...out.values()]) if (n.kind === 'const' && groupOf.has(n.id)) out.delete(n.id);
  // Name clouds after the outputs they drive, if short
  for (const n of out.values()) {
    if (n.kind !== 'cloud') continue;
    const outs = n.pinsOut.map((p) => p.name).filter(Boolean);
    if (outs.length && outs.length <= 2) n.sub = `→ ${outs.join(', ')}`;
  }
  return { nodes: out, edges: [...edges.values()] };
}

/** Keep only the given node ids; replace outside connections with stub pins. */
function focusGraph(g, keep) {
  const nodes = new Map();
  for (const id of keep) if (g.nodes.has(id)) nodes.set(id, g.nodes.get(id));
  for (const n of g.nodes.values()) if (n.kind === 'const' && keep.has(n.owner)) nodes.set(n.id, n);
  const edges = [];
  const stubs = new Map();
  const stub = (kind, key, label, width) => {
    const id = `stub:${kind}:${key}`;
    if (!stubs.has(id)) {
      const n = { id, kind: kind === 'in' ? 'stub_in' : 'stub_out', label: label || '…', width, pinsIn: kind === 'out' ? [{ id: 'A', name: '', width }] : [], pinsOut: kind === 'in' ? [{ id: 'Y', name: '', width }] : [] };
      stubs.set(id, n); nodes.set(id, n);
    }
    return id;
  };
  for (const e of g.edges) {
    const si = nodes.has(e.src), di = nodes.has(e.dst);
    if (si && di) edges.push(e);
    else if (!si && di) {
      const srcN = g.nodes.get(e.src);
      const lbl = e.label || (srcN.kind === 'in' ? srcN.label : srcN.label || srcN.type || '');
      const id = stub('in', `${e.src}.${e.srcPin}`, lbl, e.width);
      edges.push({ ...e, id: `${id}>${e.dst}.${e.dstPin}`, src: id, srcPin: 'Y' });
    } else if (si && !di) {
      const dstN = g.nodes.get(e.dst);
      const lbl = e.label || (dstN.kind === 'out' ? dstN.label : dstN.kind === 'inst' ? `${dstN.label}.${e.dstPin}` : `→ ${dstN.label || String(dstN.type || '').replace(/^\$_?/, '').replace(/_$/, '')}`);
      const id = stub('out', `${e.src}.${e.srcPin}`, lbl, e.width);
      edges.push({ ...e, id: `${e.src}.${e.srcPin}>${id}`, dst: id, dstPin: 'A' });
    }
  }
  // dedupe edges
  const seen = new Set();
  return { nodes, edges: edges.filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true))) };
}

function finish(g, meta) {
  const nodes = [...g.nodes.values()].map((n) => { const { srcKey: _s, owner: _o, ...rest } = n; return rest; });
  const edges = g.edges.map(({ bits: _b, ...e }) => e);
  return { ...meta, nodes, edges, nodeCount: nodes.length, edgeCount: edges.length };
}

/** Count gates per RTL cell (by source location). */
function gatesBySrc(gateMod) {
  const m = new Map();
  for (const [name, c] of Object.entries(gateMod?.cells || {})) {
    const k = srcKey(c.attributes?.src);
    if (!k) continue;
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(`cell:${name}`);
  }
  return m;
}

export function buildView(session, { module, level = 'block', focus } = {}) {
  const { rtl, gate, fileMap } = session;
  const modName = module || session.top;
  if (!rtl.modules[modName]) throw new Error(`Module '${modName}' not found. Known: ${Object.keys(rtl.modules).join(', ')}`);
  const meta = { module: modName, level, focus: focus || null, ports: portsOf(rtl.modules[modName]) };

  if (level === 'gate') {
    const g = rawGraph(modName, gate, fileMap, 'gate');
    let gg = g;
    if (focus && focus.length) {
      const rtlMod = rtl.modules[modName];
      const keys = new Set(focus.map((c) => srcKey(rtlMod.cells[c]?.attributes?.src)).filter(Boolean));
      const keep = new Set();
      for (const n of g.nodes.values()) if ((n.kind === 'gate' || n.kind === 'inst') && keys.has(n.srcKey)) keep.add(n.id);
      // instances keep their own identity across levels
      for (const c of focus) if (g.nodes.has(`cell:${c}`)) keep.add(`cell:${c}`);
      gg = focusGraph(g, keep);
      meta.focusLabel = focus.length === 1 ? describeCell(rtlMod.cells[focus[0]], focus[0]) : `${focus.length} RTL cells`;
    }
    const cnt = [...gg.nodes.values()].filter((n) => n.kind === 'gate').length;
    meta.gateCount = cnt;
    if (gg.nodes.size > MAX_NODES) return { ...meta, tooLarge: true, nodeCount: gg.nodes.size, nodes: [], edges: [] };
    return finish(gg, meta);
  }

  const g = rawGraph(modName, rtl, fileMap, 'cell');
  // annotate each RTL cell with its gate count so the UI can show "dive" affordance
  const gb = gatesBySrc(gate.modules[modName]);
  for (const n of g.nodes.values()) if (n.kind === 'cell') n.gates = n.srcKey ? (gb.get(n.srcKey) || []).length : 0;
  if (level === 'rtl') {
    let gg = g;
    if (focus && focus.length) {
      gg = focusGraph(g, new Set(focus.map((c) => `cell:${c}`)));
      meta.focusLabel = `${focus.length} RTL cells`;
    }
    if (gg.nodes.size > MAX_NODES) return { ...meta, tooLarge: true, nodeCount: gg.nodes.size, nodes: [], edges: [] };
    return finish(gg, meta);
  }
  // block
  return finish(toBlock(g), meta);
}

function portsOf(mod) {
  return Object.entries(mod.ports).map(([name, p]) => ({ name, dir: p.direction, width: p.bits.length }));
}

export function describeCell(cell, name) {
  if (!cell) return name;
  return `${cell.type.replace(/^\$/, '')}${name.startsWith('$') ? '' : ' ' + name}`;
}

/** Hierarchy tree + per-module statistics. */
export function summarize(session) {
  const { rtl, gate, top } = session;
  const stats = {};
  for (const [name, m] of Object.entries(rtl.modules)) {
    const cells = Object.values(m.cells);
    const insts = cells.filter((c) => rtl.modules[c.type] || !c.type.startsWith('$'));
    const types = {};
    for (const c of cells) if (c.type.startsWith('$')) types[c.type] = (types[c.type] || 0) + 1;
    const gm = gate.modules[name];
    const gates = gm ? Object.values(gm.cells).filter((c) => c.type.startsWith('$_')).length : 0;
    const flops = gm ? Object.values(gm.cells).filter((c) => /DFF|DLATCH|_SR_/.test(c.type)).length : 0;
    stats[name] = {
      ports: portsOf(m),
      instances: insts.length,
      rtlCells: cells.length - insts.length,
      gates, flops, types,
      src: parseSrc(m.attributes?.src, session.fileMap),
      blackbox: !!(m.attributes?.blackbox),
    };
  }
  const build = (mod, inst, depth, seen) => {
    const node = { module: mod, instance: inst, children: [] };
    if (depth > 30 || seen.has(mod)) return node;
    const m = rtl.modules[mod];
    if (!m) return node;
    const s2 = new Set(seen); s2.add(mod);
    for (const [cname, c] of Object.entries(m.cells)) {
      if (rtl.modules[c.type]) node.children.push(build(c.type, cname, depth + 1, s2));
      else if (!c.type.startsWith('$')) node.children.push({ module: c.type, instance: cname, children: [], blackbox: true });
    }
    return node;
  };
  // total flattened gate count
  const total = (mod, seen = new Set()) => {
    if (seen.has(mod) || !stats[mod]) return 0;
    const s2 = new Set(seen); s2.add(mod);
    let t = stats[mod].gates;
    for (const c of Object.values(rtl.modules[mod].cells)) if (rtl.modules[c.type]) t += total(c.type, s2);
    return t;
  };
  return { top, tree: build(top, top, 0, new Set()), stats, totalGates: total(top), modules: Object.keys(rtl.modules) };
}

export function treeText(node, indent = '') {
  let s = `${indent}${node.instance === node.module ? prettyModule(node.module) : `${node.instance} : ${prettyModule(node.module)}`}${node.blackbox ? ' (blackbox)' : ''}\n`;
  for (const c of node.children) s += treeText(c, indent + '  ');
  return s;
}

/** "$paramod\counter\W=s32'00001000" -> "counter #(W=8)" */
export function prettyModule(name) {
  if (!name || !name.startsWith('$paramod')) return name;
  const parts = name.split('\\').slice(1);
  if (parts[0]?.startsWith('$paramod')) return name;
  const base = parts.shift();
  const ps = parts.map((p) => {
    const m = /^([^=]+)=(s?)(\d+)'([01xz]+)$/.exec(p);
    if (!m) return p;
    const bits = m[4];
    if (/[xz]/.test(bits) || bits.length > 52) return `${m[1]}=${m[3]}'b${bits}`;
    let v = parseInt(bits, 2);
    if (m[2] && bits[0] === '1') v -= 2 ** bits.length;
    return `${m[1]}=${v}`;
  });
  return `${base} #(${ps.join(', ')})`;
}
