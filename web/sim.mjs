// Bit-accurate gate-level logic simulator for Yosys `gate.json` netlists.
// Pure ES module (works identically in Node MCP server and browser).
// Supports hierarchical sub-module flattening, all Yosys $_* combinational gates,
// and positive/negative-edge DFFs with optional enable/reset.

const bNot = (a) => (a === '0' ? '1' : a === '1' ? '0' : 'x');
const bAnd = (a, b) => (a === '0' || b === '0' ? '0' : a === '1' && b === '1' ? '1' : 'x');
const bOr = (a, b) => (a === '1' || b === '1' ? '1' : a === '0' && b === '0' ? '0' : 'x');
const bXor = (a, b) => (a === '0' || a === '1') && (b === '0' || b === '1') ? (a === b ? '0' : '1') : 'x';
const bMux = (a, b, s) => (s === '0' ? a : s === '1' ? b : a === b ? a : 'x');

function evalCombCell(type, getBit) {
  const A = getBit('A'), B = getBit('B'), C = getBit('C'), D = getBit('D');
  const S = getBit('S'), T = getBit('T'), U = getBit('U'), E = getBit('E');
  switch (type) {
    case '$_BUF_': return A;
    case '$_NOT_': return bNot(A);
    case '$_AND_': return bAnd(A, B);
    case '$_NAND_': return bNot(bAnd(A, B));
    case '$_OR_': return bOr(A, B);
    case '$_NOR_': return bNot(bOr(A, B));
    case '$_XOR_': return bXor(A, B);
    case '$_XNOR_': return bNot(bXor(A, B));
    case '$_ANDNOT_': return bAnd(A, bNot(B));
    case '$_ORNOT_': return bOr(A, bNot(B));
    case '$_MUX_': return bMux(A, B, S);
    case '$_NMUX_': return bNot(bMux(A, B, S));
    case '$_MUX4_': return bMux(bMux(A, B, S), bMux(C, D, S), T);
    case '$_MUX8_': {
      const m0 = bMux(bMux(A, B, S), bMux(C, D, S), T);
      const m1 = bMux(bMux(getBit('E'), getBit('F'), S), bMux(getBit('G'), getBit('H'), S), T);
      return bMux(m0, m1, U);
    }
    case '$_AOI3_': return bNot(bOr(bAnd(A, B), C));
    case '$_OAI3_': return bNot(bAnd(bOr(A, B), C));
    case '$_AOI4_': return bNot(bOr(bAnd(A, B), bAnd(C, D)));
    case '$_OAI4_': return bNot(bAnd(bOr(A, B), bOr(C, D)));
    case '$_TBUF_': return E === '1' ? A : E === '0' ? 'z' : 'x';
    default: return 'x';
  }
}

function parseDffSpec(type) {
  if (!/^\$_(?:S?A?DFFE?|ALDFF|DFFSR)/.test(type)) return null;
  const clkNeg = /_(N|NP|NN|N[01]|N[PN][01])_$/.test(type) || /DFF[A-Z]*_N/.test(type);
  const hasEn = /DFFE/.test(type);
  const hasArst = /ADFF/.test(type);
  const hasSrst = /SDFF/.test(type);
  const rstNeg = /(ADFF|SDFF)E?_[PN]N/.test(type);
  const rstVal = /1[PN]?_$/.test(type) ? '1' : '0';
  const enNeg = /DFFE_[PN](?:[PN][01])?N_$/.test(type);
  return { clkNeg, hasEn, hasArst, hasSrst, rstNeg, rstVal, enNeg };
}

