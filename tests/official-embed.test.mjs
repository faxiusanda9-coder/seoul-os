import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { officialEmbed } from "../src/utils/official-embed.ts";

test("cached Gate 3 metadata binds both receipts to existing posts without signed media fields", async () => {
  const data = JSON.parse(
    await readFile(
      new URL("../data/social/embed-metadata.json", import.meta.url),
      "utf8",
    ),
  );
  assert.equal(data.items.length, 2);
  for (const entry of data.items) {
    const content = JSON.parse(
      await readFile(
        new URL(`../data/social/${entry.platform}/items.json`, import.meta.url),
        "utf8",
      ),
    ).items.find((item) => item.id === entry.id);
    assert.ok(content);
    assert.equal(content.sourceUrl, entry.sourceUrl);
    assert.ok(
      content.officialAccountUrl.includes(
        `/${entry.platform === "tiktok" ? "@" : ""}${entry.authorHandle}/`,
      ),
    );
    assert.equal(
      entry.snapshotId,
      entry.platform === "tiktok"
        ? "sd_mxc5iiull09z22l6x"
        : "sd_mxc5oihm2irwl4b3dc",
    );
    assert.ok(entry.description.length > 0);
    assert.equal(entry.thumbnail, null);
    assert.deepEqual(
      Object.keys(entry).sort(),
      [
        "id",
        "platform",
        "sourceUrl",
        "snapshotId",
        "description",
        "authorHandle",
        "thumbnail",
      ].sort(),
    );
  }
});

test("TikTok public video links produce the official Embed Player URL, dropping tracking", () => {
  const result = officialEmbed(
    "tiktok",
    "https://www.tiktok.com/@twice_tiktok_official/video/7696816884532088084/?lang=en#tracking",
  );
  assert.equal(result?.contentId, "7696816884532088084");
  assert.equal(result?.authorHandle, "twice_tiktok_official");
  assert.equal(
    result?.sourceUrl,
    "https://www.tiktok.com/@twice_tiktok_official/video/7696816884532088084",
  );
  assert.equal(
    result?.embedUrl,
    "https://www.tiktok.com/player/v1/7696816884532088084?controls=1&description=1&music_info=1&autoplay=0",
  );
});
test("Instagram Reels and posts preserve the correct official embed route", () => {
  for (const [path, kind] of [
    ["reel", "reel"],
    ["p", "post"],
  ]) {
    const result = officialEmbed(
      "instagram",
      `https://instagram.com/${path}/DegKEZyhoe4?utm_source=copy`,
    );
    assert.equal(result?.kind, kind);
    assert.equal(result?.contentId, "DegKEZyhoe4");
    assert.equal(
      result?.embedUrl,
      `https://www.instagram.com/${path}/DegKEZyhoe4/embed/`,
    );
    assert.equal(
      result?.sourceUrl,
      `https://www.instagram.com/${path}/DegKEZyhoe4/`,
    );
  }
});
test("platform mismatch and profile, CDN, redirect and embed URLs have no display source", () => {
  for (const [platform, url] of [
    ["tiktok", "https://www.instagram.com/reel/DegKEZyhoe4/"],
    [
      "instagram",
      "https://www.tiktok.com/@twice_tiktok_official/video/7696816884532088084",
    ],
    ["tiktok", "https://www.tiktok.com/@twice_tiktok_official/"],
    ["instagram", "https://www.instagram.com/twicetagram/"],
    ["tiktok", "https://v16-webapp-prime.us.tiktok.com/video.mp4"],
    ["instagram", "https://scontent.cdninstagram.com/signed.mp4"],
    ["tiktok", "https://vm.tiktok.com/shortlink/"],
    ["instagram", "https://www.instagram.com/reel/DegKEZyhoe4/embed/"],
    ["tiktok", "https://www.tiktok.com/player/v1/7696816884532088084"],
  ])
    assert.equal(officialEmbed(platform, url), null, url);
});
test("unsafe hosts, credentials, schemes, malformed IDs and invalid input fall back locally", () => {
  assert.equal(officialEmbed("youtube", "https://youtube.com/p/DegKEZyhoe4/"), null);
  for (const url of [
    null,
    undefined,
    {},
    "",
    "not a URL",
    "javascript:alert(1)",
    "http://www.instagram.com/p/DegKEZyhoe4/",
    "https://www.instagram.com.evil.test/p/DegKEZyhoe4/",
    "https://www.instagram.com@evil.test/p/DegKEZyhoe4/",
    "https://user:pass@www.instagram.com/p/DegKEZyhoe4/",
    "https://www.instagram.com:8443/p/DegKEZyhoe4/",
    "https://www.instagram.com/p/ab/",
    "https://www.instagram.com/p/DegKEZyhoe4%2Fextra/",
    "https://www.instagram.com/p/DegKEZyhoe4/extra",
  ])
    assert.equal(officialEmbed("instagram", url), null, String(url));
  for (const id of ["123", "abc123456789012345", "1".repeat(26)])
    assert.equal(
      officialEmbed("tiktok", `https://www.tiktok.com/@twice/video/${id}`),
      null,
    );
});
