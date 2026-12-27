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
import { tideAt, tideTurns, pacificParts, pacificTime, clockLabel, ft } from './sim/tide.js';
import { Recorder, ReplayView, rideMeta, scoreRide, unpackFrames, packFrames } from './sim/replay.js';
import { unpackSnapshot, packSnapshot } from './sim/snapshot.js';
import { DOMAIN } from './sim/config.js';
import { HITS } from './data/hits.js';

const $ = (id) => document.getElementById(id);
const SIM_DT = 1 / 40, FAST_DT = 1 / 20; // solver step (3 m grid); the water mesh interpolates between steps.
// Above ×1.5 the solver takes 1/20 s steps (its per-step rates scale with the step) so it keeps up.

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
  const water = new SimWater(client.depth0, uniforms);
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
  const boardWake = new Wake({ angle: 8, arm: 0.12, centre: 0.28, maxOff: 4, life: 6, spacing: 0.5, strength: 0.8 });
  const skiWake = new Wake({ angle: 16, arm: 0.22, centre: 0.6, maxOff: 9, life: 6, spacing: 1, strength: 0.6 });
  scene.add(boardWake.mesh, skiWake.mesh);
  const minimap = new Minimap($('map'), client.depth0);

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
  let curDt = SIM_DT, boardT = client.t, fieldsT0 = client.t, fieldsT1 = client.t, swapped = false;
  let solverLat = 0.02, solverCap = 3, reqAt = 0, clockRate = 1, seatDy = 0; // solver response time (s, smoothed) and the drawn clock's pace
  let replay = null, replayReq = null; // the greatest-hits replay being shown (the live session is parked meanwhile)
  const recorder = new Recorder();
  function stepBoard(sdt) {
    let step = Math.min(sdt, client.t - boardT);
    if (boardT < client.t - 0.75) step = client.t - boardT; // catch up after a real stall (a hidden tab)
    if (step <= 0) return;
    client.setView(boardT + step); // the water as drawn at the end of this step
    if (expert.enabled) expert.update(step); else { syncInput(); manualSki(); }
    skiSim.update(step);
    const nSub = Math.max(1, Math.ceil(step * 480));
    for (let k = 0; k < nSub; k++) { client.setView(boardT + step * (k + 1) / nSub); board.step(step / nSub, curDt); }
    boardT += step; client.setView(boardT);
  }
  // a solver frame becomes the newer of the pair being drawn (on a jump, both of them)
  client.onCommit = (jump) => {
    water.update(client.f); if (jump) water.update(client.f);
    fieldsT0 = client.tPrev; fieldsT1 = client.tB;
  };
  client.onFields = (n, dt) => {
    void n; void dt;
    if (reqAt) {
      const l = Math.max(1e-3, Math.min(0.25, (performance.now() - reqAt) / 1000));
      solverLat += (l - solverLat) * 0.2;
      solverCap += ((n * dt) / l - solverCap) * 0.15; // sim seconds it can make per real second
      reqAt = 0;
    }
    swapped = false;
    if (replay && replay.keepReq) { replay.keys.push(client.t); replay.keepReq = false; }
    if (replay) return;
    buoyHist.push(client.buoy); if (buoyHist.length > 600) buoyHist.shift();
    if (board.message && /Wipe|Buried|Washed|Pearled|Caught|Thrown|Lost bal|Flipped|landing|Surfaces|Wave \d/.test(board.message)) recorder.event(boardT, board.message.replace(/ — press any move key to climb back on/, ''), board.state === 'wiped' ? 'wipe' : 'info');
    if (board.message) { if (!expert.enabled || /Wipe|Buried|Washed|Pearled|Caught|Thrown|Lost bal|Flipped|landing|Surfaces|Wave \d/.test(board.message)) caption(board.message.replace(/ — press any move key to climb back on/, ''), board.state === 'wiped' ? 'wipe' : 'info'); board.message = ''; }
  };

  // ---------- session clock: sun and tide ----------
  // Sim time runs a wall clock at Pillar Point (Pacific time). The sun is placed from it, and
  // the tide (NOAA harmonics, sim/tide.js) sets the still-water level the solver runs at:
  // every metre of tide is a metre more water over the reef.
  const clk = { ms: defaultClock(qs), t: boardT };
  const nowMs = () => clk.ms + (boardT - clk.t) * 1000; // live session time (frozen while a replay plays)
  let sunT = -1e9;
  function setSun(ms) {
    const sun = sunInFrame(ms);
    sunDir.set(sun.x, Math.max(sun.y, 0.03), sun.z).normalize();
    lights.sun.position.copy(sunDir).multiplyScalar(1000);
    renderer.toneMappingExposure = 0.3 + 0.65 * Math.min(1, Math.max(0, (sun.elevation + 6) / 18));
  }
  function setClock(ms) { clk.ms = ms; clk.t = boardT; sunT = -1e9; tideInfoT = -1e9; tick(true); }
  let tideInfoT = -1e9, tideTxt = '';
  function tick(force) {
    const ms = nowMs();
    if (!replay) client.setTide(tideAt(ms));
    terrain.position.y = -client.tide; // the land doesn't move: the water (the sim's zero) rises against it
    if (force || Math.abs(ms - sunT) > 20000) { sunT = ms; setSun(ms); }
    if (force || Math.abs(ms - tideInfoT) > 30000) {
      tideInfoT = ms;
      const lvl = tideAt(ms), rising = tideAt(ms + 600000) > lvl;
      const nxt = tideTurns(ms, ms + 14 * 3600000)[0];
      tideTxt = `tide ${ft(lvl)} ft, ${rising ? 'rising' : 'falling'}${nxt ? ` · ${nxt.high ? 'high' : 'low'} ${clockLabel(nxt.t)} (${ft(nxt.h)} ft)` : ''}`;
      timeState.tide = tideTxt; timeState.date = dateStr(ms);
      if (timeCtl && document.activeElement?.closest?.('.lil-gui') == null) { timeState.time = +pacificParts(ms).hour.toFixed(2); timeCtl.updateDisplay(); }
      tideCtl && tideCtl.updateDisplay(); dateCtl && dateCtl.updateDisplay();
    }
    const day = new Date(ms).toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric' });
    $('clock').textContent = replay ? `Replay · ${replay.hit.meta.when || ''}` : `${day} · ${clockLabel(ms)} · ${tideTxt}`;
  }
  const timeState = { date: dateStr(clk.ms), time: +pacificParts(clk.ms).hour.toFixed(2), tide: '' };
  let timeCtl = null, tideCtl = null, dateCtl = null;

  // ---------- input ----------
  const keys = new Set();
  const inp = board.input;
  function syncInput() {
    inp.paddle = keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0;
    inp.back = keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0;
    inp.steer = (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0) - (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0);
    inp.duck = keys.has('ShiftLeft') || keys.has('ShiftRight');
    inp.tow = keys.has('KeyT');
    inp.pump = keys.has('KeyE') ? 1 : 0;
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
    else { inp.paddle = inp.back = inp.steer = inp.pump = 0; inp.tow = inp.duck = false; caption('You have the board — W paddle · A/D steer · Space pop up · E pump · T tow · Shift duck dive', 'info'); }
    $('who').textContent = (on ? 'Expert riding' : 'You are riding') + dayTag;
  }
  window.addEventListener('keydown', (e) => {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT')) return;
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)) e.preventDefault();
    if (!state.started) start();
    if (replay && (e.code === 'Space' || e.code === 'KeyP')) { if (!e.repeat) toggleReplayPause(); return; }
    if (replay && (e.code === 'ArrowLeft' || e.code === 'ArrowRight')) { seekTo((replay.seekReq ?? replay.seek ?? replay.t) + (e.code === 'ArrowLeft' ? -5 : 5)); return; }
    if (e.repeat) return;
    keys.add(e.code);
    if (e.code === 'KeyM') setExpert(!expert.enabled);
    if (!expert.enabled && e.code === 'Space') inp.popup = true;
    if (e.code === 'KeyR') { board.respawn(L.x, L.z, 0); expert.setPhase('wait'); }
    if (e.code === 'KeyC') setCam(CAM_MODES[(CAM_MODES.indexOf(director.mode) + 1) % CAM_MODES.length]);
    if (e.code.startsWith('Digit')) { const i = +e.code.slice(5); if (CAM_MODES[i]) setCam(CAM_MODES[i]); if (i === 0) setCam('auto'); }
    if (e.code === 'KeyP') setPaused(!state.paused);
    if (e.code === 'KeyF') toggleFullscreen();
    if (e.code === 'Escape' && replay) stopReplay();
    if (e.code === 'Equal' || e.code === 'Minus' || e.code === 'NumpadAdd' || e.code === 'NumpadSubtract') {
      const steps = [0.25, 0.5, 1, 1.5, 2, 3], up = e.code === 'Equal' || e.code === 'NumpadAdd';
      let i = steps.findIndex((v) => v >= state.timeScale - 1e-6); if (i < 0) i = steps.length - 1;
      if (up && steps[i] <= state.timeScale + 1e-6) i++; else if (!up) i--;
      state.timeScale = guiState.timeScale = steps[Math.max(0, Math.min(steps.length - 1, i))]; timeScaleCtl.updateDisplay();
      caption(`Time ×${state.timeScale}`, 'info');
    }
    if (e.code === 'KeyI') { state.instruments = !state.instruments; $('inst').style.display = state.instruments ? '' : 'none'; }
    if (e.code === 'KeyN') $('mapp').style.display = $('mapp').style.display === 'none' ? '' : 'none';
    if (e.code === 'KeyH' || e.code === 'Slash') $('help').style.display = $('help').style.display === 'none' ? '' : 'none';
    if (e.code === 'KeyX') uniforms.uContours.value = 1 - uniforms.uContours.value;
    if (e.code === 'KeyG') gui._hidden ? gui.show() : gui.hide();
  });
  window.addEventListener('keyup', (e) => keys.delete(e.code));
  window.addEventListener('blur', () => keys.clear());
  $('start').addEventListener('click', () => start());
  // P freezes the whole live session (water, surfer, ski, spray); the cameras can still be flown
  function setPaused(on) { state.paused = on; showPaused(); }
  function showPaused() { $('pausedTag').style.display = state.paused && !replay ? '' : 'none'; }
  // F: full screen (Esc, or F again, leaves it)
  function toggleFullscreen() {
    const d = document, el = d.documentElement;
    if (d.fullscreenElement || d.webkitFullscreenElement) (d.exitFullscreen || d.webkitExitFullscreen).call(d);
    else { const req = el.requestFullscreen || el.webkitRequestFullscreen; if (req) Promise.resolve(req.call(el, { navigationUI: 'hide' })).catch(() => caption('Full screen isn\'t available here', 'warn')); }
  }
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
  let timeScaleCtl = null;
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
    setClock(rec.time); // that day's sun and tide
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

  // ---- time of day + tide ----
  const ft2 = gui.addFolder('Time & tide');
  dateCtl = ft2.add(timeState, 'date').name('date (Pacific)').onFinishChange((v) => {
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(v.trim()); if (!m) { timeState.date = dateStr(nowMs()); dateCtl.updateDisplay(); return; }
    setClock(pacificTime(+m[1], +m[2], +m[3], pacificParts(nowMs()).hour));
  });
  timeCtl = ft2.add(timeState, 'time', 0, 23.75, 0.25).name('time of day (h)').onChange((h) => { const p = pacificParts(nowMs()); setClock(pacificTime(p.y, p.m, p.d, h)); });
  tideCtl = ft2.add(timeState, 'tide').name('tide').disable();
  ft2.add({ low: () => jumpToTide(false) }, 'low').name('jump to next daylight low tide');
  ft2.add({ high: () => jumpToTide(true) }, 'high').name('jump to next daylight high tide');
  function jumpToTide(high) {
    const ms = nowMs(), t = tideTurns(ms, ms + 3 * 86400000).find((x) => x.high === high && sunInFrame(x.t).elevation > 5);
    if (t) { setClock(t.t); caption(`${high ? 'High' : 'Low'} tide, ${clockLabel(t.t)}: ${ft(t.h)} ft`, 'set'); }
  }

  const fw = gui.addFolder('Wind & breaking'); fw.close();
  fw.add(guiState, 'wind', -10, 15, 0.5).name('offshore wind (m/s)').onChange((v) => spray.wind.set(0, 0, v));
  fw.add(guiState, 'breakSteep', 0.3, 0.9, 0.01).name('break slope').onChange((v) => client.setSWE({ breakSteep: v, breakFull: v + 0.35 }));
  fw.add(guiState, 'lipThrow', 0, 2.5, 0.05).name('lip throw (visual)').onChange((v) => client.setSurf({ lipThrow: v }));
  timeScaleCtl = gui.add(guiState, 'timeScale', 0.1, 3, 0.05).name('time scale ( - / + )').onChange((v) => (state.timeScale = v));
  fw.add(guiState, 'spray').onChange((v) => (spray.rate = v ? 1 : 0));
  gui.add(guiState, 'camera', CAM_MODES).name('camera (C / 0–8)').onChange((m) => director.setMode(m));

  // ---------- greatest hits ----------
  // Every few seconds the solver state is snapshotted (kept ~50 s back). When a good ride
  // ends, the snapshot from just before it plus the recorded track becomes a hit you can
  // replay: the waves are re-simulated from the snapshot, the surfer is played back on them.
  const snaps = []; let snapT = -1e9, ridesSeen = 0, manual = null;
  const pendingHits = [], hits = [];
  const fmtWhen = (ms, tide) => `${new Date(ms).toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric' })} ${clockLabel(ms)} · tide ${ft(tide)} ft`;
  for (const h of HITS) hits.push({ ...h, meta: { ...h.meta, bundled: true }, id: 'b' + hits.length });
  function watchRides() {
    // keep a rolling set of solver snapshots
    if (client.t - snapT >= 2) { snapT = client.t; client.snap().then((sn) => { if (sn.t > (snaps.at(-1)?.t ?? -1)) snaps.push(sn); while (snaps.length > 26) snaps.shift(); }); }
    recorder.capture(boardT, board, skiSim, expert.enabled ? expert : null);
    const R = expert.stats.rides;
    for (; ridesSeen < R.length; ridesSeen++) {
      const r = R[ridesSeen], t0 = r.t0 + (boardT - expert.t);
      if (r.dur >= 6) queueHit(rideMeta(r), t0, r.how === 'wipeout');
    }
    // your own rides (expert off): a stand-up of 6 s or more
    if (!expert.enabled) {
      const up = board.state === 'standing';
      if (up && !manual) manual = { t0: boardT, x0: board.pos.x, maxSpd: 0, h: faceHere() };
      if (manual) manual.maxSpd = Math.max(manual.maxSpd, board.speed());
      if (!up && manual) { const dur = boardT - manual.t0; if (dur >= 6) queueHit(rideMeta({ ...manual, dur, dist: board.pos.x - manual.x0, how: board.state === 'wiped' ? 'wipeout' : 'kickout' }, { you: true }), manual.t0, board.state === 'wiped'); manual = null; }
    } else manual = null;
    for (let i = pendingHits.length - 1; i >= 0; i--) { const p = pendingHits[i]; if (boardT >= p.tEnd) { pendingHits.splice(i, 1); finishHit(p); } }
  }
  function queueHit(meta, t0, wiped) {
    meta.when = fmtWhen(clk.ms + (t0 - clk.t) * 1000, client.tide); meta.clock = clk.ms + (t0 - clk.t) * 1000;
    meta.savedAt = Date.now(); // real time, for sorting by most recent
    pendingHits.push({ meta, t0, tEnd: boardT + (wiped ? 7 : 3) });
  }
  function finishHit(p) {
    // start the replay ~5 s before the drop (the tow-in or the paddle), from the nearest snapshot
    let sn = null; for (const x of snaps) if (x.t <= p.t0 - 4) sn = x;
    if (!sn) sn = snaps.find((x) => x.t <= p.t0);
    if (!sn) return;
    const clip = recorder.clip(sn.t, p.tEnd);
    if (clip.frames.length < 30) return;
    const hit = { id: 'h' + (++hitSeq), meta: p.meta, snap: sn, frames: clip.frames, events: clip.events, dts: recorder.dtsFrom(sn.t), isNew: true };
    hits.push(hit);
    // keep the best dozen of the session (bundled classics always stay)
    const mine = hits.filter((h) => !h.meta.bundled).sort((a, b) => scoreRide(b.meta) - scoreRide(a.meta));
    for (const h of mine.slice(12)) { hits.splice(hits.indexOf(h), 1); store.del(h.id); }
    if (!hits.includes(hit)) return;
    store.put(hit);
    renderHits(); $('hits').classList.add('flash'); setTimeout(() => $('hits').classList.remove('flash'), 2500);
    caption(`Saved to greatest hits: ${p.meta.faceFt} ft ${p.meta.dir}, ${Math.round(p.meta.dur)} s`, 'go');
    if (document.hidden) { unseen++; document.title = `★ ${unseen} new ride${unseen > 1 ? 's' : ''} · Mavericks`; }
  }
  let hitSeq = Date.now() % 1e9, unseen = 0; const baseTitle = document.title;
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { unseen = 0; document.title = baseTitle; } });
  function faceHere() { let hi = -1e9, lo = 1e9; for (let a = -36; a <= 36; a += 4) { client.sample(board.pos.x, board.pos.z + a, tmpS); hi = Math.max(hi, tmpS.eta); lo = Math.min(lo, tmpS.eta); } return hi - lo; }

  function renderHits() {
    const list = $('hitList'); list.innerHTML = '';
    // best first (re-scored, so older saves sort the same way), newest first, or longest first
    const when = (h) => h.meta.bundled ? -1 : (h.meta.savedAt ?? h.meta.clock ?? 0);
    const by = { best: (a, b) => scoreRide(b.meta) - scoreRide(a.meta), recent: (a, b) => when(b) - when(a) || scoreRide(b.meta) - scoreRide(a.meta), long: (a, b) => b.meta.dur - a.meta.dur }[hitSort] || ((a, b) => scoreRide(b.meta) - scoreRide(a.meta));
    const sorted = hits.slice().sort(by);
    $('hitsN').textContent = sorted.length ? `${sorted.length}` : '';
    for (const h of sorted) {
      const m = h.meta, row = document.createElement('div');
      row.className = 'hit' + (replay && replay.hit === h ? ' on' : '') + (h.isNew ? ' new' : '');
      row.innerHTML = `<span class="pl">▶</span><div><div class="l1"><span class="rk">${sorted.indexOf(h) + 1}</span>${m.faceFt} ft ${m.dir} · ${m.tow ? 'tow' : 'paddle'} · ${Math.round(m.dur)} s · ${m.mph} mph</div><div class="l2">${m.how === 'wipeout' ? 'wiped out' : 'kicked out'}${m.you ? ' · your ride' : ''}${m.bundled ? ' · classic' : m.saved ? ' · earlier visit' : ''} · ${m.when || ''}</div></div>`;
      row.addEventListener('click', () => { if (replay && replay.hit === h) stopReplay(); else playHit(h); });
      list.appendChild(row);
    }
    if (!sorted.length) list.innerHTML = '<div class="l2" style="padding:4px 2px">Good rides land here as they happen.</div>';
  }
  $('hitsHd').addEventListener('click', (e) => { if (e.target.id !== 'hitSort') $('hits').classList.toggle('closed'); });
  let hitSort = 'best'; try { hitSort = localStorage.getItem('mavericks-hitSort') || 'best'; } catch (err) { void err; }
  $('hitSort').value = hitSort; if ($('hitSort').value !== hitSort) $('hitSort').value = hitSort = 'best';
  $('hitSort').addEventListener('change', () => { hitSort = $('hitSort').value; try { localStorage.setItem('mavericks-hitSort', hitSort); } catch (err) { void err; } $('hitSort').blur(); renderHits(); });

  const pipe = async (bytes, T) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new T('deflate'))).arrayBuffer());
  const inflate = (b64) => pipe(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), DecompressionStream);
  // Your session's hits are kept in this browser (IndexedDB), so they're still there next visit.
  // REPLAY_VER: bump when the solver changes in a way old snapshots wouldn't re-run the same.
  const REPLAY_VER = 1;
  const store = (() => {
    let dbp = null;
    const db = () => dbp || (dbp = new Promise((res, rej) => { const r = indexedDB.open('mavericks-hits', 1); r.onupgradeneeded = () => r.result.createObjectStore('hits', { keyPath: 'id' }); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }));
    const tx = async (mode, fn) => { const d = await db(); return new Promise((res, rej) => { const t = d.transaction('hits', mode); const out = fn(t.objectStore('hits')); t.oncomplete = () => res(out && out.result); t.onerror = () => rej(t.error); }); };
    return {
      async put(h) {
        try {
          const snapZ = await pipe(packSnapshot(h.snap, DOMAIN.NX), CompressionStream), framesZ = await pipe(packFrames(h.frames), CompressionStream);
          await tx('readwrite', (st) => st.put({ id: h.id, ver: REPLAY_VER, meta: h.meta, events: h.events, dts: h.dts, snapZ, framesZ }));
        } catch (err) { console.warn('could not save hit', err); }
      },
      del(id) { tx('readwrite', (st) => st.delete(id)).catch(() => {}); },
      async all() { try { return (await tx('readonly', (st) => st.getAll())) || []; } catch (err) { return []; } },
    };
  })();
  store.all().then((saved) => {
    for (const r of saved) {
      if (r.ver !== REPLAY_VER) { store.del(r.id); continue; }
      if (hits.some((h) => h.id === r.id)) continue;
      hits.push({ id: r.id, meta: { ...r.meta, saved: true }, events: r.events, dts: r.dts, snapZ: r.snapZ, framesZ: r.framesZ });
    }
    renderHits();
  });
  async function playHit(h) {
    if (!h.frames) { // bundled or saved: unpack on first play
      try {
        if (h.snapZ) { h.snap = unpackSnapshot(await pipe(h.snapZ, DecompressionStream)); h.frames = unpackFrames(await pipe(h.framesZ, DecompressionStream)); }
        else { h.snap = unpackSnapshot(await inflate(h.snapB64)); h.frames = unpackFrames(await inflate(h.framesB64)); }
      } catch (err) { console.error(err); caption('Could not load that replay', 'warn'); return; }
    }
    h.isNew = false; replayReq = h;
  }
  function beginReplay(h) {
    const live = replay ? replay.live : { tide: client.tide, paused: state.paused };
    if (!client.replay(h.snap)) return false;
    swapped = true;
    replay = { hit: h, view: new ReplayView(h), t: h.snap.t, live, keys: [h.snap.t], keepReq: false, seek: null, seekReq: null, paused: false };
    boardWake.reset(); skiWake.reset(); spray.points.visible = true;
    for (const c of caps) c.el.remove(); caps.length = 0;
    const m = h.meta;
    $('replay').style.display = ''; $('replayTxt').textContent = `${m.faceFt} ft ${m.dir} · ${m.tow ? 'tow-in' : 'paddle-in'} · ${Math.round(m.dur)} s · top speed ${m.mph} mph${m.when ? ' · ' + m.when : ''}`;
    director.replay = true; director.setMode('auto'); guiState.camera = 'auto'; gui.controllersRecursive().forEach((c) => c.updateDisplay());
    renderHits(); showPaused(); return true;
  }
  // ---- scrubbing ----
  // Jumping back restores the solver's nearest keyframe (one every second of the replay) and
  // re-runs the water from there; jumping ahead runs it forward as fast as it goes. The board,
  // rider and ski are recorded, so they're simply posed at the new time.
  function seekTo(T) {
    if (!replay) return;
    const lo = replay.keys[0], hi = replay.view.t1;
    replay.seekReq = Math.max(lo, Math.min(hi, T)); replay.paused = replay.seekReq >= hi - 1e-3 ? true : replay.paused;
  }
  function startSeek() { // solver idle: decide how to get to replay.seekReq
    const T = replay.seekReq; replay.seekReq = null;
    replay.view.seekEvents(T); for (const c of caps) c.el.remove(); caps.length = 0;
    let kf = replay.keys[0]; for (const k of replay.keys) if (k <= T + 1e-6) kf = Math.max(kf, k);
    // already on the way there, or as close as the nearest keyframe: just run forward
    if (T >= client.t - 1e-6 && client.t >= kf - 1e-6) { replay.seek = T; return; }
    if (client.seek(kf)) { swapped = true; replay.seek = T; replay.t = kf; boardWake.reset(); skiWake.reset(); }
  }
  function toggleReplayPause() {
    if (!replay) return;
    if (replay.paused && replay.t >= replay.view.t1 - 1e-3) { seekTo(replay.keys[0]); replay.paused = false; return; } // at the end: play again
    replay.paused = !replay.paused;
  }
  let scrubDrag = false;
  function scrubUI() {
    const v = replay.view, lo = replay.keys[0], span = Math.max(1e-3, v.t1 - lo);
    const t = scrubDrag ? lo + (+$('rpBar').value / 1000) * span : (replay.seekReq ?? replay.seek ?? replay.t);
    if (!scrubDrag) $('rpBar').value = Math.round(1000 * (t - lo) / span);
    $('rpTime').textContent = `${replay.seek !== null || replay.seekReq != null ? 'seeking… ' : ''}${(t - lo).toFixed(1)} / ${span.toFixed(1)} s`;
    $('rpPlay').textContent = replay.paused ? (replay.t >= v.t1 - 1e-3 ? '↺' : '▶') : '❚❚';
  }
  $('rpBar').addEventListener('input', () => { scrubDrag = true; });
  $('rpBar').addEventListener('change', () => { scrubDrag = false; if (replay) seekTo(replay.keys[0] + (+$('rpBar').value / 1000) * (replay.view.t1 - replay.keys[0])); });
  $('rpPlay').addEventListener('click', () => toggleReplayPause());
  $('rpBack').addEventListener('click', () => replay && seekTo((replay.seekReq ?? replay.seek ?? replay.t) - 5));
  $('rpFwd').addEventListener('click', () => replay && seekTo((replay.seekReq ?? replay.seek ?? replay.t) + 5));
  $('rpRestart').addEventListener('click', () => { if (replay) { seekTo(replay.keys[0]); replay.paused = false; } });

  let stopReq = false;
  function stopReplay() { stopReq = true; replayReq = null; }
  function endReplay() {
    if (!client.live(replay.live.tide)) return false;
    swapped = true; replay = null; stopReq = false; director.replay = false; director._cut = true;
    boardWake.reset(); skiWake.reset();
    for (const c of caps) c.el.remove(); caps.length = 0;
    $('replay').style.display = 'none'; caption('Back to the live session', 'info'); showPaused();
    renderHits(); return true;
  }
  $('replayX').addEventListener('click', () => stopReplay());
  renderHits();

  // ---------- HUD ----------
  for (const el of document.querySelectorAll('.cap')) el.remove();
  const buoyCtx = $('buoy').getContext('2d');
  let fpsAcc = 0, fpsN = 0, fps = 60, mapT = 0, rateAcc = 0, rateT = client.t, simRate = 1;
  const tmpS = {};
  function hud(dt, board, expertV) {
    for (let i = caps.length - 1; i >= 0; i--) { const c = caps[i]; c.t += dt; c.el.style.opacity = Math.max(0, Math.min(1, 6 - c.t)); if (c.t > 6.5) { c.el.remove(); caps.splice(i, 1); } }
    $('shot').textContent = ({ towside: 'from the tow ski', front: 'drone, in front of the wave', cliff: 'from the Pillar Point bluff (wheel zooms)', channel: 'from the channel boat (wheel zooms)', photographer: 'water photographer', free: 'free camera — drag to orbit, 0 for director', lineup: 'in the lineup' })[director.label] || director.label;
    fpsAcc += dt; fpsN++; if (fpsAcc > 0.5) { fps = fpsN / fpsAcc; fpsAcc = 0; fpsN = 0; }
    $('stats').textContent = `${fps.toFixed(0)} fps · solver ${client.ms.toFixed(1)}+${client.msSurf.toFixed(1)} ms · time ×${replay ? 1 : state.timeScale}${!replay && state.timeScale > 1 && simRate < state.timeScale * 0.9 ? ` (running ×${simRate.toFixed(1)})` : ''} · ${expert.stats.rides.length} rides · ${expert.stats.wipeouts} wipeouts${state.paused ? ' · PAUSED' : ''}`;
    rateAcc += dt; if (rateAcc > 1) { simRate = (client.t - rateT) / rateAcc; rateT = client.t; rateAcc = 0; }
    mapT += dt; if (mapT > 0.12 && $('mapp').style.display !== 'none') { mapT = 0; minimap.draw(client.f, board, expertV); }
    if (state.instruments) {
      $('speed').textContent = `${(board.speed() * 2.237).toFixed(0)} mph`;
      let hi = -1e9, lo = 1e9; for (let a = -36; a <= 36; a += 4) { client.sample(board.pos.x, board.pos.z + a, tmpS); hi = Math.max(hi, tmpS.eta); lo = Math.min(lo, tmpS.eta); }
      $('face').textContent = `${Math.round((hi - lo) * 3.28)} ft`;
      $('bal').style.transform = `translateX(${Math.max(-1, Math.min(1, board.balance.roll / 1.15)) * 50}px)`;
      $('phase').textContent = expertV.enabled ? expertV.phase : board.state;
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
  // frame time from the display's own vsync timestamps (steady), not from when the code got to run
  let lastTs = null;
  window.__surf = { board, client, camera, surfer, state, setCam, expert, director, scene, water, far, dayState, hits, playHit, stopReplay, get replay() { return replay; }, get timing() { return { boardT, T0: fieldsT0, T1: fieldsT1, lerp: uniforms.uLerp.value, ct: client.t, pending: client.pending }; }, setClock, nowMs, snaps, recorder, finishHit };
  tick(true);
  function frame(ts) {
    const dt = lastTs == null || !(ts > lastTs) ? 1 / 60 : Math.min((ts - lastTs) / 1000, 0.1); lastTs = ts;
    // switching to / from a replay swaps the solver state, which needs the solver idle
    if (replayReq && !client.pending && beginReplay(replayReq)) replayReq = null;
    if (replay && replay.seekReq != null && !client.pending && !swapped) startSeek();
    if (stopReq && replay && !client.pending) endReplay();
    const scale = replay ? 1 : state.timeScale; // replays play at real time
    // solver step: what the live session needs, or in a replay whatever the recording ran at
    let lim = Infinity;
    if (replay) { const d = replay.view.dtAt(client.t); curDt = d.dt; lim = d.until; } else curDt = state.timeScale > 1.5 ? FAST_DT : SIM_DT;
    // Self-clocked: what's drawn (the board's clock, or the replay's) is the master, and the
    // solver is kept comfortably ahead of it, a step or two at a time; its frames wait in the
    // client's queue and the water is drawn blended between the two either side of the drawn
    // moment. Running it just barely ahead let the drawn clock catch it every few frames, and
    // each time the surfer hitched. If the solver can't keep up, the clock slows down smoothly.
    const viewNow = replay ? replay.t : boardT, ahead = client.t - viewNow;
    const need = Math.max(1.5 * curDt, 1.6 * solverLat * scale + curDt);
    // replays keep a keyframe of the water every second or so, to scrub back to
    const keepNow = (n) => replay && !replay.keepReq && client.t + n * curDt >= replay.keys[replay.keys.length - 1] + 1 - 1e-6 && (replay.keepReq = true);
    const seeking = replay && replay.seek !== null;
    if (seeking) { // run the water forward to where the scrubber was dropped, as fast as it goes
      if (!client.pending && !swapped) {
        if (client.t >= replay.seek - 1e-6) { replay.t = client.t; replay.seek = null; boardWake.reset(); skiWake.reset(); }
        else {
          let n = Math.max(1, Math.min(8, Math.round((replay.seek - client.t) / curDt)));
          if (lim < Infinity) n = Math.max(1, Math.min(n, Math.round((lim - client.t) / curDt)));
          client.request(n, curDt, keepNow(n));
        }
      }
      replay.t = Math.min(client.t, replay.seek ?? client.t);
    } else if (!client.pending && !(replay ? replay.paused : state.paused) && !swapped && ahead < need) {
      let n = Math.max(1, Math.min(2, Math.ceil((need + curDt - ahead) / curDt))); // small batches: the reply comes sooner
      if (lim < Infinity) n = Math.max(1, Math.min(n, Math.round((lim - client.t) / curDt))); // don't step across a recorded change
      if (!replay && curDt !== recorder.dtNow) recorder.dtChange(client.t, curDt);
      reqAt = performance.now(); client.request(n, curDt, keepNow(n));
    }
    const rateT = ahead >= 0.5 * curDt ? 1 : Math.max(0.3, 0.3 + 0.7 * ahead / (0.5 * curDt)); // only when the buffer's really running out
    clockRate += (rateT - clockRate) * Math.min(1, dt * (rateT < clockRate ? 3 : 1.5));
    // run no faster than the solver can sustain (a little under, so the buffer holds)
    const pace = Math.min(scale, Math.max(0.1, solverCap * 0.92));
    const sdt = (replay ? replay.paused || seeking : state.paused) || swapped ? 0 : Math.max(0, Math.min(dt * pace * clockRate, ahead));
    if (replay) {
      if (sdt > 0) replay.t = Math.min(replay.t + sdt, client.t);
      for (const e of replay.view.at(replay.t)) if (!seeking) caption(e.text, e.kind);
      if (replay.t >= replay.view.t1 - 1e-3 && !replay.paused && !seeking) replay.paused = true; // stop at the end, like a video
      scrubUI();
    } else {
      if (sdt > 0) stepBoard(sdt);
      for (const e of expert.events.splice(0)) { caption(e.text, e.kind); recorder.event(boardT, e.text, e.kind); }
      // spit: the air the collapsing curl traps blows a burst of spray out along the wave
      if (expert.spit) {
        const p = expert.spit; expert.spit = null;
        if (spray.rate > 0) for (let i = 0; i < 160; i++) {
          const a = Math.random(), sp = 10 + 14 * a, y0 = client.sample(p.x, p.z, tmpS).eta + 0.5 + Math.random() * 2.5;
          spray.emit(p.x + (Math.random() - 0.5) * 4, y0, p.z + (Math.random() - 0.5) * 4, p.ux * sp + (Math.random() - 0.5) * 3, 1 + Math.random() * 4, p.uz * sp + (Math.random() - 0.5) * 3, 0.8 + Math.random() * 1.2, 0.3 + Math.random() * 0.5, 0);
        }
      }
      if (!swapped) watchRides();
    }
    tick();
    // what's drawn: the live board, ski and expert, or the replay's stand-ins
    const vb = replay ? replay.view.board : board, vk = replay ? replay.view.ski : skiSim, vx = replay ? replay.view.expert : expert;
    const viewT = replay ? replay.t : boardT;
    client.setView(viewT); // everything below samples the water as it's drawn now
    if (sdt > 0) { spray.spawnFrom(client.f, sdt); spray.update(sdt, (x, z, o) => client.sample(x, z, o)); }
    // show the water at the board's clock: blend the last two solver frames
    const span = fieldsT1 - fieldsT0, tShow = Math.min(fieldsT1, Math.max(fieldsT0, viewT));
    uniforms.uLerp.value = span > 1e-6 ? (tShow - fieldsT0) / span : 1; uniforms.uTime.value = tShow;
    // The physics floats the board and ski on the solver's water blended to the drawn moment (as
    // the recording did); the drawn surface is also shifted sideways by the chop. Draw them on it.
    const lerpNow = uniforms.uLerp.value;
    const drawDy = (x, z) => { const d = water.drawnHeight(x, z, lerpNow) - client.sample(x, z, tmpS).eta; return Number.isFinite(d) ? Math.max(-1.2, Math.min(1.2, d)) : 0; };
    const fx = vb.state === 'wiped' && vb.wipe ? vb.wipe.rider : vb.pos;
    // A planing board rides with just its tail in the water, fins under. The physics, on its 3 m
    // water grid, lets the tail skim a few cm high; seat it (but not when he's really in the air).
    let seat = 0;
    if ((vb.state === 'standing' || vb.state === 'popping') && !vb.attach && !vb.carried) {
      const f = vb.forward(), u = vb.up ? vb.up() : new THREE.Vector3(0, 1, 0), c = vb.comLocal || new THREE.Vector3(0, 0.1, 0);
      const tx = vb.pos.x + (-0.9 - c.x) * f.x - c.y * u.x, ty = vb.pos.y + (-0.9 - c.x) * f.y - c.y * u.y, tz = vb.pos.z + (-0.9 - c.x) * f.z - c.y * u.z;
      const tailDep = client.sample(tx, tz, tmpS).eta - ty;
      if (tailDep > -0.2) seat = Math.min(0.16, Math.max(0, 0.05 - tailDep));
    }
    seatDy += (seat - seatDy) * Math.min(1, dt * 10);
    surfer.update(vb, sdt, drawDy(fx.x, fx.z) - seatDy);
    ski.update(vk, vb, surfer, drawDy(vk.x, vk.z), (x, z) => water.drawnHeight(x, z, lerpNow));
    if (sdt > 0) {
      const smp = (x, z, o) => client.sample(x, z, o);
      const b = vb, k = vk;
      const f = b.forward(), planing = (b.state === 'standing' || b.state === 'popping') && b.info.wet && !b.carried;
      const hAt = (x, z) => water.drawnHeight(x, z, lerpNow);
      const tx = b.pos.x - f.x * 0.9, tz = b.pos.z - f.z * 0.9;
      boardWake.update(sdt, planing, tx, tz, b.speed(), smp, hAt, f.x, f.z);
      // and stir the solver's foam field, so the line shows from the cliff and drifts with the water
      // (lightly: on the 3 m solver grid foam can't be narrower than a cell, so it's only a faint
      // trace there; the crisp lines are the wake ribbon above)
      if (planing && b.speed() > 5) client.addFoam(tx, tz, Math.min(0.12, sdt * 0.8 * b.speed() / 12));
      // rail spray + churned bubbles off the tail; a fan of spray when he leans on a turn
      if (planing && b.speed() > 6 && spray.rate > 0) {
        const r = b.right(), sp = b.speed(), lean = Math.abs(b.lean || 0), n = Math.min(14, Math.floor(sdt * (40 + 140 * lean) * sp / 10));
        for (let i = 0; i < n; i++) {
          const side = (b.lean || 0) > 0 ? -1 : 1, a = Math.random();
          const y0 = hAt(tx, tz) + 0.05;
          spray.emit(tx + r.x * side * 0.3, y0, tz + r.z * side * 0.3,
            b.vel.x * 0.35 + r.x * side * (1.5 + 4 * lean) * a, 0.8 + 2.5 * lean * a + Math.random(), b.vel.z * 0.35 + r.z * side * (1.5 + 4 * lean) * a,
            0.5 + Math.random() * 0.7, 0.18 + 0.25 * Math.random(), 0);
        }
      }
      const st = k.point(1.7);
      { const kf = k.fwd(); skiWake.update(sdt, true, st.x, st.z, k.v, smp, hAt, kf.x, kf.z); }
      if (k.v > 5) client.addFoam(st.x, st.z, Math.min(0.2, sdt * 1.5 * k.v / 15));
      if (k.v > 8 && spray.rate > 0) { // rooster tail off the jet
        const f2 = k.fwd(), n = Math.min(10, Math.floor(sdt * 9 * k.v));
        for (let i = 0; i < n; i++) spray.emit(st.x, hAt(st.x, st.z) + 0.2, st.z, -f2.x * k.v * 0.25 + (Math.random() - 0.5) * 2, 2.5 + Math.random() * 3, -f2.z * k.v * 0.25 + (Math.random() - 0.5) * 2, 0.6 + Math.random() * 0.6, 0.25 + Math.random() * 0.3, 0);
      }
    }
    director.update(dt, vb, vx, keys);
    surfer.rider.visible = director.label !== 'pov' || vb.state === 'wiped';
    hud(dt, vb, vx);
    renderer.render(scene, camera);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

// YYYY-MM-DD of a time, Pacific
function dateStr(ms) { const p = pacificParts(ms); return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`; }
// Where the session clock starts: ?date=YYYY-MM-DD&time=HH:MM, else right now at Pillar Point
// if the sun is up, else this afternoon
function defaultClock(qs) {
  const now = Date.now(), p = pacificParts(now);
  const dm = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(qs.get('date') || ''), tm = /^(\d{1,2}):?(\d{2})?$/.exec(qs.get('time') || '');
  const [y, m, d] = dm ? [+dm[1], +dm[2], +dm[3]] : [p.y, p.m, p.d];
  if (tm) return pacificTime(y, m, d, +tm[1] + (+tm[2] || 0) / 60);
  if (!dm && sunInFrame(now).elevation > 8) return now;
  return pacificTime(y, m, d, 14);
}

function setLoading(t) { const el = document.getElementById('loading'), go = document.getElementById('go'); if (el) { el.textContent = t; el.style.display = t ? '' : 'none'; } if (go) go.classList.toggle('wait', !!t && !/^Error/.test(t)); }

main().catch((e) => { console.error(e); setLoading('Error: ' + e.message); });
