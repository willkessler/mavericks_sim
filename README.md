# Mavericks Surf Lab

<p align="center">
  <a href="https://willkessler.github.io/mavericks_sim/"><img src="https://img.shields.io/badge/%E2%96%B6%20TRY%20IT%20OUT-Open%20the%20live%20sim-0fb5a8?style=for-the-badge" alt="Try it out: open the live sim" height="48"></a>
</p>

<h2 align="center"><a href="https://willkessler.github.io/mavericks_sim/">▶ TRY IT OUT: run the live sim in your browser</a></h2>

<p align="center"><i>Nothing to install. Press Watch once the swell has spun up. The tow team waits for a set, as they would on the day, so open <b>Greatest hits</b> on the left to replay good rides straight away, or press <b>+</b> to run time up to 3× faster. Drag to fly around the surfer, 0 for the director's cameras, M to take the board yourself.</i></p>

[![The sim in action, with its own captions: a jet ski tows the surfer onto a 28 ft face; from a drone, he lets go of the rope and drops in as the wave starts to break; the face stands up behind him while the ski peels off over the shoulder; he runs out ahead of it with Pillar Point behind; then, on a bigger wave, he loses his balance in the whitewater while the ski circles outside. Click to open the live sim.](media/hero.webp)](https://willkessler.github.io/mavericks_sim/)

A physical simulation of big-wave surfing at Mavericks (Pillar Point, Half Moon Bay), in the browser with Three.js. The aim is to simulate real conditions and real riding, not to make a game.

- **Reef:** NOAA NCEI seafloor survey (DEM_all mosaic) for the Mavericks box. Pillar Point, the bluffs and the harbor come from the same survey.
- **Swell:** 12 long-period components with directional spread. No two sets are alike, and lulls and sets come from interference, not a script.
- **Real days:** the "Real day (NOAA buoys)" panel replays recorded conditions hour by hour (e.g. **Nov 14, 2026**, ~7 m @ 19–21 s from the WNW). It uses NDBC 46026 (San Francisco) for waves, because 46012 currently reports no directional or spectral wave data, and 46012 Half Moon Bay for wind. It sets the swell spectrum, the chop from the wind, and the sun position and light for that hour. These are replays of recorded hours, not live data. When the buoy gives only summary numbers, the spectrum is rebuilt as a narrow long-period groundswell peak. Each component gets its own irregular frequency, so sets arrive at irregular intervals instead of a perfect ~4-minute beat. Open one directly with `?day=2026-11-14`, or load any NDBC realtime files (`.txt`, `.spec`, `.data_spec`, `.swdir`, `.swr1`) with "load NDBC buoy files…". The realtime feed only keeps 45 days, so the rows are archived in `tools/buoy/` and `tools/make_days.py` rebuilds `src/data/days.js`.
- **Simulated patch vs open ocean:** the solver covers 900 × 2000 m at 3 m resolution. It reaches 1.5 km upstream of the peak, so the offshore ridge that focuses swell onto Mavericks (the "lens") is inside the simulation. The peak is where the NOAA chart and the published coordinates put it, not where a smaller box happened to break waves. Outside it the ocean is the same swell evaluated analytically, with no reef and no breaking. The sim's outer 25 cells blend into that analytic swell, so there's no step or shading seam at the boundary.
- **Tide and time of day:** a session clock runs with sim time at Pillar Point (set the date and time under "Time & tide", or jump to the next daylight low or high). It places the sun, and it drives the tide: an astronomical prediction for NOAA station 9414131 (Pillar Point Harbor) from its published harmonic constituents, with 18.6-year node corrections. It matches NOAA's own predictions to about 2 cm. The tide sets the still-water level the solver runs at (the reef survey's datum, NAVD88, is about MLLW here), so a 6 ft high tide puts 2 m more water over the rock than a minus tide. Picking an hour of a real day sets the clock, and with it that hour's tide.
- **Waves:** Boussinesq shallow-water solver (Madsen–Sørensen enhanced dispersion) in a Web Worker. Swells keep their shape in deep water and stand up on the rock. Breaking happens on a steepness test or a height-to-depth test. Broken water forms a roller with dissipation, foam, whitewater and spray.
- **Board:** point-sampled hydrodynamics: buoyancy, planing lift, rail and fin side forces, and pickup by fast surface water near steep crests.
- **Rider:** a body, not a mass bolted to the board. His centre of mass moves over the deck as an inverted pendulum in the apparent gravity (gravity plus the water's accelerations). His legs hold a crouch like a damped spring, and they can only push, or pull a little in tow-board straps. He balances by rolling his weight toe to heel and between his feet, and his hips and arms add a limited, slightly late correction. He holds the board's angle through his feet, but only as hard as the weight on them allows: almost nothing over the ledge or in the air, a lot at the bottom of a turn. The board can tilt only about 11° past the line of his body, so to carve he leans in and the board follows, and to end a turn he moves his weight back out over it. The tow rope pulls on his hands, his arms soak up the jerk, and if it starts pulling him over he lets go.
- **Skeleton:** a jointed body (13 joints, 34 degrees of freedom) with anatomical axes and ranges. Knees, elbows and ankles are hinges, with a little knee twist and ankle roll. Hips and shoulders are ball joints, and the spine and neck bend and twist. Segment masses come from anthropometric tables, so moving the head, arms or trunk moves the centre of mass. An inverse-kinematics solver poses it each frame: feet planted, gaze level and ahead, centre of mass where the balance model puts it. When no pose within the joint limits can do that, he falls. When the neck can't keep his head level, his balance suffers. The pop-up is a sequence of contacts: hands press on the rails, the legs swing through with the board briefly light under him, and the feet land in a low crouch.
- **Wipeouts** come out of the physics: losing balance over the toes or heels, pitching over the nose, being thrown off the back, a bad landing, buried by the lip, pearling, a caught rail, and multi-wave hold-downs. After a fall the rider and board are two bodies on a 7 ft urethane leash from the tail plug to his back ankle. It stays slack until it runs out, then stretches and pulls. While he's held deep the board tombstones on the surface. Once he's up he reels it in hand over hand and climbs back on.
- **Expert:** a controller that only uses the board's inputs. The tow team waits together on the ski and sled outside the peak, reads each set, and often lets the first wave go for a bigger one behind it. After a long lull they lower their standards and take a smaller wave. The driver swings around and launches as the wave arrives, then winds up to wave speed. Between waves the ski comes straight back in a lull, but runs out through the deep channel when a set is coming.
- **The ski** is a vehicle, not a prop. It has thrust and braking limits, a turn rate that depends on speed, drift, and whitewater that bogs it down and shoves it shoreward. It pulls the surfer on a 13 m rope. The rope pulls on his hands, and through his body on the board. After the whip the driver peels off over the shoulder and shadows the ride from outside. On a fall he races in between waves, or holds off if the next one would land on them both. The surfer grabs the sled, gets dragged out of the impact zone, then climbs up behind the driver.
- **Greatest hits:** good rides (6 s or more) are saved as they happen, with face size, direction, tow or paddle, length, top speed, the time and the tide. Click one to replay it. A replay isn't a video: every couple of seconds the sim snapshots the solver state (water level, velocities, breaking, foam: ~0.4 MB compressed), and it records the board, the rider's skeleton, the leash, the ski and the captions. A replay re-runs the waves from the snapshot taken just before the ride and plays the recording on top of them, so every camera still works. Your hits are kept in the browser (IndexedDB) for your next visit, and a few classics generated by `tools/make_hits.mjs` ship with the page. The live session is parked during a replay and picks up where it left off. Replays can be scrubbed: drag the bar, or use −5s / +5s, pause and restart. The solver keeps a keyframe of the water every second as the replay plays, so jumping back is quick, and jumping ahead runs the water forward as fast as it can. The list is ranked best first: wave size counts most, then ride length.
- **Expert (riding):** It reads sets and predicts where each wave will peak along its crest, and the tow ski puts him on the face a learned distance off that peak. He drops, bottom-turns and then carves rather than cruising along the lip. He works the steep lower half of the face with a drawn-out line up it and back down before he stalls. When he's out ahead of the curl he angles down the face to let it catch up, and he pumps through soft sections. He kicks out only once the face has really died (or he reaches the channel or the rocks), into the channel and is picked up by the water patrol ski's rescue sled.
- **Learning:** after every attempt he adjusts how deep he sits. A missed wave or a short ride sends him deeper; a quick wipeout makes him back off; a good ride makes him push a little deeper. He also learns the **lineup**: he watches where sets actually break and moves his waiting spot there. Both are kept per viewer in localStorage under `mav.expert.v2`.

## Run it
[Run it live](https://willkessler.github.io/mavericks_sim/), or build it yourself. Every push to `main` is built and published to GitHub Pages by `.github/workflows/pages.yml`.

```
npm install
npm test          # headless solver + board checks
npm run build     # dist/index.html, one self-contained file (worker + DEM inlined)
node test/expert-test.mjs 6 3          # 6 min of the expert, swell seed 3: waves, rides, wipeouts
node test/strip.mjs 60 3 out.png       # top-down contact sheet of how sets break on the reef
```
URL options, which also work on the live page ([Nov 14, 2026](https://willkessler.github.io/mavericks_sim/?day=2026-11-14)): `?warp=40` pre-runs the ocean for 40 s. `?manual` starts with you on the board. `?day=2026-11-14` loads that day's buoy conditions. `?date=2026-12-25&time=17:45` starts the clock (and the tide) there; by default the clock starts at the current time at Pillar Point if it's daylight, otherwise at 2 pm.

To regenerate the bundled replays (each run takes a few minutes; then merge picks a varied best few):
```
node tools/make_hits.mjs 10 3 2026-12-25 13 a.json        # minutes, swell seed, date, hour
MODE=paddle node tools/make_hits.mjs 10 7 2026-12-27 15 c.json
node tools/make_hits.mjs merge a.json c.json               # -> src/data/hits.js
```

## Watching / controls
The default camera is an auto director that holds one steady shot: the lineup view while the team waits for a set, then a drone flying in front of the wave from the tow-in to the pickup (replays stay on the drone). C and 1–8 pick the other vantage points. You can drag at any time to orbit the surfer live (the wheel zooms, and 0 returns to the director).

- lineup view, looking out to sea for sets
- tow ski side view
- water photographer on the shoulder
- chase
- channel boat
- the Pillar Point cliff, on a long lens
- drone in front of the wave (high, slowly swinging around)
- overhead circling drone

Keys:

| Key | Action |
|---|---|
| 0 / C | auto director / cycle cameras |
| 1–8 | pick a camera |
| Q | look back over your shoulder |
| M | take the board yourself / hand it back |
| W A S D | paddle, rail, lean |
| Space | pop up |
| Shift | duck dive |
| E | pump (standing: work the board for speed through a soft section) |
| T | tow |
| − / + | slow down / speed up time (×0.25 to ×3) |
| Esc | leave a replay |
| Space / ← → | in a replay: pause, 5 s back / ahead |
| I | instruments |
| N | top-down chart |
| X | reef depth contours |
| G | conditions panel (time scale, swell, time of day and tide, real days, wind, tow/paddle) |

## Layout
```
tools/import_dem.py     NOAA DEM -> sim frame (swell-aligned, peak placement) -> src/data/mavericks_dem.js
tools/make_days.py      archived NDBC rows (tools/buoy/) -> src/data/days.js
tools/make_hits.mjs     headless sessions -> the bundled classic replays in src/data/hits.js
tools/resample_big.py   big-box resample used to find where the solver breaks the biggest waves (test/bigsim.mjs)
src/sim/                pure JS, runs in node and in the worker
  ski.js                jet ski dynamics (thrust, turn rate vs speed, drift, whitewater), pursuit driving
  buoy.js               NDBC parsing, spectrum (or JONSWAP rebuilt from summary params) -> swell components, wind, sun
  bathymetry.js         DEM depth (boundary bands blended to a regional slope) | parametric fallback
  tide.js               Pillar Point tide from NOAA harmonic constituents; Pacific clock helpers
  snapshot.js           quantized solver snapshots (and their packing) for replays
  replay.js             ride recorder, replay playback stand-ins, hit stats
  swell.js              spectral wavemaker; Boussinesq dispersion relation for the boundary/far field
  swe.js                solver: staggered grid, semi-Lagrangian advection, upwind flux, dispersion (tridiagonal
                        per row/column), breaking, roller dissipation, slope limiter, surface velocity, foam
  board.js              board physics, the rider's hold on it, wipeouts, the loose board on its leash, ski sled
  rider.js              the rider's body: balance dynamics, legs, pop-up, whole-body pose and when it can't be held
  skeleton.js           jointed skeleton (anatomical joint axes and limits, segment masses) + IK solver
  expert.js             the expert surfer (reads the ocean, drives board.input)
  surface.js            lip-throw displacement + normals for rendering
src/render/             water + far-ocean shaders, hull wakes (a narrow V of foam lines off the fins plus churned water down the middle, board and ski), sky, DEM terrain, spray/whitewater, rider + leash, jet ski,
                        director cameras, minimap
```

## Honest limits / next steps
1. **No real overhang.** The pitching lip and barrel are drawn with vertex displacement, so the physics has no tube. Next: a lip-sheet model the board and rider can be inside of.
2. **The rider's dynamics are reduced-order.** The balance physics is a centre of mass on a spring leg, and the jointed skeleton is posed kinematically to match it. Joint limits decide what he can hold, but the limbs don't carry their own momentum, and the tumbling in a wipeout is scripted within those limits. The board and rider also share one rigid body for their motion through the water. Next: full articulated dynamics with joint torques, plus a learned balance policy.
3. **Wind** only drives spray. Next: surface stress, and offshore wind holding up the face.
4. **The domain is 900 × 2000 m at 3 m** (300 × 666 cells), stepped at 40 Hz. The water mesh interpolates between solver frames. The solver takes ~12 ms per step, which tops out around 1.5× real time, so above ×1.5 it takes 1/20 s steps instead, with its per-step breaking and damping rates scaled to match. Next: a WebGPU compute port for 1–1.5 m cells near the peak.
6. **Wave size is depth-limited on the reef.** On this chart the peak sits in 13–16 m of water, so set crests top out around 9–10 m (faces of roughly 45–55 ft) before they break. Larger offshore forcing makes the solver unstable rather than moving the break out to the deeper outer bowl. Getting 70–100 ft days needs a better breaking model (or a finer grid) in 20–25 m water.
7. **Bores saturate at 0.75 × depth.** The excess is dropped as roller/spray. On the biggest synthetic sets this caps crests at ~20 m in the 25 m-deep channel.
5. **The expert is hand-built and imperfect.** Tow-in works on many set waves, and paddle-in is rarely successful. That's partly realistic and partly tuning. A learned policy would be the honest next step.
