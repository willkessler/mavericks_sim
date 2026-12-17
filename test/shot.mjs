import { createRequire } from 'module'; const require = createRequire(import.meta.url); const { chromium } = require('playwright');
const [,, out='test/shot.png', waitS='6', actions=''] = process.argv;
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
const logs = [];
page.on('console', m => logs.push(`[${m.type()}] ${m.text()}`));
page.on('pageerror', e => logs.push(`[pageerror] ${e.message}`));
await page.goto('file://' + process.cwd() + '/dist/index.html' + (process.env.Q || ''));
await page.waitForFunction(() => window.__surf, null, { timeout: 420000 });
await page.keyboard.press('Enter');
for (const a of actions.split('|').filter(Boolean)) {
  const k = a.slice(0, a.indexOf('=')), v = a.slice(a.indexOf('=') + 1);
  if (k === 'eval') await page.evaluate(v);
  else if (k === 'wait') await page.waitForTimeout(+v * 1000);
  else if (k === 'down') await page.keyboard.down(v);
  else if (k === 'up') await page.keyboard.up(v);
  else if (k === 'press') await page.keyboard.press(v);
  else if (k === 'shot') { await page.screenshot({ path: v }); console.log('shot', v, JSON.stringify(await page.evaluate(() => { const s = window.__surf; return { t: s.client.t.toFixed(1), phase: s.expert.phase, state: s.board.state, shot: s.director.label, pos: s.board.pos.toArray().map((q) => +q.toFixed(0)) }; }))); }
}
await page.waitForTimeout(+waitS * 1000);
await page.screenshot({ path: out });
const info = await page.evaluate(() => { const s = window.__surf; return s ? { phase: s.expert.phase, shot: s.director.label, t: s.client.t, mode: s.client.mode, state: s.board.state, pos: s.board.pos.toArray().map(v=>+v.toFixed(1)), stats: document.getElementById('stats').textContent, cdep: s.board.info.centerDep, ndep: s.board.info.noseDep, spd: s.board.speed(), up: s.board.up().toArray(), eta: s.client.sample(s.board.pos.x, s.board.pos.z).eta } : null; });
console.log(JSON.stringify(info));
console.log(logs.slice(0, 20).join('\n'));
await browser.close();
