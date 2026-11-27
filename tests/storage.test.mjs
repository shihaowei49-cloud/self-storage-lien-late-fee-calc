import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateDelinquency, calculateLateFeeCap, scheduleLienTimeline } from '../src/index.js';

const policy = {
  defaultDaysAfterDue: 6,
  overlockDaysAfterDefault: 1,
  noticeDaysAfterDefault: 7,
  noticeCureDays: 14,
  advertisementDaysAfterCure: 1,
  advertisementCount: 2,
  advertisementIntervalDays: 7,
  auctionDaysAfterFirstAdvertisement: 15,
  auctionDaysAfterLastAdvertisement: 3,
};

const base = {
  state: 'FL', dueDate: '2026-10-31', asOfDate: '2026-11-08',
  monthlyRentCents: 15_002, graceDays: 5, requestedLateFeeCents: 3_250,
};

const payment = (id, date, amountCents) => ({ id, date, kind: 'payment', amountCents });
const charge = (id, date, amountCents) => ({ id, date, kind: 'charge', amountCents });

test('computes the greater of the flat and percentage amounts and floors fractional cents', () => {
  assert.deepEqual(calculateLateFeeCap({ state: ' wa ', monthlyRentCents: 9_999 }), {
    capCents: 2_000, floorCents: 2_000, percentageCents: 1_999,
    kind: 'safe_harbor', citation: 'RCW 19.150.150',
  });
  assert.equal(calculateLateFeeCap({ state: 'FL', monthlyRentCents: 10_000 }).capCents, 2_000);
  assert.equal(calculateLateFeeCap(base).capCents, 3_000);
});

test('supports custom cap policies and safe-integer rent at full precision', () => {
  assert.equal(calculateLateFeeCap({
    state: 'custom', monthlyRentCents: Number.MAX_SAFE_INTEGER,
    rule: { floorCents: 0, rateBps: 5_000, kind: 'statutory_cap' },
  }).capCents, 4_503_599_627_370_495);
  assert.throws(() => calculateLateFeeCap({ state: 'XX', monthlyRentCents: 100 }), /supported state/);
  assert.throws(() => calculateLateFeeCap({ ...base, rule: { floorCents: 100, rateBps: 10_001 } }), /10000/);
});

test('grace runs through due plus grace days across a DST boundary', () => {
  const before = calculateDelinquency({ ...base, asOfDate: '2026-11-01' });
  assert.equal(before.graceDaysRemaining, 4);
  const edge = calculateDelinquency({ ...base, asOfDate: '2026-11-05' });
  assert.equal(edge.daysPastDue, 5);
  assert.equal(edge.firstLateFeeDate, '2026-11-06');
  assert.equal(edge.assessedFeeCents, 0);
  assert.equal(calculateDelinquency({ ...base, asOfDate: '2026-11-06' }).assessedFeeCents, 3_000);
});

test('a zero grace period allows payment through the due date', () => {
  const result = calculateDelinquency({ ...base, graceDays: 0, asOfDate: base.dueDate });
  assert.equal(result.firstLateFeeDate, '2026-11-01');
  assert.equal(result.assessedFeeCents, 0);
});

test('replays partial payments, an add-on charge, and one capped fee in date order', () => {
  const result = calculateDelinquency({ ...base, entries: [
    payment('P2', '2026-11-08', 4_999),
    charge('C1', '2026-11-07', 500),
    payment('P1', '2026-11-05', 5_001),
    payment('P3', '2026-11-09', 10_000),
  ] });
  assert.deepEqual(result.ledger.map(({ kind, balanceCents }) => [kind, balanceCents]),
    [['rent', 15_002], ['payment', 10_001], ['late_fee', 13_001], ['charge', 13_501], ['payment', 8_502]]);
  assert.equal(result.assessedFeeCents, 3_000);
  assert.equal(result.unpaidRentCents, 5_002);
  assert.equal(result.cureAmountCents, 8_502);
});

test('full payment by the last grace day avoids a fee even with other charges outstanding', () => {
  const result = calculateDelinquency({ ...base, entries: [
    charge('C', '2026-11-04', 500), payment('P', '2026-11-05', 15_002),
  ] });
  assert.equal(result.assessedFeeCents, 0);
  assert.equal(result.unpaidRentCents, 0);
  assert.equal(result.cureAmountCents, 500);
});

