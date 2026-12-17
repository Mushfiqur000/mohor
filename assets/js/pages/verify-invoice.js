const card = document.querySelector('.verify-card');
const label = document.querySelector('#verify-label');
const icon = document.querySelector('#verify-icon');
const title = document.querySelector('#verify-title');
const message = document.querySelector('#verify-message');
const details = document.querySelector('#invoice-details');
const params = new URLSearchParams(location.search);
const id = params.get('id') || '';
const signature = params.get('sig') || '';

function showInvalid() {
  card.classList.add('is-invalid');
  label.textContent = 'Invoice verification';
  icon.textContent = '!';
  title.textContent = 'Invoice not verified';
  message.textContent = 'This invoice link is invalid or the order could not be found. Contact MOHOR if you need help.';
}

async function verifyInvoice() {
  if (!id || !signature) {
    showInvalid();
    return;
  }
  try {
    const response = await fetch(`/api/orders/verify?id=${encodeURIComponent(id)}&sig=${encodeURIComponent(signature)}`, {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    if (!response.ok) throw new Error('Invoice verification request failed.');
    const result = await response.json();
    if (!result.verified || !result.invoice) {
      showInvalid();
      return;
    }

    const invoice = result.invoice;
    card.classList.add('is-valid');
    label.textContent = 'MOHOR order record';
    icon.textContent = '✓';
    title.textContent = 'Invoice verified';
    message.textContent = 'This invoice matches an order recorded by MOHOR. The details below show its current order status.';
    document.querySelector('#invoice-id').textContent = invoice.id;
    document.querySelector('#invoice-customer').textContent = invoice.customerName || '—';
    document.querySelector('#invoice-products').textContent = (invoice.items || [])
      .map(item => `${item.title || item.titleBn || 'Item'} — ${item.size || 'Standard'}`)
      .join('\n') || '—';
    document.querySelector('#invoice-date').textContent = invoice.createdAt
      ? new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'Asia/Dhaka' }).format(new Date(invoice.createdAt))
      : '—';
    document.querySelector('#invoice-status').textContent = invoice.status || '—';
    document.querySelector('#invoice-payment').textContent = invoice.paymentMethod || '—';
    document.querySelector('#invoice-total').textContent = `৳${Math.round(Number(invoice.totalAmount) || 0).toLocaleString('en-IN')}`;
    const isCod = /^(cash on delivery|cod)$/i.test(String(invoice.paymentMethod || '').trim());
    document.querySelector('#payment-note').textContent = isCod
      ? 'Payment is due on delivery. This page verifies the order record; it does not confirm payment or collection.'
      : 'This page verifies the order record; it does not confirm payment or collection.';
    details.hidden = false;
  } catch {
    card.classList.add('is-invalid');
    label.textContent = 'Invoice verification';
    icon.textContent = '!';
    title.textContent = 'Unable to verify right now';
    message.textContent = 'Please check your connection and scan the QR code again later.';
  }
}

verifyInvoice();
