import { calculateDelinquency } from './lib.js';

const form = document.querySelector('#case');
const stateSelect = form.elements.namedItem('state');
const customPolicy = document.querySelector('#custom-policy');
const error = document.querySelector('#error');
const totals = document.querySelector('#totals');
const ledger = document.querySelector('#ledger');
const milestones = document.querySelector('#milestones');

const policyFields = [
  'defaultDaysAfterDue', 'overlockDaysAfterDefault', 'noticeDaysAfterDefault', 'noticeCureDays',
  'advertisementDaysAfterCure', 'advertisementCount', 'advertisementIntervalDays',
  'auctionDaysAfterFirstAdvertisement', 'auctionDaysAfterLastAdvertisement',
];

function money(cents) {
  const magnitude = BigInt(Math.abs(cents));
  const dollars = (magnitude / 100n).toLocaleString('en-US');
  const fraction = (magnitude % 100n).toString().padStart(2, '0');
  return (cents < 0 ? '-$' : '$') + dollars + '.' + fraction;
}

function item(tag, value) {
  const element = document.createElement(tag);
  element.textContent = value;
  return element;
}

function renderPairs(target, pairs) {
  target.replaceChildren(...pairs.map(([label, value]) => {
    const row = document.createElement('div');
    row.append(item('dt', label), item('dd', value));
    return row;
  }));
}

function renderLedger(rows) {
  ledger.replaceChildren(...rows.map(([date, kind, delta, balance]) => {
    const row = document.createElement('tr');
    row.append(item('td', date), item('td', kind), item('td', delta), item('td', balance));
    return row;
  }));
}

function calculate() {
  const data = new FormData(form);
  const number = (key) => Number(data.get(key));
  const state = data.get('state');
  const paymentCents = number('paymentCents');

  try {
    const result = calculateDelinquency({
      state,
      rule: state === 'custom' ? { floorCents: number('floorCents'), rateBps: number('rateBps') } : undefined,
      dueDate: data.get('dueDate'),
      asOfDate: data.get('asOfDate'),
      monthlyRentCents: number('monthlyRentCents'),
      graceDays: number('graceDays'),
      requestedLateFeeCents: number('requestedLateFeeCents'),
      openingBalanceCents: number('openingBalanceCents'),
      entries: paymentCents === 0 ? [] : [{
        id: 'payment', kind: 'payment', date: data.get('paymentDate'), amountCents: paymentCents,
      }],
      timeline: {
        policy: Object.fromEntries(policyFields.map((field) => [field, number(field)])),
        noticeEffectiveDate: data.get('noticeEffectiveDate') || undefined,
        firstAdvertisementDate: data.get('firstAdvertisementDate') || undefined,
      },
    });
    const timeline = result.timeline;
    renderPairs(totals, [
      ['Balance to cure', money(result.cureAmountCents)],
      ['Credit remaining', money(result.creditCents)],
      ['Fee assessed', money(result.assessedFeeCents)],
      [result.feeCap.kind === 'safe_harbor' ? 'Safe-harbor limit' : 'Custom fee limit', money(result.feeCap.capCents)],
      ['Days past due', result.daysPastDue],
      ['First fee date', result.firstLateFeeDate],
    ]);
    renderLedger([
      ['—', 'Opening balance', '—', money(result.openingBalanceCents)],
      ...result.ledger.map((row) => [
        row.date, row.kind.replace('_', ' '), money(row.deltaCents), money(row.balanceCents),
      ]),
    ]);
    renderPairs(milestones, [
      ['Default', timeline.defaultDate], ['Overlock', timeline.overlockDate],
      ['Earliest lien notice', timeline.earliestLienNoticeDate], ['Notice effective', timeline.lienNoticeDate],
      ['Cure deadline', timeline.noticeCureDeadline],
      ...timeline.advertisementDates.map((date, index) => ['Advertisement ' + (index + 1), date]),
      ['Earliest auction', timeline.earliestAuctionDate],
    ]);
    error.hidden = true;
    error.textContent = '';
  } catch (exception) {
    totals.replaceChildren();
    ledger.replaceChildren();
    milestones.replaceChildren();
    error.textContent = exception.message;
    error.hidden = false;
  }
}

stateSelect.addEventListener('change', () => {
  const isCustom = stateSelect.value === 'custom';
  customPolicy.hidden = !isCustom;
  for (const input of customPolicy.querySelectorAll('input')) {
    input.disabled = !isCustom;
    input.required = isCustom;
  }
});
stateSelect.dispatchEvent(new Event('change'));
form.addEventListener('submit', (event) => {
  event.preventDefault();
  calculate();
});
calculate();
