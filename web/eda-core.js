// Industry-standard EDA Core Engines (pure JS, zero external dependencies):
//   - Open-source PDK calibration models (SKY130, GF180MCU, ASAP7, Generic)
//   - SDC (Synopsys Design Constraints) parser & OpenLane/SDC generator
//   - Structural Lint / DRC / CDC / Combinational-Loop analyzer
//   - PDK-calibrated Static Timing Analysis (STA) + OpenSTA ASCII report formatter
//   - Clock Domain Extractor for CTS

export const isSeqType = (t) => /dff|dlatch|_SR_|^\$sr$|^\$mem|_FF_|_DFF|_DLATCH/i.test(t || '');
export const isLatchType = (t) => /dlatch/i.test(t || '');
export const shortType = (t) => (t || '').replace(/^\$_?/, '').replace(/_$/, '');
const CLK_PINS = new Set(['CLK', 'C', 'E_CLK', 'RD_CLK', 'WR_CLK', 'G', 'EN_CLK']);

// ------------------------------------------------------------------ 1. Open-Source PDK Models
export const PDKS = {
  sky130: {
    id: 'sky130',
    name: 'SkyWater SKY130 (130 nm HD)',
    processNm: 130,
    vdd: 1.8,
    nand2AreaUm2: 3.75,
    dffAreaUm2: 20.0,
    fo4DelayPs: 65,
    fanoutSlopePs: 11,
    setupPs: 120,
    clkBufDelayPs: 75,
    dynUwPerGate100MHz: 0.45,
    dynUwPerFlop100MHz: 2.8,
    leakNwPerGate: 0.12,
    leakNwPerFlop: 0.55,
    metalPitchUm: 0.46,
    gdsLayers: {
      64: { name: 'nwell', color: '#475569', z: 0.0, h: 0.45 },
      65: { name: 'diff', color: '#16a34a', z: 0.5, h: 0.35 },
      66: { name: 'poly', color: '#dc2626', z: 0.9, h: 0.35 },
      67: { name: 'li1', color: '#0ea5e9', z: 1.35, h: 0.32 },
      68: { name: 'met1', color: '#3b82f6', z: 1.85, h: 0.4 },
      69: { name: 'met2', color: '#06b6d4', z: 2.55, h: 0.4 },
      70: { name: 'met3', color: '#eab308', z: 3.25, h: 0.45 },
      71: { name: 'met4', color: '#a855f7', z: 4.0, h: 0.5 },
      72: { name: 'met5', color: '#f97316', z: 4.8, h: 0.6 },
    },
  },
  gf180mcu: {
    id: 'gf180mcu',
    name: 'GlobalFoundries GF180MCU (180 nm)',
    processNm: 180,
    vdd: 3.3,
    nand2AreaUm2: 10.9,
    dffAreaUm2: 48.0,
    fo4DelayPs: 110,
    fanoutSlopePs: 18,
    setupPs: 190,
    clkBufDelayPs: 120,
    dynUwPerGate100MHz: 1.35,
    dynUwPerFlop100MHz: 8.2,
    leakNwPerGate: 0.08,
    leakNwPerFlop: 0.35,
    metalPitchUm: 0.56,
    gdsLayers: {
      21: { name: 'nwell', color: '#475569', z: 0.0, h: 0.45 },
      22: { name: 'comp', color: '#16a34a', z: 0.5, h: 0.35 },
      30: { name: 'poly2', color: '#dc2626', z: 0.9, h: 0.35 },
      34: { name: 'metal1', color: '#3b82f6', z: 1.7, h: 0.42 },
      36: { name: 'metal2', color: '#06b6d4', z: 2.45, h: 0.42 },
      42: { name: 'metal3', color: '#eab308', z: 3.2, h: 0.45 },
      46: { name: 'metal4', color: '#a855f7', z: 3.95, h: 0.5 },
      81: { name: 'metal5', color: '#f97316', z: 4.75, h: 0.6 },
    },
  },
  asap7: {
    id: 'asap7',
    name: 'ASAP7 (7 nm FinFET Predictive)',
    processNm: 7,
    vdd: 0.7,
    nand2AreaUm2: 0.058,
    dffAreaUm2: 0.24,
    fo4DelayPs: 14,
    fanoutSlopePs: 2.4,
    setupPs: 22,
    clkBufDelayPs: 18,
    dynUwPerGate100MHz: 0.04,
    dynUwPerFlop100MHz: 0.25,
    leakNwPerGate: 1.8,
    leakNwPerFlop: 7.5,
    metalPitchUm: 0.036,
    gdsLayers: {
      11: { name: 'active', color: '#16a34a', z: 0.4, h: 0.3 },
      7: { name: 'gate', color: '#dc2626', z: 0.8, h: 0.3 },
      19: { name: 'M1', color: '#3b82f6', z: 1.4, h: 0.35 },
      20: { name: 'M2', color: '#06b6d4', z: 2.0, h: 0.35 },
      30: { name: 'M3', color: '#eab308', z: 2.6, h: 0.38 },
      40: { name: 'M4', color: '#a855f7', z: 3.25, h: 0.42 },
      50: { name: 'M5', color: '#f97316', z: 3.95, h: 0.48 },
    },
  },
  generic: {
    id: 'generic',
    name: 'Generic 45 nm Educational',
    processNm: 45,
    vdd: 1.1,
    nand2AreaUm2: 0.8,
    dffAreaUm2: 4.5,
    fo4DelayPs: 32,
    fanoutSlopePs: 5.5,
    setupPs: 55,
    clkBufDelayPs: 40,
    dynUwPerGate100MHz: 0.14,
    dynUwPerFlop100MHz: 0.9,
    leakNwPerGate: 0.6,
    leakNwPerFlop: 2.4,
    metalPitchUm: 0.14,
    gdsLayers: {},
  },
};

