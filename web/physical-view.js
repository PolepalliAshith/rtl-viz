// Commercial-Grade 2D Floorplan & 3D Physical Layout / GDSII / DEF Viewer.
// Supports:
//   1. PDK-calibrated die floorplan + CMOS stackup derived from Yosys netlists
//   2. Real binary GDSII (.gds / .gdsii / .gds2) parser (BOUNDARY, PATH, BOX, SREF, AREF, PDK layer maps)
//   3. Real OpenROAD / Innovus DEF (.def) parser (DIEAREA, COMPONENTS, PINS, ROUTED NETS)
//   4. Interactive 2D measurement ruler, live (X, Y) um readout, hover inspector,
//      3D cross-section cut-plane, wireframe toggle, camera presets, and PNG export.
// Zero external dependencies (pure Canvas 2D + software 3D projector).

import { getPDK } from './eda-core.js';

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

function rectPoly(x, y, w, h) {
  return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
}

function pointInPoly(px, py, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0], yi = pts[i][1];
    const xj = pts[j][0], yj = pts[j][1];
    const intersect = ((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

// ------------------------------------------------------------------ 1. Binary GDSII Parser (with SREF & AREF)
export function parseGDS(buffer, pdkId = 'sky130') {
  const dv = new DataView(buffer);
  const len = dv.byteLength;
  const pdk = getPDK(pdkId);
  let off = 0;

  const structures = new Map();
  let curStr = null;
  let curEl = null;
  let dbuPerUnit = 1e-3;
  let unitMeters = 1e-9;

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
          unitMeters = readReal8(dataStart + 8) || 1e-9;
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
      case 0x0b: // AREF
        curEl = { type: 'aref', sname: '', cols: 1, rows: 1, xy: [], angle: 0, reflect: false, mag: 1 };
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
      case 0x13: // COLROW
        if (curEl && curEl.type === 'aref' && dataLen >= 4) {
          curEl.cols = Math.max(1, dv.getInt16(dataStart, false));
          curEl.rows = Math.max(1, dv.getInt16(dataStart + 2, false));
        }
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
        if (curEl && (curEl.type === 'sref' || curEl.type === 'aref')) curEl.sname = readAscii(dataStart, dataLen);
        break;
      case 0x1a: // STRANS
        if (curEl && (curEl.type === 'sref' || curEl.type === 'aref') && dataLen >= 2) {
          curEl.reflect = !!(dv.getUint16(dataStart, false) & 0x8000);
        }
        break;
      case 0x1b: // MAG
        if (curEl && (curEl.type === 'sref' || curEl.type === 'aref') && dataLen >= 8) curEl.mag = readReal8(dataStart) || 1;
        break;
      case 0x1c: // ANGLE
        if (curEl && (curEl.type === 'sref' || curEl.type === 'aref') && dataLen >= 8) curEl.angle = readReal8(dataStart) || 0;
        break;
      case 0x11: // ENDEL
        if (curStr && curEl) {
          if (curEl.type === 'sref' || curEl.type === 'aref') curStr.refs.push(curEl);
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

  const referenced = new Set();
  for (const s of structures.values()) for (const r of s.refs) referenced.add(r.sname);
  const top = [...structures.values()].find((s) => !referenced.has(s.name)) || [...structures.values()][0];

  const MAX_POLYS = 6000;
  const layerMap = new Map();
  let polyCount = 0;

  const transformPt = ([x, y], tx, ty, cos, sin, mag, reflect) => {
    const yy = reflect ? -y : y;
    return [(x * cos - yy * sin) * mag + tx, (x * sin + yy * cos) * mag + ty];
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

  const walk = (str, tx, ty, ang, mag, reflect, depth, pathLbl) => {
    if (!str || depth > 10 || polyCount >= MAX_POLYS) return;
    const rad = (ang * Math.PI) / 180;
    const cos = Math.cos(rad), sin = Math.sin(rad);
    for (const el of str.elements) {
      if (el.type === 'path') {
        for (const seg of expandPath(el.xy, el.width || 20)) {
          addPoly(el.layer, seg.map((p) => transformPt(p, tx, ty, cos, sin, mag, reflect)), `${pathLbl} (L${el.layer} path)`);
        }
      } else {
        addPoly(el.layer, el.xy.map((p) => transformPt(p, tx, ty, cos, sin, mag, reflect)), `${pathLbl} (L${el.layer})`);
      }
    }
    for (const r of str.refs) {
      const sub = structures.get(r.sname);
      if (!sub) continue;
      if (r.type === 'aref' && r.xy.length >= 3) {
        const [p0, pCol, pRow] = r.xy;
        const dcx = (pCol[0] - p0[0]) / r.cols, dcy = (pCol[1] - p0[1]) / r.cols;
        const drx = (pRow[0] - p0[0]) / r.rows, dry = (pRow[1] - p0[1]) / r.rows;
        for (let c = 0; c < Math.min(r.cols, 64) && polyCount < MAX_POLYS; c++) {
          for (let rw = 0; rw < Math.min(r.rows, 64) && polyCount < MAX_POLYS; rw++) {
            const ox = p0[0] + c * dcx + rw * drx;
            const oy = p0[1] + c * dcy + rw * dry;
            const [rx, ry] = transformPt([ox, oy], tx, ty, cos, sin, mag, reflect);
            walk(sub, rx, ry, ang + r.angle, mag * r.mag, reflect !== r.reflect, depth + 1, `${r.sname}[${c},${rw}]`);
          }
        }
      } else {
        const [rx, ry] = transformPt([r.x, r.y], tx, ty, cos, sin, mag, reflect);
        walk(sub, rx, ry, ang + r.angle, mag * r.mag, reflect !== r.reflect, depth + 1, r.sname);
      }
    }
  };
  walk(top, 0, 0, 0, 1, false, 0, top.name || 'TOP');

  if (!Number.isFinite(minX)) throw new Error('GDSII file contains no drawable polygons.');
  const span = Math.max(maxX - minX, maxY - minY, 1);
  const scale = 100 / span;
  const sortedLayers = [...layerMap.keys()].sort((a, b) => a - b);
  const layers = sortedLayers.map((lid, idx) => {
    const pdkInfo = pdk.gdsLayers?.[lid];
    return {
      id: `gds_${lid}`,
      name: pdkInfo ? `${pdkInfo.name} (${lid})` : `Layer ${lid}`,
      color: pdkInfo?.color || GDS_COLORS[idx % GDS_COLORS.length],
      z: pdkInfo?.z ?? idx * 0.72,
      h: pdkInfo?.h ?? 0.42,
      alpha: 0.86,
      visible: true,
      polys: layerMap.get(lid).map((p) => ({
        label: p.label,
        pts: p.pts.map(([x, y]) => [(x - minX) * scale, (y - minY) * scale]),
      })),
    };
  });

  // In GDSII: unitMeters is meters per database unit (e.g., 1e-9 = 1 nm -> 1e-3 um per DBU)
  const umPerDbu = unitMeters * 1e6;
  const realWUm = (maxX - minX) * umPerDbu;
  const realHUm = (maxY - minY) * umPerDbu;

  return {
    source: 'gds',
    title: `${top.name || 'GDSII Layout'} (${pdk.id.toUpperCase()})`,
    width: (maxX - minX) * scale,
    height: (maxY - minY) * scale,
    realWUm: Math.max(0.1, realWUm),
    realHUm: Math.max(0.1, realHUm),
    layers,
    stats: [
      `Top: ${top.name}`,
      `${layers.length} layers`,
      `${polyCount}${polyCount >= MAX_POLYS ? '+' : ''} polygons`,
      `${realWUm.toFixed(1)}×${realHUm.toFixed(1)} µm`,
    ],
  };
}

// ------------------------------------------------------------------ 2. OpenROAD / Innovus DEF Parser
export function parseDEF(text, pdkId = 'sky130') {
  const designMatch = /\bDESIGN\s+([^\s;]+)/.exec(text);
  const designName = designMatch ? designMatch[1] : 'DEF_DESIGN';
  const unitsMatch = /UNITS\s+DISTANCE\s+MICRONS\s+(\d+)/.exec(text);
  const dbuPerUm = unitsMatch ? Number(unitsMatch[1]) : 1000;

  let minX = 0, minY = 0, maxX = 100000, maxY = 100000;
  const dieMatch = /DIEAREA\s+\(\s*(-?\d+)\s+(-?\d+)\s*\)\s+\(\s*(-?\d+)\s+(-?\d+)\s*\)/.exec(text);
  if (dieMatch) {
    minX = Number(dieMatch[1]); minY = Number(dieMatch[2]);
    maxX = Number(dieMatch[3]); maxY = Number(dieMatch[4]);
  }

  const layers = LAYER_PALETTE.map((l) => ({ ...l, visible: true, polys: [] }));
  const byId = Object.fromEntries(layers.map((l) => [l.id, l]));

  const span = Math.max(maxX - minX, maxY - minY, 1);
  const scale = 100 / span;
  const sx = (x) => (x - minX) * scale;
  const sy = (y) => (y - minY) * scale;

  byId.sub.polys.push({ label: `${designName} DIEAREA`, pts: rectPoly(0, 0, (maxX - minX) * scale, (maxY - minY) * scale) });

  // COMPONENTS
  const compSec = /COMPONENTS\s+\d+\s*;([\s\S]*?)END\s+COMPONENTS/.exec(text);
  let compCount = 0;
  if (compSec) {
    const entries = compSec[1].split(';');
    const cellW = Math.max(0.9, 100 / Math.max(12, Math.sqrt(entries.length) * 1.6));
    const cellH = cellW * 0.72;
    for (const raw of entries) {
      const m = /-\s+(\S+)\s+(\S+)[\s\S]*?(?:PLACED|FIXED)\s+\(\s*(-?\d+)\s+(-?\d+)\s*\)/.exec(raw);
      if (!m || compCount >= 3000) continue;
      const [, inst, master, xs, ys] = m;
      const x = sx(Number(xs)), y = sy(Number(ys));
      byId.diff.polys.push({ label: `${inst} (${master})`, pts: rectPoly(x, y, cellW, cellH) });
      byId.poly.polys.push({ label: `${inst} gate`, pts: rectPoly(x + cellW * 0.35, y + cellH * 0.15, cellW * 0.3, cellH * 0.7) });
      compCount++;
    }
  }

  // PINS
  const pinSec = /PINS\s+\d+\s*;([\s\S]*?)END\s+PINS/.exec(text);
  let pinCount = 0;
  if (pinSec) {
    for (const raw of pinSec[1].split(';')) {
      const m = /-\s+(\S+)[\s\S]*?(?:PLACED|FIXED)\s+\(\s*(-?\d+)\s+(-?\d+)\s*\)/.exec(raw);
      if (!m) continue;
      const [, name, xs, ys] = m;
      byId.pad.polys.push({ label: `PIN ${name}`, pts: rectPoly(sx(Number(xs)) - 1.2, sy(Number(ys)) - 1.2, 2.4, 2.4) });
      pinCount++;
    }
  }

  // ROUTED NETS (basic orthogonal metal segments)
  const netSec = /NETS\s+\d+\s*;([\s\S]*?)END\s+NETS/.exec(text);
  let segCount = 0;
  if (netSec) {
    const routeRe = /(?:ROUTED|NEW)\s+(met\d|metal\d|M\d|li1)\s+\(\s*(-?\d+)\s+(-?\d+)\s*\)\s+\(\s*(-?\d+|\*)\s+(-?\d+|\*)\s*\)/gi;
    let rm;
    while ((rm = routeRe.exec(netSec[1])) && segCount < 3500) {
      const mName = rm[1].toLowerCase();
      const x1 = Number(rm[2]), y1 = Number(rm[3]);
      const x2 = rm[4] === '*' ? x1 : Number(rm[4]);
      const y2 = rm[5] === '*' ? y1 : Number(rm[5]);
      const lid = /1/.test(mName) ? 'm1' : /2/.test(mName) ? 'm2' : /3/.test(mName) ? 'm3' : 'm4';
      const w = 0.45;
      const px1 = sx(Math.min(x1, x2)), py1 = sy(Math.min(y1, y2));
      const pw = Math.max(w, Math.abs(sx(x2) - sx(x1)));
      const ph = Math.max(w, Math.abs(sy(y2) - sy(y1)));
      byId[lid].polys.push({ label: `${mName.toUpperCase()} route`, pts: rectPoly(px1, py1, pw, ph) });
      segCount++;
    }
  }

  if (!dieMatch && compCount === 0 && pinCount === 0) {
    throw new Error('DEF file has no DIEAREA, COMPONENTS, or PINS sections.');
  }

  const realWUm = (maxX - minX) / dbuPerUm;
  const realHUm = (maxY - minY) / dbuPerUm;
  return {
    source: 'def',
    title: `${designName} (DEF physical layout)`,
    width: (maxX - minX) * scale,
    height: (maxY - minY) * scale,
    realWUm: Math.max(0.1, realWUm),
    realHUm: Math.max(0.1, realHUm),
    layers: layers.filter((l) => l.polys.length > 0),
    stats: [
      `Design: ${designName}`,
      `${compCount} cells`,
      `${pinCount} pins`,
      `${segCount} routes`,
      `${realWUm.toFixed(1)}×${realHUm.toFixed(1)} µm`,
    ],
  };
}

// ------------------------------------------------------------------ 3. Netlist -> PDK-Calibrated Physical Floorplan
export function buildPhysicalFromNetlist(view, summary, modName, { pdkId = 'sky130', utilPct = 65 } = {}) {
  const pdk = getPDK(pdkId);
  const modStats = summary?.stats?.[modName] || { gates: 0, flops: 0, instances: 0, ports: [] };
  const nodes = view?.nodes || [];
  const edges = view?.edges || [];

  const inputs = nodes.filter((n) => n.kind === 'in' || n.kind === 'inout');
  const outputs = nodes.filter((n) => n.kind === 'out');
  const blocks = nodes.filter((n) => n.kind === 'inst' || n.kind === 'cloud' || n.kind === 'cell' || n.kind === 'gate');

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

  byId.sub.polys.push({ label: `${modName} die substrate (${pdk.name})`, pts: rectPoly(0, 0, dieW, dieH) });

  const inCenters = new Map();
  inputs.forEach((n, i) => {
    const ph = Math.min(5, Math.max(1.8, ((coreH - 4) / Math.max(inputs.length, 1)) * 0.65));
    const y = coreY + ((i + 0.5) / Math.max(inputs.length, 1)) * coreH - ph / 2;
    byId.pad.polys.push({ label: `IN ${n.label}${n.width > 1 ? `[${n.width - 1}:0]` : ''}`, pts: rectPoly(1.5, y, 5.2, ph) });
    byId.m1.polys.push({ label: `IN ${n.label} M1 stub`, pts: rectPoly(6.7, y + ph * 0.35, 4.3, ph * 0.3) });
    inCenters.set(n.id, [11, y + ph / 2]);
  });

  const outCenters = new Map();
  outputs.forEach((n, i) => {
    const ph = Math.min(5, Math.max(1.8, ((coreH - 4) / Math.max(outputs.length, 1)) * 0.65));
    const y = coreY + ((i + 0.5) / Math.max(outputs.length, 1)) * coreH - ph / 2;
    byId.pad.polys.push({ label: `OUT ${n.label}${n.width > 1 ? `[${n.width - 1}:0]` : ''}`, pts: rectPoly(dieW - 6.7, y, 5.2, ph) });
    byId.m1.polys.push({ label: `OUT ${n.label} M1 stub`, pts: rectPoly(dieW - 11, y + ph * 0.35, 4.3, ph * 0.3) });
    outCenters.set(n.id, [dieW - 11, y + ph / 2]);
  });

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

      byId.diff.polys.push({ label: `${label} (Active / Stdcell Row)`, pts: rectPoly(bx, by, bw, bh) });
      const stripes = Math.min(6, Math.max(2, Math.round(bw / 2.6)));
      for (let s = 0; s < stripes; s++) {
        const sx = bx + ((s + 0.5) / stripes) * bw;
        byId.poly.polys.push({ label: `${label} poly gate`, pts: rectPoly(sx - 0.28, by + 0.5, 0.56, bh - 1.0) });
      }
      byId.m1.polys.push({ label: `${label} VDD rail (M1)`, pts: rectPoly(bx + 0.3, by + 0.3, bw - 0.6, 0.65) });
      byId.m1.polys.push({ label: `${label} VSS rail (M1)`, pts: rectPoly(bx + 0.3, by + bh - 0.95, bw - 0.6, 0.65) });
      blockCenters.set(n.id, [bx + bw / 2, by + bh / 2]);
    });
  }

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
    const hLayer = routeLayers[(i % 2) * 2];
    const vLayer = routeLayers[1 + (i % 2) * 2];
    const lbl = e.label || `${e.src} → ${e.dst}`;

    byId[hLayer].polys.push({
      label: `${lbl} (${hLayer.toUpperCase()})`,
      pts: rectPoly(Math.min(a[0], mx), a[1] - width / 2, Math.abs(mx - a[0]) + width, width),
    });
    byId[vLayer].polys.push({
      label: `${lbl} (${vLayer.toUpperCase()})`,
      pts: rectPoly(mx - width / 2, Math.min(a[1], b[1]), width, Math.abs(b[1] - a[1]) + width),
    });
    byId[hLayer].polys.push({
      label: `${lbl} (${hLayer.toUpperCase()})`,
      pts: rectPoly(Math.min(mx, b[0]), b[1] - width / 2, Math.abs(b[0] - mx) + width, width),
    });
    totalWire += Math.abs(b[0] - a[0]) + Math.abs(b[1] - a[1]);
  });

  const totalGates = summary?.totalGates || modStats.gates || Math.max(10, blocks.length * 8);
  const totalFlops = modStats.flops || 0;
  const combGates = Math.max(0, totalGates - totalFlops);
  const cellAreaUm2 = combGates * pdk.nand2AreaUm2 + totalFlops * pdk.dffAreaUm2;
  const dieAreaUm2 = cellAreaUm2 / Math.max(0.2, utilPct / 100);
  const realWUm = Math.sqrt(Math.max(25, dieAreaUm2 * (dieW / dieH)));
  const realHUm = realWUm * (dieH / dieW);
  const wireUm = totalWire * (realWUm / dieW);

  return {
    source: 'synth',
    title: `${modName} (pre-P&R estimate • ${pdk.id.toUpperCase()})`,
    width: dieW,
    height: dieH,
    realWUm,
    realHUm,
    layers: layers.filter((l) => l.polys.length > 0),
    stats: [
      `${blocks.length} blocks`,
      `${totalGates} gates / ${totalFlops} FFs`,
      `~${realWUm.toFixed(1)}×${realHUm.toFixed(1)} µm @ ${utilPct}%`,
      `HPWL ~${wireUm.toFixed(0)} µm`,
      'Upload .gds / .def for signoff layout',
    ],
  };
}