/** Flatten a Yosys gate.json module into a single bit-indexed netlist. */
function flattenGateModule(gateDesign, topName) {
  const topMod = gateDesign?.modules?.[topName];
  if (!topMod) throw new Error(`Gate module '${topName}' not found.`);

  let nextNet = 2; // 0='0', 1='1' conceptually; we allocate integers >= 2
  const combCells = []; // { type, inMap: {pin: net}, outNet }
  const seqCells = []; // { type, spec, D, C, E, R, Q }

  const mapBit = (b, localMap) => {
    if (typeof b !== 'number') return b; // '0' | '1' | 'x' | 'z'
    if (!localMap.has(b)) localMap.set(b, nextNet++);
    return localMap.get(b);
  };

  const instantiate = (modName, portBinding, depth) => {
    if (depth > 24) return;
    const mod = gateDesign.modules[modName];
    if (!mod) return;
    const localMap = new Map();
    if (portBinding) {
      for (const [pname, extBits] of Object.entries(portBinding)) {
        const mp = mod.ports?.[pname];
        if (!mp) continue;
        mp.bits.forEach((b, i) => {
          if (typeof b === 'number' && i < extBits.length) {
            localMap.set(b, extBits[i]);
          }
        });
      }
    }
    for (const [, cell] of Object.entries(mod.cells || {})) {
      if (gateDesign.modules[cell.type]) {
        const subBind = {};
        for (const [pin, bits] of Object.entries(cell.connections || {})) {
          subBind[pin] = bits.map((b) => mapBit(b, localMap));
        }
        instantiate(cell.type, subBind, depth + 1);
      } else if (cell.type.startsWith('$_')) {
        const spec = parseDffSpec(cell.type);
        if (spec) {
          const getOne = (pin) => {
            const arr = cell.connections?.[pin];
            return arr && arr.length ? mapBit(arr[0], localMap) : '0';
          };
          seqCells.push({
            type: cell.type,
            spec,
            D: getOne('D'),
            C: getOne('C'),
            E: spec.hasEn ? getOne('E') : '1',
            R: spec.hasArst || spec.hasSrst ? getOne('R') : '0',
            Q: getOne('Q'),
          });
        } else {
          const inMap = {};
          let outNet = null;
          for (const [pin, bits] of Object.entries(cell.connections || {})) {
            const mapped = bits.length ? mapBit(bits[0], localMap) : 'x';
            if (pin === 'Y' || pin === 'Q' || pin === 'O') outNet = mapped;
            else inMap[pin] = mapped;
          }
          if (typeof outNet === 'number') combCells.push({ type: cell.type, inMap, outNet });
        }
      }
    }
    return localMap;
  };

  const topMap = instantiate(topName, null, 0);
  const ports = [];
  for (const [pname, p] of Object.entries(topMod.ports || {})) {
    ports.push({
      name: pname,
      dir: p.direction,
      width: p.bits.length,
      nets: p.bits.map((b) => mapBit(b, topMap)),
    });
  }

  // Topological order of combinational cells for single-pass evaluation
  const driverOf = new Map();
  combCells.forEach((c, idx) => driverOf.set(c.outNet, idx));
  const visited = new Uint8Array(combCells.length);
  const topo = [];
  const visit = (idx) => {
    if (visited[idx]) return;
    visited[idx] = 1;
    const c = combCells[idx];
    for (const net of Object.values(c.inMap)) {
      if (typeof net === 'number' && driverOf.has(net)) visit(driverOf.get(net));
    }
    visited[idx] = 2;
    topo.push(c);
  };
  for (let i = 0; i < combCells.length; i++) visit(i);

  return { ports, combCells: topo, seqCells, netCount: nextNet };
}

function intToBits(val, width) {
  let n = typeof val === 'bigint' ? val : BigInt(val || 0);
  const mask = (1n << BigInt(width)) - 1n;
  n = n & mask;
  const bits = [];
  for (let i = 0; i < width; i++) bits.push(((n >> BigInt(i)) & 1n) === 1n ? '1' : '0');
  return bits;
}

function bitsToStr(bits) {
  // MSB first
  return bits.slice().reverse().join('');
}

/** Generate default test vectors for a module's input ports. */
export function buildDefaultVectors(ports, { mode = 'mixed', cycles = 16 } = {}) {
  const inputs = ports.filter((p) => p.dir === 'input' || p.dir === 'inout');
  const clkRe = /(^|_)(clk|clock|ck)($|_|\d)/i;
  const rstRe = /(^|_)(rst|reset|arst|srst)($|_|\d)/i;
  const rstNRe = /(^|_)(rst_?n|reset_?n|nrst)($|_|\d)/i;
  const vectors = [];

  // Deterministic PRNG (xorshift32) for reproducible waveforms
  let seed = 0x13572468;
  const rand = () => {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    return seed >>> 0;
  };

  for (let cyc = 0; cyc < cycles; cyc++) {
    const vec = {};
    for (const p of inputs) {
      if (clkRe.test(p.name)) {
        vec[p.name] = cyc % 2;
        continue;
      }
      if (rstNRe.test(p.name)) {
        vec[p.name] = cyc < 2 ? 0 : 1;
        continue;
      }
      if (rstRe.test(p.name)) {
        vec[p.name] = cyc < 2 ? 1 : 0;
        continue;
      }
      const w = p.width;
      const maxVal = w >= 31 ? 0x7fffffff : (1 << w) - 1;
      if (mode === 'counter') {
        vec[p.name] = cyc & maxVal;
      } else if (mode === 'edge') {
        const edges = [0, 1, maxVal, maxVal >> 1, (maxVal >> 1) + 1, 0x55555555 & maxVal, 0xaaaaaaaa & maxVal, 2, 3, maxVal - 1];
        vec[p.name] = edges[cyc % edges.length];
      } else {
        // mixed: first 4 edge cases, then deterministic pseudo-random
        if (cyc === 0) vec[p.name] = 0;
        else if (cyc === 1) vec[p.name] = 1;
        else if (cyc === 2) vec[p.name] = maxVal;
        else if (cyc === 3) vec[p.name] = maxVal >> 1;
        else {
          let v = 0n;
          for (let b = 0; b < w; b += 16) v |= BigInt(rand() & 0xffff) << BigInt(b);
          vec[p.name] = v & ((1n << BigInt(w)) - 1n);
        }
      }
    }
    vectors.push(vec);
  }
  return vectors;
}

