import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLedger, reservedThisMonth, reservedCredits } from '../scripts/brightdata-tiktok/budget.mjs';
const now = '2026-12-07T00:00:00.000Z';
const reservation = () => ({ id: 'pr10-instagram-1', artistId: 'twice', platform: 'instagram',
  datasetId: 'gd_lyclm20il4r5helnj', taskType: 'ins_reels', inputUrl: 'https://www.instagram.com/reel/DegKEZyhoe4/',
  slot: 'acceptance:pr10-instagram-1', month: '2026-12', limit: 1, state: 'reserved', status: 'running',
  snapshotId: 'sd_ACCEPTANCE123', recordCount: null, createdAt: now, completedAt: null,
  purpose: 'acceptance-direct-single-record', creditLimit: 1, maxPostRequests: 1,
  authorizationSource: 'explicit-user-five-gates-2026-12-07', billingVerified: false, actualCashSpendUsd: null });
const ledger = r => ({ schemaVersion: 1, accountFingerprint: 'a'.repeat(64), reservations: [r] });
test('explicit one-record acceptance has separate authorization and remains charged after settled', () => {
  const r = reservation(), value = ledger(r);
  parseLedger(value);
  assert.equal(reservedThisMonth(value, '2026-12'), 1); assert.equal(reservedCredits(value, '2026-12'), 1);
  Object.assign(r, { state: 'complete', status: 'settled', recordCount: 1, completedAt: now });
  parseLedger(value); assert.equal(reservedCredits(value, '2026-12'), 1);
  assert.equal(r.billingVerified, false); assert.equal(r.actualCashSpendUsd, null);
});
test('acceptance accounting rejects profile IDs, cross-platform binding and more than one POST/result', () => {
  for (const patch of [{ datasetId: 'gd_l1vikfch901nx3by4' }, { platform: 'tiktok' }, { maxPostRequests: 2 }, { limit: 2 }, { creditLimit: 2 }])
    assert.throws(() => parseLedger(ledger({ ...reservation(), ...patch })), /INVALID_ACCEPTANCE/);
});
