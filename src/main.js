import * as THREE from 'three';
import GUI from 'lil-gui';
import { Board } from './sim/board.js';
import { Expert } from './sim/expert.js';
import { REEF } from './sim/bathymetry.js';
import { SimClient } from './simclient.js';
import { SimWater, FarOcean, makeWaterUniforms } from './render/water.js';
import { makeSky, makeTerrain, makeLights } from './render/scenery.js';
import { Spray } from './render/spray.js';
import { Wake } from './render/wake.js';
import { SurferModel } from './render/surfer.js';
import { JetSki } from './render/jetski.js';
import { Ski } from './sim/ski.js';
import { Minimap } from './render/minimap.js';
import { Director, CAM_MODES, CLIFF_POS } from './render/director.js';
import { parseNDBC, swellFromRecord, windInFrame, sunInFrame } from './sim/buoy.js';
import { DAYS } from './data/days.js';

const $ = (id) => document.getElementById(id);
const SIM_DT = 1 / 40, SUBSTEPS = 12; // solver step (3 m grid); the water mesh interpolates between steps

async function main() {
  const canvas = $('c');
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.95;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 20000);
  const sunDir = new THREE.Vector3(-0.38, 0.27, 0.88).normalize(); // low winter afternoon sun over the ocean

  setLoading('Loading the reef (NOAA bathymetry) and spinning up the swell…');
  const qs = new URLSearchParams(location.search);
  let dayTag = '', dayCaption = ''; // ' · Nov 14, 2026' when a real day is loaded
  const client = await new SimClient({ seed: 7, warp: +(qs.get('warp') || 12) }).init();
  setLoading('');

  const uniforms = makeWaterUniforms(sunDir);
  const water = new SimWater(client.depth, uniforms);
  const far = new FarOcean(uniforms, client.swellInfo);
  client.onSwell = (info) => far.setSwell(info);
  const terrain = makeTerrain();
  scene.add(water.mesh, far.mesh, makeSky(sunDir), terrain);
  const lights = makeLights(scene, sunDir);
  const top = terrain.userData.pointTop;
  if (top && top.h > 0) { const toPeak = new THREE.Vector3(REEF.peak.x - top.x, 0, REEF.peak.z - top.z).normalize(); CLIFF_POS.set(top.x + toPeak.x * 60, top.h + 4, top.z + toPeak.z * 60); }

  const board = new Board(client);
  const skiSim = new Ski(client); board.ski = skiSim;
  const expert = new Expert(board, client, { ski: skiSim }); expert.enabled = !qs.has('manual');
  const surfer = new SurferModel(); surfer.addTo(scene);
  const ski = new JetSki(); ski.addTo(scene);
  const spray = new Spray(); scene.add(spray.points);
  const boardWake = new Wake({ width: 0.35, spread: 0.45, life: 12, spacing: 0.6 });
  const skiWake = new Wake({ width: 0.7, spread: 0.6, life: 8, spacing: 1.2, strength: 0.6 });
  scene.add(boardWake.mesh, skiWake.mesh);
  const minimap = new Minimap($('map'), client.depth);

  const state = { paused: false, timeScale: 1, started: false, instruments: false };
  const L = expert.o.mode === 'tow' ? expert.towSpot : expert.paddleSpot;
  board.respawn(L.x, L.z, 0);
  Object.assign(skiSim, { x: L.x, z: L.z + 3, h: expert.faceSwell }); skiSim.cmd.h = skiSim.h;
  if (expert.o.mode === 'tow' && expert.enabled) board.attachTo(skiSim, 'seat');

  // ---------- captions (documentary style) ----------
  const caps = [];
  function caption(text, kind = 'info') {
    const el = document.createElement('div'); el.className = `cap ${kind}`; el.textContent = text;
    $('captions').appendChild(el); caps.push({ el, t: 0 });
    while (caps.length > 4) caps.shift().el.remove();
  }

  // ---------- solver -> physics coupling ----------
  const buoyHist = [];
  // Board physics runs every rendered frame (smooth motion), against the latest wave
  // fields; it's kept within a couple of solver steps of the wave solver's clock.
  let boardT = client.t, fieldsT0 = client.t, fieldsT1 = client.t;
  function stepBoard(sdt) {
    let step = Math.min(sdt, client.t + 2 * SIM_DT - boardT);
    if (boardT < client.t - 0.15) step = client.t - boardT; // catch up after a stall
    if (step <= 0) return;
    if (expert.enabled) expert.update(step); else { syncInput(); manualSki(); }
    skiSim.update(step);
    const nSub = Math.max(1, Math.ceil(step * 480));
    for (let k = 0; k < nSub; k++) board.step(step / nSub, SIM_DT);
    boardT += step;
  }
  client.onFields = (n, dt) => {
    void n; void dt;
    water.update(client.f);
    fieldsT0 = fieldsT1; fieldsT1 = client.t;
    buoyHist.push(client.buoy); if (buoyHist.length > 600) buoyHist.shift();
    if (board.message) { if (!expert.enabled || /Wipe|Buried|Washed|Pearled|Caught|Thrown|Lost bal|Flipped|landing|Surfaces|Wave \d/.test(board.message)) caption(board.message.replace(/ — press any move key to climb back on/, ''), board.state === 'wiped' ? 'wipe' : 'info'); board.message = ''; }
  };

  // ---------- input ----------
  const keys = new Set();
  const inp = board.input;
  function syncInput() {
    inp.paddle = keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0;
    inp.back = keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0;
    inp.steer = (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0) - (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0);
    inp.duck = keys.has('ShiftLeft') || keys.has('ShiftRight');
    inp.tow = keys.has('KeyT');
  }
  // you have the board: the driver tows when you hold T, otherwise shadows you from outside
  function manualSki() {
    const k = skiSim;
    if (board.attach) return;
    if (inp.tow) { const f = board.forward(); k.cmd.h = Math.atan2(f.x, f.z); k.cmd.v = 16; if (Math.hypot(board.pos.x - k.x, board.pos.z - k.z) > 30) k.goTo(board.pos.x, board.pos.z, 4, 18); }
    else k.goTo(board.pos.x + 25, board.pos.z + 45, 0, 14);
  }
  function setExpert(on) {
    expert.enabled = on; if (board.attach) board.attachTo(skiSim, null);
    if (on) { expert.setPhase(board.state === 'standing' ? 'trim' : 'wait'); caption('Expert back in control', 'info'); }
    else { inp.paddle = inp.back = inp.steer = 0; inp.tow = inp.duck = false; caption('You have the board — W paddle · A/D steer · Space pop up · T tow · Shift duck dive', 'info'); }
    $('who').textContent = (on ? 'Expert riding' : 'You are riding') + dayTag;
  }
  window.addEventListener('keydown', (e) => {
    if (e.target && e.target.tagName === 'INPUT') return;
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)) e.preventDefault();
    if (!state.started) start();
    if (e.repeat) return;
    keys.add(e.code);
    if (e.code === 'KeyM') setExpert(!expert.enabled);
    if (!expert.enabled && e.code === 'Space') inp.popup = true;
    if (e.code === 'KeyR') { board.respawn(L.x, L.z, 0); expert.setPhase('wait'); }
    if (e.code === 'KeyC') setCam(CAM_MODES[(CAM_MODES.indexOf(director.mode) + 1) % CAM_MODES.length]);
    if (e.code.startsWith('Digit')) { const i = +e.code.slice(5); if (CAM_MODES[i]) setCam(CAM_MODES[i]); if (i === 0) setCam('auto'); }
    if (e.code === 'KeyP') state.paused = !state.paused;
    if (e.code === 'KeyI') { state.instruments = !state.instruments; $('inst').style.display = state.instruments ? '' : 'none'; }
    if (e.code === 'KeyN') $('mapp').style.display = $('mapp').style.display === 'none' ? '' : 'none';
    if (e.code === 'KeyH' || e.code === 'Slash') $('help').style.display = $('help').style.display === 'none' ? '' : 'none';
    if (e.code === 'KeyX') uniforms.uContours.value = 1 - uniforms.uContours.value;
    if (e.code === 'KeyG') gui._hidden ? gui.show() : gui.hide();
  });
  window.addEventListener('keyup', (e) => keys.delete(e.code));
  window.addEventListener('blur', () => keys.clear());
  $('start').addEventListener('click', () => start());
  function start() { state.started = true; $('start').style.display = 'none'; }

  // ---------- cameras ----------
  const orbit = null;
  camera.position.set(L.x - 5, 5, L.z - 10);
  const director = new Director(camera, client, surfer, orbit);
  director.attachMouse(canvas);
  director.onModeChange = (m) => { guiState.camera = m; gui.controllersRecursive().forEach((c) => c.updateDisplay()); };
  function setCam(m) {
    director.setMode(m);
    guiState.camera = m; gui.controllersRecursive().forEach((c) => c.updateDisplay());
  }

  // ---------- GUI ----------
  const gui = new GUI({ title: 'Conditions' }); gui.close();
  const guiState = {
    setAmp: 5.2, period: 17, dirDeg: -15, spreadDeg: 16, seed: 3,
    mode: expert.o.mode, wind: 4, breakSteep: 0.45, lipThrow: 0.35, timeScale: 1, camera: 'auto', spray: true,
  };
  const pushSwell = () => client.setSwell({ setAmp: guiState.setAmp, period: guiState.period, dirDeg: guiState.dirDeg, spreadDeg: guiState.spreadDeg, seed: guiState.seed | 0 });
  const fs = gui.addFolder('Swell');
  fs.add(guiState, 'setAmp', 1, 8, 0.1).name('set size (m amplitude)').onFinishChange(pushSwell);
  fs.add(guiState, 'period', 10, 22, 0.5).name('period (s)').onFinishChange(pushSwell);
  fs.add(guiState, 'dirDeg', -35, 25, 1).name('direction (°, − = more W)').onFinishChange(pushSwell);
  fs.add(guiState, 'spreadDeg', 0, 30, 1).name('spread (°)').onFinishChange(pushSwell);
  fs.add(guiState, 'seed', 1, 99, 1).name('sea state seed').onFinishChange(pushSwell);
  const fsu = gui.addFolder('Surfer');
  fsu.add(guiState, 'mode', ['tow', 'paddle']).name('approach').onChange((v) => { expert.o.mode = v; if (board.attach) expert.setSki('return'); else { expert.setPhase('afterRide'); expert.setSki('rescue'); } });
  fsu.add({ m: () => setExpert(!expert.enabled) }, 'm').name('take over / hand back (M)');
  // ---- real days: replay the buoy record for a given date/time ----
  const days = DAYS.map((d) => ({ label: d.label, recs: d.records.map((r) => ({ time: r[0], wdir: r[1], wspd: r[2], gst: r[3], wvht: r[4], dpd: r[5], mwd: r[6], bands: r[7] && r[7].map((b) => ({ f: b[0], df: b[1], S: b[2], dir: b[3], r1: b[4] })), extra: r[8] || null })) }));
  const dayState = { day: 'Synthetic big day', hour: 0 };
  const fd = gui.addFolder('Real day (NOAA buoys)');
  const localTime = (ms) => new Date(ms).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  const compass = (d) => ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'][Math.round(((d % 360) + 360) % 360 / 22.5) % 16];
  let daySel, hourSel;
  function applyRecord(rec, dayLabel) {
    const sw = swellFromRecord(rec);
    if (!sw.components.length) { caption('No usable wave data in that record', 'warn'); return; }
    client.setSwell({ components: sw.components, scale: 1 });
    const w = windInFrame(rec);
    if (w) { spray.wind.set(w.x, 0, w.z); uniforms.uChop.value = Math.max(0.35, Math.min(2.0, 0.35 + w.speed / 7 * (w.z < 0 ? 1.3 : 0.8))); }
    const sun = sunInFrame(rec.time);
    const el = Math.max(sun.y, 0.03); sunDir.set(sun.x, el, sun.z).normalize();
    lights.sun.position.copy(sunDir).multiplyScalar(1000);
    renderer.toneMappingExposure = 0.3 + 0.65 * Math.min(1, Math.max(0, (sun.elevation + 6) / 18));
    const kt = (v) => Math.round(v * 1.944);
    dayCaption = `${localTime(rec.time)} — ${rec.extra?.src || 'NDBC buoy'}: ${isFinite(rec.wvht) ? rec.wvht.toFixed(1) + ' m' : '?'} @ ${isFinite(rec.dpd) ? Math.round(rec.dpd) + ' s' : '?'} from ${isFinite(rec.mwd) ? compass(rec.mwd) + ' (' + Math.round(rec.mwd) + '°)' : '?'}, wind ${w ? kt(w.speed) + ' kt ' + compass(w.from) : '?'}`;
    caption(dayCaption, 'set');
    dayTag = ` · ${dayLabel}`; $('who').textContent = `${expert.enabled ? 'Expert riding' : 'You are riding'}${dayTag}`;
  }
  function refreshDayUI() {
    if (daySel) daySel.destroy(); if (hourSel) hourSel.destroy();
    daySel = fd.add(dayState, 'day', ['Synthetic big day', ...days.map((d) => d.label)]).name('day').onChange(pickDay);
    hourSel = fd.add(dayState, 'hour', { '—': 0 }).name('time (Pacific)').onChange(pickHour);
  }
  const hourLabel = (r) => `${new Date(r.time).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' })} · ${isFinite(r.wvht) ? r.wvht.toFixed(1) + ' m' : '?'} @ ${isFinite(r.dpd) ? Math.round(r.dpd) + 's' : '?'}${sunInFrame(r.time).elevation < 0 ? ' (dark)' : ''}`;
  function pickDay(label) {
    const d = days.find((x) => x.label === label);
    if (!d) { client.setSwell({ components: null, setAmp: guiState.setAmp, period: guiState.period, dirDeg: guiState.dirDeg, spreadDeg: guiState.spreadDeg, seed: guiState.seed | 0 }); uniforms.uChop.value = 1; dayTag = ''; $('who').textContent = expert.enabled ? 'Expert riding' : 'You are riding'; return; }
    hourSel.destroy();
    hourSel = fd.add(dayState, 'hour', Object.fromEntries(d.recs.map((r, i) => [hourLabel(r), i]))).name('time (Pacific)').onChange(pickHour);
    // default to the biggest record of the day
    const lit = (r) => sunInFrame(r.time).elevation > 0; // from first light: nobody tows in the dark
    // the biggest *energy* hour, not just the tallest: power goes as H² T, and Mavericks wants period
    const pow = (r) => (r.extra?.swh ?? r.wvht ?? 0) ** 2 * (r.extra?.swp ?? r.dpd ?? 0);
    let bi = -1; d.recs.forEach((r, i) => { if (lit(r) && (bi < 0 || pow(r) > pow(d.recs[bi]))) bi = i; });
    if (bi < 0) bi = 0;
    dayState.hour = bi; hourSel.updateDisplay(); applyRecord(d.recs[bi], d.label);
  }
  function pickHour(i) { const d = days.find((x) => x.label === dayState.day); if (d) applyRecord(d.recs[Math.round(i)], d.label); }
  refreshDayUI();
  // ?day=2026-11-14 (or any label prefix) loads that day on start
  const qd = qs.get('day');
  if (qd) {
    const want = new Date(qd + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    const d = days.find((x) => x.label.startsWith(want) || x.label.startsWith(qd));
    if (d) { dayState.day = d.label; daySel.updateDisplay(); pickDay(d.label); }
  }
  // load any day from NDBC realtime files (46012.txt, .data_spec, .swdir, .swr1) dropped in here
  const fileIn = document.createElement('input'); fileIn.type = 'file'; fileIn.multiple = true; fileIn.style.display = 'none'; document.body.appendChild(fileIn);
  fileIn.addEventListener('change', async () => {
    const parts = {};
    for (const f of fileIn.files) { const t = await f.text(); const n = f.name.toLowerCase(); if (n.endsWith('.data_spec')) parts.data_spec = t; else if (n.endsWith('.swdir')) parts.swdir = t; else if (n.endsWith('.swr1')) parts.swr1 = t; else if (n.endsWith('.txt') || n.endsWith('.spec')) parts.txt = n.endsWith('.txt') ? t : (parts.txt || ''); }
    const recs = parseNDBC(parts);
    if (!recs.length) { caption('Could not read those buoy files', 'warn'); return; }
    const byDay = new Map();
    for (const r of recs) { const k = new Date(r.time).toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', year: 'numeric' }); if (!byDay.has(k)) byDay.set(k, []); byDay.get(k).push(r); }
    for (const [k, rs] of byDay) if (!days.find((d) => d.label === k)) days.push({ label: k, recs: rs });
    refreshDayUI(); caption(`Loaded ${recs.length} buoy records over ${byDay.size} days`, 'info');
  });
  fd.add({ load: () => fileIn.click() }, 'load').name('load NDBC buoy files…');

  const fw = gui.addFolder('Wind, breaking, time'); fw.close();
  fw.add(guiState, 'wind', -10, 15, 0.5).name('offshore wind (m/s)').onChange((v) => spray.wind.set(0, 0, v));
  fw.add(guiState, 'breakSteep', 0.3, 0.9, 0.01).name('break slope').onChange((v) => client.setSWE({ breakSteep: v, breakFull: v + 0.35 }));
  fw.add(guiState, 'lipThrow', 0, 2.5, 0.05).name('lip throw (visual)').onChange((v) => client.setSurf({ lipThrow: v }));
  fw.add(guiState, 'timeScale', 0.1, 1.5, 0.05).name('time scale').onChange((v) => (state.timeScale = v));
  fw.add(guiState, 'spray').onChange((v) => (spray.rate = v ? 1 : 0));
  gui.add(guiState, 'camera', CAM_MODES).name('camera (C / 0–8)').onChange((m) => director.setMode(m));

  // ---------- HUD ----------
  for (const el of document.querySelectorAll('.cap')) el.remove();
  const buoyCtx = $('buoy').getContext('2d');
  let fpsAcc = 0, fpsN = 0, fps = 60, mapT = 0;
  const tmpS = {};
  function hud(dt) {
    for (let i = caps.length - 1; i >= 0; i--) { const c = caps[i]; c.t += dt; c.el.style.opacity = Math.max(0, Math.min(1, 6 - c.t)); if (c.t > 6.5) { c.el.remove(); caps.splice(i, 1); } }
    $('shot').textContent = ({ towside: 'from the tow ski', front: 'drone, in front of the wave', cliff: 'from the Pillar Point bluff (wheel zooms)', channel: 'from the channel boat (wheel zooms)', photographer: 'water photographer', free: 'free camera — drag to orbit, 0 for director', lineup: 'in the lineup' })[director.label] || director.label;
    fpsAcc += dt; fpsN++; if (fpsAcc > 0.5) { fps = fpsN / fpsAcc; fpsAcc = 0; fpsN = 0; }
    $('stats').textContent = `${fps.toFixed(0)} fps · solver ${client.ms.toFixed(1)}+${client.msSurf.toFixed(1)} ms · ${expert.stats.rides.length} rides · ${expert.stats.wipeouts} wipeouts${state.paused ? ' · PAUSED' : ''}`;
    mapT += dt; if (mapT > 0.12 && $('mapp').style.display !== 'none') { mapT = 0; minimap.draw(client.f, board, expert); }
    if (state.instruments) {
      $('speed').textContent = `${(board.speed() * 2.237).toFixed(0)} mph`;
      let hi = -1e9, lo = 1e9; for (let a = -36; a <= 36; a += 4) { client.sample(board.pos.x, board.pos.z + a, tmpS); hi = Math.max(hi, tmpS.eta); lo = Math.min(lo, tmpS.eta); }
      $('face').textContent = `${Math.round((hi - lo) * 3.28)} ft`;
      $('bal').style.transform = `translateX(${Math.max(-1, Math.min(1, board.balance.roll / 1.15)) * 50}px)`;
      $('phase').textContent = expert.enabled ? expert.phase : board.state;
      const W = 160, H = 40; buoyCtx.clearRect(0, 0, W, H);
      buoyCtx.strokeStyle = '#7fe3ff'; buoyCtx.lineWidth = 1.2; buoyCtx.beginPath();
      const n = buoyHist.length; for (let i = 0; i < n; i++) { const x = W - (n - i) / 600 * W, y = H / 2 - buoyHist[i] / 6 * (H / 2); i ? buoyCtx.lineTo(x, y) : buoyCtx.moveTo(x, y); } buoyCtx.stroke();
    }
  }

  // ---------- loop ----------
  function resize() {
    const w = window.innerWidth, h = window.innerHeight;
    renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix();
    spray.material.uniforms.uScale.value = h * 0.9;
  }
  window.addEventListener('resize', resize); resize();
  setExpert(expert.enabled);
  caps.forEach((c) => c.el.remove()); caps.length = 0;
  caption(dayCaption || 'Mavericks, Pillar Point. Afternoon session — the tow teams are working the outside peak.', 'set');
  const clock = new THREE.Clock();
  let acc = 0;
  window.__surf = { board, client, camera, state, setCam, expert, director, scene, water, far, dayState };
  function frame() {
    const dt = Math.min(clock.getDelta(), 0.1);
    if (!state.paused) acc += dt * state.timeScale;
    if (acc > 4 * SIM_DT) acc = 4 * SIM_DT;
    const n = Math.floor(acc / SIM_DT);
    if (n > 0 && !client.pending) { client.request(n, SIM_DT); acc -= n * SIM_DT; }
    const sdt = state.paused ? 0 : dt * state.timeScale;
    if (sdt > 0) stepBoard(sdt);
    for (const e of expert.events.splice(0)) caption(e.text, e.kind);
    if (sdt > 0) { spray.spawnFrom(client.f, sdt); spray.update(sdt, (x, z, o) => client.sample(x, z, o)); }
    // show the water at the board's clock: blend the last two solver frames
    const span = Math.max(1e-4, fieldsT1 - fieldsT0), tShow = Math.min(fieldsT1, Math.max(fieldsT0, boardT - SIM_DT));
    uniforms.uLerp.value = (tShow - fieldsT0) / span; uniforms.uTime.value = tShow;
    surfer.update(board, sdt);
    ski.update(skiSim, board, surfer);
    if (sdt > 0) {
      const smp = (x, z, o) => client.sample(x, z, o);
      const f = board.forward(), planing = (board.state === 'standing' || board.state === 'popping') && board.info.wet && !board.carried;
      const hAt = (x, z) => water.heightAt(x, z, uniforms.uLerp.value);
      const tx = board.pos.x - f.x * 0.9, tz = board.pos.z - f.z * 0.9;
      boardWake.update(sdt, planing, tx, tz, board.speed(), smp, hAt);
      // and stir the solver's foam field, so the line shows from the cliff and drifts with the water
      if (planing && board.speed() > 5) client.addFoam(tx, tz, Math.min(0.9, sdt * 4 * board.speed() / 12));
      // rail spray + churned bubbles off the tail; a fan of spray when he leans on a turn
      if (planing && board.speed() > 6 && spray.rate > 0) {
        const r = board.right(), sp = board.speed(), lean = Math.abs(board.lean || 0), n = Math.min(14, Math.floor(sdt * (40 + 140 * lean) * sp / 10));
        for (let i = 0; i < n; i++) {
          const side = (board.lean || 0) > 0 ? -1 : 1, a = Math.random();
          const y0 = hAt(tx, tz) + 0.05;
          spray.emit(tx + r.x * side * 0.3, y0, tz + r.z * side * 0.3,
            board.vel.x * 0.35 + r.x * side * (1.5 + 4 * lean) * a, 0.8 + 2.5 * lean * a + Math.random(), board.vel.z * 0.35 + r.z * side * (1.5 + 4 * lean) * a,
            0.5 + Math.random() * 0.7, 0.18 + 0.25 * Math.random(), 0);
        }
      }
      const st = skiSim.point(1.7);
      skiWake.update(sdt, true, st.x, st.z, skiSim.v, smp, hAt);
      if (skiSim.v > 5) client.addFoam(st.x, st.z, Math.min(0.9, sdt * 6 * skiSim.v / 15));
      if (skiSim.v > 8 && spray.rate > 0) { // rooster tail off the jet
        const f2 = skiSim.fwd(), n = Math.min(10, Math.floor(sdt * 9 * skiSim.v));
        for (let i = 0; i < n; i++) spray.emit(st.x, hAt(st.x, st.z) + 0.2, st.z, -f2.x * skiSim.v * 0.25 + (Math.random() - 0.5) * 2, 2.5 + Math.random() * 3, -f2.z * skiSim.v * 0.25 + (Math.random() - 0.5) * 2, 0.6 + Math.random() * 0.6, 0.25 + Math.random() * 0.3, 0);
      }
    }
    director.update(dt, board, expert, keys);
    surfer.rider.visible = director.label !== 'pov' || board.state === 'wiped';
    hud(dt);
    renderer.render(scene, camera);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

function setLoading(t) { const el = document.getElementById('loading'), go = document.getElementById('go'); if (el) { el.textContent = t; el.style.display = t ? '' : 'none'; } if (go) go.classList.toggle('wait', !!t && !/^Error/.test(t)); }

main().catch((e) => { console.error(e); setLoading('Error: ' + e.message); });