export function getPDK(id) {
  return PDKS[id] || PDKS.sky130;
}

// ------------------------------------------------------------------ 2. SDC Parser & Generators
export function parseSDC(text) {
  const res = {
    clocks: [], // { name, periodNs, port }
    inputDelayNs: 0,
    outputDelayNs: 0,
    uncertaintyNs: 0.15,
    maxFanout: 16,
    falsePaths: 0,
    multicyclePaths: 0,
    warnings: [],
  };
  if (!text || !text.trim()) return res;
  const lines = text.replace(/\\\r?\n/g, ' ').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/#.*$/, '').trim();
    if (!line) continue;
    if (/^create_clock\b/.test(line)) {
      const pMatch = /-period\s+([0-9]*\.?[0-9]+)/.exec(line);
      const nMatch = /-name\s+([^\s\[\]]+)/.exec(line);
      const portMatch = /get_ports\s+\{?([^\}\]]+)\}?/.exec(line);
      const periodNs = pMatch ? Number(pMatch[1]) : 10;
      const port = portMatch ? portMatch[1].trim() : 'clk';
      const name = nMatch ? nMatch[1].trim() : port;
      if (Number.isFinite(periodNs) && periodNs > 0) res.clocks.push({ name, periodNs, port });
      else res.warnings.push(`Line ${i + 1}: invalid create_clock period`);
    } else if (/^set_input_delay\b/.test(line)) {
      const m = /set_input_delay\s+(?:-[a-z_]+\s+\S+\s+)*([0-9]*\.?[0-9]+)/.exec(line);
      if (m) res.inputDelayNs = Math.max(res.inputDelayNs, Number(m[1]));
    } else if (/^set_output_delay\b/.test(line)) {
      const m = /set_output_delay\s+(?:-[a-z_]+\s+\S+\s+)*([0-9]*\.?[0-9]+)/.exec(line);
      if (m) res.outputDelayNs = Math.max(res.outputDelayNs, Number(m[1]));
    } else if (/^set_clock_uncertainty\b/.test(line)) {
      const m = /set_clock_uncertainty\s+(?:-[a-z_]+\s+\S+\s+)*([0-9]*\.?[0-9]+)/.exec(line);
      if (m) res.uncertaintyNs = Number(m[1]);
    } else if (/^set_max_fanout\b/.test(line)) {
      const m = /set_max_fanout\s+([0-9]+)/.exec(line);
      if (m) res.maxFanout = Math.max(2, Number(m[1]));
    } else if (/^set_false_path\b/.test(line)) {
      res.falsePaths++;
    } else if (/^set_multicycle_path\b/.test(line)) {
      res.multicyclePaths++;
    }
  }
  return res;
}

