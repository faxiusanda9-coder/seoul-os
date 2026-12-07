import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadSocialAccounts } from "../scripts/social-sync/index.mjs";
import {
  syncInstagram,
  emptyInstagramStatus,
  checkInstagramBudget,
} from "../scripts/brightdata-instagram/sync.mjs";
import { normalizeInstagram } from "../scripts/brightdata-instagram/adapter.mjs";
import { parseInstagramStatus } from "../data/schemas/brightdata-instagram.schema.ts";
import { parseSocialSnapshot } from "../data/schemas/social.schema.ts";
import { parseLedger } from "../scripts/brightdata-tiktok/budget.mjs";
const accounts = await loadSocialAccounts(),
  account = accounts.find(
    (a) => a.platform === "instagram" && a.artistId === "twice",
  );
const row = () => ({
  url: "https://www.instagram.com/reel/TESTONLY001/",
  shortcode: "TESTONLY001",
  post_id: "4008247951393982392",
  user_posted: "twicetagram",
  user_profile_url: "https://www.instagram.com/twicetagram",
  product_type: "clips",
  date_posted: new Date(Date.now() - 3600000).toISOString(),
});
const approval = () => ({
  schemaVersion: 1,
  accountFingerprint: "a".repeat(64),
  authorizationSource: "explicit-user-free-refresh-2026-12-07",
  paidSpendLimitUsd: 0,
  observedAt: new Date(Date.now() - 1000).toISOString(),
  expiresAt: new Date(
    Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1),
  ).toISOString(),
  remainingCredits: 4990,
  baselineReservedCredits: 0,
  holdbackCredits: 1000,
  accountUrls: accounts
    .filter((a) => a.platform === "instagram")
    .map((a) => a.accountUrl),
});
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "seoul-instagram-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ["social/instagram", "status", "usage"])
    await mkdir(join(root, dir), { recursive: true });
  await writeFile(
    join(root, "social/accounts.json"),
    await readFile("data/social/accounts.json"),
  );
  await writeFile(
    join(root, "social/instagram/items.json"),
    JSON.stringify({ schemaVersion: 1, platform: "instagram", items: [] }),
  );
  await writeFile(
    join(root, "status/brightdata-instagram.json"),
    JSON.stringify(emptyInstagramStatus(accounts)),
  );
  let remote = {
    schemaVersion: 1,
    accountFingerprint: "a".repeat(64),
    reservations: [],
  };
  await writeFile(
    join(root, "usage/brightdata-tiktok.json"),
    JSON.stringify(remote),
  );
  const saves = [],
    calls = [];
  let responseRow = row(),
    failPost = false,
    failSave = false;
  const budgetStore = {
    load: async () => structuredClone(remote),
    save: async (ledger) => {
      if (failSave) throw Error("remote unavailable");
      parseLedger(ledger);
      remote = structuredClone(ledger);
      saves.push(structuredClone(ledger));
    },
  };
  const fetcher = async (url, options) => {
    calls.push({
      url,
      method: options.method,
      body: options.body ? JSON.parse(options.body) : null,
    });
    if (options.method === "POST") {
      assert.equal(remote.reservations.length, 1);
      assert.equal(remote.reservations[0].status, "triggering");
      assert.equal(remote.instagramRefresh.jobs[0].status, "triggering");
      if (failPost) throw Error("uncertain outcome");
      const u = new URL(url);
      assert.equal(u.searchParams.get("dataset_id"), "gd_lyclm20il4r5helnj");
      assert.equal(u.searchParams.get("limit_multiple_results"), "2");
      const b = JSON.parse(options.body);
      assert.equal(b.limit_per_input, 2);
      assert.equal(b.input[0].all_reels, false);
      assert.equal(b.input[0].num_of_posts, 2);
      return Response.json({ snapshot_id: "sd_TESTInstagram001" });
    }
    assert.equal(
      remote.instagramRefresh.jobs[0].snapshotId,
      "sd_TESTInstagram001",
    );
    if (new URL(url).pathname.includes("/progress/"))
      return Response.json({
        snapshot_id: "sd_TESTInstagram001",
        dataset_id: "gd_lyclm20il4r5helnj",
        status: "ready",
      });
    return Response.json(
      Array.isArray(responseRow) ? responseRow : [responseRow],
    );
  };
  const env = {
    BRIGHT_DATA_API_KEY: "TEST_ONLY",
    BRIGHTDATA_INSTAGRAM_APPROVAL_JSON: JSON.stringify(approval()),
  };
  return {
    root,
    remote: () => remote,
    saves,
    calls,
    env,
    options: {
      root,
      stateDir: join(root, "private-state"),
      env,
      artist: "twice",
      limit: 2,
      budgetStore,
      fetcher,
      sleep: async () => {},
      maxPolls: 2,
    },
    setRow: (value) => {
      responseRow = value;
    },
    failPost: () => {
      failPost = true;
    },
    failSave: () => {
      failSave = true;
    },
  };
}
test("Instagram Reels provenance is accepted only with its own dataset, author, canonical source and publication time", () => {
  const item = normalizeInstagram(row(), account, {
    snapshotId: "sd_TESTInstagram001",
    now: new Date().toISOString(),
  });
  assert.ok(
    parseSocialSnapshot(
      { schemaVersion: 1, platform: "instagram", items: [item] },
      "instagram",
      accounts,
    ),
  );
  for (const patch of [
    { provider: "brightdata-tiktok-posts" },
    { datasetId: "gd_l1vikfch901nx3by4" },
    { authorHandle: "other" },
    { videoId: "FORGED001" },
    { authorProfileUrl: "https://www.instagram.com/other/" },
  ])
    assert.equal(
      parseSocialSnapshot(
        {
          schemaVersion: 1,
          platform: "instagram",
          items: [
            {
              ...item,
              thirdPartyEvidence: { ...item.thirdPartyEvidence, ...patch },
            },
          ],
        },
        "instagram",
        accounts,
      ),
      null,
    );
  for (const patch of [
    { user_posted: "foreign" },
    { user_profile_url: "https://www.instagram.com/foreign/" },
    { date_posted: "2026-12-07" },
    { product_type: "feed" },
    { shortcode: "FORGED001" },
    { url: "https://evil.test/reel/TESTONLY001/" },
  ])
    assert.throws(() =>
      normalizeInstagram({ ...row(), ...patch }, account, {
        snapshotId: "sd_TESTInstagram001",
        now: new Date().toISOString(),
      }),
    );
  assert.equal(item.thumbnail, null);
  assert.equal(item.description, null);
  assert.equal("video_url" in item, false);
});
test("provider /p/ CLIPS permalinks retain original evidence and generate the canonical Reel embed", () => {
  const input = {
    ...row(),
    url: "https://www.instagram.com/p/TESTONLY001/?utm_source=provider",
  };
  const item = normalizeInstagram(input, account, {
    snapshotId: "sd_TESTInstagram001",
    now: new Date().toISOString(),
  });
  assert.equal(item.sourceUrl, "https://www.instagram.com/reel/TESTONLY001/");
  assert.equal(
    item.embedUrl,
    "https://www.instagram.com/reel/TESTONLY001/embed/",
  );
  assert.equal(
    item.thirdPartyEvidence.originalUrl,
    "https://www.instagram.com/p/TESTONLY001/",
  );
  assert.ok(
    parseSocialSnapshot(
      { schemaVersion: 1, platform: "instagram", items: [item] },
      "instagram",
      accounts,
    ),
  );
  assert.throws(
    () =>
      normalizeInstagram({ ...input, product_type: "feed" }, account, {
        snapshotId: "sd_TESTInstagram001",
        now: new Date().toISOString(),
      }),
    /NOT_A_REEL/,
  );
});
test("real reservation ordering, durable running snapshot and repeated same-day calls never trigger or download twice", async (t) => {
  const f = await setup(t),
    first = await syncInstagram(f.options);
  assert.equal(first.postRequests, 1);
  assert.equal(first.getRequests, 2);
  assert.equal(first.newCount, 1);
  assert.equal(f.remote().reservations[0].state, "complete");
  assert.equal(f.remote().reservations[0].recordCount, 1);
  assert.equal(f.remote().reservations[0].creditLimit, 2);
  const count = f.calls.length;
  const second = await syncInstagram({ ...f.options, limit: 8 });
  assert.equal(second.postRequests, 0);
  assert.equal(second.getRequests, 0);
  assert.equal(second.newCount, 0);
  assert.equal(f.calls.length, count);
  const stored = JSON.parse(
    await readFile(join(f.root, "social/instagram/items.json")),
  );
  assert.equal(stored.items.length, 1);
  assert.equal(
    parseInstagramStatus(
      JSON.parse(
        await readFile(join(f.root, "status/brightdata-instagram.json")),
      ),
      accounts,
    ).sources.find((s) => s.artistId === "twice").newCount,
    1,
  );
});
test("POST timeout preserves ambiguous identity and blocks every subsequent trigger, including another day", async (t) => {
  const f = await setup(t);
  f.failPost();
  const first = await syncInstagram(f.options);
  assert.equal(first.postRequests, 1);
  assert.equal(first.unresolved, 1);
  assert.equal(f.remote().instagramRefresh.jobs[0].status, "triggering");
  const before = f.calls.length,
    again = await syncInstagram(f.options);
  assert.equal(again.postRequests, 0);
  assert.equal(again.unresolved, 1);
  assert.equal(f.calls.length, before);
  assert.equal(f.remote().reservations[0].creditLimit, 2);
});
test("ready snapshot with a wrong author is retained and can be revalidated using GET only", async (t) => {
  const f = await setup(t);
  f.setRow({ ...row(), user_posted: "foreign" });
  const first = await syncInstagram(f.options);
  assert.equal(first.unresolved, 1);
  assert.equal(f.remote().instagramRefresh.jobs[0].status, "ready");
  assert.equal(
    JSON.parse(await readFile(join(f.root, "social/instagram/items.json")))
      .items.length,
    0,
  );
  f.setRow(row());
  const second = await syncInstagram(f.options);
  assert.equal(second.postRequests, 0);
  assert.equal(second.getRequests, 2);
  assert.equal(second.newCount, 1);
  assert.equal(f.remote().reservations.length, 1);
});
test("mixed discovery preserves delivered accounting, audits foreign rows, and never publishes or retriggers them", async (t) => {
  const f = await setup(t);
  const foreign = {
    ...row(),
    url: "https://www.instagram.com/p/FOREIGN0001/",
    shortcode: "FOREIGN0001",
    user_posted: "foreign",
    user_profile_url: "https://www.instagram.com/foreign",
  };
  f.setRow([row(), foreign]);
  const result = await syncInstagram(f.options);
  assert.equal(result.unresolved, 0);
  assert.equal(result.postRequests, 1);
  assert.equal(result.validatedCount, 1);
  assert.equal(result.excludedAuthorCount, 1);
  assert.equal(result.sources[0].state, "ok");
  assert.equal(result.sources[0].error, "INSTAGRAM_FOREIGN_AUTHOR_EXCLUDED");
  assert.equal(f.remote().reservations[0].recordCount, 2);
  const rejected = f
    .remote()
    .instagramRefresh.jobs[0].results.find((r) => r.error);
  assert.equal(rejected.authorHandle, "foreign");
  assert.equal(rejected.sourceUrl, "https://www.instagram.com/p/FOREIGN0001/");
  const stored = JSON.parse(
    await readFile(join(f.root, "social/instagram/items.json")),
  );
  assert.equal(stored.items.length, 1);
  assert.equal(stored.items[0].thirdPartyEvidence.authorHandle, "twicetagram");
  const again = await syncInstagram(f.options);
  assert.equal(again.postRequests, 0);
  assert.equal(again.getRequests, 0);
  assert.equal(again.newCount, 0);
});
test("mismatched discovery input and malformed own posts remain fatal even in mixed batches", async (t) => {
  for (const patch of [
    { discovery_input: { url: "https://www.instagram.com/foreign/reels/" } },
    { date_posted: "invalid" },
    { user_profile_url: "https://www.instagram.com/foreign/" },
    { user_posted: "foreign" },
    { user_posted: { handle: "foreign" } },
  ]) {
    const f = await setup(t);
    f.setRow([row(), { ...row(), ...patch }]);
    const result = await syncInstagram(f.options);
    assert.equal(result.unresolved, 1);
    assert.equal(result.validatedCount, 0);
    assert.equal(f.remote().instagramRefresh.jobs[0].status, "ready");
  }
});
test("unknown/expired allowance, wrong account, missing token and failed durable reservation all prevent the first POST", async (t) => {
  const f = await setup(t);
  for (const patch of [
    { expiresAt: "2020-01-01T00:00:00Z" },
    { remainingCredits: 0 },
    { accountFingerprint: "b".repeat(64) },
    { paidSpendLimitUsd: 1 },
    { accountUrls: [] },
    { holdbackCredits: 0 },
  ]) {
    const env = {
      ...f.env,
      BRIGHTDATA_INSTAGRAM_APPROVAL_JSON: JSON.stringify({
        ...approval(),
        ...patch,
      }),
    };
    await assert.rejects(syncInstagram({ ...f.options, env }));
  }
  await assert.rejects(
    syncInstagram({ ...f.options, env: {} }),
    /BRIGHTDATA_TOKEN_MISSING/,
  );
  assert.equal(f.calls.length, 0);
  f.failSave();
  await assert.rejects(syncInstagram(f.options));
  assert.equal(f.calls.length, 0);
});
test("shared budget counts existing reservations and prevents assigning profile IDs or forged journals to a Reels reservation", async (t) => {
  const f = await setup(t);
  await syncInstagram(f.options);
  const ledger = f.remote();
  for (const patch of [
    { datasetId: "gd_l1vikfch901nx3by4" },
    { platform: "tiktok" },
    { creditLimit: 0 },
    { maxPostRequests: 2 },
  ]) {
    const copy = structuredClone(ledger);
    Object.assign(copy.reservations[0], patch);
    assert.throws(() => parseLedger(copy));
  }
  const corrupt = structuredClone(ledger);
  corrupt.instagramRefresh.jobs[0].artistId = "foreign";
  assert.throws(() => parseLedger(corrupt), /INVALID_INSTAGRAM_JOURNAL/);
  const p = approval();
  p.baselineReservedCredits = 0;
  p.remainingCredits = 1001;
  assert.throws(
    () =>
      checkInstagramBudget(p, ledger, new Date().toISOString(), 1, [account]),
    /EXHAUSTED/,
  );
});
test("Instagram workflow serializes all shared-budget writers and keeps raw CDN media and secrets out of publication", async () => {
  const workflow = await readFile(
    ".github/workflows/brightdata-instagram.yml",
    "utf8",
  );
  assert.match(workflow, /group: social-manifests/);
  assert.match(workflow, /refs\/heads\/main/);
  assert.match(workflow, /BRIGHT_DATA_API_KEY/);
  assert.doesNotMatch(workflow, /acceptance_gate/);
  assert.match(workflow, /30 1 \* \* \*/);
  assert.match(workflow, /instagram-brightdata/);
  const status = emptyInstagramStatus(accounts);
  assert.ok(parseInstagramStatus(status, accounts));
  const forged = structuredClone(status);
  forged.datasetId = "gd_l1vikfch901nx3by4";
  assert.equal(parseInstagramStatus(forged, accounts), null);
});
