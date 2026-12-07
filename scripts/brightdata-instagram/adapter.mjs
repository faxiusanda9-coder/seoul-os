import {
  canonicalAccount,
  socialIdentity,
  isInstant,
} from "../../data/schemas/social.schema.ts";
import {
  INSTAGRAM_DATASET,
  INSTAGRAM_PROVIDER,
} from "../../data/schemas/brightdata-instagram.schema.ts";
import { PipelineError } from "../brightdata-pipeline.mjs";
const fail = (code) => {
  throw new PipelineError(code);
};
export function normalizeInstagram(row, account, { snapshotId, now }) {
  if (!/^s(?:d)?_[A-Za-z0-9]{5,80}$/.test(snapshotId) || !isInstant(now))
    fail("INVALID_INSTAGRAM_RECEIPT");
  let url;
  try {
    url = new URL(row.url);
  } catch {
    fail("INSTAGRAM_INVALID_POST_URL");
  }
  url.search = "";
  url.hash = "";
  url.pathname = url.pathname.replace(/\/?$/, "/");
  const originalUrl = url.href;
  const originalIdentity = socialIdentity("instagram", originalUrl);
  if (row.product_type !== "clips") fail("INSTAGRAM_NOT_A_REEL");
  // Instagram also returns Reels under /p/. Only a verified CLIPS record can
  // be canonicalized to /reel/; retain the actual provider permalink as proof.
  if (originalIdentity?.kind === "p")
    url.pathname = `/reel/${originalIdentity.id.slice(3)}/`;
  const identity = socialIdentity("instagram", url.href);
  if (
    !identity ||
    identity.kind !== "reel" ||
    row.shortcode !== identity.id.slice(3) ||
    typeof row.post_id !== "string" ||
    !/^\d{5,40}$/.test(row.post_id)
  )
    fail("INSTAGRAM_INVALID_REEL_ID");
  if (
    account.platform !== "instagram" ||
    account.verificationStatus !== "verified" ||
    typeof row.user_posted !== "string" ||
    row.user_posted.toLowerCase() !== account.handle.toLowerCase() ||
    canonicalAccount("instagram", row.user_profile_url) !==
      account.accountUrl ||
    (row.discovery_input?.url &&
      canonicalAccount(
        "instagram",
        row.discovery_input.url.replace(/reels\/?$/, ""),
      ) !== account.accountUrl)
  )
    fail("INSTAGRAM_AUTHOR_MISMATCH");
  if (
    !isInstant(row.date_posted) ||
    Date.parse(row.date_posted) < Date.parse("2010-01-01T00:00:00Z") ||
    Date.parse(row.date_posted) > Date.parse(now) + 300000
  )
    fail("INSTAGRAM_INVALID_PUBLICATION_TIME");
  return {
    id: identity.id,
    artistId: account.artistId,
    platform: "instagram",
    contentType: "reels",
    title: null,
    description: null,
    thumbnail: null,
    publishedAt: row.date_posted,
    sourceUrl: url.href,
    embedUrl: identity.embedUrl,
    officialAccountUrl: account.accountUrl,
    verificationStatus: "account-matched",
    acquisitionMethod: "third-party-api",
    fetchedAt: now,
    lastValidatedAt: now,
    availabilityStatus: "unknown",
    sourceAvailability: "unknown",
    embedAvailability: "untested",
    evidenceUrl: account.evidenceUrl,
    evidenceNote:
      "账号归属依据已核实的官方交叉链接；Bright Data 返回的原帖、作者及时间逐条校验。只保存帖子索引，不保存视频、签名封面或互动统计；不代表 Instagram 官方 OAuth 授权或实际播放成功。",
    reviewedBy: "system:brightdata-instagram-author-match",
    thirdPartyEvidence: {
      provider: INSTAGRAM_PROVIDER,
      datasetId: INSTAGRAM_DATASET,
      snapshotId,
      videoId: identity.id.slice(3),
      authorHandle: account.handle.toLowerCase(),
      authorProfileUrl: account.accountUrl,
      originalUrl,
      rawCreateTime: row.date_posted,
      accountEvidenceUrl: account.evidenceUrl,
      checkedAt: now,
    },
  };
}