export function generateSDC(modName, clockPort = 'clk', periodNs = 10.0) {
  const ioDelay = +(periodNs * 0.2).toFixed(2);
  const uncert = +(Math.min(0.25, periodNs * 0.025)).toFixed(3);
  return [
    `# Synopsys Design Constraints (SDC) starter for ${modName}`,
    `# Generated by RTL Visualizer`,
    ``,
    `create_clock -name ${clockPort} -period ${periodNs.toFixed(2)} [get_ports {${clockPort}}]`,
    `set_clock_uncertainty ${uncert} [get_clocks {${clockPort}}]`,
    `set_input_delay ${ioDelay} -clock ${clockPort} [all_inputs]`,
    `set_output_delay ${ioDelay} -clock ${clockPort} [all_outputs]`,
    `set_max_fanout 16 [current_design]`,
    `set_max_transition 0.75 [current_design]`,
    ``,
  ].join('\n');
}

export function generateOpenLaneConfig(modName, files = [], periodNs = 10.0, pdkId = 'sky130', utilPct = 60) {
  const pdkMap = { sky130: 'sky130A', gf180mcu: 'gf180mcuD', asap7: 'asap7', generic: 'sky130A' };
  const baseFiles = files.length ? files.map((f) => `dir::${String(f).split('/').pop()}`) : [`dir::${modName}.v`];
  return JSON.stringify(
    {
      DESIGN_NAME: modName,
      VERILOG_FILES: baseFiles,
      CLOCK_PORT: 'clk',
      CLOCK_PERIOD: periodNs,
      FP_CORE_UTIL: utilPct,
      PL_TARGET_DENSITY_PCT: Math.min(85, utilPct + 10),
      PDK: pdkMap[pdkId] || 'sky130A',
      PNR_SDC_FILE: `dir::${modName}.sdc`,
    },
    null,
    2,
  );
}

