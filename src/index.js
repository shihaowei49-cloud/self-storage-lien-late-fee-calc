/*
MIT License

Copyright (c) 2026 shihaowei49-cloud contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
*/

const MS_PER_DAY = 86_400_000;
const MAX_CENTS = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_CIVIL_DAY = Date.parse('0000-01-01T00:00:00Z') / MS_PER_DAY;
const MAX_CIVIL_DAY = Date.parse('9999-12-31T00:00:00Z') / MS_PER_DAY;

export const STATE_LATE_FEE_RULES = Object.freeze({
  FL: Object.freeze({ floorCents: 2_000, rateBps: 2_000, kind: 'safe_harbor', citation: 'Florida Statutes § 83.808(3)' }),
  WA: Object.freeze({ floorCents: 2_000, rateBps: 2_000, kind: 'safe_harbor', citation: 'RCW 19.150.150' }),
});

function integer(value, label, min = 0) {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new RangeError(label + ' must be a safe integer of at least ' + min);
  }
  return value;
}

function cents(value) {
  if (value < -MAX_CENTS || value > MAX_CENTS) {
    throw new RangeError('Ledger balance exceeds the safe integer cent range');
  }
  return Number(value);
}

function civilDay(value, label) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new RangeError(label + ' must be a valid YYYY-MM-DD date');
  }
  const time = Date.parse(value + 'T00:00:00.000Z');
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) {
    throw new RangeError(label + ' must be a valid YYYY-MM-DD date');
  }
  return time / MS_PER_DAY;
}

function dateString(day) {
  if (day < MIN_CIVIL_DAY || day > MAX_CIVIL_DAY) {
    throw new RangeError('Calculated date is outside the four-digit year range');
  }
  return new Date(day * MS_PER_DAY).toISOString().slice(0, 10);
}

export function calculateLateFeeCap({ monthlyRentCents, state, rule }) {
  integer(monthlyRentCents, 'monthlyRentCents');
  const stateCode = typeof state === 'string' ? state.trim().toUpperCase() : undefined;
  const policy = rule === undefined && Object.hasOwn(STATE_LATE_FEE_RULES, stateCode)
    ? STATE_LATE_FEE_RULES[stateCode]
    : rule;
  if (!policy) throw new RangeError('Provide a supported state code or an explicit late-fee rule');

  const floorCents = integer(policy.floorCents, 'rule.floorCents');
  const rateBps = integer(policy.rateBps, 'rule.rateBps');
  if (rateBps > 10_000) throw new RangeError('rule.rateBps cannot exceed 10000');
  const percentageCents = Number(BigInt(monthlyRentCents) * BigInt(rateBps) / 10_000n);
  return {
    capCents: Math.max(floorCents, percentageCents),
    floorCents,
    percentageCents,
    kind: policy.kind ?? 'custom',
    citation: policy.citation ?? null,
  };
}

export function scheduleLienTimeline({ dueDate, policy, noticeEffectiveDate, firstAdvertisementDate }) {
  const due = civilDay(dueDate, 'dueDate');
  const defaultDay = due + integer(policy.defaultDaysAfterDue, 'defaultDaysAfterDue');
  const overlock = defaultDay + integer(policy.overlockDaysAfterDefault, 'overlockDaysAfterDefault');
  const noticeEarliest = defaultDay + integer(policy.noticeDaysAfterDefault, 'noticeDaysAfterDefault');
  const notice = noticeEffectiveDate === undefined
    ? noticeEarliest
    : civilDay(noticeEffectiveDate, 'noticeEffectiveDate');
  if (notice < noticeEarliest) throw new RangeError('Notice effective date precedes the earliest notice date');
  const cureDeadline = notice + integer(policy.noticeCureDays, 'noticeCureDays');
  const firstAdEarliest = cureDeadline + integer(policy.advertisementDaysAfterCure, 'advertisementDaysAfterCure', 1);
  const firstAd = firstAdvertisementDate === undefined
    ? firstAdEarliest
    : civilDay(firstAdvertisementDate, 'firstAdvertisementDate');
  if (firstAd < firstAdEarliest) throw new RangeError('First advertisement precedes the earliest advertisement date');

  const count = integer(policy.advertisementCount, 'advertisementCount', 1);
  if (count > 365) throw new RangeError('advertisementCount cannot exceed 365');
  const interval = integer(policy.advertisementIntervalDays, 'advertisementIntervalDays', count > 1 ? 1 : 0);
  const advertisementDates = Array.from({ length: count }, (_, index) => dateString(firstAd + index * interval));
  const lastAd = firstAd + (count - 1) * interval;
  const auction = Math.max(
    firstAd + integer(policy.auctionDaysAfterFirstAdvertisement, 'auctionDaysAfterFirstAdvertisement'),
    lastAd + integer(policy.auctionDaysAfterLastAdvertisement, 'auctionDaysAfterLastAdvertisement'),
  );
  return {
    defaultDate: dateString(defaultDay),
    overlockDate: dateString(overlock),
    earliestLienNoticeDate: dateString(noticeEarliest),
    lienNoticeDate: dateString(notice),
    noticeCureDeadline: dateString(cureDeadline),
    advertisementDates,
    earliestAuctionDate: dateString(auction),
  };
}

