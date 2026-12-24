// Web Worker running @yowasp/yosys off the main UI thread.
import { runYosys } from '@yowasp/yosys';

const decoder = new TextDecoder();
const MAX_LOG = 256 * 1024;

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

async function yosys(script, tree, onProgress) {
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
        if (totalLength) {
          onProgress(`Loading Yosys WASM… ${Math.round((100 * doneLength) / totalLength)}%`);
        }
      },
    });
    return { ok: true, out, log };
  } catch (e) {
    return { ok: false, out: e.files || {}, log: log || String(e?.message || e) };
  }
}

self.onmessage = async (ev) => {
  const { id, filesObj, top, defines = [] } = ev.data || {};
  const progress = (msg) => self.postMessage({ id, type: 'progress', msg });
  try {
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

    // Sort *_pkg files first so Yosys sees definitions before references where supported
    entries.sort((a, b) => {
      const ap = /pkg\.s?v$/i.test(fileMap[a]) ? 0 : 1;
      const bp = /pkg\.s?v$/i.test(fileMap[b]) ? 0 : 1;
      return ap - bp || a.localeCompare(b);
    });

    const defs = defines.map((d) => ` -D${d}`).join('');
    const readCmd = (v) => `read_verilog -sv -overwrite${defs} -Iinc ${v}`;
    const tree = { src: srcTree, inc: incTree };

    progress('Checking files with Yosys…');
    let good = [...entries];
    const probe = await yosys(good.map(readCmd).join('; '), tree, progress);
    if (!probe.ok) {
      const keep = [];
      for (const e of good) {
        const r = await yosys(readCmd(e), tree, progress);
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
          ? '\n\nNote: These files use SystemVerilog package imports in module headers (e.g. `module foo import pkg::*; (...)`), which bundled Yosys WASM `read_verilog -sv` does not support. Use the local plugin with `sv2v` installed, or try a Verilog/basic-SV subfolder.'
          : '';
        throw new Error(`No file could be parsed.\n${warnings.slice(0, 12).join('\n')}${warnings.length > 12 ? `\n… and ${warnings.length - 12} more` : ''}${hint}`);
      }
    }

    progress('Elaborating with Yosys…');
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

    const r = await yosys(script, tree, progress);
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

    const allMods = [...new Set(good.map((v) => srcTree[v.slice(4)]).flatMap(moduleNames))];
    const candidates = allMods.filter((m) => rtl.modules[m]);

    // eslint-disable-next-line no-control-regex
    const clean = (l) => l.replace(/\x1B\[[0-9;]*m/g, '').trim().replace(/src\/f\d+\.s?v/g, (v) => fileMap[v] || v);
    for (const line of r.log.split(/\r?\n/)) if (/Warning/i.test(line)) warnings.push(clean(line));

    self.postMessage({
      id,
      type: 'done',
      ok: true,
      result: { rtl, gate, top: topName, candidates, fileMap, files: names, root: 'browser', warnings: [...new Set(warnings)].slice(0, 50) },
    });
  } catch (e) {
    self.postMessage({ id, type: 'done', ok: false, error: String(e?.message || e) });
  }
};
