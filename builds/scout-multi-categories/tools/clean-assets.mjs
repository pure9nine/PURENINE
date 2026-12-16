/**
 * Figma's PNG export flattens these nodes onto an opaque #E9E9E9 backdrop, so
 * the Scout artwork arrives with a grey box baked in. This strips it.
 *
 * The backdrop is a known flat colour, so we can do better than a binary key:
 *   1. Flood fill inward from the image border over pixels that are within a
 *      tight tolerance of the backdrop. Only *connected* background is removed,
 *      which keeps grey shading inside the artwork intact.
 *   2. Feather the boundary: pixels next to the removed region get a partial
 *      alpha derived from how far they sit from the backdrop colour, then get
 *      un-composited so the recovered colour is the artwork's, not a blend
 *      with grey. Without this the cut-out shows a grey halo at 3x.
 *
 * Usage: node clean-assets.mjs
 */
import { writeFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import puppeteer from "puppeteer-core";

const HERE = dirname(fileURLToPath(import.meta.url));
const ASSETS = resolve(HERE, "../assets");

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

/** [source, output] pairs, relative to assets/ */
const JOBS = [["scout@3x.png", "scout-clean@3x.png"]];

/** The colour Figma flattened onto. */
const BACKDROP = [233, 233, 233];
/** Max per-channel distance still considered backdrop during the flood fill. */
const FILL_TOLERANCE = 8;
/** Distance at which a boundary pixel is considered fully opaque artwork. */
const FEATHER_RANGE = 30;

function cleanInPage(dataURL, backdrop, fillTolerance, featherRange) {
  return new Promise((done, fail) => {
    const img = new Image();
    img.onerror = () => fail(new Error("decode failed"));
    img.onload = () => {
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(img, 0, 0);

      const image = ctx.getImageData(0, 0, w, h);
      const px = image.data;
      const [br, bg, bb] = backdrop;

      const dist = (i) =>
        Math.max(
          Math.abs(px[i] - br),
          Math.abs(px[i + 1] - bg),
          Math.abs(px[i + 2] - bb)
        );

      // 1. flood fill the connected backdrop, seeded from every border pixel
      const isBackdrop = new Uint8Array(w * h);
      const queue = new Int32Array(w * h);
      let head = 0;
      let tail = 0;

      const push = (x, y) => {
        if (x < 0 || y < 0 || x >= w || y >= h) return;
        const p = y * w + x;
        if (isBackdrop[p]) return;
        if (dist(p * 4) > fillTolerance) return;
        isBackdrop[p] = 1;
        queue[tail++] = p;
      };

      for (let x = 0; x < w; x++) {
        push(x, 0);
        push(x, h - 1);
      }
      for (let y = 0; y < h; y++) {
        push(0, y);
        push(w - 1, y);
      }
      while (head < tail) {
        const p = queue[head++];
        const x = p % w;
        const y = (p - x) / w;
        push(x - 1, y);
        push(x + 1, y);
        push(x, y - 1);
        push(x, y + 1);
      }

      // 2. write alpha, feathering the pixels that touch the removed region
      const touchesBackdrop = (x, y) => {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
            if (isBackdrop[ny * w + nx]) return true;
          }
        }
        return false;
      };

      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const p = y * w + x;
          const i = p * 4;

          if (isBackdrop[p]) {
            px[i + 3] = 0;
            continue;
          }
          if (!touchesBackdrop(x, y)) continue;

          const a = Math.min(1, dist(i) / featherRange);
          if (a <= 0) {
            px[i + 3] = 0;
            continue;
          }
          // un-composite: observed = artwork * a + backdrop * (1 - a)
          px[i] = Math.max(0, Math.min(255, (px[i] - br * (1 - a)) / a));
          px[i + 1] = Math.max(0, Math.min(255, (px[i + 1] - bg * (1 - a)) / a));
          px[i + 2] = Math.max(0, Math.min(255, (px[i + 2] - bb * (1 - a)) / a));
          px[i + 3] = Math.round(a * 255);
        }
      }

      ctx.putImageData(image, 0, 0);

      let removed = 0;
      for (let p = 0; p < w * h; p++) if (isBackdrop[p]) removed++;
      done({ url: canvas.toDataURL("image/png"), w, h, removed });
    };
    img.src = dataURL;
  });
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ["--allow-file-access-from-files"]
});
const page = await browser.newPage();

for (const [from, to] of JOBS) {
  const src = resolve(ASSETS, from);
  if (!existsSync(src)) {
    console.error(`skip ${from} — not found`);
    continue;
  }
  await page.goto(pathToFileURL(src).href);
  // Re-read the file as a data URL so the canvas is never tainted.
  const bytes = (await import("node:fs")).readFileSync(src).toString("base64");
  const result = await page.evaluate(
    cleanInPage,
    `data:image/png;base64,${bytes}`,
    BACKDROP,
    FILL_TOLERANCE,
    FEATHER_RANGE
  );

  const out = resolve(ASSETS, to);
  writeFileSync(out, Buffer.from(result.url.split(",")[1], "base64"));
  const pct = ((result.removed / (result.w * result.h)) * 100).toFixed(1);
  console.log(`${from} → ${to}  ${result.w}x${result.h}  backdrop removed: ${pct}%`);
}

await browser.close();