test('a same-day payment follows the fee and can leave a credit', () => {
  const result = calculateDelinquency({ ...base, entries: [payment('P', '2026-11-06', 18_102)] });
  assert.equal(result.assessedFeeCents, 3_000);
  assert.equal(result.balanceCents, -100);
  assert.equal(result.cureAmountCents, 0);
  assert.equal(result.creditCents, 100);
  assert.deepEqual(result.ledger.map(({ kind }) => kind), ['rent', 'late_fee', 'payment']);
});

test('opening debits consume payments first and opening credits reduce unpaid rent', () => {
  const ordered = calculateDelinquency({ ...base, openingBalanceCents: 100,
    requestedLateFeeCents: 200, entries: [payment('P', '2026-11-05', 15_002)] });
  assert.equal(ordered.unpaidRentCents, 100);
  assert.equal(ordered.assessedFeeCents, 200);
  assert.equal(ordered.cureAmountCents, 300);
  const credit = calculateDelinquency({ ...base, openingBalanceCents: -15_002 });
  assert.equal(credit.assessedFeeCents, 0);
  assert.equal(credit.balanceCents, 0);
});

test('schedules the full chain and preserves both auction waits', () => {
  assert.deepEqual(scheduleLienTimeline({ dueDate: base.dueDate, policy }), {
    defaultDate: '2026-11-06', overlockDate: '2026-11-07',
    earliestLienNoticeDate: '2026-11-13', lienNoticeDate: '2026-11-13', noticeCureDeadline: '2026-11-27',
    advertisementDates: ['2026-11-28', '2026-12-05'], earliestAuctionDate: '2026-12-13',
  });
  const result = calculateDelinquency({ ...base, timeline: {
    policy: { ...policy, auctionDaysAfterLastAdvertisement: 10 },
    noticeEffectiveDate: '2026-11-15', firstAdvertisementDate: '2026-12-01',
  } });
  assert.equal(result.timeline.noticeCureDeadline, '2026-11-29');
  assert.deepEqual(result.timeline.advertisementDates, ['2026-12-01', '2026-12-08']);
  assert.equal(result.timeline.earliestAuctionDate, '2026-12-18');
});

test('rejects early actual milestone dates and invalid repeat-ad policy', () => {
  assert.throws(() => scheduleLienTimeline({
    dueDate: base.dueDate, policy, noticeEffectiveDate: '2026-11-12',
  }), /earliest notice/);
  assert.throws(() => scheduleLienTimeline({
    dueDate: base.dueDate, policy, firstAdvertisementDate: '2026-11-27',
  }), /earliest advertisement/);
  assert.throws(() => scheduleLienTimeline({ dueDate: base.dueDate,
    policy: { ...policy, advertisementIntervalDays: 0 } }), /advertisementIntervalDays/);
});

test('checks leap days, strict dates, dates before due, and date overflow', () => {
  assert.equal(calculateDelinquency({ ...base, dueDate: '2028-02-28',
    asOfDate: '2028-03-01', graceDays: 0 }).firstLateFeeDate, '2028-02-29');
  assert.throws(() => calculateDelinquency({ ...base, dueDate: '2026-02-29' }), /valid YYYY-MM-DD/);
  assert.throws(() => calculateDelinquency({ ...base, dueDate: '2026-10-31\n' }), /valid YYYY-MM-DD/);
  assert.throws(() => calculateDelinquency({ ...base, asOfDate: '2026-10-30' }), /on or after/);
  assert.throws(() => calculateDelinquency({ ...base, graceDays: Number.MAX_SAFE_INTEGER }), /four-digit/);
});

test('rejects duplicate posting IDs, pre-due events, fractional cents, and ledger overflow', () => {
  assert.throws(() => calculateDelinquency({ ...base, entries: [
    payment('P', '2026-11-05', 100), charge(' P ', '2026-11-06', 300),
  ] }), /unique/);
  assert.throws(() => calculateDelinquency({ ...base, entries: [
    payment('P', '2026-10-30', 100),
  ] }), /openingBalanceCents/);
  assert.throws(() => calculateDelinquency({ ...base, requestedLateFeeCents: 1.1 }), /safe integer/);
  assert.throws(() => calculateDelinquency({ ...base, openingBalanceCents: Number.MAX_SAFE_INTEGER }), /safe integer cent range/);
});
