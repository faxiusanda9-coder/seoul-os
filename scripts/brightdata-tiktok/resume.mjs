// Project integration uses Node 24 (the existing schemas are TypeScript).
import { readFile, open, unlink, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  parseLedger,
  safeBrightDataError,
  BrightDataError,
  isPendingReservation,
} from "./budget.mjs";
import { gitBudgetStore } from "./budget-store.mjs";
import { resumeProfile, normalizeCollectedRows } from "./adapter.mjs";
import { loadSocialAccounts } from "../social-sync/index.mjs";
import { atomicJson } from "../sync-status.mjs";

export async function recoverReservations({
  ledger,
  accounts,
  token,
  fetcher = fetch,
  apply = false,
  persist,
  clock = () => new Date().toISOString(),
  sleep,
  maxPolls,
  expire404 = false,
  expiryEvidence,
  expirySnapshotIds = [],
  completedSnapshotIds = [],
} = {}) {
  parseLedger(ledger);
  if (!token?.trim()) throw new BrightDataError("BRIGHTDATA_TOKEN_MISSING");
  if (apply && typeof persist !== "function")
    throw new BrightDataError("DURABLE_REMOTE_BUDGET_REQUIRED");
  const report = {
    mode: apply ? "resume-apply" : "resume-inspect",
    requests: 0,
    getRequests: 0,
    postRequests: 0,
    settled: 0,
    expired: 0,
    unresolved: 0,
    jobs: [],
  };
  if (
    completedSnapshotIds.some(
      (id) =>
        !ledger.reservations.some(
          (r) =>
            r.snapshotId === id &&
            r.state === "complete" &&
            (!r.platform || r.platform === "tiktok"),
        ),
    )
  )
    throw new BrightDataError("UNKNOWN_COMPLETED_SNAPSHOT");
  for (const reservation of ledger.reservations.filter(
    (r) =>
      isPendingReservation(r) || completedSnapshotIds.includes(r.snapshotId),
  )) {
    const job = {
      reservationId: reservation.id,
      artistId: reservation.artistId,
      snapshotId: reservation.snapshotId,
      state: "unresolved",
      applied: false,
      error: null,
    };
    report.jobs.push(job);
    if (reservation.platform && reservation.platform !== "tiktok") {
      job.error = "ACCEPTANCE_JOB_REQUIRES_PIPELINE_RESUME";
      continue;
    }
    if (reservation.state === "complete" && reservation.recoveryReceipt) {
      Object.assign(job, {
        state: "complete",
        returnedCount: reservation.recordCount,
        validatedCount: reservation.recoveryReceipt.items.length,
        applied: apply,
      });
      report.settled++;
      continue;
    }
    const account = accounts.find(
      (a) => a.platform === "tiktok" && a.artistId === reservation.artistId,
    );
    if (!account || !reservation.snapshotId) {
      job.error = reservation.snapshotId
        ? "INVALID_VERIFIED_TARGET"
        : "TRIGGER_OUTCOME_UNKNOWN";
      continue;
    }
    let terminal;
    try {
      const result = await resumeProfile(account, {
        snapshotId: reservation.snapshotId,
        limit: reservation.limit,
        token,
        sleep,
        maxPolls,
        fetcher: async (url, options = {}) => {
          if ((options.method ?? "GET") !== "GET")
            throw new BrightDataError("RESUME_MUST_NOT_POST");
          report.requests++;
          report.getRequests++;
          return fetcher(url, options);
        },
        onTerminal: async (value) => {
          terminal = value;
        },
      });
      // Ready plus a bounded complete download is evidence of a completed job.
      job.state = "complete";
      job.returnedCount = result.rows.length;
      job.observedPostTypes = [
        ...new Set(
          result.rows.map((row) =>
            typeof row?.post_type === "string"
              ? row.post_type.slice(0, 60)
              : "missing",
          ),
        ),
      ];
      try {
        const normalized = normalizeCollectedRows(result.rows, account, {
          snapshotId: reservation.snapshotId,
          now: clock(),
          limit: reservation.limit,
        });
        job.validatedCount = normalized.items.length;
        job.failedRecordCount = normalized.failedRecords.length;
        job.failedRecords = normalized.failedRecords;
        job.skippedNonVideoCount = normalized.skippedNonVideoCount;
        job.items = normalized.items;
      } catch (error) {
        job.validationError = safeBrightDataError(error);
      }
    } catch (error) {
      job.error = safeBrightDataError(error);
      if (terminal) {
        job.state = "failed";
        job.providerTerminal = terminal;
      }
      if (
        job.error === "BRIGHTDATA_HTTP_404" &&
        expire404 === true &&
        expirySnapshotIds.includes(reservation.snapshotId) &&
        expiryEvidence?.trim()
      ) {
        job.state = "expired_404";
        job.rawStatus = 404;
        job.expiryReason =
          "HTTP 404 result retired by explicit operator acceptance instruction; provider outcome and billing remain unverified.";
        job.expiryEvidence = expiryEvidence;
        job.closedAt = clock();
      }
    }
    if (["complete", "failed", "expired_404"].includes(job.state)) {
      if (apply) {
        const prior = { ...reservation };
        if (job.state === "expired_404") {
          Object.assign(reservation, {
            status: "expired_404",
            rawStatus: 404,
            closedAt: job.closedAt,
            expiryReason: job.expiryReason,
            expiryEvidence: job.expiryEvidence,
          });
        } else {
          reservation.state = job.state;
          reservation.completedAt =
            prior.state === "complete" ? prior.completedAt : clock();
        }
        if (job.state === "complete")
          reservation.recordCount = job.returnedCount;
        if (job.state === "complete" && !job.validationError) {
          // Keep validated minimal index data with the same durable ledger commit.
          // A crash after settlement can replay these items without another API call.
          reservation.recoveryReceipt = {
            schemaVersion: 1,
            checkedAt: clock(),
            returnedCount: job.returnedCount,
            items: job.items,
            failedRecords: job.failedRecords,
            skippedNonVideoCount: job.skippedNonVideoCount,
          };
        }
        try {
          parseLedger(ledger);
          await persist();
          job.applied = true;
        } catch (error) {
          for (const key of Object.keys(reservation))
            if (!(key in prior)) delete reservation[key];
          Object.assign(reservation, prior);
          throw new BrightDataError("RESUME_BUDGET_PERSIST_FAILED");
        }
      }
      report.settled++;
      if (job.state === "expired_404") report.expired++;
    }
  }
  report.unresolved = report.jobs.filter(
    (j) => j.state === "unresolved",
  ).length;
  return report;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  let lock;
  const root = resolve("data");
  const lockFile = resolve(root, "usage/brightdata-tiktok.lock");
  try {
    if (
      process.argv
        .slice(2)
        .some(
          (a) =>
            !["--apply", "--persist-git"].includes(a) &&
            !/^--snapshot=s(?:d)?_[A-Za-z0-9]{5,80}$/.test(a),
        )
    )
      throw new BrightDataError("INVALID_RESUME_OPTIONS");
    const apply = process.argv.includes("--apply");
    if (
      apply &&
      (process.env.GITHUB_ACTIONS !== "true" ||
        process.env.GITHUB_REF !==
          `refs/heads/${process.env.BRIGHTDATA_DEFAULT_BRANCH}` ||
        !process.argv.includes("--persist-git"))
    )
      throw new BrightDataError("DEFAULT_BRANCH_DURABLE_BUDGET_REQUIRED");
    await mkdir(resolve(root, "usage"), { recursive: true });
    lock = await open(lockFile, "wx");
    const store = gitBudgetStore();
    const mirror = parseLedger(
      JSON.parse(
        await readFile(resolve(root, "usage/brightdata-tiktok.json"), "utf8"),
      ),
    );
    const ledger = await store.load(mirror);
    const report = await recoverReservations({
      ledger,
      accounts: await loadSocialAccounts(root),
      completedSnapshotIds: process.argv
        .filter((a) => a.startsWith("--snapshot="))
        .map((a) => a.slice(11)),
      token: process.env.BRIGHT_DATA_API_KEY || process.env.BRIGHTDATA_API_KEY,
      apply,
      persist: async () => {
        await store.save(ledger); // Authoritative remote first; never refund reservations.
        await atomicJson(resolve(root, "usage/brightdata-tiktok.json"), ledger);
      },
    });
    console.log(JSON.stringify(report, null, 2));
    if (report.unresolved) process.exitCode = 1;
  } catch (error) {
    console.log(
      JSON.stringify({ error: safeBrightDataError(error), postRequests: 0 }),
    );
    process.exitCode = 1;
  } finally {
    if (lock) {
      await lock.close();
      await unlink(lockFile);
    }
  }
}
