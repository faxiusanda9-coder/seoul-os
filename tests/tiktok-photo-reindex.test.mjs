import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadSocialAccounts } from "../scripts/social-sync/index.mjs";
import {
  normalizeCollectedRows,
  normalizeRows,
} from "../scripts/brightdata-tiktok/adapter.mjs";
import { recoverReservations } from "../scripts/brightdata-tiktok/resume.mjs";
const accounts = await loadSocialAccounts(),
  account = accounts.find(
    (a) => a.platform === "tiktok" && a.artistId === "stray-kids",
  );
const now = "2026-12-07T12:00:00.000Z",
  snapshotId = "sd_TESTReindex001";
const row = (id, type = "video") => ({
  post_id: id,
  url: `https://www.tiktok.com/@${account.handle}/video/${id}`,
  account_id: account.handle,
  profile_username: "Stray Kids",
  profile_url: account.accountUrl,
  create_time: "2026-12-07T01:00:00.000Z",
  post_type: type,
});
test("known photo posts are filtered after identity validation; missing types and forged authors remain fatal", () => {
    const photo = row("7710000000000000001", "images"),
    video = row("7710000000000000002");
  assert.throws(
    () => normalizeRows([photo], account, { snapshotId, now }),
    /NOT_A_VIDEO/,
  );
  const result = normalizeCollectedRows([photo, video], account, {
    snapshotId,
    now,
  });
  assert.equal(result.items.length, 1);
  assert.equal(result.skippedNonVideoCount, 1);
  assert.equal(result.rejectedCount, 0);
  assert.throws(
    () =>
      normalizeCollectedRows([{ ...photo, account_id: "foreign" }], account, {
        snapshotId,
        now,
      }),
    /AUTHOR_MISMATCH/,
  );
  assert.throws(
    () =>
      normalizeCollectedRows([{ ...photo, post_type: undefined }], account, {
        snapshotId,
        now,
      }),
    /NOT_A_VIDEO/,
  );
});
test("completed mixed result is reindexed with two GETs, no POST/debit, and subsequent repeats use the durable receipt", async () => {
  const ledger = {
    schemaVersion: 1,
    accountFingerprint: "a".repeat(64),
    reservations: [
      {
        id: "completed-test",
        artistId: account.artistId,
        slot: "2026-12-07T00:00:00.000Z",
        month: "2026-12",
        limit: 8,
        creditLimit: 8,
        purpose: "scheduled-free-only",
        state: "complete",
        snapshotId,
        recordCount: 2,
        createdAt: "2026-12-07T01:00:00.000Z",
        completedAt: "2026-12-07T02:00:00.000Z",
      },
    ],
  };
  const previous = structuredClone(ledger.reservations[0]),
    calls = [];
  let writes = 0;
  const fetcher = async (url, options) => {
    calls.push(options.method ?? "GET");
    return Response.json(
      url.includes("/progress/")
        ? {
            snapshot_id: snapshotId,
            dataset_id: "gd_lu702nij2f790tmv9h",
            status: "ready",
          }
        : [row("7710000000000000001", "image"), row("7710000000000000002")],
    );
  };
  const opts = {
    ledger,
    accounts,
    token: "TEST_ONLY",
    apply: true,
    persist: async () => {
      writes++;
    },
    clock: () => now,
    fetcher,
    completedSnapshotIds: [snapshotId],
  };
  const first = await recoverReservations(opts);
  assert.equal(first.getRequests, 2);
  assert.equal(first.postRequests, 0);
  assert.deepEqual(calls, ["GET", "GET"]);
  assert.equal(writes, 1);
  const after = ledger.reservations[0];
  assert.equal(after.recoveryReceipt.items.length, 1);
  assert.equal(after.recoveryReceipt.skippedNonVideoCount, 1);
  for (const key of Object.keys(previous))
    assert.deepEqual(after[key], previous[key], key);
  const second = await recoverReservations(opts);
  assert.equal(second.getRequests, 0);
  assert.equal(second.postRequests, 0);
  assert.equal(calls.length, 2);
  await assert.rejects(
    recoverReservations({ ...opts, completedSnapshotIds: ["sd_UNKNOWN001"] }),
    /UNKNOWN_COMPLETED_SNAPSHOT/,
  );
  assert.equal(calls.length, 2);
});
