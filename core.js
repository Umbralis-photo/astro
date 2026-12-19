// Astro-planner · motore di calcolo (senza interfaccia), usato da index.html e dai test.
// Richiede Astronomy Engine (variabile globale Astronomy).
"use strict";
const AP = (() => {

const R_EARTH = 6371000, K_REFR = 0.13;   // raggio terrestre (m), coefficiente di rifrazione terrestre
const rad = d => d * Math.PI / 180, deg = r => r * 180 / Math.PI;
// pausa per lasciare respirare la pagina: MessageChannel non viene rallentato quando la scheda è in secondo piano (setTimeout sì)
const yieldUI = () => new Promise(r => { const c = new MessageChannel(); c.port1.onmessage = () => r(); c.port2.postMessage(0); });
const wrap180 = x => ((((x + 180) % 360) + 360) % 360) - 180;

// ---------- geometria sulla sfera ----------
function bearingDist(a, b) {
  const p1 = rad(a.lat), p2 = rad(b.lat), dl = rad(b.lon - a.lon);
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  const brg = (deg(Math.atan2(y, x)) + 360) % 360;
  const h = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return { brg, d: 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(h))) };
}
function destination(a, brg, d) {
  const dd = d / R_EARTH, th = rad(brg), p1 = rad(a.lat), l1 = rad(a.lon);
  const p2 = Math.asin(Math.sin(p1) * Math.cos(dd) + Math.cos(p1) * Math.sin(dd) * Math.cos(th));
  const l2 = l1 + Math.atan2(Math.sin(th) * Math.sin(dd) * Math.cos(p1), Math.cos(dd) - Math.sin(p1) * Math.sin(p2));
  return { lat: deg(p2), lon: ((deg(l2) + 540) % 360) - 180 };
}
// angolo apparente sopra l'orizzonte di un punto più alto di dh metri a distanza d (curvatura + rifrazione terrestre)
function viewAngle(dh, d) { return deg(Math.atan2(dh - d * d / (2 * R_EARTH) * (1 - K_REFR), d)); }