// ------------------------------------------------------------------ 4. Commercial 2D/3D Interactive Canvas Viewer
export function mountPhysicalView(container, data, { mode = 'layout3d', onUploadPhysical, onClearPhysical } = {}) {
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

  const bar = document.createElement('div');
  bar.className = 'phys-bar';
  bar.innerHTML = `
    <label class="phys-btn">Upload .gds / .def<input type="file" accept=".gds,.gdsii,.gds2,.def" style="display:none" /></label>
    ${data.source !== 'synth' ? '<button class="phys-btn phys-clear">Use Design</button>' : ''}
    ${mode === 'floorplan' ? '<button class="phys-btn phys-measure" title="Click two points to measure distance (µm)">📏 Measure</button>' : ''}
    ${mode === 'layout3d' ? `
      <label class="phys-ctrl">Z <input class="phys-explode" type="range" min="0.4" max="3.8" step="0.1" value="1.5" /></label>
      <label class="phys-ctrl" title="Cross-section cut-plane along X">Cut X <input class="phys-clip" type="range" min="15" max="100" step="1" value="100" /></label>
      <button class="phys-btn phys-wire" title="Wireframe mode">Wire</button>
      <button class="phys-btn phys-cam" data-cam="iso">Iso</button>
      <button class="phys-btn phys-cam" data-cam="top">Top</button>
      <button class="phys-btn phys-cam" data-cam="side">Side</button>
      <button class="phys-btn phys-spin" title="Auto-rotate">↻ Spin</button>
    ` : ''}
    <button class="phys-btn phys-png" title="Export PNG image">📷 PNG</button>
    <button class="phys-btn phys-reset" title="Reset view">⤢ Reset</button>
  `;
  container.appendChild(bar);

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

  const hud = document.createElement('div');
  hud.className = 'phys-stats';
  const baseHudText = `${data.title}  •  ${data.stats.join('  •  ')}`;
  hud.textContent = baseHudText;
  container.appendChild(hud);

  const fileInput = bar.querySelector('input[type="file"]');
  fileInput.onchange = async (ev) => {
    const f = ev.target.files?.[0];
    if (!f || !onUploadPhysical) return;
    if (/\.def$/i.test(f.name)) onUploadPhysical('def', await f.text(), f.name);
    else onUploadPhysical('gds', await f.arrayBuffer(), f.name);
    ev.target.value = '';
  };
  bar.querySelector('.phys-clear')?.addEventListener('click', () => onClearPhysical?.());

  const state = {
    panX: 0, panY: 0, zoom: 1,
    yaw: -0.68, pitch: 0.58, dist: 1.0, explode: 1.5, clipPct: 100,
    wireframe: false, spin: false,
    measuring: false, rulerA: null, rulerB: null,
    hoverText: '',
  };
  let rafId = 0;
  let last2DTransform = { ox: 0, oy: 0, s: 1 };

  const isDark = () => document.documentElement.dataset.theme === 'dark';
  const realWUm = data.realWUm || data.width;
  const realHUm = data.realHUm || data.height;
  const umPerSceneX = realWUm / Math.max(1e-6, data.width);
  const umPerSceneY = realHUm / Math.max(1e-6, data.height);

  const draw2D = (ctx, W, H) => {
    const margin = 48;
    const baseScale = Math.min((W - margin * 2) / data.width, (H - margin * 2) / data.height);
    const s = baseScale * state.zoom;
    const ox = (W - data.width * s) / 2 + state.panX;
    const oy = (H - data.height * s) / 2 + state.panY;
    last2DTransform = { ox, oy, s };

    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = isDark() ? '#111419' : '#f8fafc';
    ctx.fillRect(0, 0, W, H);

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

    // Measurement ruler overlay
    if (state.rulerA && state.rulerB) {
      const ax = ox + state.rulerA[0] * s, ay = oy + (data.height - state.rulerA[1]) * s;
      const bx = ox + state.rulerB[0] * s, by = oy + (data.height - state.rulerB[1]) * s;
      ctx.strokeStyle = '#f59e0b';
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 3]);
      ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#f59e0b';
      ctx.beginPath(); ctx.arc(ax, ay, 4, 0, Math.PI * 2); ctx.arc(bx, by, 4, 0, Math.PI * 2); ctx.fill();

      const dxUm = Math.abs(state.rulerB[0] - state.rulerA[0]) * umPerSceneX;
      const dyUm = Math.abs(state.rulerB[1] - state.rulerA[1]) * umPerSceneY;
      const distUm = Math.hypot(dxUm, dyUm);
      const lbl = `d=${distUm.toFixed(2)} µm (Δx=${dxUm.toFixed(2)}, Δy=${dyUm.toFixed(2)})`;
      const mx = (ax + bx) / 2, my = (ay + by) / 2 - 12;
      ctx.font = '600 11px ui-monospace, Menlo, monospace';
      const tw = ctx.measureText(lbl).width + 12;
      ctx.fillStyle = isDark() ? 'rgba(15,23,42,0.92)' : 'rgba(255,255,255,0.94)';
      ctx.strokeStyle = '#f59e0b';
      ctx.lineWidth = 1;
      ctx.fillRect(mx - tw / 2, my - 12, tw, 20);
      ctx.strokeRect(mx - tw / 2, my - 12, tw, 20);
      ctx.fillStyle = isDark() ? '#fef08a' : '#92400e';
      ctx.textAlign = 'center';
      ctx.fillText(lbl, mx, my + 2);
      ctx.textAlign = 'left';
    }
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
    const scale = ((Math.min(W, H) * 0.68) / Math.max(data.width, data.height)) * state.dist;
    const ox = W / 2 + state.panX;
    const oy = H * 0.56 + state.panY;
    const clipMaxX = (state.clipPct / 100) * data.width;

    const proj = (x, y, z) => {
      const px = x - cx, py = y - cy;
      const rx = px * cosY - py * sinY;
      const ry = px * sinY + py * cosY;
      const ry2 = ry * cosP - z * sinP;
      const rz2 = ry * sinP + z * cosP;
      const persp = 1 / Math.max(0.35, 1 + ry2 / 340);
      return [ox + rx * scale * persp, oy - rz2 * scale * persp, ry2];
    };

    const faces = [];
    data.layers.forEach((l, layerIdx) => {
      if (l.visible === false) return;
      const z0 = l.z * state.explode;
      const z1 = (l.z + l.h) * state.explode;
      const topCol = shadeHex(l.color, 1.14);
      const sideA = shadeHex(l.color, 0.78);
      const sideB = shadeHex(l.color, 0.58);
      const strokeCol = state.wireframe ? l.color : shadeHex(l.color, 0.45);
      const alpha = state.wireframe ? 0.95 : (l.alpha ?? 0.88);

      for (const p of l.polys) {
        if (p.pts.length < 3) continue;
        // Cross-section clip along X
        let pts = p.pts;
        if (state.clipPct < 100) {
          const minPx = Math.min(...pts.map((q) => q[0]));
          if (minPx > clipMaxX) continue;
          pts = pts.map(([x, y]) => [Math.min(x, clipMaxX), y]);
        }
        const bot = pts.map(([x, y]) => proj(x, y, z0));
        const top = pts.map(([x, y]) => proj(x, y, z1));

        const avgTop = top.reduce((a, q) => a + q[2], 0) / top.length;
        faces.push({ layerIdx, isTop: 1, depth: avgTop, pts: top, fill: topCol, stroke: strokeCol, alpha });

        for (let i = 0; i < pts.length; i++) {
          const j = (i + 1) % pts.length;
          const quad = [bot[i], bot[j], top[j], top[i]];
          const d = (quad[0][2] + quad[1][2] + quad[2][2] + quad[3][2]) / 4;
          const shade = Math.abs(pts[j][0] - pts[i][0]) >= Math.abs(pts[j][1] - pts[i][1]) ? sideA : sideB;
          faces.push({ layerIdx, isTop: 0, depth: d, pts: quad, fill: shade, stroke: strokeCol, alpha });
        }
      }
    });

    // Strict physical CMOS stackup order (bottom layer -> top layer), painter's depth within each layer
    faces.sort((a, b) => (a.layerIdx - b.layerIdx) || (b.depth - a.depth) || (a.isTop - b.isTop));
    ctx.lineWidth = state.wireframe ? 0.85 : 0.55;
    for (const f of faces) {
      ctx.globalAlpha = f.alpha;
      ctx.strokeStyle = f.stroke;
      ctx.beginPath();
      f.pts.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
      ctx.closePath();
      if (!state.wireframe) {
        ctx.fillStyle = f.fill;
        ctx.fill();
      }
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
  const measureBtn = bar.querySelector('.phys-measure');
  if (measureBtn) {
    measureBtn.onclick = () => {
      state.measuring = !state.measuring;
      measureBtn.classList.toggle('on', state.measuring);
      canvas.style.cursor = state.measuring ? 'crosshair' : 'grab';
      if (!state.measuring) { state.rulerA = null; state.rulerB = null; draw(); }
    };
  }
  const explodeInput = bar.querySelector('.phys-explode');
  if (explodeInput) explodeInput.oninput = (ev) => { state.explode = Number(ev.target.value); draw(); };
  const clipInput = bar.querySelector('.phys-clip');
  if (clipInput) clipInput.oninput = (ev) => { state.clipPct = Number(ev.target.value); draw(); };
  const wireBtn = bar.querySelector('.phys-wire');
  if (wireBtn) wireBtn.onclick = () => { state.wireframe = !state.wireframe; wireBtn.classList.toggle('on', state.wireframe); draw(); };
  bar.querySelectorAll('.phys-cam').forEach((btn) => {
    btn.onclick = () => {
      const c = btn.dataset.cam;
      if (c === 'iso') { state.yaw = -0.68; state.pitch = 0.58; }
      else if (c === 'top') { state.yaw = 0; state.pitch = 1.48; }
      else if (c === 'side') { state.yaw = 0; state.pitch = 0.12; }
      draw();
    };
  });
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
  bar.querySelector('.phys-png').onclick = () => {
    const a = document.createElement('a');
    a.download = `${(data.title || 'layout').replace(/[^\w-]+/g, '_')}_${mode}.png`;
    a.href = canvas.toDataURL('image/png');
    a.click();
  };
  bar.querySelector('.phys-reset').onclick = () => {
    state.panX = 0; state.panY = 0; state.zoom = 1;
    state.yaw = -0.68; state.pitch = 0.58; state.dist = 1.0;
    state.clipPct = 100; state.rulerA = null; state.rulerB = null;
    if (explodeInput) { explodeInput.value = '1.5'; state.explode = 1.5; }
    if (clipInput) { clipInput.value = '100'; }
    draw();
  };

  // Pointer interaction (orbit / pan / zoom / 2D ruler / hover inspection)
  const screenToScene2D = (clientX, clientY) => {
    const r = canvas.getBoundingClientRect();
    const sx = (clientX - r.left - last2DTransform.ox) / last2DTransform.s;
    const sy = data.height - (clientY - r.top - last2DTransform.oy) / last2DTransform.s;
    return [sx, sy];
  };

  let pdrag = null;
  canvas.addEventListener('pointerdown', (ev) => {
    if (mode === 'floorplan' && state.measuring && ev.button === 0) {
      const pt = screenToScene2D(ev.clientX, ev.clientY);
      state.rulerA = pt;
      state.rulerB = pt;
      pdrag = { ruler: true };
      try { canvas.setPointerCapture(ev.pointerId); } catch {}
      draw();
      return;
    }
    pdrag = { x: ev.clientX, y: ev.clientY, btn: ev.button, shift: ev.shiftKey, yaw: state.yaw, pitch: state.pitch, px: state.panX, py: state.panY };
    canvas.style.cursor = 'grabbing';
    try { canvas.setPointerCapture(ev.pointerId); } catch {}
  });
  canvas.addEventListener('pointermove', (ev) => {
    if (pdrag?.ruler) {
      state.rulerB = screenToScene2D(ev.clientX, ev.clientY);
      draw();
      return;
    }
    if (pdrag) {
      const dx = ev.clientX - pdrag.x, dy = ev.clientY - pdrag.y;
      if (mode === 'layout3d' && pdrag.btn === 0 && !pdrag.shift) {
        state.yaw = pdrag.yaw + dx * 0.008;
        state.pitch = Math.max(0.08, Math.min(1.48, pdrag.pitch + dy * 0.008));
      } else {
        state.panX = pdrag.px + dx;
        state.panY = pdrag.py + dy;
      }
      draw();
      return;
    }
    // Live 2D coordinate + hover inspector
    if (mode === 'floorplan') {
      const [sx, sy] = screenToScene2D(ev.clientX, ev.clientY);
      const xUm = sx * umPerSceneX, yUm = sy * umPerSceneY;
      let hit = '';
      for (let li = data.layers.length - 1; li >= 0 && !hit; li--) {
        const l = data.layers[li];
        if (l.visible === false) continue;
        for (const p of l.polys) {
          if (pointInPoly(sx, sy, p.pts)) { hit = `${l.name}: ${p.label || 'polygon'}`; break; }
        }
      }
      hud.textContent = hit
        ? `(${xUm.toFixed(1)}, ${yUm.toFixed(1)} µm)  •  ${hit}  •  ${data.title}`
        : `(${xUm.toFixed(1)}, ${yUm.toFixed(1)} µm)  •  ${baseHudText}`;
    }
  });
  const endDrag = () => { pdrag = null; canvas.style.cursor = state.measuring ? 'crosshair' : 'grab'; };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const f = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
    if (mode === 'floorplan') state.zoom = Math.max(0.2, Math.min(20, state.zoom * f));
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
