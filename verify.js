const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright");

async function clickImagePoint(page, canvas, x, y) {
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  if (!box) throw new Error("canvas bounding box not found");
  const zoom = await page.evaluate(() => window.__measureZoomForTest?.() ?? 1);
  await page.mouse.click(box.x + x * zoom, box.y + y * zoom);
}

async function dragImageBox(page, canvas, x1, y1, x2, y2) {
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  if (!box) throw new Error("canvas bounding box not found");
  const zoom = await page.evaluate(() => window.__measureZoomForTest?.() ?? 1);
  await page.mouse.move(box.x + x1 * zoom, box.y + y1 * zoom);
  await page.mouse.down();
  await page.mouse.move(box.x + x2 * zoom, box.y + y2 * zoom, { steps: 8 });
  await page.mouse.up();
}

(async () => {
  const root = __dirname;
  const aiBase = process.env.METRIC_MEASURE_AI_BASE || "http://127.0.0.1:8882";
  const browserPath = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ].find((candidate) => fs.existsSync(candidate));
  const browser = await chromium.launch({
    headless: true,
    ...(browserPath ? { executablePath: browserPath } : {}),
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  await page.goto(`file:///${path.join(root, "index.html").replace(/\\/g, "/")}`);

  await page.setInputFiles("#imageInput", path.join(root, "sample-measure.png"));
  const canvas = page.locator("#measureCanvas");
  await canvas.waitFor({ state: "visible" });

  await page.evaluate(() => {
    window.__measureZoomForTest = () => {
      const canvas = document.querySelector("#measureCanvas");
      return canvas.width / 900;
    };
  });

  await page.fill("#backendBaseUrl", aiBase);
  await page.click("#saveBackendBtn");
  await page.click("#checkBackendBtn");
  await page.selectOption("#measureSource", "scale");

  await clickImagePoint(page, canvas, 210, 460);
  await clickImagePoint(page, canvas, 630, 460);
  await page.fill("#knownLength", "2.10");
  await page.selectOption("#knownUnit", "m");
  await page.click("#applyScale");

  await clickImagePoint(page, canvas, 210, 140);
  await clickImagePoint(page, canvas, 630, 140);

  await page.click('[data-mode="box"]');
  await dragImageBox(page, canvas, 210, 140, 630, 420);

  await page.click("#runAiBtn");
  await page.waitForFunction(() => {
    const text = document.querySelector("#aiStatus")?.textContent || "";
    return text.includes("AI 已就绪");
  }, null, { timeout: 120000 });

  await page.selectOption("#measureSource", "ai");
  await page.click('[data-mode="sample"]');
  await clickImagePoint(page, canvas, 450, 280);
  await page.waitForFunction(() => {
    const text = document.querySelector("#results")?.textContent || "";
    return text.includes("AI 深度采样");
  }, null, { timeout: 30000 });

  const text = await page.locator("#results").innerText();
  if (!text.includes("2.100 m") && !text.includes("2.10")) {
    throw new Error(`distance result missing expected width: ${text}`);
  }
  if (!text.includes("1.400 m") && !text.includes("1.40")) {
    throw new Error(`box result missing expected height: ${text}`);
  }
  if (!text.includes("AI 深度采样")) {
    throw new Error(`ai sample result missing: ${text}`);
  }

  await page.screenshot({ path: path.join(root, "verification.png"), fullPage: true });
  console.log(text);
  await browser.close();
})().catch(async (error) => {
  console.error(error);
  process.exit(1);
});
