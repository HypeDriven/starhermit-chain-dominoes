// Casual 2-minute player playtest (1440x900):
// Checks How to Play, jumps into Journey Stage 1 ("First Table" vs Marta),
// uses Hint, plays through turns toward round/match completion.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';

const dir = resolve('.');
const shots = resolve('out/playtest/casual');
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

// Open How to Play (x=820, y=694)
await clickAt(820, 694, 2000);
await shot('help');
await press('Escape', 1500);

// Open Journey (x=720, y=422) -> centered Stage 1 ("First Table" at x=720, y=155)
await clickAt(720, 422, 2200);
await shot('journey');
await clickAt(720, 155, 5500);
await shot('stage1-start');

// Play Stage 1 ("First Table" vs Marta, first to 30 pts)
for (let turn = 1; turn <= 14; turn++) {
  if (turn === 1) {
    await press('KeyH', 1200);
    await shot('stage1-hint');
  }
  for (let l = 0; l < 8; l++) await press('ArrowLeft', 100);
  for (let i = 0; i < 8; i++) {
    await press('KeyD', 240);
    await press('KeyA', 240);
    await press('ArrowRight', 150);
  }
  await press('KeyW', 350);
  await press('KeyS', 350);
  await page.waitForTimeout(2500);
  if ([2, 5, 8, 11, 14].includes(turn)) {
    await shot(`stage1-turn-${turn}`);
  }
  // Advance past Round Over modal if it appeared
  if (turn === 9 || turn === 12) {
    await press('Enter', 1800);
  }
}

const state = await page.evaluate(() => document.documentElement.dataset.starhermit ?? '');
console.log(`end: state=${state} problems=${problems.length}`);
for (const p of problems) console.log('PROBLEM:', p);

await ctx.close();
await browser.close();
server.close();
