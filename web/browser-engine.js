// 100% client-side RTL engine: delegates Yosys WASM elaboration to a Web Worker
// so the UI thread stays responsive and can cancel/timeout runaway designs.
import { buildView, summarize } from './graph.mjs';
import { simulateGateNetlist } from './sim.mjs';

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

const SYNTH_TIMEOUT_MS = 60_000;
let currentFiles = { ...EXAMPLES['16-bit Ripple Adder'] };
let currentSession = null;
let onProgress = null;
let worker = null;
let reqId = 0;

export function setProgressCallback(fn) { onProgress = fn; }
export function setFiles(filesObj) { currentFiles = { ...filesObj }; currentSession = null; }
export function getFiles() { return { ...currentFiles }; }

function getWorker() {
  if (!worker) {
    const v = new URL(import.meta.url).searchParams.get('v') || '';
    const wUrl = v ? `dist/synth-worker.js?v=${encodeURIComponent(v)}` : 'dist/synth-worker.js';
    worker = new Worker(wUrl, { type: 'module' });
  }
  return worker;
}

function runWorker(filesObj, opts = {}) {
  return new Promise((resolve, reject) => {
    const w = getWorker();
    const id = ++reqId;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      w.removeEventListener('message', onMsg);
      w.removeEventListener('error', onErr);
    };
    const onMsg = (ev) => {
      const m = ev.data;
      if (!m || m.id !== id || settled) return;
      if (m.type === 'progress') {
        if (onProgress) onProgress(m.msg);
        return;
      }
      if (m.type === 'done') {
        settled = true;
        cleanup();
        if (m.ok) resolve(m.result);
        else reject(new Error(m.error));
      }
    };
    const onErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      worker?.terminate();
      worker = null;
      reject(new Error(err?.message || 'Yosys worker crashed'));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      worker?.terminate();
      worker = null;
      reject(new Error(`RTL elaboration timed out after ${Math.round(SYNTH_TIMEOUT_MS / 1000)}s. Try a smaller subfolder or single module.`));
    }, SYNTH_TIMEOUT_MS);
    w.addEventListener('message', onMsg);
    w.addEventListener('error', onErr);
    w.postMessage({ id, filesObj, top: opts.top || undefined, defines: opts.defines || [] });
  });
}

function defaultLevel(s, mod) {
  const st = s.summary.stats[mod];
  return st && st.instances > 0 ? 'block' : 'rtl';
}

export async function localCall(name, args = {}) {
  try {
    if (name === 'rtl_load') {
      const t0 = Date.now();
      const s = await runWorker(currentFiles, { top: args.top || undefined, defines: args.defines });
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
    if (name === 'rtl_simulate') {
      if (!currentSession) throw new Error('No design loaded.');
      const wave = simulateGateNetlist(currentSession.gate, args.module || currentSession.top, {
        mode: args.mode || 'mixed',
        cycles: Math.min(64, Math.max(4, args.cycles || 16)),
      });
      return { structuredContent: { wave } };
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