// ---------- terreno: Terrain Tiles (AWS Open Data, formato "terrarium"), decodificate a mano ----------
const DEM = (() => {
  const tiles = new Map(), loading = new Map();
  const keyOf = (z, x, y) => (z * 16384 + x) * 16384 + y;
  const url = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
  let active = 0; const waiters = [], MAXC = 6;
  const acquire = () => active < MAXC ? (active++, Promise.resolve()) : new Promise(r => waiters.push(r));
  const release = () => { const w = waiters.shift(); if (w) w(); else active--; };
  let downloaded = 0;

  // PNG a 8 bit, RGB o RGBA, non interlacciato: decodifica esatta (niente canvas, niente gestione colore del browser)
  async function decode(buf) {
    const b = new Uint8Array(buf), dv = new DataView(buf);
    if (b[0] !== 0x89 || b[1] !== 0x50) throw new Error("tile non PNG (" + b.length + " byte: " + Array.from(b.slice(0, 6)).join(",") + ")");
    let p = 8, w = 0, h = 0, bd = 0, ct = 0, il = 0; const idat = [];
    while (p < b.length) {
      const len = dv.getUint32(p), type = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
      if (type === "IHDR") { w = dv.getUint32(p + 8); h = dv.getUint32(p + 12); bd = b[p + 16]; ct = b[p + 17]; il = b[p + 20]; }
      else if (type === "IDAT") idat.push(b.subarray(p + 8, p + 8 + len));
      else if (type === "IEND") break;
      p += 12 + len;
    }
    if (bd !== 8 || (ct !== 2 && ct !== 6) || il) throw new Error("formato PNG inatteso");
    const stream = new Blob(idat).stream().pipeThrough(new DecompressionStream("deflate"));
    const raw = new Uint8Array(await new Response(stream).arrayBuffer());
    const bpp = ct === 2 ? 3 : 4, stride = w * bpp, px = new Uint8Array(h * stride);
    for (let y = 0; y < h; y++) {
      const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride;
      for (let i = 0; i < stride; i++) {
        const x = raw[src + i], a = i >= bpp ? px[dst + i - bpp] : 0, u = y > 0 ? px[dst - stride + i] : 0;
        const c = i >= bpp && y > 0 ? px[dst - stride + i - bpp] : 0;
        let v;
        if (f === 0) v = x; else if (f === 1) v = x + a; else if (f === 2) v = x + u; else if (f === 3) v = x + ((a + u) >> 1);
        else if (f === 4) { const q = a + u - c, pa = Math.abs(q - a), pb = Math.abs(q - u), pc = Math.abs(q - c); v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? u : c); }
        else throw new Error("filtro PNG sconosciuto");
        px[dst + i] = v & 255;
      }
    }
    const el = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) { const o = i * bpp; el[i] = px[o] * 256 + px[o + 1] + px[o + 2] / 256 - 32768; }
    return { w, h, el };
  }

  function load(z, x, y) {
    const k = keyOf(z, x, y);
    if (tiles.has(k)) return Promise.resolve();
    if (loading.has(k)) return loading.get(k);
    const pr = (async () => {
      await acquire();
      try {
        for (let attempt = 0; ; attempt++) {
          try {
            const r = await fetch(url(z, x, y));
            if (r.status === 404 || r.status === 403) { tiles.set(k, null); return; }
            if (!r.ok) throw new Error("server terreno: " + r.status);
            tiles.set(k, await decode(await r.arrayBuffer())); downloaded++; return;
          } catch (e) { if (attempt >= 2) throw new Error(e.message + " · " + url(z, x, y)); await new Promise(r => setTimeout(r, 700 * (attempt + 1))); }
        }
      } finally { release(); }
    })();
    loading.set(k, pr);
    pr.then(() => loading.delete(k), () => loading.delete(k));
    return pr;
  }

  function pix(lat, lon, z) {
    const n = 256 * 2 ** z, s = Math.sin(rad(Math.max(-85, Math.min(85, lat))));
    return [(lon + 180) / 360 * n - 0.5, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n - 0.5];
  }
  function tileOf(z, i, j) { const n = 2 ** z; return [((Math.floor(i / 256) % n) + n) % n, Math.floor(j / 256)]; }
  function addTiles(lat, lon, z, set) {
    const [fx, fy] = pix(lat, lon, z), i = Math.floor(fx), j = Math.floor(fy), n = 2 ** z;
    for (const ii of [i, i + 1]) for (const jj of [j, j + 1]) { const [tx, ty] = tileOf(z, ii, jj); if (ty >= 0 && ty < n) set.add(keyOf(z, tx, ty)); }
  }
  async function loadKeys(set) {
    const need = [...set].filter(k => !tiles.has(k));
    if (!need.length) return;
    await Promise.all(need.map(k => load(Math.floor(k / 268435456), Math.floor(k / 16384) % 16384, k % 16384)));
  }
  // carica le tile che servono per una lista di punti {lat, lon, z}
  function ensure(points) { const set = new Set(); for (const p of points) addTiles(p.lat, p.lon, p.z, set); return loadKeys(set); }
  // carica tutte le tile di un quadrato di "radius" metri attorno a un punto
  function ensureBox(c, radius, z) {
    const dLat = deg(radius / R_EARTH), dLon = dLat / Math.cos(rad(c.lat)), set = new Set();
    const [x0, y0] = pix(c.lat + dLat, c.lon - dLon, z), [x1, y1] = pix(c.lat - dLat, c.lon + dLon, z);
    for (let tx = Math.floor(x0 / 256); tx <= Math.floor((x1 + 1) / 256); tx++)
      for (let ty = Math.floor(y0 / 256); ty <= Math.floor((y1 + 1) / 256); ty++) set.add(keyOf(z, ((tx % 2 ** z) + 2 ** z) % 2 ** z, ty));
    return loadKeys(set);
  }
  function val(z, i, j) {
    const [tx, ty] = tileOf(z, i, j), t = tiles.get(keyOf(z, tx, ty));
    if (!t) return NaN;
    return t.el[(((j % 256) + 256) % 256) * t.w + (((i % 256) + 256) % 256)];
  }
  // quota (m) con interpolazione bilineare; il mare (valori negativi = batimetria) vale 0; NaN se la tile non è caricata
  function at(lat, lon, z) {
    const [fx, fy] = pix(lat, lon, z), i = Math.floor(fx), j = Math.floor(fy), a = fx - i, b = fy - j;
    const v = (val(z, i, j) * (1 - a) + val(z, i + 1, j) * a) * (1 - b) + (val(z, i, j + 1) * (1 - a) + val(z, i + 1, j + 1) * a) * b;
    return v < 0 ? 0 : v;
  }
  async function elevations(pts, z = 12) { const q = pts.map(p => ({ lat: p.lat, lon: p.lon, z })); await ensure(q); return q.map(p => at(p.lat, p.lon, z)); }
  return { ensure, ensureBox, at, elevations, get downloaded() { return downloaded; } };
})();

// ---------- linea di vista lungo un raggio (zoom e passo crescono con la distanza) ----------
const RAY_MAX = 80000;
const zoomAt = s => s <= 8000 ? 12 : s <= 25000 ? 11 : 10;
const stepAt = s => s < 2000 ? 30 : s < 8000 ? 60 : s < 25000 ? 150 : 300;
function rayPts(o, brg, s0, s1) {
  const pts = [];
  for (let s = s0; s <= s1; s += stepAt(s)) { const p = destination(o, brg, s); p.s = s; p.z = zoomAt(s); pts.push(p); }
  return pts;
}
// angolo massimo del terreno nei tratti [a, b] del raggio; restituisce un risultato per tratto
async function rayMax(o, zEye, brg, ranges) {
  const s0 = Math.min(...ranges.map(r => r[0])), s1 = Math.max(...ranges.map(r => r[1]));
  const pts = rayPts(o, brg, s0, s1);
  await DEM.ensure(pts);
  return ranges.map(([a, b]) => {
    let max = -90, at = 0;
    for (const p of pts) {
      if (p.s < a || p.s > b) continue;
      const e = DEM.at(p.lat, p.lon, p.z);
      if (isNaN(e)) continue;
      const ang = viewAngle(e - zEye, p.s);
      if (ang > max) { max = ang; at = p.s; }
    }
    return { max, at };
  });
}
// linea dell'orizzonte (solo terreno) vista da "cam" per una lista di azimut
async function skyline(cam, zEye, azs) {
  const out = [];
  for (const az of azs) out.push((await rayMax(cam, zEye, az, [[100, RAY_MAX]]))[0].max);
  return out;
}

