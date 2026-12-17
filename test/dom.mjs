import { createRequire } from 'module'; const require = createRequire(import.meta.url); const { chromium } = require('playwright');
const b = await chromium.launch({ args: ['--use-angle=swiftshader','--enable-unsafe-swiftshader'] }); const p = await b.newPage({ viewport: { width: 1280, height: 760 } });
await p.goto('file:///home/claude/surfsim/dist/index.html'); await p.waitForFunction(() => window.__surf, null, { timeout: 60000 });
console.log(await p.evaluate(() => { const els = document.elementsFromPoint(1100, 550); return els.map(e => e.tagName + '#' + e.id + '.' + e.className + ' ' + JSON.stringify(e.getBoundingClientRect())).join('\n'); }));
await b.close();
