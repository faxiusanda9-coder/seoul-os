import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLedger, isPendingReservation, reservedThisMonth, reservedCredits } from '../scripts/brightdata-tiktok/budget.mjs';
import { recoverReservations } from '../scripts/brightdata-tiktok/resume.mjs';
import { loadSocialAccounts } from '../scripts/social-sync/index.mjs';
const accounts = await loadSocialAccounts();
const ledger = () => ({ schemaVersion: 1, accountFingerprint: 'a'.repeat(64), reservations: [{
  id: 'test-expiry', artistId: 'nexz', slot: '2026-10-19T12:00:00.000Z', month: '2026-10', limit: 8,
  creditLimit: 8, purpose: 'scheduled-free-only', state: 'reserved', snapshotId: 'sd_EXISTING123',
  recordCount: null, createdAt: '2026-10-19T14:23:29.735Z', completedAt: null,
}] });
test('operator-authorized 404 expiry preserves accounting and excludes only validated lifecycle terminal', async () => {
  const value = ledger(); let posts = 0, gets = 0, saved;
  const proof = await recoverReservations({ ledger: value, accounts, token: 'FIXTURE', apply: true,
    expire404: true, expirySnapshotIds: ['sd_EXISTING123'], expiryEvidence: 'EXPLICIT TEST INSTRUCTION', persist: async () => { saved = structuredClone(value); },
    fetcher: async (_url, options) => { options.method === 'POST' ? posts++ : gets++; return new Response('{}', { status: 404 }); } });
  assert.equal(posts, 0); assert.equal(gets, 1); assert.equal(proof.unresolved, 0);
  assert.equal(saved.reservations[0].status, 'expired_404'); assert.equal(saved.reservations[0].state, 'reserved');
  assert.equal(saved.reservations[0].rawStatus, 404); assert.equal(saved.reservations[0].recordCount, null);
  assert.equal(reservedThisMonth(saved, '2026-10'), 8); assert.equal(reservedCredits(saved, '2026-10'), 8);
  assert.equal(isPendingReservation(saved.reservations[0]), false);
  const repeat = await recoverReservations({ ledger: saved, accounts, token: 'FIXTURE', apply: true,
    persist: () => assert.fail('no repeated state writes'), fetcher: () => assert.fail('no repeated provider requests') });
  assert.equal(repeat.requests, 0); assert.equal(repeat.postRequests, 0);
});
test('unapproved 404 stays pending; incomplete expiry audit is rejected', async () => {
  const value = ledger();
  const result = await recoverReservations({ ledger: value, accounts, token: 'FIXTURE', apply: true,
    persist: () => assert.fail('unapproved expiry'), fetcher: async () => new Response('{}', { status: 404 }) });
  assert.equal(result.unresolved, 1); assert.equal(isPendingReservation(value.reservations[0]), true);
  value.reservations[0].status = 'expired_404';
  assert.throws(() => parseLedger(value), /INVALID_EXPIRED_404_EVIDENCE/);
});
