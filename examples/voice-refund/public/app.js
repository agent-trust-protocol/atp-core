const $ = (id) => document.getElementById(id);
const money = (cents) => (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const VERDICT = { allow: 'Allowed', require_approval: 'Needs a person', deny: 'Denied' };

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function card(entry, next) {
  const item = el('li');
  const top = el('div', 'row');
  top.append(el('span', 'amount', money(entry.amountCents)), el('span', `verdict ${entry.decision}`, VERDICT[entry.decision]));
  const refunded = next?.kind === 'outcome';
  const outcome = entry.decision === 'allow' ? (refunded ? 'Refund issued' : 'Outcome not recorded') : 'No refund issued';
  const middle = el('div', 'row');
  middle.append(el('span', '', `Order ${entry.orderId}`), el('span', '', outcome));
  const bottom = el('div', 'row quiet');
  bottom.append(el('code', '', entry.action), el('span', '', `Entry ${entry.seq}, ${new Date(entry.time).toLocaleTimeString()}`));
  item.append(top, middle, bottom);
  return item;
}

let shown = '';
async function refresh() {
  try {
    const response = await fetch('/api/state');
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const state = await response.json();
    const key = JSON.stringify(state);
    if (key === shown) return;
    shown = key;
    const cards = state.entries.map((entry, i) => entry.kind === 'decision' && card(entry, state.entries[i + 1])).filter(Boolean).reverse();
    $('decisions').replaceChildren(...cards);
    $('empty').hidden = cards.length > 0;
    $('orders').replaceChildren(...state.orders.map((order) => {
      const box = el('div');
      box.append(el('p', '', `${order.id}: ${order.item}`), el('p', 'quiet', `${money(order.refundedCents)} refunded of ${money(order.totalCents)}`));
      return box;
    }));
    $('limit').textContent = `This demo sends refunds over ${money(state.limitCents)} per order to a person.`;
    $('verified').className = state.verified ? 'good' : 'bad';
    $('verified').textContent = !state.verified ? 'The record does not verify.' : state.entries.length ? `All ${state.entries.length} entries verify.` : 'Nothing recorded yet.';
    if (!state.entries.length) $('verified').className = 'quiet';
    $('edit').disabled = !state.entries.length;
    $('edit-result').textContent = '';
    $('agent').textContent = `Signed by ${state.agent}`;
  } catch {
    shown = '';
    $('verified').className = 'bad';
    $('verified').textContent = 'Lost contact with the demo server. Decisions shown may be out of date.';
  }
}

$('edit').addEventListener('click', async () => {
  try {
    const result = await (await fetch('/api/edit-check')).json();
    $('edit-result').className = result.caught ? 'good' : 'bad';
    $('edit-result').textContent = result.caught
      ? `Caught. Entry ${result.seq} was changed from "${VERDICT[result.from]}" to "${VERDICT[result.to]}" in a copy, and the copy no longer verifies.`
      : 'The edited copy was not caught.';
  } catch {
    $('edit-result').className = 'bad';
    $('edit-result').textContent = 'The check could not run.';
  }
});

await refresh();
setInterval(refresh, 1000);