// ---------- astronomia ----------
const AU_KM = 149597870.7;
function altaz(body, date, obs) {
  const eq = Astronomy.Equator(body, date, obs, true, true);        // topocentrico, equinozio della data
  return Astronomy.Horizon(date, obs, eq.ra, eq.dec, "normal");      // con rifrazione atmosferica
}
const semiDiam = (body, distAU) => deg(Math.asin((body === "Moon" ? 1737.4 : 695700) / (distAU * AU_KM)));
function moonInfo(date) {
  return { illum: Astronomy.Illumination("Moon", date).phase_fraction, waxing: Astronomy.MoonPhase(date) < 180 };
}
function lightLabel(a) { return a > 6 ? "giorno" : a > -0.8 ? "ora d'oro" : a > -4 ? "ora blu" : a > -6 ? "civile" : a > -12 ? "nautico" : a > -18 ? "astronomico" : "notte"; }

// ---------- ricerca inversa: dove mettersi e quando ----------
// o = { subj:{lat,lon}, subjH, subjAbs|null, camH, dMin, dMax (m), body:"Moon"|"Sun", from (ms UTC), days,
//       target:"sit"|"center"|"mid", phaseMin, phaseMax (0-1), waxing:"all"|"wax"|"wan",
//       sunMax (gradi, null = qualsiasi), motion:"all"|"rise"|"set", ridgeOnly:boolean }
async function findPlaces(o, onProg = () => {}, shouldStop = () => false) {
  const zG = o.dMax > 15000 ? 11 : 12, subj = o.subj, camH = o.camH;
  onProg(0, "Scarico il terreno attorno al soggetto…");
  await DEM.ensureBox(subj, o.dMax * 1.15 + 500, zG);
  await DEM.ensure([{ ...subj, z: 12 }]);
  const zSG = DEM.at(subj.lat, subj.lon, 12);
  if (isNaN(zSG)) throw new Error("quota del soggetto non disponibile");
  const zTop = (o.subjAbs != null ? o.subjAbs : zSG) + o.subjH, zBase = zTop - o.subjH;

  // angolo del bersaglio (centro dell'astro) visto da una fotocamera a distanza d con l'occhio a quota zE
  const tgt = (d, zE, r) => {
    const aT = viewAngle(zTop - zE, d);
    if (o.target === "sit") return aT + r;
    if (o.target === "mid") return (aT + viewAngle(zBase - zE, d)) / 2;
    if (o.target === "base") return viewAngle(zBase - zE, d);
    return aT;
  };
  function roots(B, d0, d1, ds, r, hAt) {
    const out = []; let prev = null;
    for (let d = d0; d <= d1 + 1e-6; d += ds) {
      const P = destination(subj, B, d), g = DEM.at(P.lat, P.lon, zG);
      if (isNaN(g)) { prev = null; continue; }
      const f = tgt(d, g + camH, r) - hAt(d);
      if (prev && (prev.f < 0) !== (f < 0)) out.push(prev.d + prev.f / (prev.f - f) * (d - prev.d));
      prev = { d, f };
    }
    return out;
  }

  // intervallo di altezze possibili (per scartare in fretta i momenti inutili)
  let aLo = 90, aHi = -90;
  for (let B = 0; B < 360; B += 3) for (let d = o.dMin; d <= o.dMax; d += Math.max(30, (o.dMax - o.dMin) / 60)) {
    const P = destination(subj, B, d), g = DEM.at(P.lat, P.lon, zG);
    if (isNaN(g)) continue;
    const zE = g + camH, t1 = viewAngle(zTop - zE, d), t0 = viewAngle(zBase - zE, d);
    aLo = Math.min(aLo, t0, t1); aHi = Math.max(aHi, t1);
  }
  aLo -= 0.4; aHi += 0.9 + deg(o.dMax / R_EARTH);

  const obsS = new Astronomy.Observer(subj.lat, subj.lon, zSG);
  const t0 = o.from, t1 = o.from + o.days * 86400000, COARSE = 10 * 60000, MIN = 60000;
  const ds = Math.max(15, (o.dMax - o.dMin) / 500);
  const pts = [], stats = { minutes: 0, solutions: 0, front: 0, ridge: 0, subjHidden: 0, noconv: 0, notEmerging: 0 };
  const phaseOK = mi => mi.illum >= o.phaseMin - 1e-9 && mi.illum <= o.phaseMax + 1e-9 &&
    (o.waxing === "all" || (o.waxing === "wax") === mi.waxing);

  let lastYield = Date.now();
  for (let tc = t0; tc < t1; tc += COARSE) {
    if (Date.now() - lastYield > 60) { onProg((tc - t0) / (t1 - t0) * 0.8, "Calcolo le posizioni…"); await yieldUI(); lastYield = Date.now(); if (shouldStop()) break; }
    const a = altaz(o.body, new Date(tc), obsS).altitude;
    if (a < aLo - 3 || a > aHi + 3) continue;
    if (o.body === "Moon") { const mi = moonInfo(new Date(tc)); if (mi.illum < o.phaseMin - 0.03 || mi.illum > o.phaseMax + 0.03) continue; }
    for (let t = tc; t < tc + COARSE && t < t1; t += MIN) {
      const date = new Date(t), time = Astronomy.MakeTime(date);
      const eq = Astronomy.Equator(o.body, time, obsS, true, true);
      const h0 = Astronomy.Horizon(time, obsS, eq.ra, eq.dec, "normal");
      if (h0.altitude < aLo || h0.altitude > aHi) continue;
      const rising = h0.azimuth < 180;
      if (o.motion === "rise" && !rising || o.motion === "set" && rising) continue;
      let mi = null;
      if (o.body === "Moon") { mi = moonInfo(time); if (!phaseOK(mi)) continue; }
      const sunAlt = o.body === "Sun" ? h0.altitude : altaz("Sun", time, obsS).altitude;
      if (o.body === "Moon" && o.sunMax != null && sunAlt > o.sunMax) continue;
      stats.minutes++;
      const r = semiDiam(o.body, eq.dist), B = (h0.azimuth + 180) % 360;
      for (const dRoot of roots(B, o.dMin, o.dMax, ds, r, d => h0.altitude - deg(d / R_EARTH))) {
        // affinamento: ricalcola l'astro dal punto trovato (orizzonte locale diverso) e ruota/sposta il punto
        let B1 = B, d1 = dRoot, ok = true, P, zE, hor;
        for (let it = 0; it < 3 && ok; it++) {
          P = destination(subj, B1, d1); zE = DEM.at(P.lat, P.lon, zG) + camH;
          hor = Astronomy.Horizon(time, new Astronomy.Observer(P.lat, P.lon, zE), eq.ra, eq.dec, "normal");
          B1 += wrap180(hor.azimuth - bearingDist(P, subj).brg);
          const altP = hor.altitude, dRef = d1;
          const rr = roots(B1, Math.max(o.dMin * 0.8, d1 - 400), Math.min(o.dMax * 1.05, d1 + 400), 8, r, d => altP + deg((dRef - d) / R_EARTH));
          if (!rr.length) { ok = false; break; }
          d1 = rr.reduce((m, x) => Math.abs(x - dRef) < Math.abs(m - dRef) ? x : m);
        }
        if (!ok) { stats.noconv++; continue; }
        P = destination(subj, B1, d1); zE = DEM.at(P.lat, P.lon, zG) + camH;
        hor = Astronomy.Horizon(time, new Astronomy.Observer(P.lat, P.lon, zE), eq.ra, eq.dec, "normal");
        const bc = bearingDist(P, subj), resAz = wrap180(hor.azimuth - bc.brg), resAlt = hor.altitude - tgt(bc.d, zE, r);
        if (Math.abs(resAz) > 0.03 || Math.abs(resAlt) > 0.03 || d1 < o.dMin || d1 > o.dMax) { stats.noconv++; continue; }
        stats.solutions++;
        pts.push({ t, lat: P.lat, lon: P.lon, d: bc.d, brg: bc.brg, zE, alt: hor.altitude, az: hor.azimuth, r, rising, sunAlt,
          illum: mi ? mi.illum : null, waxing: mi ? mi.waxing : null, resAz, resAlt,
          aTop: viewAngle(zTop - zE, bc.d), aBase: viewAngle(zBase - zE, bc.d) });
      }
    }
  }

  // controlli del terreno: davanti (copre luna o soggetto?) e dietro (la luna è già sopra la cresta?)
  const kept = [];
  for (let i = 0; i < pts.length; i++) {
    if (i % 25 === 0) { onProg(0.8 + 0.2 * i / pts.length, "Controllo il terreno davanti e dietro…"); await yieldUI(); if (shouldStop()) break; }
    const p = pts[i];
    const ranges = [[100, Math.max(100, p.d - 60)], [p.d + 60, RAY_MAX]];
    const [fr, bh] = await rayMax(p, p.zE, p.brg, ranges);
    p.front = p.d > 160 ? fr.max : -90; p.behind = bh.max; p.behindAt = bh.at;
    if (p.front >= p.aTop - 0.02) { stats.subjHidden++; continue; }
    if (p.front >= p.alt + p.r) { stats.front++; continue; }
    if (p.alt + p.r <= p.behind) { stats.ridge++; continue; }
    p.emerging = p.alt - p.r < p.behind;      // la luna sta spuntando (o scomparendo) dalla cresta
    p.frontPartial = p.front > p.alt - p.r;
    if (o.ridgeOnly && !p.emerging) { stats.notEmerging++; continue; }
    kept.push(p);
  }

  // raggruppa in eventi (minuti consecutivi)
  kept.sort((a, b) => a.t - b.t);
  const events = [];
  for (const p of kept) {
    const ev = events[events.length - 1];
    if (ev && p.t - ev.pts[ev.pts.length - 1].t <= 3 * MIN && ev.rising === p.rising) ev.pts.push(p);
    else events.push({ rising: p.rising, pts: [p] });
  }
  for (const ev of events) {
    const ps = ev.pts;
    ev.t0 = ps[0].t; ev.t1 = ps[ps.length - 1].t;
    ev.dMin = Math.min(...ps.map(p => p.d)); ev.dMax = Math.max(...ps.map(p => p.d));
    ev.emerging = ps.some(p => p.emerging);
    ev.best = ps[Math.floor(ps.length / 2)];
  }
  onProg(1, "");
  return { events, stats, zTop, zBase, zSubjGround: zSG, aLo, aHi };
}

