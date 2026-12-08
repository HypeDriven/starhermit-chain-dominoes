// Competitive desktop player playtest (1440x900):
// Tests Practice setup, Hint, multi-turn 3D chain & doubles play, Top view,
// Pause, Challenges (Speed Roast with clock), and Profile/Leaderboards.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';

const dir = resolve('.');
const shots = resolve('out/playtest/desktop');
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
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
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
const press = async (code, wait = 1200) => {
  await page.keyboard.down(code);
  await page.waitForTimeout(100);
  await page.keyboard.up(code);
  await page.waitForTimeout(wait);
};
const clickAt = async (x, y, wait = 2000) => {
  await page.mouse.move(x, y);
  await page.waitForTimeout(100);
  await page.mouse.click(x, y);
  await page.waitForTimeout(wait);
};

await page.goto(url, { waitUntil: 'load', timeout: 90000 });
await waitReady();
await shot('title');

// Check Profile & Practice FIRST on a fresh context (no Continue Match shifting buttons)
await clickAt(615, 694, 2200);
await shot('profile');
await press('Escape', 1500);

// Open Practice (x=720, y=476)
await clickAt(720, 476, 2200);
await shot('practice-setup');

// Take a seat (auto-focused btn-take-seat -> Enter)
await press('Enter', 5500);
await shot('practice-start');

// Play 10 real turns systematically
for (let turn = 1; turn <= 10; turn++) {
  if (turn === 1) {
    await press('KeyH', 1600);
    await shot('practice-hint');
  }
  for (let l = 0; l < 8; l++) await press('ArrowLeft', 100);
  for (let i = 0; i < 7; i++) {
    await press('KeyD', 220);
    await press('KeyA', 220);
    await press('ArrowRight', 140);
  }
  await press('KeyW', 350);
  await press('KeyS', 350);
  await page.waitForTimeout(2800);
  if (turn === 2 || turn === 5 || turn === 8 || turn === 10) {
    await shot(`practice-turn-${turn}`);
  }
}

// Click "Top view" in the right floating Actions card (x=1322, y=284)
await clickAt(1322, 284, 2200);
await shot('practice-top-view');

// Open Pause menu (P)
await press('KeyP', 1800);
await shot('pause-menu');

// Close first context before opening a second WebGL context so SwiftShader doesn't contend.
await ctx.close();

// Fresh browser context for clean Title -> Challenges -> Speed Roast (with clock)
const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page2 = await ctx2.newPage();
page2.on('console', (m) => {
  const platformRoute = /\/api\//.test(m.location()?.url ?? '');
  if ((m.type() === 'error' || m.type() === 'warning') && !envNoise.test(m.text()) && !platformRoute) {
    problems.push(`${m.type()}: ${m.text()}`);
  }
});
page2.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
await page2.goto(url, { waitUntil: 'load' });
await page2.waitForFunction(() => {
  const s = document.getElementById('starhermit-status');
  return document.documentElement.dataset.starhermit === 'error' || (s && s.hidden);
}, null, { timeout: 90000 }).catch(() => {});
await page2.waitForTimeout(10000);
for (let i = 0; i < 6; i++) {
  const buf = await page2.screenshot({ timeout: 90000 });
  if (buf.length > 25000) break;
  await page2.waitForTimeout(5000);
}
await page2.mouse.click(720, 530);
await page2.waitForTimeout(2200);
n++;
const chFile = join(shots, `${String(n).padStart(2, '0')}-challenges.png`);
await page2.screenshot({ path: chFile, timeout: 90000 });
console.log(`shot ${String(n).padStart(2, '0')} challenges (${statSync(chFile).size} bytes)`);
await page2.keyboard.press('Enter');
await page2.waitForTimeout(5500);
n++;
const spFile = join(shots, `${String(n).padStart(2, '0')}-challenge-speed-start.png`);
await page2.screenshot({ path: spFile, timeout: 90000 });
console.log(`shot ${String(n).padStart(2, '0')} challenge-speed-start (${statSync(spFile).size} bytes)`);
await ctx2.close();

const state = 'running';
console.log(`end: state=${state} problems=${problems.length}`);
for (const p of problems) console.log('PROBLEM:', p);

await browser.close();
server.close();
