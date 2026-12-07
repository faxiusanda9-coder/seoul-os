import { isInstant, type SocialAccount } from "./social.schema.ts";
import { recordCount, type BrightDataSource } from "./brightdata.schema.ts";

export const INSTAGRAM_DATASET = "gd_lyclm20il4r5helnj";
export const INSTAGRAM_PROVIDER = "brightdata-instagram-reels";
export const INSTAGRAM_SCHEDULE = "30 1 * * *"; // 09:30 Asia/Shanghai
export type InstagramStatus = {
  schemaVersion: 1;
  provider: typeof INSTAGRAM_PROVIDER;
  datasetId: typeof INSTAGRAM_DATASET;
  schedule: typeof INSTAGRAM_SCHEDULE;
  budget: {
    month: string | null;
    recordLimit: 4000;
    reservedRecords: number;
    deliveredRecords: number;
    remainingRecords: number | null;
    paidSpendLimitUsd: 0;
    paidSpendUsd: null;
    confirmationValidUntil: string | null;
  };
  sources: BrightDataSource[];
};
export function parseInstagramStatus(
  raw: unknown,
  accounts: SocialAccount[],
): InstagramStatus | null {
  try {
    const r = raw as InstagramStatus,
      b = r.budget;
    const targets = accounts.filter(
      (a) => a.platform === "instagram" && a.verificationStatus === "verified",
    );
    if (
      r.schemaVersion !== 1 ||
      r.provider !== INSTAGRAM_PROVIDER ||
      r.datasetId !== INSTAGRAM_DATASET ||
      r.schedule !== INSTAGRAM_SCHEDULE ||
      !b ||
      !(b.month === null || /^\d{4}-\d{2}$/.test(b.month)) ||
      b.recordLimit !== 4000 ||
      !recordCount(b.reservedRecords) ||
      b.reservedRecords > 4000 ||
      !recordCount(b.deliveredRecords) ||
      b.deliveredRecords > b.reservedRecords ||
      !(
        b.remainingRecords === null ||
        (recordCount(b.remainingRecords) &&
          b.remainingRecords <= 4000 - b.reservedRecords)
      ) ||
      b.paidSpendLimitUsd !== 0 ||
      b.paidSpendUsd !== null ||
      !(
        b.confirmationValidUntil === null || isInstant(b.confirmationValidUntil)
      ) ||
      !Array.isArray(r.sources) ||
      r.sources.length !== targets.length
    )
      return null;
    const seen = new Set();
    for (const s of r.sources) {
      const account = targets.find((a) => a.artistId === s.artistId);
      if (
        !account ||
        account.accountUrl !== s.accountUrl ||
        seen.has(s.artistId) ||
        !["not-configured", "blocked", "ok", "failed", "skipped"].includes(
          s.state,
        ) ||
        ![s.lastAttemptAt, s.lastSuccessAt, s.lastContentChangeAt].every(
          (t) => t === null || isInstant(t),
        ) ||
        ![s.newCount, s.updatedCount, s.returnedCount].every(
          (n) => n === null || recordCount(n),
        ) ||
        !(s.error === null || /^[A-Z0-9_]{3,80}$/.test(s.error)) ||
        (s.state === "ok" &&
          (!s.lastSuccessAt ||
            !s.lastAttemptAt ||
            s.newCount === null ||
            s.updatedCount === null ||
            s.returnedCount === null ||
            Date.parse(s.lastSuccessAt) < Date.parse(s.lastAttemptAt))) ||
        (s.lastContentChangeAt &&
          (!s.lastSuccessAt ||
            Date.parse(s.lastContentChangeAt) > Date.parse(s.lastSuccessAt)))
      )
        return null;
      seen.add(s.artistId);
    }
    return r;
  } catch {
    return null;
  }
}