// ---------- OpenStreetMap via Overpass: server pubblici; se uno è sovraccarico (502/504/429) si prova il successivo ----------
const OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter", "https://overpass.private.coffee/api/interpreter"];
async function overpass(q) {
  const errs = [];
  for (let k = 0; k < OVERPASS.length * 2; k++) {
    const u = OVERPASS[k % OVERPASS.length], host = new URL(u).host;
    if (k === OVERPASS.length) await new Promise(r => setTimeout(r, 4000));   // secondo giro dopo una pausa
    try {
      const r = await fetch(u, { method: "POST", body: "data=" + encodeURIComponent(q), headers: { "Content-Type": "application/x-www-form-urlencoded" } });
      const txt = await r.text();
      if (!r.ok) { errs.push(host + ": " + r.status); continue; }
      let j; try { j = JSON.parse(txt); } catch { errs.push(host + ": risposta non valida (" + txt.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) + ")"); continue; }
      if (j.remark && /error|timed out/i.test(j.remark) && !(j.elements || []).length) { errs.push(host + ": " + j.remark.slice(0, 80)); continue; }
      return j;
    } catch (e) { errs.push(host + ": " + e.message); }
  }
  throw new Error([...new Set(errs)].join("; "));
}

// ---------- strade e parcheggi vicini (OpenStreetMap via Overpass) ----------
async function roadsNear(tracks, withTracks) {
  // tracks: liste di punti {lat,lon}; chiede a Overpass le strade entro 250 m da ogni traccia
  const hw = "^(trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|road" + (withTracks ? "|track" : "") + ")$";
  const parts = [];
  for (const tr of tracks) {
    const step = Math.max(1, Math.ceil(tr.length / 15)), sel = tr.filter((_, i) => i % step === 0 || i === tr.length - 1);
    const coords = sel.map(p => p.lat.toFixed(5) + "," + p.lon.toFixed(5)).join(",");
    parts.push(`way["highway"~"${hw}"](around:250,${coords});`, `nwr["amenity"="parking"](around:250,${coords});`);
  }
  const j = await overpass(`[out:json][timeout:90];(${parts.join("")});out geom;`);
  const segs = [], parks = [];
  for (const el of j.elements) {
    const isPark = el.tags && el.tags.amenity === "parking";
    if (el.type === "node") { if (isPark) parks.push({ lat: el.lat, lon: el.lon }); continue; }
    const g = el.geometry || (el.members || []).flatMap(m => m.geometry || []);
    if (isPark) { if (g.length) parks.push({ lat: g.reduce((s, p) => s + p.lat, 0) / g.length, lon: g.reduce((s, p) => s + p.lon, 0) / g.length }); continue; }
    for (let i = 1; i < g.length; i++) segs.push([g[i - 1], g[i], el.tags.highway]);
  }
  return { segs, parks };
}
function nearestRoad(p, roads) {
  const kx = Math.cos(rad(p.lat)) * 111320, ky = 110574;
  let best = { d: Infinity, type: null };
  for (const [a, b, type] of roads.segs) {
    const ax = (a.lon - p.lon) * kx, ay = (a.lat - p.lat) * ky, bx = (b.lon - p.lon) * kx, by = (b.lat - p.lat) * ky;
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    const k = L2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
    const d = Math.hypot(ax + k * dx, ay + k * dy);
    if (d < best.d) best = { d, type };
  }
  let park = Infinity;
  for (const q of roads.parks) park = Math.min(park, Math.hypot((q.lon - p.lon) * kx, (q.lat - p.lat) * ky));
  return { road: best.d, roadType: best.type, park };
}

