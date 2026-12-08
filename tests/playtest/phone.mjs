// First-time phone player playtest (390x844 portrait, touch taps only).
// Plays through the real visible UI: Lesson 1 to completion, then Journey
// Stage 1 ("First Table") across multiple turns, Table drawer, Top view, Pause.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';

const dir = resolve('.');
const shots = resolve('out/playtest/phone');
mkdirSync(shots, { recursive: true });

function findPlaywright() {
  const roots = [dir, resolve(dir, '..'), ...readdirSync(resolve(dir, '..')).map((d) => resolve(dir, '..', d))];
  for (const r of roots) {
    const p = join(r, 'node_modules', 'playwright-core');
    if (existsSync(p)) return createRequire(join(r, 'package.json'))('playwright-core');
  }
  throw new Error('playwright-core not found');
}
const { chromium } = findPlaywright();

const types = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.ts': 'text/plain',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg', '.glb': 'model/gltf-binary', '.ttf': 'font/ttf', '.woff2': 'font/woff2',
  '.ktx2': 'application/octet-stream',
};

const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^\/+/, '') || 'index.html';
  const parts = path.split('/');
  if (parts.some((p) => p.startsWith('.') || p === '..') || ['tests', 'tools', 'node_modules', 'out'].includes(parts[0])) {
    res.writeHead(404).end();
    return;
  }
  const file = join(dir, path);
  if (!existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;

const extraArgs = process.env.CHROME_EXTRA_ARGS ? JSON.parse(process.env.CHROME_EXTRA_ARGS) : [];
const browser = await chromium.launch({
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--enable-features=Vulkan', ...extraArgs],
});
const ctx = await browser.newContext({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
  deviceScaleFactor: 2,
});
const page = await ctx.newPage();

const problems = [];
const envNoise = /^No available adapters\.$|GL Driver Message/;
page.on('console', (m) => {
  const platformRoute = /\/api\//.test(m.location()?.url ?? '');
  if ((m.type() === 'error' || m.type() === 'warning') && !envNoise.test(m.text()) && !platformRoute) {
    problems.push(`${m.type()}: ${m.text()}`);
  }
});
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
page.on('response', (r) => {
  if (r.status() >= 400 && !/\/api\//.test(r.url())) problems.push(`http ${r.status()}: ${r.url()}`);
});

let n = 0;
const shot = async (tag) => {
  n++;
  const file = join(shots, `${String(n).padStart(2, '0')}-${tag}.png`);
  await page.screenshot({ path: file, timeout: 90000 });
  console.log(`shot ${String(n).padStart(2, '0')} ${tag} (${statSync(file).size} bytes)`);
};
const waitReady = async () => {
  await page.waitForFunction(() => {
    const s = document.getElementById('starhermit-status');
    return document.documentElement.dataset.starhermit === 'error' || (s && s.hidden);
  }, null, { timeout: 90000 }).catch(() => {});
  await page.waitForTimeout(10000);
  for (let i = 0; i < 6; i++) {
    const buf = await page.screenshot({ timeout: 90000 });
    if (buf.length > 25000) break;
    await page.waitForTimeout(5000);
  }
};
const tap = async (x, y, wait = 1800) => {
  await page.touchscreen.tap(x, y);
  await page.waitForTimeout(wait);
};

await page.goto(url, { waitUntil: 'load', timeout: 90000 });
await waitReady();
await shot('title');

// Tap "Play" (first-time player goes straight into Lesson 1)
await tap(195, 290, 5000);
await shot('lesson1-start');

// Tap the highlighted 4|6 tile (centered 2-tile hand: left tile at x=171, y=788)
await tap(171, 788, 2800);
await shot('lesson1-tile-selected');

// Tap the centered right end cap (x=222, y=631) to play 4|6 on the right end, then settle Guide's reply cleanly
await tap(222, 631, 4000);
await tap(240, 690, 3500); // Skip anim so Guide's scripted turn settles cleanly on software GL
await shot('lesson1-after-play');

// Now Pass is the highlighted amber primary button on row 1 left (x=70, y=647)
await tap(70, 647, 4000);
await shot('lesson1-complete');

// Reload clean to test Journey Stage 1 ("First Table") with Marta
await page.goto(url, { waitUntil: 'load', timeout: 90000 });
await waitReady();

// Tap Journey button on title (x=195, y=405)
await tap(195, 405, 2500);
await shot('journey-list');

// Tap Stage 1 ("First Table" at x=195, y=165)
await tap(195, 165, 5500);
await shot('stage1-start');

// Open the Table drawer (x=50, y=78), inspect it, then tap full-width Close button inside modal (x=195, y=495)
await tap(50, 78, 1800);
await shot('table-drawer');
await tap(195, 495, 1800);

// Tap Hint first (row 1 left, x=55, y=690) to see hint callout + 2D selection!
await tap(55, 690, 2200);
await shot('stage1-hint');

// Play the hinted tile via the pulsing "Play" button on the empty table (x=342, y=631)
await tap(342, 631, 3500);
await tap(240, 690, 2800); // Skip anim so Marta's reply settles cleanly
await shot('stage1-turn-1');

// Play 4 more real turns using Hint (selects a legal tile) + tapping left/right end caps (or Draw/Pass)
for (let turn = 2; turn <= 5; turn++) {
  await tap(55, 690, 1600); // Hint auto-selects legal tile and shows end-cap buttons
  await tap(36, 631, 1600); // Left end cap
  await tap(354, 631, 1600); // Right end cap
  await tap(70, 647, 1400); // Draw/Pass if needed (row 1 left when 2 rows appear)
  await tap(240, 690, 2600); // Skip anim to settle Marta's reply
  if (turn === 3 || turn === 5) await shot(`stage1-turn-${turn}`);
}

// Tap Top view (rightmost button in action bar, x=335, y=690)
await tap(335, 690, 2200);
await shot('top-view');

// Tap Pause button (top-left hamburger, x=30, y=28)
await tap(30, 28, 1800);
await shot('pause-menu');

const state = await page.evaluate(() => document.documentElement.dataset.starhermit ?? '');
console.log(`end: state=${state} problems=${problems.length}`);
for (const p of problems) console.log('PROBLEM:', p);

await ctx.close();
await browser.close();
server.close();