/** Run gate-level simulation and return VCD-compatible waveform data. */
export function simulateGateNetlist(gateDesign, modName, { vectors = null, mode = 'mixed', cycles = 16, stepNs = 10 } = {}) {
  const flat = flattenGateModule(gateDesign, modName);
  const vecs = vectors && vectors.length ? vectors : buildDefaultVectors(flat.ports, { mode, cycles });
  const vals = new Array(flat.netCount).fill('0');
  const getV = (ref) => (typeof ref === 'number' ? vals[ref] : ref);

  // Track previous clock state for edge detection on sequential cells
  const prevClk = flat.seqCells.map(() => '0');
  const qState = flat.seqCells.map((s) => s.spec.rstVal || '0');

  const signals = flat.ports.map((p) => ({
    id: p.name,
    name: p.name,
    scope: modName,
    dir: p.dir,
    width: p.width,
    changes: [],
  }));

  const evalComb = () => {
    // 2 passes settle any out-of-order edge while staying fast
    for (let pass = 0; pass < 2; pass++) {
      for (const c of flat.combCells) {
        vals[c.outNet] = evalCombCell(c.type, (pin) => getV(c.inMap[pin] ?? 'x'));
      }
    }
  };

  vecs.forEach((vec, idx) => {
    const t = idx * stepNs;
    // Drive sequential outputs
    flat.seqCells.forEach((s, i) => { if (typeof s.Q === 'number') vals[s.Q] = qState[i]; });

    // Apply input vector
    for (const p of flat.ports) {
      if (p.dir !== 'input' && p.dir !== 'inout') continue;
      const raw = vec[p.name] ?? 0;
      const bits = typeof raw === 'string' && /^[01xz]+$/i.test(raw)
        ? raw.padStart(p.width, '0').slice(-p.width).split('').reverse()
        : intToBits(raw, p.width);
      p.nets.forEach((net, bi) => { if (typeof net === 'number') vals[net] = bits[bi] || '0'; });
    }

    evalComb();

    // Update sequential cells on clock edge / async reset
    flat.seqCells.forEach((s, i) => {
      const clk = getV(s.C);
      const rst = getV(s.R);
      const en = getV(s.E);
      const rstActive = (s.spec.hasArst || s.spec.hasSrst) && (s.spec.rstNeg ? rst === '0' : rst === '1');
      const enActive = !s.spec.hasEn || (s.spec.enNeg ? en === '0' : en === '1');
      const edge = s.spec.clkNeg ? (prevClk[i] === '1' && clk === '0') : (prevClk[i] === '0' && clk === '1');
      if (s.spec.hasArst && rstActive) {
        qState[i] = s.spec.rstVal;
      } else if (edge) {
        if (s.spec.hasSrst && rstActive) qState[i] = s.spec.rstVal;
        else if (enActive) qState[i] = getV(s.D);
      }
      prevClk[i] = clk;
      if (typeof s.Q === 'number') vals[s.Q] = qState[i];
    });

    if (flat.seqCells.length) evalComb();

    // Record port values
    flat.ports.forEach((p, pi) => {
      const bitStr = bitsToStr(p.nets.map((net) => getV(net)));
      const sig = signals[pi];
      const prev = sig.changes[sig.changes.length - 1];
      if (!prev || prev[1] !== bitStr) sig.changes.push([t, bitStr]);
    });
  });

  return {
    source: 'sim',
    title: `${modName} (live gate-level simulation)`,
    timescale: '1ns',
    endTime: vecs.length * stepNs,
    stepNs,
    gateCount: flat.combCells.length,
    flopCount: flat.seqCells.length,
    signals,
  };
}

/** Export waveform data as standard IEEE 1364 VCD text (opens in GTKWave). */
export function exportVCD(wave) {
  const lines = [
    `$date\n  ${new Date().toISOString()}\n$end`,
    `$version\n  RTL Visualizer Gate Simulator\n$end`,
    `$timescale ${wave.timescale || '1ns'} $end`,
    `$scope module ${wave.signals?.[0]?.scope || 'top'} $end`,
  ];
  const codes = wave.signals.map((_, i) => {
    let n = i, c = '';
    do { c = String.fromCharCode(33 + (n % 93)) + c; n = Math.floor(n / 93) - 1; } while (n >= 0);
    return c;
  });
  wave.signals.forEach((s, i) => {
    lines.push(`$var wire ${s.width} ${codes[i]} ${s.name}${s.width > 1 ? ` [${s.width - 1}:0]` : ''} $end`);
  });
  lines.push('$upscope $end', '$enddefinitions $end');

  // Collect all timestamps
  const byTime = new Map();
  wave.signals.forEach((s, i) => {
    for (const [t, val] of s.changes) {
      if (!byTime.has(t)) byTime.set(t, []);
      byTime.get(t).push([i, val]);
    }
  });
  const times = [...byTime.keys()].sort((a, b) => a - b);
  for (const t of times) {
    lines.push(`#${t}`);
    for (const [i, val] of byTime.get(t)) {
      const s = wave.signals[i];
      if (s.width === 1) lines.push(`${val.slice(-1)}${codes[i]}`);
      else lines.push(`b${val} ${codes[i]}`);
    }
  }
  lines.push(`#${wave.endTime || (times[times.length - 1] || 0) + 10}`);
  return lines.join('\n') + '\n';
}