// ---------- soggetti nei dintorni (OpenStreetMap): cime, torri e antenne, chiese, castelli, fari ----------
// altezza: dal tag "height" se c'è, altrimenti un valore tipico (segnato come stimato, da correggere a mano)
const KINDS = {
  peak: { label: "cima", def: 0, col: "#b5835a" }, tower: { label: "torre", def: 30, col: "#e07a5f" },
  antenna: { label: "antenna", def: 40, col: "#e07a5f" }, church: { label: "chiesa", def: 30, col: "#b39ddb" },
  chapel: { label: "cappella", def: 10, col: "#b39ddb" }, castle: { label: "castello", def: 15, col: "#81b29a" },
  lighthouse: { label: "faro", def: 20, col: "#6fa8dc" }
};
const num = v => { const m = String(v ?? "").trim().replace(",", ".").match(/^(\d+(?:\.\d+)?)\s*m?$/); return m ? +m[1] : null; };
function kindOf(t) {
  if (t.natural === "peak" || t.natural === "volcano") return "peak";
  if (t.man_made === "lighthouse") return "lighthouse";
  if (t.historic === "castle") return "castle";
  if (["tower", "communications_tower", "mast"].includes(t.man_made)) {
    const tt = t["tower:type"] || "", h = num(t.height);
    if (/^(lighting|cooling|siren|climbing|pylon|minaret|bell_tower)$/.test(tt) && !t.name) return null;
    if (h != null && h < 8) return null;   // antenne e torrette di pochi metri: non sono soggetti
    if (t.man_made === "communications_tower") return "antenna";
    if (tt === "communication") return t.name || (h && h >= 20) ? "antenna" : null;
    if (t.man_made === "mast") return h && h >= 30 ? "antenna" : null;
    return t.name || tt === "observation" || tt === "defensive" || tt === "watchtower" || (h && h >= 20) ? "tower" : null;
  }
  if (/^(church|chapel|cathedral)$/.test(t.building || "") || t.amenity === "place_of_worship")
    return t.building === "chapel" || /kapelle|cappella|chapelle|chapel/i.test(t.name || "") ? "chapel" : "church";
  return null;
}
async function subjectsNear(c, radius, cats) {
  // riquadro (molto più veloce di "around" per raggi grandi); il cerchio esatto si applica dopo
  const dLat = deg(radius / R_EARTH), dLon = dLat / Math.cos(rad(c.lat)), parts = [];
  const A = `(${(c.lat - dLat).toFixed(5)},${(c.lon - dLon).toFixed(5)},${(c.lat + dLat).toFixed(5)},${(c.lon + dLon).toFixed(5)})`;
  if (cats.peak) parts.push(`node["natural"~"^(peak|volcano)$"]["name"]${A};`);
  if (cats.tower) parts.push(`nwr["man_made"~"^(tower|communications_tower|mast)$"]${A};`);
  if (cats.church) parts.push(`nwr["building"~"^(church|chapel|cathedral)$"]${A};`, `nwr["amenity"="place_of_worship"]["religion"="christian"]${A};`);
  if (cats.castle) parts.push(`nwr["historic"="castle"]${A};`);
  if (cats.lighthouse) parts.push(`nwr["man_made"="lighthouse"]${A};`);
  if (!parts.length) return [];
  const j = await overpass(`[out:json][timeout:120];(${parts.join("")});out center tags;`);
  const all = [];
  for (const el of j.elements) {
    const t = el.tags || {}, lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
    if (lat == null) continue;
    const kind = kindOf(t); if (!kind) continue;
    const hTag = num(t.height);
    all.push({ id: el.type[0] + el.id, kind, name: t.name || null, lat, lon, h: kind === "peak" ? 0 : (hTag ?? KINDS[kind].def),
      hEst: kind !== "peak" && hTag == null, ele: kind === "peak" ? num(t.ele) : null, d: bearingDist(c, { lat, lon }).d });
  }
  // doppioni (es. torre segnata come punto e come edificio): stesso gruppo entro 80 m → si tiene il più completo
  const grp = k => k === "antenna" ? "tower" : k === "chapel" ? "church" : k;
  const score = s => (s.name ? 2 : 0) + (s.hEst ? 0 : 1);
  all.sort((a, b) => score(b) - score(a));
  const out = [];
  for (const s of all) {
    if (s.d > radius) continue;
    if (out.some(o => grp(o.kind) === grp(s.kind) && bearingDist(o, s).d < 80)) continue;
    out.push(s);
  }
  return out.sort((a, b) => a.d - b.d);
}