export function calculateDelinquency({
  dueDate, asOfDate, monthlyRentCents, graceDays, requestedLateFeeCents, state, rule,
  openingBalanceCents = 0, entries = [], timeline,
}) {
  const due = civilDay(dueDate, 'dueDate');
  const asOf = civilDay(asOfDate, 'asOfDate');
  if (asOf < due) throw new RangeError('asOfDate must be on or after dueDate');
  const grace = integer(graceDays, 'graceDays');
  const eligibleDay = due + grace + 1;
  const firstLateFeeDate = dateString(eligibleDay);
  const requested = integer(requestedLateFeeCents, 'requestedLateFeeCents');
  const feeCap = calculateLateFeeCap({ monthlyRentCents, state, rule });
  const opening = BigInt(integer(openingBalanceCents, 'openingBalanceCents', -Number.MAX_SAFE_INTEGER));

  const ids = new Set();
  const sorted = entries.map(({ id, date, kind, amountCents }) => {
    const key = typeof id === 'string' ? id.trim() : '';
    if (!key || ids.has(key)) throw new RangeError('Every entry must have a unique nonempty id');
    ids.add(key);
    if (kind !== 'charge' && kind !== 'payment') throw new RangeError('Entry kind must be charge or payment');
    const day = civilDay(date, 'entry.date');
    if (day < due) throw new RangeError('Use openingBalanceCents for entries before dueDate');
    integer(amountCents, 'entry.amountCents', 1);
    return { id: key, date, kind, amountCents, day };
  }).sort((a, b) => a.day - b.day);

  let balance = opening;
  let olderDebt = opening > 0n ? opening : 0n;
  const rent = BigInt(monthlyRentCents);
  let unpaidRent = rent + (opening < 0n ? opening : 0n);
  if (unpaidRent < 0n) unpaidRent = 0n;
  const ledger = [];

  function post(id, date, kind, delta, source) {
    balance += delta;
    ledger.push({ id, date, kind, source, deltaCents: Number(delta), balanceCents: cents(balance) });
  }

  post(null, dueDate, 'rent', rent, 'calculated');
  let assessedFeeCents = 0;
  let feeEvaluated = false;

  function assessFee() {
    feeEvaluated = true;
    if (unpaidRent > 0n) {
      assessedFeeCents = Math.min(requested, feeCap.capCents);
      if (assessedFeeCents) post(null, firstLateFeeDate, 'late_fee', BigInt(assessedFeeCents), 'calculated');
    }
  }

  for (const entry of sorted) {
    if (entry.day > asOf) break;
    if (!feeEvaluated && entry.day >= eligibleDay) assessFee();

    const amount = BigInt(entry.amountCents);
    if (entry.kind === 'charge') {
      post(entry.id, entry.date, entry.kind, amount, 'entry');
    } else {
      const appliedToOlder = amount < olderDebt ? amount : olderDebt;
      olderDebt -= appliedToOlder;
      const remaining = amount - appliedToOlder;
      unpaidRent = remaining < unpaidRent ? unpaidRent - remaining : 0n;
      post(entry.id, entry.date, entry.kind, -amount, 'entry');
    }
  }

  if (!feeEvaluated && asOf >= eligibleDay) assessFee();

  const balanceCents = cents(balance);
  const daysPastDue = asOf - due;
  return {
    daysPastDue,
    graceDaysRemaining: Math.max(0, grace - daysPastDue),
    firstLateFeeDate,
    feeCap,
    assessedFeeCents,
    unpaidRentCents: Number(unpaidRent),
    openingBalanceCents,
    balanceCents,
    cureAmountCents: Math.max(0, balanceCents),
    creditCents: Math.max(0, -balanceCents),
    ledger,
    timeline: timeline === undefined ? null : scheduleLienTimeline({ ...timeline, dueDate }),
  };
}
