import type { SocialPlatform } from "../../data/schemas/social.schema";

export type OfficialEmbed = {
  sourceUrl: string;
  embedUrl: string;
  contentId: string;
  authorHandle: string | null;
  kind: "video" | "reel" | "post";
};

// Display addresses come only from a validated public post URL. Stored CDN URLs
// and stored embedUrl values are never used as playback sources.
export function officialEmbed(
  platform: SocialPlatform,
  sourceUrl: unknown,
): OfficialEmbed | null {
  if (!["tiktok", "instagram"].includes(platform) || typeof sourceUrl !== "string") return null;
  try {
    const url = new URL(sourceUrl);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      ![`${platform}.com`, `www.${platform}.com`].includes(url.hostname)
    )
      return null;
    if (platform === "tiktok") {
      const match = /^\/@([\w.]+)\/video\/(\d{15,25})\/?$/.exec(url.pathname);
      if (!match) return null;
      return {
        sourceUrl: `https://www.tiktok.com/@${match[1]}/video/${match[2]}`,
        // Official TikTok Embed Player API, including authenticated postMessages.
        embedUrl: `https://www.tiktok.com/player/v1/${match[2]}?controls=1&description=1&music_info=1&autoplay=0`,
        contentId: match[2],
        authorHandle: match[1],
        kind: "video",
      };
    }
    const match = /^\/(p|reel)\/([A-Za-z0-9_-]{5,40})\/?$/.exec(url.pathname);
    if (!match) return null;
    const canonical = `https://www.instagram.com/${match[1]}/${match[2]}/`;
    return {
      sourceUrl: canonical,
      embedUrl: `${canonical}embed/`,
      contentId: match[2],
      authorHandle: null,
      kind: match[1] === "reel" ? "reel" : "post",
    };
  } catch {
    return null;
  }
}