// ---------- "resto qui": da un punto fisso, quali soggetti visibili si allineano con luna o sole ----------
// o = { cam:{lat,lon}, camH, body, target, from, days, phaseMin, phaseMax, waxing, sunMax, motion, shiftMax (m) }
async function scanHere(o, subjects, onProg = () => {}, shouldStop = () => false) {
  const tick = yieldUI;
  onProg(0, "Scarico il terreno attorno a te…");
  await DEM.ensure([{ ...o.cam, z: 12 }]);
  const zG = DEM.at(o.cam.lat, o.cam.lon, 12);
  if (isNaN(zG)) throw new Error("quota del punto non disponibile");
  const zC = zG + o.camH, stats = { subjects: subjects.length, near: 0, hidden: 0, visible: 0, ridge: 0, front: 0 };
  const vis = [];
  for (let i = 0; i < subjects.length; i++) {
    if (i % 10 === 0) { onProg(0.55 * i / subjects.length, `Controllo cosa si vede da qui (${i}/${subjects.length})…`); await tick(); if (shouldStop()) break; }
    const s = subjects[i], bd = bearingDist(o.cam, s);
    if (bd.d < 150) { stats.near++; continue; }
    const z = zoomAt(bd.d); await DEM.ensure([{ lat: s.lat, lon: s.lon, z }]);
    const zg = DEM.at(s.lat, s.lon, z); if (isNaN(zg)) continue;
    const zTop = (s.ele != null ? s.ele : zg) + s.h, zBase = zTop - s.h;
    const aTop = viewAngle(zTop - zC, bd.d), aBase = viewAngle(zBase - zC, bd.d);
    const [fr, bh] = await rayMax(o.cam, zC, bd.brg, [[100, Math.max(100, bd.d - 60)], [bd.d + 60, RAY_MAX]]);
    const front = bd.d > 160 ? fr.max : -90;
    if (front >= aTop - 0.02) { stats.hidden++; continue; }
    // con soggetti senza altezza (cime) "a metà" e "alla base" non hanno senso: luna appoggiata sulla cima
    const target = s.h <= 0 && (o.target === "mid" || o.target === "base") ? "sit" : o.target;
    vis.push({ s, d: bd.d, brg: bd.brg, zTop, zBase, aTop, aBase, front, behind: bh.max, behindAt: bh.at, target,
      visFrac: s.h > 0 ? Math.max(0, Math.min(1, (aTop - Math.max(front, aBase)) / (aTop - aBase))) : 1,
      // tolleranza laterale: quanto posso spostarmi, ma al massimo 8° (oltre, cambia troppo anche la distanza)
      tol: Math.min(8, Math.max(0.25, deg(Math.atan(o.shiftMax / bd.d)))) });
  }
  stats.visible = vis.length;
  if (!vis.length) return { hits: [], stats, zC, vis };

  // posizioni dell'astro, minuto per minuto, solo quando è all'altezza dei soggetti
  const aLo = Math.min(...vis.map(v => v.aBase)) - 1, aHi = Math.max(...vis.map(v => v.aTop)) + 1.5;
  const obs = new Astronomy.Observer(o.cam.lat, o.cam.lon, zC);
  const t0 = o.from, t1 = o.from + o.days * 86400000, COARSE = 10 * 60000, MIN = 60000, samples = [];
  let lastYield = Date.now();
  for (let tc = t0; tc < t1; tc += COARSE) {
    if (Date.now() - lastYield > 60) { onProg(0.55 + 0.4 * (tc - t0) / (t1 - t0), "Calcolo le posizioni di " + (o.body === "Moon" ? "luna" : "sole") + "…"); await tick(); lastYield = Date.now(); if (shouldStop()) break; }
    const a = altaz(o.body, new Date(tc), obs).altitude;
    if (a < aLo - 3 || a > aHi + 3) continue;
    for (let t = tc; t < tc + COARSE && t < t1; t += MIN) {
      const time = Astronomy.MakeTime(new Date(t)), eq = Astronomy.Equator(o.body, time, obs, true, true);
      const h = Astronomy.Horizon(time, obs, eq.ra, eq.dec, "normal");
      samples.push({ t, alt: h.altitude, az: h.azimuth, r: semiDiam(o.body, eq.dist) });
    }
  }
  onProg(0.96, "Cerco gli allineamenti…"); await tick();
  const phaseOK = mi => mi.illum >= o.phaseMin - 1e-9 && mi.illum <= o.phaseMax + 1e-9 && (o.waxing === "all" || (o.waxing === "wax") === mi.waxing);
  const hits = [];
  for (const v of vis) {
    const tgt = r => v.target === "sit" ? v.aTop + r : v.target === "mid" ? (v.aTop + v.aBase) / 2 : v.target === "base" ? v.aBase : v.aTop;
    for (let k = 1; k < samples.length; k++) {
      const p = samples[k - 1], q = samples[k];
      if (q.t - p.t !== MIN || Math.abs(wrap180(p.az - v.brg)) > v.tol + 1) continue;
      const fp = p.alt - tgt(p.r), fq = q.alt - tgt(q.r);
      if ((fp < 0) === (fq < 0)) continue;
      const f = fp / (fp - fq), t = p.t + f * MIN, az = (p.az + wrap180(q.az - p.az) * f + 360) % 360, alt = p.alt + (q.alt - p.alt) * f, r = p.r;
      const dAz = wrap180(az - v.brg);
      if (Math.abs(dAz) > v.tol) continue;
      const rising = q.alt > p.alt;
      if (o.motion === "rise" && !rising || o.motion === "set" && rising) continue;
      let mi = null;
      if (o.body === "Moon") { mi = moonInfo(new Date(t)); if (!phaseOK(mi)) continue; }
      const sunAlt = o.body === "Sun" ? alt : altaz("Sun", new Date(t), obs).altitude;
      if (o.body === "Moon" && o.sunMax != null && sunAlt > o.sunMax) continue;
      if (alt + r <= v.behind) { stats.ridge++; continue; }
      if (v.front >= alt + r) { stats.front++; continue; }
      hits.push({ v, s: v.s, t, az, alt, r, dAz, shift: v.d * Math.tan(rad(dAz)), rising, sunAlt,
        illum: mi ? mi.illum : null, waxing: mi ? mi.waxing : null, emerging: alt - r < v.behind });
    }
  }
  hits.sort((a, b) => a.t - b.t);
  onProg(1, "");
  return { hits, stats, zC, vis };
}

