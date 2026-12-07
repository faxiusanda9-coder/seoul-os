// Bounded real Edge acceptance: built application + real platform frames.
// No Bright Data requests, no permission overrides, no cached CDN playback URLs.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve, extname, sep } from "node:path";
import { createHash } from "node:crypto";
import { officialEmbed } from "../src/utils/official-embed.ts";

const output = resolve(
  process.env.EMBED_EVIDENCE_DIR ?? "test-results/official-embeds",
);
await mkdir(output, { recursive: true });
const base = "https://faxiusanda9-coder.github.io/seoul-os/";
const dist = resolve("dist");
const ledgerBefore = createHash("sha256")
  .update(await readFile("data/usage/brightdata-tiktok.json"))
  .digest("hex");
const browserContext = await chromium.launchPersistentContext("", {
  ...(process.env.BROWSER_EXECUTABLE
    ? { executablePath: process.env.BROWSER_EXECUTABLE }
    : { channel: "msedge" }),
  headless: process.env.EMBED_HEADLESS === "true",
  timeout: 30000,
  viewport: { width: 1280, height: 960 },
  locale: "en-US",
  serviceWorkers: "block",
});
const browser = browserContext.browser();
async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(Error("FRAME_INSPECTION_TIMEOUT")),
          10000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
const report = {
  checkedAt: new Date().toISOString(),
  environment: {
    browser: browser.version(),
    headed: process.env.EMBED_HEADLESS !== "true",
    site: base,
    firstParty:
      "current dist served at production origin via route fulfillment",
    thirdParty: "real network, no frame fixtures, no permission grants",
  },
  providerGET: 0,
  providerPOST: 0,
  providerTriggerPOST: 0,
  providerBlockedAttempts: 0,
  results: [],
};
try {
  for (const [platform, id, snapshotId] of [
    ["tiktok", "tt-7696816884532088084", "sd_mxc5iiull09z22l6x"],
    ["instagram", "ig-DegKEZyhoe4", "sd_mxc5oihm2irwl4b3dc"],
  ]) {
    const context = browserContext;
    context.setDefaultTimeout(15000);
    console.log(`[embed] ${platform}: opening real official frame`);
    const result = {
      platform,
      id,
      snapshotId,
      GET: 0,
      POST: 0,
      embedNavigationAttempts: 0,
      iframeResponses: [],
      requestFailures: [],
      networkFailures: [],
      consoleMediaErrors: [],
      pageErrors: [],
      parentMediaRequests: 0,
      playbackConfirmed: false,
    };
    report.results.push(result);
    await context.route("https://api.brightdata.com/**", async (route) => {
      report.providerBlockedAttempts++;
      await route.abort("blockedbyclient");
    });
    await context.route(base + "**", async (route) => {
      let path =
        decodeURIComponent(
          new URL(route.request().url()).pathname.slice("/seoul-os/".length),
        ) || "index.html";
      const file = resolve(dist, path);
      if (!file.startsWith(dist + sep))
        return route.fulfill({ status: 400, body: "Invalid path" });
      const types = {
        ".html": "text/html",
        ".js": "text/javascript",
        ".css": "text/css",
        ".json": "application/json",
        ".svg": "image/svg+xml",
        ".png": "image/png",
      };
      try {
        await route.fulfill({
          status: 200,
          contentType: types[extname(file)] ?? "application/octet-stream",
          body: await readFile(file),
        });
      } catch {
        await route.fulfill({ status: 404, body: "Missing static file" });
      }
    });
    console.log(
      `[embed] ${platform}: routes installed; existing pages=${context.pages().length}`,
    );
    const page = context.pages()[0] ?? (await context.newPage());
    console.log(`[embed] ${platform}: Edge page available`);
    await page.bringToFront();
    page.on("pageerror", (error) =>
      result.pageErrors.push(error.message.slice(0, 250)),
    );
    page.on("requestfailed", (request) => {
      const url = new URL(request.url());
      result.requestFailures.push({
        url: url.origin + url.pathname,
        errorText: request.failure()?.errorText,
      });
    });
    page.on("console", (message) => {
      if (
        /HTML_MEDIA_ERROR_4|LocalNetworkAccessPermissionDenied|ERR_BLOCKED_BY_LOCAL_NETWORK/i.test(
          message.text(),
        )
      )
        result.consoleMediaErrors.push(
          message
            .text()
            .replace(/https?:\/\/\S+/g, "[url]")
            .slice(0, 350),
        );
    });
    const items = JSON.parse(
      await readFile(`data/social/${platform}/items.json`, "utf8"),
    ).items;
    const item = items.find((item) => item.id === id);
    assert.ok(item);
    const embed = officialEmbed(platform, item.sourceUrl);
    result.sourceUrl = embed.sourceUrl;
    result.expectedEmbedUrl = embed.embedUrl;
    page.on("request", (request) => {
      if (request.method() === "GET") result.GET++;
      if (request.method() === "POST") result.POST++;
      if (request.isNavigationRequest() && request.url() === embed.embedUrl)
        result.embedNavigationAttempts++;
      if (
        request.frame() === page.mainFrame() &&
        (request.resourceType() === "media" ||
          /(?:cdninstagram|tiktokcdn|webapp-prime).*\.mp4/i.test(request.url()))
      )
        result.parentMediaRequests++;
    });
    page.on("response", (response) => {
      const url = new URL(response.url());
      const expected = new URL(embed.embedUrl);
      if (
        url.origin === expected.origin &&
        url.pathname === expected.pathname &&
        response.request().isNavigationRequest()
      )
        result.iframeResponses.push({
          url: url.origin + url.pathname,
          status: response.status(),
        });
    });
    await page.goto(base + `#/media?artist=twice&platform=${platform}`, {
      waitUntil: "domcontentloaded",
    });
    const card = page.locator(`[data-content-id="${id}"]`);
    await card.waitFor();
    assert.equal(await page.locator(".official-embed iframe").count(), 0);
    await card.getByRole("button", { name: "在站内播放", exact: true }).click();
    const iframe = card.locator("iframe");
    await iframe.waitFor();
    result.iframeMounted = true;
    result.actualEmbedUrl = await iframe.getAttribute("src");
    assert.equal(result.actualEmbedUrl, embed.embedUrl);
    const frame = await (await iframe.elementHandle()).contentFrame();
    try {
      await frame.waitForLoadState("domcontentloaded", { timeout: 20000 });
      console.log(
        `[embed] ${platform}: document load observed; inspecting controls`,
      );
      result.frameControls = await bounded(
        frame.evaluate(() =>
          [
            ...document.querySelectorAll(
              'button,[role="button"],.EmbeddedMediaPlayButton,[aria-label="Control"]',
            ),
          ].map((element) => ({
            tag: element.tagName,
            role: element.getAttribute("role"),
            label: element.getAttribute("aria-label"),
            text: element.textContent?.slice(0, 60),
            classes: element.getAttribute("class"),
          })),
        ),
      );
      // Use real controls. Never call video.play() or grant local-network-access.
      const control =
        platform === "tiktok"
          ? frame.getByRole("button", { name: "Play video", exact: true })
          : frame
              .locator(
                '[aria-label="Control"],[aria-label="控件"],.EmbeddedMediaPlayButton',
              )
              .first();
      await control.click({ timeout: 15000 });
      console.log(`[embed] ${platform}: play control clicked`);
      result.playControlClicked = true;
      await frame.waitForFunction(
        () =>
          [...document.querySelectorAll("video")].some(
            (v) => v.currentTime > 0.5 && !v.paused && v.readyState >= 2,
          ),
        null,
        { timeout: 15000 },
      );
      result.playbackConfirmed = true;
    } catch (error) {
      result.playbackError = error.message.split("\n")[0].slice(0, 200);
    }
    try {
      result.frameObservation = await bounded(
        frame.evaluate(() => ({
          title: document.title,
          text: document.body.innerText.slice(0, 300),
          videoStates: [...document.querySelectorAll("video")].map((v) => ({
            currentTime: v.currentTime,
            paused: v.paused,
            readyState: v.readyState,
            errorCode: v.error?.code ?? null,
          })),
        })),
      );
    } catch (error) {
      result.frameObservationError = error.message.split("\n")[0];
    }
    result.finalPageUrl = page.url();
    if ((await card.locator(".official-embed").count()) === 0) {
      result.parentNavigatedOrFrameClosed = true;
      await page.screenshot({
        path: resolve(output, `${platform}-unexpected-navigation.png`),
      });
      page.removeAllListeners();
      await page.goto("about:blank");
      continue;
    }
    result.frameLoaded = await card
      .locator(".official-embed")
      .getAttribute("data-frame-loaded");
    result.displayState = await card
      .locator(".official-embed")
      .getAttribute("data-state");
    result.statusText = await card
      .locator('.official-embed [role="status"]')
      .innerText();
    result.parentVideoElements = await page.locator("video").count();
    result.fallback = {
      title: await card.locator("h3").innerText(),
      author: await card.locator(".social-author").innerText(),
      cover: "explicit unavailable placeholder; signed covers not persisted",
      metadataVisible: await card.locator("h3").isVisible(),
      originalLinkVisible: await card.locator(".embed-fallback").isVisible(),
      href: await card.locator(".embed-fallback").getAttribute("href"),
      rel: await card.locator(".embed-fallback").getAttribute("rel"),
    };
    assert.equal(result.parentMediaRequests, 0);
    assert.equal(result.parentVideoElements, 0);
    assert.equal(result.fallback.href, embed.sourceUrl);
    assert.equal(result.fallback.rel, "noopener noreferrer");
    assert.deepEqual(result.pageErrors, []);
    await card.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: resolve(output, `${platform}-real-embed.png`),
    });
    page.removeAllListeners();
    await page.goto("about:blank");
    console.log(
      JSON.stringify({
        platform,
        http: result.iframeResponses,
        played: result.playbackConfirmed,
        frameLoaded: result.frameLoaded,
        displayState: result.displayState,
        parentMediaRequests: result.parentMediaRequests,
        errors: result.consoleMediaErrors,
      }),
    );
  }
} finally {
  await browserContext.close();
  report.ledgerAfter = createHash("sha256")
    .update(await readFile("data/usage/brightdata-tiktok.json"))
    .digest("hex");
  report.ledgerBefore = ledgerBefore;
  report.ledgerUnchanged = report.ledgerAfter === ledgerBefore;
  report.engineeringPassed =
    report.results.length === 2 &&
    report.results.every(
      (r) =>
        r.iframeMounted &&
        r.parentMediaRequests === 0 &&
        r.fallback?.originalLinkVisible &&
        r.pageErrors.length === 0,
    ) &&
    report.ledgerUnchanged &&
    report.providerBlockedAttempts === 0;
  report.playbackPassed =
    report.results.length === 2 &&
    report.results.every((r) => r.playbackConfirmed);
  await writeFile(
    resolve(output, "real-edge.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
}
assert.ok(
  report.engineeringPassed,
  "Embed mounting, fallback or zero-trigger checks failed",
);
console.log(
  JSON.stringify({
    engineeringPassed: report.engineeringPassed,
    playbackPassed: report.playbackPassed,
    providerTriggerPOST: report.providerTriggerPOST,
    ledgerUnchanged: report.ledgerUnchanged,
  }),
);
if (!report.playbackPassed) process.exitCode = 1;
