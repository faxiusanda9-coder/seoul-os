import { readFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadSocialAccounts, loadSocial } from "../social-sync/index.mjs";
import {
  atomicJson,
  readState,
  runPipeline,
  PipelineError,
  safeError,
} from "../brightdata-pipeline.mjs";
import {
  parseLedger,
  reservedThisMonth,
  reservedCredits,
  isPendingReservation,
} from "../brightdata-tiktok/budget.mjs";
import { gitBudgetStore } from "../brightdata-tiktok/budget-store.mjs";
import {
  parseSocialSnapshot,
  isInstant,
  canonicalAccount,
} from "../../data/schemas/social.schema.ts";
import {
  INSTAGRAM_DATASET,
  INSTAGRAM_PROVIDER,
  INSTAGRAM_SCHEDULE,
  parseInstagramStatus,
} from "../../data/schemas/brightdata-instagram.schema.ts";
import { normalizeInstagram } from "./adapter.mjs";
const fail = (code) => {
  throw new PipelineError(code);
};
const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
export function emptyInstagramStatus(accounts) {
  return {
    schemaVersion: 1,
    provider: INSTAGRAM_PROVIDER,
    datasetId: INSTAGRAM_DATASET,
    schedule: INSTAGRAM_SCHEDULE,
    budget: {
      month: null,
      recordLimit: 4000,
      reservedRecords: 0,
      deliveredRecords: 0,
      remainingRecords: null,
      paidSpendLimitUsd: 0,
      paidSpendUsd: null,
      confirmationValidUntil: null,
    },
    sources: accounts
      .filter((a) => a.platform === "instagram")
      .map((a) => ({
        artistId: a.artistId,
        accountUrl: a.accountUrl,
        state: "not-configured",
        lastAttemptAt: null,
        lastSuccessAt: null,
        lastContentChangeAt: null,
        newCount: null,
        updatedCount: null,
        returnedCount: null,
        error: null,
      })),
  };
}
export function checkInstagramBudget(
  approval,
  ledger,
  now,
  requested,
  accounts,
) {
  const month = now.slice(0, 7),
    used = reservedThisMonth(ledger, month),
    credits = reservedCredits(ledger, month);
  if (
    approval?.schemaVersion !== 1 ||
    approval.accountFingerprint !== ledger.accountFingerprint ||
    approval.authorizationSource !== "explicit-user-free-refresh-2026-12-07" ||
    approval.paidSpendLimitUsd !== 0 ||
    !isInstant(approval.observedAt) ||
    !isInstant(approval.expiresAt) ||
    approval.observedAt.slice(0, 7) !== month ||
    Date.parse(approval.observedAt) > Date.parse(now) ||
    Date.parse(approval.expiresAt) <= Date.parse(now) + 120000 ||
    Date.parse(approval.expiresAt) >
      Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1) ||
    !Number.isSafeInteger(approval.remainingCredits) ||
    approval.remainingCredits < 0 ||
    approval.remainingCredits > 5000 ||
    !Number.isSafeInteger(approval.baselineReservedCredits) ||
    approval.baselineReservedCredits < 0 ||
    approval.baselineReservedCredits > credits ||
    !Number.isSafeInteger(approval.holdbackCredits) ||
    approval.holdbackCredits < 500 ||
    approval.holdbackCredits > approval.remainingCredits ||
    !Array.isArray(approval.accountUrls) ||
    accounts.some((a) => !approval.accountUrls.includes(a.accountUrl)) ||
    ledger.reservations.some(
      (r) => r.month === month && r.creditLimit === undefined,
    )
  )
    fail("INSTAGRAM_FREE_ALLOWANCE_UNCONFIRMED");
  const remaining = Math.min(
    4000 - used,
    approval.remainingCredits -
      (credits - approval.baselineReservedCredits) -
      approval.holdbackCredits,
  );
  if (remaining < requested) fail("INSTAGRAM_FREE_ALLOWANCE_EXHAUSTED");
  return remaining;
}
export async function syncInstagram({
  root = resolve("data"),
  stateDir = resolve("test-results/instagram-refresh"),
  env = process.env,
  artist = "all",
  limit = 2,
  clock = () => new Date().toISOString(),
  fetcher = fetch,
  sleep,
  maxPolls = 120,
  budgetStore,
} = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 8)
    fail("INVALID_INSTAGRAM_LIMIT");
  if (!env.BRIGHT_DATA_API_KEY?.trim()) fail("BRIGHTDATA_TOKEN_MISSING");
  if (!budgetStore?.load || !budgetStore?.save)
    fail("DURABLE_REMOTE_BUDGET_REQUIRED");
  let approval;
  try {
    approval = JSON.parse(env.BRIGHTDATA_INSTAGRAM_APPROVAL_JSON);
  } catch {
    fail("INSTAGRAM_FREE_ALLOWANCE_UNCONFIRMED");
  }
  const accounts = await loadSocialAccounts(root),
    igAccounts = accounts.filter((a) => a.platform === "instagram");
  const targets = igAccounts.filter(
    (a) => artist === "all" || a.artistId === artist,
  );
  if (!targets.length) fail("INVALID_VERIFIED_TARGET");
  let snapshot = await loadSocial("instagram", accounts, root);
  const statusFile = resolve(root, "status/brightdata-instagram.json");
  const status = parseInstagramStatus(await readJson(statusFile), accounts);
  if (!status) fail("INVALID_INSTAGRAM_STATUS");
  const ledgerFile = resolve(root, "usage/brightdata-tiktok.json");
  const ledger = parseLedger(
    await budgetStore.load(parseLedger(await readJson(ledgerFile))),
  );
  checkInstagramBudget(approval, ledger, clock(), 0, targets);
  await mkdir(stateDir, { recursive: true });
  const stateFile = resolve(stateDir, "jobs-state.json");
  const seed = ledger.instagramRefresh ?? { schemaVersion: 1, jobs: [] };
  // A remote journal is authoritative. A local orphan is not silently reset.
  const local = await readState(stateFile);
  if (
    local.jobs.some(
      (j) =>
        !seed.jobs.some((k) => k.id === j.id && k.snapshotId === j.snapshotId),
    )
  )
    fail("INSTAGRAM_LOCAL_JOURNAL_AHEAD");
  await atomicJson(stateFile, seed);
  const day = new Date(Date.parse(clock()) + 8 * 3600000)
    .toISOString()
    .slice(0, 10);
  const tasks = targets.map((account) => {
    const taskId = `instagram-reels:${day}:${account.artistId}`;
    const old = seed.jobs.find((j) => j.id === taskId);
    const url = account.accountUrl + "reels/";
    if (old && old.urls[0] !== url) fail("TASK_ID_INPUT_MISMATCH");
    return {
      taskId,
      artistId: account.artistId,
      type: "ins_reels",
      datasetId: INSTAGRAM_DATASET,
      inputKind: "profile_url",
      urls: [url],
      limit: old?.limit ?? limit,
    };
  });
  const save = async () => {
    parseLedger(ledger);
    await budgetStore.save(ledger);
    await atomicJson(ledgerFile, ledger);
  };
  const excludedAuthors = new Map();
  const batchErrors = new Map();
  const pipeline = await runPipeline({
    stateFile,
    outputFile: resolve(stateDir, "results.json"),
    apiKey: env.BRIGHT_DATA_API_KEY,
    resumeOnly: false,
    newTasks: tasks,
    sleep,
    maxPolls,
    authorizeTrigger: async (task) => {
      if (ledger.reservations.some((r) => r.id === task.taskId))
        fail("INSTAGRAM_POST_ALREADY_RESERVED");
      if (ledger.reservations.some(isPendingReservation))
        fail("UNRESOLVED_PROVIDER_JOB");
      const now = clock();
      checkInstagramBudget(approval, ledger, now, task.limit, targets);
      ledger.reservations.push({
        id: task.taskId,
        artistId: task.artistId,
        platform: "instagram",
        datasetId: task.datasetId,
        taskType: task.type,
        inputUrl: task.urls[0],
        slot: `instagram-reels:${day}`,
        month: now.slice(0, 7),
        limit: task.limit,
        state: "reserved",
        status: "authorized",
        snapshotId: null,
        recordCount: null,
        createdAt: now,
        completedAt: null,
        purpose: "instagram-free-refresh",
        creditLimit: task.limit,
        maxPostRequests: 1,
        authorizationSource: "explicit-user-free-refresh-2026-12-07",
        authorizationEvidence: process.env.GITHUB_RUN_ID
          ? `https://github.com/faxiusanda9-coder/seoul-os/actions/runs/${process.env.GITHUB_RUN_ID}`
          : "controlled-test",
        billingVerified: false,
        actualCashSpendUsd: null,
      });
      await save();
    },
    onStatePersisted: async (current) => {
      for (const job of current.jobs) {
        const r = ledger.reservations.find(
          (r) => r.id === job.id && r.purpose === "instagram-free-refresh",
        );
        if (!r) fail("INSTAGRAM_JOURNAL_HAS_NO_RESERVATION");
        r.snapshotId = job.snapshotId;
        r.status = job.status;
        r.history = structuredClone(job.history ?? []);
        if (job.lastError) r.lastError = job.lastError;
        if (job.status === "settled") {
          r.state = "complete";
          r.recordCount = job.results.length;
          r.completedAt = job.settledAt;
        }
        if (job.status === "failed") {
          r.state = "failed";
          r.completedAt = job.settledAt;
        }
      }
      ledger.instagramRefresh = structuredClone(current);
      await save();
    },
    normalize: async (row, job) => {
      if (batchErrors.has(job.snapshotId))
        throw batchErrors.get(job.snapshotId);
      if (excludedAuthors.get(job.snapshotId)?.has(row.shortcode))
        return {
          error: "INSTAGRAM_AUTHOR_MISMATCH",
          sourceUrl: `https://www.instagram.com/p/${row.shortcode}/`,
          authorHandle: row.user_posted,
        };
      return normalizeInstagram(
        row,
        accounts.find(
          (a) => a.platform === "instagram" && a.artistId === job.artistId,
        ),
        { snapshotId: job.snapshotId, now: clock() },
      );
    },
    onRowsDownloaded: async (job, rows) => {
      const allowed = [
        "url",
        "post_id",
        "shortcode",
        "user_posted",
        "user_profile_url",
        "profile_url",
        "date_posted",
        "product_type",
        "error_code",
      ];
      await atomicJson(
        resolve(
          stateDir,
          `records-${job.id.replace(/[^A-Za-z0-9-]/g, "_")}.json`,
        ),
        rows.map((row) =>
          Object.fromEntries(
            allowed.filter((k) => row[k] !== undefined).map((k) => [k, row[k]]),
          ),
        ),
      );
      // Profile discovery can include a collaborator's post. Reject that row
      // rather than attributing it to this artist or losing valid own posts.
      // An entirely mismatched batch stays unresolved for investigation.
      const account = accounts.find(
        (a) => a.platform === "instagram" && a.artistId === job.artistId,
      );
      const excluded = new Set();
      let matched = 0;
      for (const row of rows) {
        if (row.error || row.error_code) continue;
        try {
          normalizeInstagram(row, account, {
            snapshotId: job.snapshotId,
            now: clock(),
          });
          matched++;
        } catch (error) {
          if (
            error.code !== "INSTAGRAM_AUTHOR_MISMATCH" ||
            typeof row.user_posted !== "string" ||
            !/^[A-Za-z0-9._]{1,30}$/.test(row.user_posted) ||
            row.user_posted.toLowerCase() === account.handle.toLowerCase() ||
            canonicalAccount("instagram", row.user_profile_url) !==
              `https://www.instagram.com/${row.user_posted.toLowerCase()}/` ||
            (row.discovery_input?.url &&
              row.discovery_input.url
                .replace(/reels\/?$/, "")
                .replace(/\/?$/, "/") !== account.accountUrl)
          ) {
            batchErrors.set(job.snapshotId, error);
            break;
          }
          excluded.add(row.shortcode);
        }
      }
      if (excluded.size && !matched)
        batchErrors.set(
          job.snapshotId,
          new PipelineError("INSTAGRAM_AUTHOR_MISMATCH"),
        );
      excludedAuthors.set(job.snapshotId, excluded);
    },
    fetcher: async (url, options) => {
      // Explicitly disable all-reels expansion. Both URL and body carry limits.
      if (options.method === "POST") {
        const parsed = new URL(url);
        if (
          parsed.pathname !== "/datasets/v3/trigger" ||
          parsed.searchParams.get("dataset_id") !== INSTAGRAM_DATASET
        )
          fail("INVALID_INSTAGRAM_ENDPOINT");
        const body = JSON.parse(options.body);
        body.input = body.input.map((input) => ({
          ...input,
          all_reels: false,
        }));
        options = { ...options, body: JSON.stringify(body) };
      }
      return fetcher(url, options);
    },
  });
  const state = await readState(stateFile),
    indexed = new Map(snapshot.items.map((i) => [i.id, i]));
  const newByArtist = new Map();
  for (const job of state.jobs.filter((j) => j.status === "settled"))
    for (const result of job.results) {
      if (result.error) continue;
      const { playbackCheck, ...item } = result;
      if (
        !parseSocialSnapshot(
          { schemaVersion: 1, platform: "instagram", items: [item] },
          "instagram",
          accounts,
        )
      )
        fail("INSTAGRAM_CONTENT_VALIDATION_FAILED");
      const old = indexed.get(item.id);
      if (
        old &&
        (old.artistId !== item.artistId ||
          old.officialAccountUrl !== item.officialAccountUrl)
      )
        fail("INSTAGRAM_CONTENT_IDENTITY_MISMATCH");
      if (!old) {
        indexed.set(item.id, item);
        newByArtist.set(
          item.artistId,
          (newByArtist.get(item.artistId) ?? 0) + 1,
        );
      }
    }
  const newCount = [...newByArtist.values()].reduce((a, b) => a + b, 0);
  snapshot = { ...snapshot, items: [...indexed.values()] };
  if (!parseSocialSnapshot(snapshot, "instagram", accounts))
    fail("INSTAGRAM_CONTENT_VALIDATION_FAILED");
  if (newCount)
    await atomicJson(resolve(root, "social/instagram/items.json"), snapshot);
  for (const task of tasks) {
    const job = state.jobs.find((j) => j.id === task.taskId),
      s = status.sources.find((s) => s.artistId === task.artistId);
    if (!job) continue;
    if (job.status === "settled" && s.lastSuccessAt === job.settledAt) continue;
    const excluded =
      job.results?.filter((r) => r.error === "INSTAGRAM_AUTHOR_MISMATCH")
        .length ?? 0;
    const failed =
      job.results?.filter(
        (r) => r.error && r.error !== "INSTAGRAM_AUTHOR_MISMATCH",
      ).length ?? 0;
    const completed = job.status === "settled",
      good = (job.results?.length ?? 0) - failed - excluded;
    Object.assign(s, {
      state: completed && !failed ? "ok" : "failed",
      lastAttemptAt: job.createdAt,
      lastSuccessAt:
        completed && (good || !failed) ? job.settledAt : s.lastSuccessAt,
      lastContentChangeAt: newByArtist.get(task.artistId)
        ? job.settledAt
        : s.lastContentChangeAt,
      newCount: completed ? (newByArtist.get(task.artistId) ?? 0) : null,
      updatedCount: completed ? 0 : null,
      returnedCount: completed ? job.results.length : null,
      error: completed
        ? failed
          ? good
            ? "INSTAGRAM_PARTIAL_RESULT"
            : "INSTAGRAM_RECORD_ERROR"
          : excluded
            ? "INSTAGRAM_FOREIGN_AUTHOR_EXCLUDED"
            : null
        : (job.lastError ?? "INSTAGRAM_PENDING_JOB"),
    });
  }
  const month = clock().slice(0, 7),
    used = reservedThisMonth(ledger, month);
  status.budget = {
    month,
    recordLimit: 4000,
    reservedRecords: used,
    deliveredRecords: ledger.reservations
      .filter((r) => r.month === month)
      .reduce((n, r) => n + (r.recordCount ?? 0), 0),
    remainingRecords: Math.max(
      0,
      Math.min(
        4000 - used,
        checkInstagramBudget(approval, ledger, clock(), 0, targets),
      ),
    ),
    paidSpendLimitUsd: 0,
    paidSpendUsd: null,
    confirmationValidUntil: approval.expiresAt,
  };
  if (!parseInstagramStatus(status, accounts)) fail("INVALID_INSTAGRAM_STATUS");
  await atomicJson(statusFile, status);
  const incoming = state.jobs
    .filter(
      (j) => tasks.some((t) => t.taskId === j.id) && j.status === "settled",
    )
    .flatMap((j) => j.results)
    .filter((r) => !r.error);
  return {
    provider: INSTAGRAM_PROVIDER,
    ...pipeline,
    newCount,
    updatedCount: 0,
    returnedCount: state.jobs
      .filter(
        (j) => tasks.some((t) => t.taskId === j.id) && j.status === "settled",
      )
      .reduce((n, j) => n + j.results.length, 0),
    validatedCount: incoming.length,
    excludedAuthorCount: state.jobs
      .flatMap((j) => j.results ?? [])
      .filter((r) => r.error === "INSTAGRAM_AUTHOR_MISMATCH").length,
    newestPublishedAt:
      incoming
        .map((i) => i.publishedAt)
        .sort()
        .at(-1) ?? null,
    snapshotIds: state.jobs
      .filter((j) => tasks.some((t) => t.taskId === j.id))
      .map((j) => j.snapshotId),
    sources: status.sources.filter((s) =>
      targets.some((a) => a.artistId === s.artistId),
    ),
    paidSpendLimitUsd: 0,
    billingVerified: false,
  };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    if (
      process.env.GITHUB_ACTIONS !== "true" ||
      process.env.GITHUB_REF !== "refs/heads/main" ||
      !process.argv.includes("--persist-git")
    )
      fail("DEFAULT_BRANCH_DURABLE_BUDGET_REQUIRED");
    const value = (name) =>
      process.argv
        .find((a) => a.startsWith(`--${name}=`))
        ?.slice(name.length + 3);
    if (
      process.argv
        .slice(2)
        .some((a) => a !== "--persist-git" && !/^--(artist|limit)=/.test(a))
    )
      fail("INVALID_INSTAGRAM_OPTIONS");
    const result = await syncInstagram({
      artist: value("artist") ?? "all",
      limit: Number(value("limit") ?? 2),
      budgetStore: gitBudgetStore(),
    });
    console.log(JSON.stringify(result, null, 2));
    if (
      result.unresolved ||
      result.errors.length ||
      result.sources.some((s) => s.state === "failed")
    )
      process.exitCode = 1;
  } catch (error) {
    console.log(
      JSON.stringify({
        error:
          error instanceof PipelineError
            ? error.code
            : (error?.code ?? "INSTAGRAM_OPERATION_FAILED"),
      }),
    );
    process.exitCode = 1;
  }
}