// ---------- meteo: Open-Meteo (previsione oraria fino a 16 giorni; gratis per uso non commerciale) ----------
const WX = (() => {
  const cells = new Map(), TTL = 3600000;
  const r1 = x => (Math.round(x * 10) / 10).toFixed(1);
  const key = p => r1(p.lat) + "," + r1(p.lon);
  const VARS = "cloud_cover,cloud_cover_low,cloud_cover_mid,cloud_cover_high,precipitation_probability,visibility";
  const inRange = t => t > Date.now() - 2 * 3600000 && t < Date.now() + 15.5 * 86400000;
  async function load(points) {
    const need = [...new Set(points.map(key))].filter(k => { const c = cells.get(k); return !c || Date.now() - c.at > TTL; });
    for (let i = 0; i < need.length; i += 40) {
      const ks = need.slice(i, i + 40);
      const u = "https://api.open-meteo.com/v1/forecast?latitude=" + ks.map(k => k.split(",")[0]).join(",") + "&longitude=" + ks.map(k => k.split(",")[1]).join(",") +
        "&hourly=" + VARS + "&forecast_days=16&timeformat=unixtime&timezone=GMT";
      const r = await fetch(u);
      if (!r.ok) throw new Error("meteo (Open-Meteo): " + r.status);
      let j = await r.json(); if (!Array.isArray(j)) j = [j];
      ks.forEach((k, n) => cells.set(k, { at: Date.now(), h: j[n].hourly }));
    }
  }
  function at(p, t) {
    const c = cells.get(key(p)); if (!c) return null;
    const h = c.h, i = Math.round((t / 1000 - h.time[0]) / 3600);
    if (i < 0 || i >= h.time.length || h.cloud_cover[i] == null) return null;
    return { cc: h.cloud_cover[i], low: h.cloud_cover_low[i], mid: h.cloud_cover_mid[i], high: h.cloud_cover_high[i],
      pp: h.precipitation_probability[i], vis: h.visibility[i], fetched: c.at };
  }
  // media sulle ore tra ta e tb (nuvole) e massimo della probabilità di pioggia
  function mean(p, ta, tb) {
    const xs = []; for (let t = Math.ceil(ta / 3600000) * 3600000; t <= tb; t += 3600000) { const w = at(p, t); if (w) xs.push(w); }
    if (!xs.length) return null;
    const avg = k => { const v = xs.map(x => x[k]).filter(x => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
    const pps = xs.map(x => x.pp).filter(x => x != null);
    return { cc: avg("cc"), low: avg("low"), mid: avg("mid"), high: avg("high"), pp: pps.length ? Math.max(...pps) : null, n: xs.length };
  }
  return { load, at, mean, inRange };
})();

// ---------- cielo profondo ----------
const GAL_CENTER = ["Centro galattico", "Sgr A*", "Nucleo della Via Lattea", "MW", 266.4168, -29.0078, null, null, null, "Sgr"];
// campioni di una notte (da mezzogiorno solare a mezzogiorno solare), ogni stepMin minuti
function nightSamples(lat, lon, elev, dateStr, stepMin = 10) {
  const obs = new Astronomy.Observer(lat, lon, elev || 0);
  const noon = Date.parse(dateStr + "T12:00:00Z") - lon / 15 * 3600000, out = [];
  for (let t = noon; t <= noon + 86400000; t += stepMin * 60000) {
    const time = Astronomy.MakeTime(new Date(t)), sun = altaz("Sun", time, obs), moon = altaz("Moon", time, obs);
    out.push({ t, time, sunAlt: sun.altitude, moonAlt: moon.altitude, moonAz: moon.azimuth,
      moonIllum: Astronomy.Illumination("Moon", time).phase_fraction, rot: Astronomy.Rotation_EQJ_HOR(time, obs) });
  }
  return { obs, samples: out, stepH: stepMin / 60 };
}
// altezza/azimut di un oggetto J2000 (precessione e nutazione incluse dalla rotazione)
function objAltAz(s, ra, dec) {
  const v = Astronomy.VectorFromSphere(new Astronomy.Spherical(dec, ra, 1), s.time);
  const h = Astronomy.HorizonFromVector(Astronomy.RotateVector(s.rot, v), "normal");
  return { alt: h.lat, az: h.lon };
}
function angSep(a1, z1, a2, z2) {
  const c = Math.sin(rad(a1)) * Math.sin(rad(a2)) + Math.cos(rad(a1)) * Math.cos(rad(a2)) * Math.cos(rad(z1 - z2));
  return deg(Math.acos(Math.max(-1, Math.min(1, c))));
}
// riassunto di un oggetto in una notte: ore utili al buio sopra minAlt, di cui senza luna sopra l'orizzonte
function objNight(night, o, minAlt) {
  const darkLim = night.samples.some(s => s.sunAlt <= -18) ? -18 : -12;
  let hDark = 0, hMoonless = 0, maxAlt = -90, maxT = null, sepAtMax = null, moonAtMax = null;
  for (const s of night.samples) {
    if (s.sunAlt > darkLim) continue;
    const h = objAltAz(s, o[4], o[5]);
    if (h.alt > maxAlt) { maxAlt = h.alt; maxT = s.t; sepAtMax = s.moonAlt > 0 ? angSep(h.alt, h.az, s.moonAlt, s.moonAz) : null; moonAtMax = s.moonAlt > 0 ? s.moonIllum : 0; }
    if (h.alt >= minAlt) { hDark += night.stepH; if (s.moonAlt < -0.5) hMoonless += night.stepH; }
  }
  return { hDark, hMoonless, maxAlt, maxT, sepAtMax, moonAtMax, darkLim };
}
function darkWindow(night) {
  const lim = night.samples.some(s => s.sunAlt <= -18) ? -18 : night.samples.some(s => s.sunAlt <= -12) ? -12 : null;
  if (lim === null) return { lim: null };
  const d = night.samples.filter(s => s.sunAlt <= lim), ml = d.filter(s => s.moonAlt < -0.5);
  return { lim, start: d[0].t, end: d[d.length - 1].t, hours: d.length * night.stepH, moonlessH: ml.length * night.stepH };
}

// ---------- attrezzatura ----------
function rigInfo(r) {
  const fovW = 2 * deg(Math.atan(r.sw / (2 * r.f))), fovH = 2 * deg(Math.atan(r.sh / (2 * r.f)));
  const pitch = r.pw ? r.sw / r.pw * 1000 : null;                 // micron
  const scale = pitch ? 206.265 * pitch / r.f : null;            // secondi d'arco per pixel
  const crop = 43.27 / Math.hypot(r.sw, r.sh);
  const npf = pitch && r.N ? (35 * r.N + 30 * pitch) / r.f : null; // regola NPF semplificata, secondi
  return { fovW, fovH, pitch, scale, crop, npf, r500: 500 / (r.f * crop) };
}
// quanto sta un oggetto (primi d'arco) nel campo: frazione del lato corto o pannelli del mosaico
function fitInFrame(majArcmin, minArcmin, info) {
  if (!majArcmin) return null;
  const a = majArcmin / 60, b = (minArcmin || majArcmin) / 60, W = info.fovW, H = info.fovH;
  const fillBest = Math.min(Math.max(a / W, b / H), Math.max(a / H, b / W));   // ruotando la fotocamera
  if (fillBest <= 0.9) return { fill: fillBest, mosaic: null };
  const nx = Math.ceil((a - W) / (W * 0.8)) + 1, ny = Math.ceil(Math.max(0, b - H) / (H * 0.8)) + 1;
  return { fill: fillBest, mosaic: [Math.max(1, nx), Math.max(1, ny)] };
}

return { R_EARTH, rad, deg, wrap180, bearingDist, destination, viewAngle, DEM, rayMax, skyline, altaz, semiDiam, moonInfo, lightLabel,
  findPlaces, roadsNear, nearestRoad, overpass, KINDS, subjectsNear, scanHere, WX, GAL_CENTER, nightSamples, objAltAz, objNight, darkWindow, angSep, rigInfo, fitInFrame };
})();
