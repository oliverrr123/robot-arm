/**
 * Capture the viewer after meshes load (needs a running dev or preview server).
 *
 *   npm run preview -- --host 127.0.0.1 --port 5173 &
 *   QA_URL=http://127.0.0.1:5173 npm run qa:screenshot
 *
 * Output: web/qa-render.png
 */
import { chromium } from 'playwright';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dir = dirname(fileURLToPath(import.meta.url));
const out = join(__dir, '..', 'qa-render.png');
const url = process.env.QA_URL ?? 'http://127.0.0.1:5173';
const waitMs = Number(process.env.QA_WAIT_MS ?? '14000');

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({
    viewport: { width: 1520, height: 920 },
  });
  page.setDefaultTimeout(120000);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120000 });
  await new Promise((r) => setTimeout(r, waitMs));
  await page.screenshot({
    path: out,
    fullPage: false,
    timeout: 120000,
  });
  console.log(`Wrote ${out}`);
} finally {
  await browser.close();
}
