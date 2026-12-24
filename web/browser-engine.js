// 100% client-side RTL synthesis engine powered by @yowasp/yosys (WebAssembly).
import { runYosys } from '@yowasp/yosys';
import { buildView, summarize } from './graph.mjs';

const decoder = new TextDecoder();
const MAX_LOG = 256 * 1024;

export const EXAMPLES = {
  '16-bit Ripple Adder': {
    'adder_structural.v': `module adder4(a, b, cin, sum, cout);
  input [3:0] a, b;
  input cin;
  output [3:0] sum;
  output cout;
  assign {cout, sum} = a + b + cin;
endmodule

module adder(X, Y, Z, sign, zero, carry, parity, overflow);
  input [15:0] X, Y;
  output [15:0] Z;
  output sign, zero, carry, parity, overflow;

  wire a1_cout, a2_cout, a3_cout, a4_cout;

  adder4 a1(X[3:0],   Y[3:0],   1'b0,    Z[3:0],   a1_cout);
  adder4 a2(X[7:4],   Y[7:4],   a1_cout, Z[7:4],   a2_cout);
  adder4 a3(X[11:8],  Y[11:8],  a2_cout, Z[11:8],  a3_cout);
  adder4 a4(X[15:12], Y[15:12], a3_cout, Z[15:12], a4_cout);

  assign carry    = a4_cout;
  assign sign     = Z[15];
  assign zero     = ~|Z;
  assign parity   = ~^Z;
  assign overflow = (X[15] & Y[15] & ~Z[15]) | (~X[15] & ~Y[15] & Z[15]);
endmodule
`,
  },
  '16:1 Multiplexer': {
    'mux16to1.v': `module mux16to1(in, sel, out);
  input [15:0] in;
  input [3:0] sel;
  output out;
  assign out = in[sel];
endmodule
`,
  },
  'Full Adder (SV)': {
    'full_adder.sv': `module full_adder(
  input  logic a,
  input  logic b,
  input  logic cin,
  output logic sum,
  output logic cout
);
  assign sum  = a ^ b ^ cin;
  assign cout = (a & b) | (b & cin) | (a & cin);
endmodule
`,
  },
};

let currentFiles = { ...EXAMPLES['16-bit Ripple Adder'] };
let currentSession = null;
let onProgress = null;

export function setProgressCallback(fn) { onProgress = fn; }
export function setFiles(filesObj) { currentFiles = { ...filesObj }; currentSession = null; }
export function getFiles() { return { ...currentFiles }; }