// ------------------------------------------------------------------ 3. Clock Domain Extraction
export function extractClockDomains(view, summary, modName) {
  const nodes = view?.nodes || [];
  const edges = view?.edges || [];
  const byId = new Map(nodes.map((n) => [n.id, n]));

  // Find every sequential node and inspect its clock pin driver
  const domains = new Map(); // clkKey -> { name, nodeId, posedge, negedge, sinks: [nodeId] }
  for (const n of nodes) {
    if (!n.seq && !isSeqType(n.type)) continue;
    const clkEdge = edges.find((e) => e.dst === n.id && CLK_PINS.has((e.dstPin || '').toUpperCase()));
    const srcNode = clkEdge ? byId.get(clkEdge.src) : null;
    const clkName = clkEdge?.label || srcNode?.label || (clkEdge ? clkEdge.src : '(implicit/unconnected)');
    const key = clkEdge ? `${clkEdge.src}::${clkEdge.srcPin}` : '__none__';
    if (!domains.has(key)) {
      domains.set(key, { key, name: clkName, srcNodeId: clkEdge?.src || null, posedge: 0, negedge: 0, sinks: [] });
    }
    const d = domains.get(key);
    d.sinks.push(n.id);
    const isNeg =
      (n.type && /_N[A-Z]*_|DFF_N|DFFE_N|SDFF_N|DLATCH_N/.test(n.type)) ||
      (n.params && n.params.CLK_POLARITY === 0);
    if (isNeg) d.negedge++;
    else d.posedge++;
  }

  // Fallback: check ports matching clk/clock if hierarchical block view hid leaf flops
  const modFlops = summary?.stats?.[modName]?.flops || 0;
  const clkPorts = (view?.ports || []).filter((p) => p.dir === 'input' && /(^|_)(clk|clock|ck|sck|tck)($|_|\d)/i.test(p.name));
  if (!domains.size && modFlops > 0) {
    const pName = clkPorts[0]?.name || 'clk';
    domains.set(`port:${pName}`, { key: `port:${pName}`, name: pName, srcNodeId: `port:${pName}`, posedge: modFlops, negedge: 0, sinks: [], inferredFromHierarchy: true });
  }

  return {
    domains: [...domains.values()].sort((a, b) => (b.sinks.length || b.posedge + b.negedge) - (a.sinks.length || a.posedge + a.negedge)),
    totalFlops: Math.max(modFlops, [...domains.values()].reduce((a, d) => a + d.sinks.length, 0)),
    clkPorts: clkPorts.map((p) => p.name),
  };
}

