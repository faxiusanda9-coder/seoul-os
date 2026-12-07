import { useEffect, useRef, useState } from "react";
import { Bookmark, ArrowUpRight } from "lucide-react";
import {
  socialAvailability,
  type SocialContent,
} from "../../data/schemas/social.schema";
import { useArchive } from "../store/ArchiveContext";
import { useI18n } from "../locales/i18n";
import { artistById } from "../data/artists";
import { useSocial } from "../store/SocialContext";
import { officialEmbed } from "../utils/official-embed";
import cachedMetadata from "../../data/social/embed-metadata.json";

function OfficialEmbed({ item }: { item: SocialContent }) {
  const { t } = useI18n();
  const embed = officialEmbed(item.platform, item.sourceUrl);
  const frame = useRef<HTMLIFrameElement>(null);
  const [state, setState] = useState<
    "loading" | "loaded" | "ready" | "playing" | "unavailable"
  >("loading");
  const [frameLoaded, setFrameLoaded] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    timer.current = setTimeout(() => setState("unavailable"), 15000);
    const receive = (event: MessageEvent) => {
      if (
        item.platform !== "tiktok" ||
        event.origin !== "https://www.tiktok.com" ||
        event.source !== frame.current?.contentWindow ||
        !event.data?.["x-tiktok-player"]
      )
        return;
      if (
        event.data.type === "onPlayerReady" ||
        (event.data.type === "onStateChange" && event.data.value === 1)
      ) {
        if (timer.current) clearTimeout(timer.current);
        setState(event.data.type === "onStateChange" ? "playing" : "ready");
      }
      if (["onPlayerError", "onError"].includes(event.data.type)) {
        if (timer.current) clearTimeout(timer.current);
        setState("unavailable");
      }
    };
    window.addEventListener("message", receive);
    return () => {
      if (timer.current) clearTimeout(timer.current);
      window.removeEventListener("message", receive);
    };
  }, [item.platform]);
  const unavailable = !embed || state === "unavailable";
  return (
    <div
      className={"official-embed embed-" + item.platform}
      data-state={unavailable ? "unavailable" : state}
      data-frame-loaded={frameLoaded}
    >
      {embed && (
        <a
          className="text-link embed-fallback"
          href={embed.sourceUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t("media.openOriginal")} <ArrowUpRight size={16} />
        </a>
      )}
      {embed && (
        <iframe
          ref={frame}
          src={embed.embedUrl}
          title={
            (item.platform === "tiktok" ? "TikTok" : "Instagram") +
            " · " +
            (item.title ?? item.id)
          }
          allow="fullscreen; encrypted-media; picture-in-picture"
          allowFullScreen
          onLoad={() => {
            setFrameLoaded(true);
            // A cross-origin load event proves neither a successful HTTP status
            // nor playback. TikTok supplies a separate player-ready message.
            if (item.platform === "instagram") {
              if (timer.current) clearTimeout(timer.current);
              setState("loaded");
            }
          }}
          onError={() => {
            if (timer.current) clearTimeout(timer.current);
            setState("unavailable");
          }}
        />
      )}
      <p className="tiny-note" role="status">
        {t(
          unavailable
            ? "media.embedFailed"
            : state === "playing"
              ? "media.embedPlaying"
              : state === "ready"
                ? "media.embedHelp"
                : state === "loaded"
                  ? "media.embedShellReady"
                  : "media.embedLoading",
        )}
      </p>
    </div>
  );
}
export function SocialCard({ item }: { item: SocialContent }) {
  const { t, locale } = useI18n();
  const { isSaved, toggleSaved } = useArchive();
  const { activePlayerId, openPlayer, closePlayer } = useSocial();
  const loaded = activePlayerId === item.id;
  const [attempt, setAttempt] = useState(0);
  const availability = socialAvailability(item);
  const embed = officialEmbed(item.platform, item.sourceUrl);
  const metadata = cachedMetadata.items.find(
    (entry) =>
      entry.id === item.id &&
      entry.platform === item.platform &&
      entry.sourceUrl === embed?.sourceUrl,
  );
  const description = item.description ?? metadata?.description;
  const author = item.officialAccountUrl.split("/").filter(Boolean).at(-1);
  useEffect(() => () => closePlayer(item.id), [item.id, closePlayer]);
  const label =
    item.title ??
    description?.split("\n")[0]?.slice(0, 160) ??
    t(
      item.contentType === "reels"
        ? "media.reel"
        : item.contentType === "video-post"
          ? "media.videoPosts"
          : item.contentType === "post"
            ? "media.post"
            : "media.shortVideo",
    );
  return (
    <article className="social-card" data-content-id={item.id}>
      <div className="social-card-heading">
        <p className="eyebrow">
          {artistById(item.artistId)?.name ?? item.artistId} ·{" "}
          {item.platform === "instagram" ? "Instagram" : "TikTok"}
        </p>
        <button
          className="icon-button"
          type="button"
          aria-label={t(
            isSaved(item.id) ? "common.removeBookmark" : "common.bookmark",
            { title: label },
          )}
          aria-pressed={isSaved(item.id)}
          onClick={() => toggleSaved(item.id, "Watch Later", item.artistId)}
        >
          <Bookmark
            size={18}
            fill={isSaved(item.id) ? "currentColor" : "none"}
          />
        </button>
      </div>
      <h3>{label}</h3>
      <p className="tiny-note social-author">@{author?.replace(/^@/, "")}</p>
      <div className="social-cover-placeholder">
        <span>{t("media.coverUnavailable")}</span>
      </div>
      <p className="social-type-label">
        {t(
          item.contentType === "reels"
            ? "media.reelType"
            : item.contentType === "short-video"
              ? "media.tiktokType"
              : item.contentType === "video-post"
                ? "media.videoPosts"
                : "media.postType",
        )}{" "}
        ·{" "}
        {t(
          item.acquisitionMethod === "api"
            ? "discovery.apiContent"
            : item.acquisitionMethod === "third-party-api"
              ? "brightdata.content"
              : "media.manual",
        )}
      </p>
      {description && <p>{description}</p>}
      <p className="tiny-note">
        {item.publishedAt
          ? new Intl.DateTimeFormat(locale, {
              timeZone: "Asia/Shanghai",
              dateStyle: "medium",
              timeStyle: "short",
            }).format(new Date(item.publishedAt)) + " · UTC+8"
          : t("media.unknownDate")}
      </p>
      {availability.source !== "unavailable" && embed ? (
        loaded ? (
          <OfficialEmbed key={attempt} item={item} />
        ) : (
          <div className="embed-consent">
            {["restricted", "failed"].includes(availability.embed) && (
              <p role="status">{t("media.embedFailed")}</p>
            )}
            <p>
              {t("media.embedPrivacy", {
                platform:
                  item.platform === "instagram" ? "Instagram" : "TikTok",
              })}
            </p>
            <button
              className="outline-button"
              type="button"
              onClick={() => openPlayer(item.id)}
            >
              {t(
                item.contentType === "post"
                  ? "media.loadPost"
                  : "media.loadEmbed",
              )}
            </button>
          </div>
        )
      ) : (
        <p role="status">
          {t(!embed ? "media.invalidSource" : "media.sourceUnavailable")}
        </p>
      )}
      {loaded && (
        <div className="official-source-actions">
          <button
            className="text-button"
            type="button"
            onClick={() => setAttempt((n) => n + 1)}
          >
            {t("media.retryEmbed")}
          </button>
          <button
            className="text-button"
            type="button"
            onClick={() => closePlayer(item.id)}
          >
            {t("media.closeEmbed")}
          </button>
        </div>
      )}
      <div className="official-source-actions">
        {embed && (
          <a
            className="text-link"
            href={embed.sourceUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t("media.openOriginal")} <ArrowUpRight size={16} />
          </a>
        )}
        <a
          className="text-link"
          href={item.officialAccountUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t("media.account")}
        </a>
      </div>
      <details className="social-evidence">
        <summary>{t("media.evidence")}</summary>
        <p>{item.evidenceNote}</p>
        {item.thirdPartyEvidence && (
          <p className="tiny-note">
            {t("brightdata.evidence", {
              id: item.thirdPartyEvidence.videoId,
              author: item.thirdPartyEvidence.authorHandle,
            })}
          </p>
        )}
        <p>
          {t(
            item.acquisitionMethod === "third-party-api"
              ? "brightdata.authorChecked"
              : item.acquisitionMethod === "api"
                ? "brightdata.officialChecked"
                : "media.reviewed",
          )}{" "}
          {new Intl.DateTimeFormat(locale, {
            timeZone: "Asia/Shanghai",
            dateStyle: "medium",
          }).format(new Date(item.lastValidatedAt))}
        </p>
        <a href={item.evidenceUrl} target="_blank" rel="noopener noreferrer">
          {t("media.evidenceLink")}
        </a>
      </details>
    </article>
  );
}