function sanitize(src, knownIncludes = null) {
  let out = src.replace(/\bendmodule\s*;/g, 'endmodule');
  if (knownIncludes) {
    out = out.replace(/(`include\s+")([^"]+)(")/g, (m, pre, incPath, post) => {
      const base = incPath.split(/[\\/]/).pop();
      if ((incPath.includes('/') || incPath.includes('\\')) && knownIncludes.has(base)) {
        return `${pre}${base}${post}`;
      }
      return m;
    });
  }
  return out;
}

function moduleNames(src) {
  const out = [];
  const re = /^\s*(?:module|macromodule)\s+(?:automatic\s+|static\s+)?([A-Za-z_][\w$]*)/gm;
  const noComments = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/\/\/.*$/gm, '');
  let m;
  while ((m = re.exec(noComments))) out.push(m[1]);
  return out;
}

function firstError(log) {
  // eslint-disable-next-line no-control-regex
  log = log.replace(/\x1B\[[0-9;]*m/g, '');
  const lines = log.split(/\r?\n/).filter((l) => /ERROR/.test(l));
  return (lines[0] || log.trim().split(/\r?\n/).slice(-3).join(' ')).trim();
}

async function yosys(script, tree) {
  let log = '';
  const sink = (b) => {
    if (!b || log.length >= MAX_LOG) return;
    log += typeof b === 'string' ? b : decoder.decode(b, { stream: true });
    if (log.length > MAX_LOG) log = log.slice(0, MAX_LOG) + '\n[log truncated]';
  };
  try {
    const out = await runYosys(['-q', '-p', script], tree, {
      stdout: sink,
      stderr: sink,
      decodeASCII: false,
      fetchProgress: ({ totalLength, doneLength }) => {
        if (onProgress && totalLength) {
          onProgress(`Loading Yosys WASM… ${Math.round((100 * doneLength) / totalLength)}%`);
        }
      },
    });
    return { ok: true, out, log };
  } catch (e) {
    return { ok: false, out: e.files || {}, log: log || String(e?.message || e) };
  }
}

async function synthesizeBrowser(filesObj, { top, defines = [] } = {}) {
  const entries = [];
  const fileMap = {};
  const srcTree = {};
  const incTree = {};
  const warnings = [];
  const names = Object.keys(filesObj).sort();
  if (!names.length) throw new Error('No Verilog/SystemVerilog files loaded.');

  const knownIncludes = new Set(names.map((n) => n.split('/').pop()));
  names.forEach((name, i) => {
    const text = sanitize(filesObj[name], knownIncludes);
    const ext = name.toLowerCase().endsWith('.sv') || name.toLowerCase().endsWith('.svh') ? '.sv' : '.v';
    const isHdr = /\.(vh|svh)$/i.test(name);
    const base = name.split('/').pop();
    if (isHdr) { incTree[base] = text; return; }
    const vname = `f${i}${ext}`;
    srcTree[vname] = text;
    fileMap[`src/${vname}`] = name;
    incTree[base] = text;
    entries.push(`src/${vname}`);
  });

  if (!entries.length) throw new Error('No synthesizable .v/.sv source files found.');

  const defs = defines.map((d) => ` -D${d}`).join('');
  const readCmd = (v) => `read_verilog -sv -overwrite${defs} -Iinc ${v}`;
  const tree = { src: srcTree, inc: incTree };

  // Sort package files first so Yosys sees definitions before references where supported
  entries.sort((a, b) => {
    const ap = /pkg\.s?v$/i.test(fileMap[a]) ? 0 : 1;
    const bp = /pkg\.s?v$/i.test(fileMap[b]) ? 0 : 1;
    return ap - bp || a.localeCompare(b);
  });

  if (onProgress) onProgress('Checking files with Yosys…');
  let good = [...entries];
  const probe = await yosys(good.map(readCmd).join('; '), tree);
  if (!probe.ok) {
    const keep = [];
    for (const e of good) {
      const r = await yosys(readCmd(e), tree);
      if (r.ok) keep.push(e);
      else {
        const msg = firstError(r.log).replace(/src\/f\d+\.s?v/g, fileMap[e]);
        warnings.push(`Could not parse ${fileMap[e]}: ${msg}`);
      }
    }
    good = keep;
    if (!good.length) {
      const hasImport = warnings.some((w) => /TOK_IMPORT|import\b/i.test(w));
      const hint = hasImport
        ? '\n\nNote: This repo uses SystemVerilog package imports in module headers (e.g. `module foo import pkg::*; (...)`), which the bundled Yosys WASM `read_verilog -sv` frontend does not support. Try a Verilog/basic-SV subfolder or file, or preprocess with Slang/Synlig first.'
        : '';
      throw new Error(`No file could be parsed.\n${warnings.slice(0, 12).join('\n')}${warnings.length > 12 ? `\n… and ${warnings.length - 12} more` : ''}${hint}`);
    }
  }

  if (onProgress) onProgress('Elaborating with Yosys…');
  const hier = top ? `hierarchy -check -top ${top}` : 'hierarchy -auto-top';
  const script = [
    ...good.map(readCmd),
    hier,
    'proc',
    'opt_clean -purge',
    'write_json rtl.json',
    'memory_map',
    'techmap',
    'opt -fast -purge',
    'write_json gate.json',
  ].join('; ');

  const r = await yosys(script, tree);
  if (!r.ok) {
    const msg = firstError(r.log).replace(/src\/f\d+\.s?v/g, (v) => fileMap[v] || v);
    throw new Error(`Yosys elaboration failed: ${msg}`);
  }

  const decodeJson = (v) => JSON.parse(typeof v === 'string' ? v : decoder.decode(v));
  const rtl = decodeJson(r.out['rtl.json']);
  const gate = decodeJson(r.out['gate.json']);

  let topName = top;
  for (const [n, m] of Object.entries(rtl.modules)) {
    if (m.attributes && (m.attributes.top === '00000000000000000000000000000001' || m.attributes.top === 1)) topName = n;
  }
  if (!topName) topName = Object.keys(rtl.modules)[0];
  if (!topName) throw new Error('No Verilog/SystemVerilog modules found.');

  const allMods = [...new Set(entries.map((v) => srcTree[v.slice(4)]).flatMap(moduleNames))];
  const candidates = allMods.filter((m) => rtl.modules[m]);

  // eslint-disable-next-line no-control-regex
  const clean = (l) => l.replace(/\x1B\[[0-9;]*m/g, '').trim().replace(/src\/f\d+\.s?v/g, (v) => fileMap[v] || v);
  for (const line of r.log.split(/\r?\n/)) if (/Warning/i.test(line)) warnings.push(clean(line));

  return { rtl, gate, top: topName, candidates, fileMap, files: names, root: 'browser', warnings: [...new Set(warnings)].slice(0, 50) };
}

function defaultLevel(s, mod) {
  const st = s.summary.stats[mod];
  return st && st.instances > 0 ? 'block' : 'rtl';
}

export async function localCall(name, args = {}) {
  try {
    if (name === 'rtl_load') {
      const t0 = Date.now();
      const s = await synthesizeBrowser(currentFiles, { top: args.top || undefined, defines: args.defines });
      s.path = args.path || 'browser';
      s.opts = { top: args.top || undefined };
      s.summary = summarize(s);
      s.elapsedMs = Date.now() - t0;
      currentSession = s;
      const mod = args.module || s.top;
      const lvl = args.level || defaultLevel(s, mod);
      return {
        structuredContent: {
          path: s.path,
          root: s.root,
          top: s.top,
          candidates: s.candidates,
          options: s.opts,
          files: s.files,
          warnings: s.warnings,
          elapsedMs: s.elapsedMs,
          summary: s.summary,
          view: buildView(s, { module: mod, level: lvl }),
          recent: [],
        },
      };
    }
    if (name === 'rtl_get_view') {
      if (!currentSession) throw new Error('No design loaded.');
      return { structuredContent: { view: buildView(currentSession, { module: args.module, level: args.level, focus: args.focus }) } };
    }
    if (name === 'rtl_read_source') {
      const text = currentFiles[args.file];
      if (text === undefined) throw new Error('File not found in loaded design.');
      const lines = text.split(/\r?\n/);
      const ctx = args.context ?? 3;
      const from = Math.max(1, args.line - ctx);
      const to = Math.min(lines.length, (args.endLine || args.line) + ctx);
      const out = [];
      for (let i = from; i <= to; i++) out.push({ n: i, text: lines[i - 1], hit: i >= args.line && i <= (args.endLine || args.line) });
      return { structuredContent: { file: args.file, lines: out } };
    }
    throw new Error(`Unknown tool: ${name}`);
  } catch (e) {
    return { structuredContent: { error: String(e?.message || e) } };
  }
}