// ------------------------------------------------------------------ 4. Structural Lint / DRC / CDC Analyzer
export function analyzeDesignChecks(view, summary, modName, synthWarnings = [], { maxFanout = 16 } = {}) {
  const nodes = view?.nodes || [];
  const edges = view?.edges || [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const findings = []; // { id, severity: 'ERROR'|'WARNING'|'INFO', category, rule, message, nodeId, src }

  const outAdj = new Map();
  const inCount = new Map();
  const netLoads = new Map(); // src::srcPin -> { label, srcId, loads: [] }

  for (const e of edges) {
    if (!outAdj.has(e.src)) outAdj.set(e.src, []);
    outAdj.get(e.src).push(e);
    inCount.set(e.dst, (inCount.get(e.dst) || 0) + 1);
    const nk = `${e.src}::${e.srcPin}`;
    if (!netLoads.has(nk)) netLoads.set(nk, { label: e.label || byId.get(e.src)?.label || e.src, srcId: e.src, loads: [] });
    netLoads.get(nk).loads.push(e.dst);
  }

  // 1. Undriven / floating nets (const nodes containing 'x' or 'z')
  for (const n of nodes) {
    if (n.kind === 'const' && /[xz]/i.test(n.label || '')) {
      const dstEdge = edges.find((e) => e.src === n.id);
      const dstNode = dstEdge ? byId.get(dstEdge.dst) : null;
      findings.push({
        severity: 'ERROR',
        category: 'Lint',
        rule: 'UNDRIVEN_NET',
        message: `Undriven / X-state driver (${n.label}) feeding ${dstNode ? (dstNode.label || shortType(dstNode.type)) : 'sink'}${dstEdge ? '.' + dstEdge.dstPin : ''}`,
        nodeId: dstEdge?.dst || n.id,
        src: dstNode?.src || null,
      });
    }
  }

  // 2. Inferred latches
  for (const n of nodes) {
    if (isLatchType(n.type)) {
      findings.push({
        severity: 'WARNING',
        category: 'Lint',
        rule: 'INFERRED_LATCH',
        message: `Inferred latch ${n.label || shortType(n.type)} (${n.type}) — verify all branches assign outputs in combinational blocks`,
        nodeId: n.id,
        src: n.src || null,
      });
    }
  }

  // 3. Blackbox / unresolved sub-modules
  for (const n of nodes) {
    if (n.blackbox) {
      findings.push({
        severity: 'WARNING',
        category: 'Hierarchy',
        rule: 'BLACKBOX_INST',
        message: `Unresolved blackbox instance '${n.label}' of module '${n.type}'`,
        nodeId: n.id,
        src: n.src || null,
      });
    }
  }

  // 4. Combinational loop detection (DFS over purely combinational cells)
  const color = new Map(); // 0=unvisited, 1=visiting, 2=done
  const loopReported = new Set();
  const dfsLoop = (id, stack) => {
    color.set(id, 1);
    stack.push(id);
    for (const e of outAdj.get(id) || []) {
      const dn = byId.get(e.dst);
      if (!dn || dn.seq || isSeqType(dn.type) || dn.kind === 'out' || dn.kind === 'stub_out') continue;
      const c = color.get(e.dst) || 0;
      if (c === 1) {
        const idx = stack.indexOf(e.dst);
        const cycle = stack.slice(idx).map((x) => byId.get(x)?.label || shortType(byId.get(x)?.type) || x);
        const sig = [...cycle].sort().join('|');
        if (!loopReported.has(sig)) {
          loopReported.add(sig);
          findings.push({
            severity: 'ERROR',
            category: 'DRC',
            rule: 'COMB_LOOP',
            message: `Combinational feedback loop detected: ${cycle.join(' → ')} → ${cycle[0]}`,
            nodeId: e.dst,
            src: dn.src || null,
          });
        }
      } else if (c === 0) {
        dfsLoop(e.dst, stack);
      }
    }
    stack.pop();
    color.set(id, 2);
  };
  for (const n of nodes) {
    if ((n.kind === 'cell' || n.kind === 'gate') && !n.seq && !isSeqType(n.type) && !(color.get(n.id) || 0)) {
      dfsLoop(n.id, []);
    }
  }

  // 5. High-fanout non-clock nets
  const clkInfo = extractClockDomains(view, summary, modName);
  const clkSrcSet = new Set(clkInfo.domains.map((d) => d.srcNodeId).filter(Boolean));
  for (const [, net] of netLoads) {
    const uniqueLoads = new Set(net.loads).size;
    if (uniqueLoads > maxFanout && !clkSrcSet.has(net.srcId)) {
      const sn = byId.get(net.srcId);
      findings.push({
        severity: 'WARNING',
        category: 'Physical',
        rule: 'HIGH_FANOUT',
        message: `High-fanout signal '${net.label}' drives ${uniqueLoads} loads (threshold: ${maxFanout}) — consider buffer tree`,
        nodeId: net.srcId,
        src: sn?.src || null,
      });
    }
  }

  // 6. Unloaded / dangling internal cells & unused input ports
  for (const n of nodes) {
    const fanout = (outAdj.get(n.id) || []).length;
    if ((n.kind === 'cell' || n.kind === 'gate') && fanout === 0) {
      findings.push({
        severity: 'INFO',
        category: 'Lint',
        rule: 'DANGLING_CELL',
        message: `Unloaded cell '${n.label || shortType(n.type)}' has no fanout sinks`,
        nodeId: n.id,
        src: n.src || null,
      });
    } else if (n.kind === 'in' && fanout === 0) {
      findings.push({
        severity: 'INFO',
        category: 'Lint',
        rule: 'UNUSED_INPUT',
        message: `Input port '${n.label}' is unused inside module '${modName}'`,
        nodeId: n.id,
        src: null,
      });
    }
  }

  // 7. Multi-clock domain crossing (CDC) check
  if (clkInfo.domains.length > 1) {
    const nodeDomain = new Map();
    for (const d of clkInfo.domains) for (const sid of d.sinks) nodeDomain.set(sid, d.name);
    const cdcReported = new Set();
    for (const d of clkInfo.domains) {
      for (const srcFF of d.sinks) {
        // BFS through combinational nodes to see if we reach an FF in another clock domain
        const q = [srcFF];
        const seen = new Set([srcFF]);
        let hops = 0;
        while (q.length && hops < 200) {
          const cur = q.shift();
          hops++;
          for (const e of outAdj.get(cur) || []) {
            if (seen.has(e.dst)) continue;
            seen.add(e.dst);
            const dstDom = nodeDomain.get(e.dst);
            if (dstDom && dstDom !== d.name) {
              const key = `${d.name}->${dstDom}:${e.dst}`;
              if (!cdcReported.has(key)) {
                cdcReported.add(key);
                const dn = byId.get(e.dst);
                findings.push({
                  severity: 'ERROR',
                  category: 'CDC',
                  rule: 'UNSYNC_CDC',
                  message: `Clock domain crossing from '${d.name}' to '${dstDom}' at ${dn?.label || shortType(dn?.type) || e.dst} — verify synchronizer/FIFO`,
                  nodeId: e.dst,
                  src: dn?.src || null,
                });
              }
            } else if (!dstDom) {
              const dn = byId.get(e.dst);
              if (dn && !dn.seq && !isSeqType(dn.type)) q.push(e.dst);
            }
          }
        }
      }
    }
  }

  // 8. Surface synthesis warnings from Yosys
  for (const w of synthWarnings || []) {
    if (/^Skipped\b/i.test(w)) continue;
    findings.push({
      severity: /ERROR/i.test(w) ? 'ERROR' : 'WARNING',
      category: 'Synthesis',
      rule: 'YOSYS_WARN',
      message: w,
      nodeId: null,
      src: null,
    });
  }

  const order = { ERROR: 0, WARNING: 1, INFO: 2 };
  findings.sort((a, b) => order[a.severity] - order[b.severity]);
  const counts = {
    ERROR: findings.filter((f) => f.severity === 'ERROR').length,
    WARNING: findings.filter((f) => f.severity === 'WARNING').length,
    INFO: findings.filter((f) => f.severity === 'INFO').length,
  };
  return { findings, counts, clockDomains: clkInfo.domains };
}

// ------------------------------------------------------------------ 5. PDK-Calibrated STA + OpenSTA Report
export function estimateCellDelayPs(n, fanout, pdk) {
  if (!n || n.kind === 'in' || n.kind === 'out' || n.kind === 'stub_in' || n.kind === 'stub_out' || n.kind === 'const') return 0;
  const fo4 = pdk.fo4DelayPs;
  const t = (n.type || n.kind || '').toLowerCase();
  let mult = 0.7;
  if (/mul|div|mod|pow/.test(t)) mult = 4.2 + Math.min(4, ((n.width || 8) / 8) * 0.9);
  else if (/add|sub|alu|macc/.test(t)) mult = 1.9 + Math.min(3.5, Math.log2(Math.max(2, n.width || 4)) * 0.55);
  else if (/eq|ne|lt|le|gt|ge/.test(t)) mult = 1.45 + Math.min(2, Math.log2(Math.max(2, n.width || 4)) * 0.35);
  else if (/mux/.test(t)) mult = 0.95;
  else if (/xor|xnor/.test(t)) mult = 0.85;
  else if (/and|or|nand|nor|not|buf/.test(t)) mult = 0.55;
  else if (n.kind === 'inst') mult = 2.6;
  else if (n.kind === 'cloud') mult = Math.min(8, 0.8 + (n.count || 1) * 0.42);
  else if (n.seq || isSeqType(n.type)) mult = 1.15; // clk-to-q
  const loadPs = Math.max(0, fanout - 1) * pdk.fanoutSlopePs;
  return Math.round(fo4 * mult + loadPs);
}

export function analyzeTiming(view, modName, { pdkId = 'sky130', periodPs = 2000, sdc = null, pathType = 'all' } = {}) {
  const pdk = getPDK(pdkId);
  const nodes = view?.nodes || [];
  const edges = view?.edges || [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const adj = new Map();
  const fanoutMap = new Map();

  for (const e of edges) {
    if (!adj.has(e.src)) adj.set(e.src, []);
    adj.get(e.src).push(e.dst);
    fanoutMap.set(e.src, (fanoutMap.get(e.src) || 0) + 1);
  }

  const inputDelayPs = Math.round((sdc?.inputDelayNs || 0) * 1000);
  const outputDelayPs = Math.round((sdc?.outputDelayNs || 0) * 1000);
  const uncertPs = Math.round((sdc?.uncertaintyNs ?? 0.15) * 1000);
  const effectivePeriodPs = sdc?.clocks?.[0]?.periodNs ? Math.round(sdc.clocks[0].periodNs * 1000) : periodPs;

  const isReg = (n) => !!(n && (n.seq || isSeqType(n.type)));
  const isIn = (n) => !!(n && (n.kind === 'in' || n.kind === 'inout' || n.kind === 'stub_in'));
  const isOut = (n) => !!(n && (n.kind === 'out' || n.kind === 'stub_out'));

  const memo = new Map();
  const dfs = (id, visiting) => {
    if (visiting.has(id)) return { delay: 0, path: [] };
    if (memo.has(id)) return memo.get(id);
    const n = byId.get(id);
    if (!n) return { delay: 0, path: [] };
    const selfDelay = isIn(n) || isOut(n) || n.kind === 'const' ? 0 : estimateCellDelayPs(n, fanoutMap.get(id) || 1, pdk);
    visiting.add(id);
    let best = { delay: 0, path: [] };
    for (const nxt of adj.get(id) || []) {
      const nxtNode = byId.get(nxt);
      if (nxtNode && isReg(nxtNode) && nxt !== id) {
        if (0 >= best.delay) best = { delay: 0, path: [nxt] };
        continue;
      }
      const sub = dfs(nxt, visiting);
      if (sub.delay >= best.delay || (sub.delay === best.delay && sub.path.length > best.path.length)) best = sub;
    }
    visiting.delete(id);
    const res = { delay: selfDelay + best.delay, path: [id, ...best.path] };
    memo.set(id, res);
    return res;
  };

  const starts = nodes.filter((n) => isIn(n) || isReg(n));
  const allPaths = starts
    .map((s) => {
      const r = dfs(s.id, new Set());
      if (r.path.length < 2) return null;
      const sn = byId.get(r.path[0]);
      const en = byId.get(r.path[r.path.length - 1]);
      const group = `${isReg(sn) ? 'reg' : 'in'}2${isReg(en) ? 'reg' : 'out'}`;
      const launchDelay = isIn(sn) ? inputDelayPs : 0;
      const capturePenalty = (isOut(en) ? outputDelayPs : pdk.setupPs) + uncertPs;
      const arrivalPs = launchDelay + r.delay;
      const requiredPs = effectivePeriodPs - capturePenalty;
      const slackPs = requiredPs - arrivalPs;
      return {
        group,
        path: r.path,
        combDelayPs: r.delay,
        launchDelayPs: launchDelay,
        arrivalPs,
        requiredPs,
        slackPs,
        stages: r.path.map((id) => {
          const nd = byId.get(id);
          const fo = fanoutMap.get(id) || 0;
          const d = isIn(nd) ? launchDelay : isOut(nd) || nd?.kind === 'const' ? 0 : estimateCellDelayPs(nd, fo || 1, pdk);
          return { id, node: nd, fanout: fo, delayPs: d };
        }),
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.slackPs - b.slackPs);

  const filtered = pathType === 'all' ? allPaths : allPaths.filter((p) => p.group === pathType);
  const topPaths = filtered.slice(0, 15);
  const worst = topPaths[0] || null;
  const wnsPs = worst ? worst.slackPs : effectivePeriodPs;
  const tnsPs = filtered.reduce((acc, p) => acc + Math.min(0, p.slackPs), 0);
  const failingCount = filtered.filter((p) => p.slackPs < 0).length;
  const minPeriodPs = worst ? worst.arrivalPs + (effectivePeriodPs - worst.requiredPs) : 0;
  const fmaxMhz = minPeriodPs > 0 ? Math.round(1e6 / minPeriodPs) : 0;

  // Build 8-bin slack histogram
  const slacks = filtered.map((p) => p.slackPs);
  const minS = slacks.length ? Math.min(...slacks) : 0;
  const maxS = slacks.length ? Math.max(...slacks) : effectivePeriodPs;
  const span = Math.max(100, maxS - minS);
  const binCount = 8;
  const histogram = Array.from({ length: binCount }, (_, i) => ({
    lo: Math.round(minS + (i * span) / binCount),
    hi: Math.round(minS + ((i + 1) * span) / binCount),
    count: 0,
  }));
  for (const s of slacks) {
    const idx = Math.min(binCount - 1, Math.max(0, Math.floor(((s - minS) / span) * binCount)));
    histogram[idx].count++;
  }

  return {
    modName,
    pdk,
    periodPs: effectivePeriodPs,
    uncertPs,
    inputDelayPs,
    outputDelayPs,
    paths: topPaths,
    totalEvaluated: filtered.length,
    wnsPs,
    tnsPs,
    failingCount,
    fmaxMhz,
    maxDepth: worst ? worst.path.length : 0,
    histogram,
  };
}

export function formatOpenSTAReport(sta, pathIdx = 0) {
  const p = sta.paths[pathIdx];
  if (!p) return `# OpenSTA-style report for ${sta.modName}: no paths found.\n`;
  const lbl = (nd, id) => {
    if (!nd) return id;
    if (nd.kind === 'in' || nd.kind === 'out') return `${nd.label} (${nd.kind} port)`;
    return `${nd.label || shortType(nd.type)} (${nd.type || nd.kind})`;
  };
  const s0 = p.stages[0];
  const sN = p.stages[p.stages.length - 1];
  const lines = [
    `# Pre-P&R Estimated Timing Report (PDK model: ${sta.pdk.name})`,
    `Startpoint: ${lbl(s0.node, s0.id)}`,
    `Endpoint:   ${lbl(sN.node, sN.id)}`,
    `Path Group: ${p.group}`,
    `Path Type:  max (setup)`,
    ``,
    `Fanout    Incr (ns)    Time (ns)   Description`,
    `------------------------------------------------------------------------`,
    `               0.00         0.00   clock (rise edge)`,
  ];
  let cum = 0;
  for (const st of p.stages) {
    cum += st.delayPs;
    const fo = String(st.fanout).padStart(6);
    const inc = (st.delayPs / 1000).toFixed(3).padStart(12);
    const tm = (cum / 1000).toFixed(3).padStart(12);
    lines.push(`${fo} ${inc} ${tm}   ${lbl(st.node, st.id)}`);
  }
  lines.push(
    `------------------------------------------------------------------------`,
    `                           ${(p.arrivalPs / 1000).toFixed(3).padStart(6)}   data arrival time`,
    ``,
    `                           ${(sta.periodPs / 1000).toFixed(3).padStart(6)}   clock period`,
    `                          -${(sta.uncertPs / 1000).toFixed(3).padStart(6)}   clock uncertainty`,
    `                          -${((sta.periodPs - p.requiredPs - sta.uncertPs) / 1000).toFixed(3).padStart(6)}   library setup / output delay`,
    `------------------------------------------------------------------------`,
    `                           ${(p.requiredPs / 1000).toFixed(3).padStart(6)}   data required time`,
    `                           ${(-p.arrivalPs / 1000).toFixed(3).padStart(6)}   data arrival time`,
    `------------------------------------------------------------------------`,
    `                           ${(p.slackPs / 1000).toFixed(3).padStart(6)}   slack (${p.slackPs >= 0 ? 'MET' : 'VIOLATED'})`,
  );
  return lines.join('\n');
}
