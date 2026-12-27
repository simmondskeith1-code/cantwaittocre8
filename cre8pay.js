// Cre8 print-shop payments: Keith enters the order total on a quote in HQ and emails the customer a 50% deposit link,
// then the final 50% link when the job is approved. Links point back here and open a fresh Stripe Checkout each time,
// so an emailed link never expires. Payments land through the shared Cre8 Stripe webhook (cre8onboard.js).
//   POST /api/admin/cre8/quotes/:id/payment   { which: 'deposit'|'final', total }  admin: emails the pay link
//   GET  /api/cre8/pay/:id/:token/:which      customer: redirects to Stripe Checkout
// Env: CRE8_STRIPE_SECRET_KEY (shared with the website-client portal).
const crypto = require('crypto');
const { resend, ensureTables } = require('./cre8');

const SITE = 'https://cantwaittocre8.com';
const NOTIFY = () => String(process.env.CRE8_NOTIFY || 'ksimmonds@cantwaittocre8.com').trim();
const REPLY_TO = () => process.env.CRE8_REPLY_TO || NOTIFY();
const STRIPE_KEY = () => String(process.env.CRE8_STRIPE_SECRET_KEY || '').trim();
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (c) => '$' + (c / 100).toFixed(2).replace(/\.00$/, '');
const first = (n) => String(n || '').trim().split(/\s+/)[0] || 'there';

function flatten(obj, prefix, out) {
  out = out || [];
  Object.keys(obj).forEach((k) => {
    const v = obj[k], key = prefix ? prefix + '[' + k + ']' : k;
    if (v == null) return;
    if (typeof v === 'object') flatten(v, key, out); else out.push([key, String(v)]);
  });
  return out;
}
async function stripe(method, p, data) {
  const body = data ? new URLSearchParams(flatten(data)).toString() : undefined;
  const r = await fetch('https://api.stripe.com/v1/' + p, { method, headers: { Authorization: 'Bearer ' + STRIPE_KEY(), 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || 'Stripe error ' + r.status);
  return j;
}

function amounts(pay) {
  const total = pay.total_cents || 0, deposit = Math.round(total / 2);
  return { total, deposit, final: total - deposit };
}
const payLink = (q, which) => SITE + '/api/cre8/pay/' + q.id + '/' + q.token + '/' + which;

function box(title, paras, cta) {
  return '<div style="background:#fbf8f3;padding:24px 12px"><div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #e6e0d6;border-radius:14px;padding:26px 22px;font-family:Arial,sans-serif;font-size:16px;line-height:1.55;color:#111">' +
    '<div style="font-size:12px;letter-spacing:1.5px;text-transform:uppercase;color:#ff3d7f;font-weight:700">Can\'t Wait to Cre8</div>' +
    '<h1 style="margin:6px 0 14px;font-size:26px">' + title + '</h1>' + paras.map((p) => '<p style="margin:0 0 14px">' + p + '</p>').join('') +
    (cta ? '<p style="margin:6px 0 18px"><a href="' + esc(cta[1]) + '" style="display:inline-block;background:#111;color:#fff;padding:13px 22px;border-radius:10px;text-decoration:none;font-weight:700">' + esc(cta[0]) + '</a></p>' : '') +
    '<p style="margin:0;color:#666;font-size:14px">Questions? Reply to this email, or call or text <span style="white-space:nowrap">732-720-9211</span>.<br>37 Center Ave, Leonardo, NJ 07737</p></div></div>';
}

async function loadByToken(pool, id, token) {
  const q = (await pool.query('SELECT * FROM cre8_quotes WHERE id = $1', [parseInt(id, 10)])).rows[0];
  if (!q || !token || q.token.length !== String(token).length) return null;
  return crypto.timingSafeEqual(Buffer.from(q.token), Buffer.from(String(token))) ? q : null;
}
async function savePay(pool, id, pay, status) {
  await pool.query("UPDATE cre8_quotes SET details = jsonb_set(details, '{payment}', $2::jsonb)" + (status ? ', status = $3' : '') + ' WHERE id = $1',
    status ? [id, JSON.stringify(pay), status] : [id, JSON.stringify(pay)]);
}

// Warm thank-you to the customer as soon as the 50% deposit is in (Stripe or recorded by hand). Sent once per order.
async function thankDeposit(pool, q, pay) {
  if (!q.email) return;
  const claimed = await pool.query("UPDATE cre8_quotes SET details = jsonb_set(details, '{deposit_thanked}', to_jsonb(now()::text)) WHERE id = $1 AND details->>'deposit_thanked' IS NULL", [q.id]);
  if (!claimed.rowCount) return;
  const a = amounts(pay), name = first(q.name);
  const paras = [
    'Thank you for shopping with us! Your 50% deposit of <b>' + money(a.deposit) + '</b> is in, and we are so happy to Cre8 with you.',
    'Your order <b>#' + q.id + '</b> is officially on our schedule. Here is what happens next:',
    '1. We get to work and email you when your project is started.<br>2. We email you again the moment it is ready.<br>3. The remaining <b>' + money(a.final) + '</b> is due at pickup or before we ship.',
    'Picking a small local shop means a lot to us. We will take good care of this one.',
    'Keith<br>Can\'t Wait to Cre8'];
  await resend({ to: [q.email], reply_to: REPLY_TO(), subject: 'We\'re So Happy To Cre8 With You, ' + name + '!',
    html: box('Thank you, ' + esc(name) + '!', paras),
    text: 'Hi ' + name + ',\n\nThank you for shopping with us! Your 50% deposit of ' + money(a.deposit) + ' is in, and we are so happy to Cre8 with you.\n\n' +
      'Your order #' + q.id + ' is officially on our schedule. Here is what happens next:\n1. We get to work and email you when your project is started.\n2. We email you again the moment it is ready.\n3. The remaining ' + money(a.final) + ' is due at pickup or before we ship.\n\n' +
      'Picking a small local shop means a lot to us. We will take good care of this one.\n\nKeith\nCan\'t Wait to Cre8\n37 Center Ave, Leonardo, NJ 07737\nCall or text 732-720-9211' })
    .catch((e) => console.error('cre8pay: deposit thank-you', e.message));
}

// Called by the Stripe webhook (and the return trip) once Checkout is paid
async function markQuotePaid(pool, id, which, sessionId) {
  await ensureTables(pool);
  const q = (await pool.query('SELECT * FROM cre8_quotes WHERE id = $1', [id])).rows[0];
  if (!q) return;
  const pay = Object.assign({}, (q.details || {}).payment);
  if (pay[which + '_paid']) return;
  pay[which + '_paid'] = new Date().toISOString();
  if (sessionId) pay[which + '_session'] = sessionId;
  await savePay(pool, q.id, pay, which === 'deposit' && ['new', 'quoted'].includes(q.status) ? 'approved' : null);
  const a = amounts(pay), amt = which === 'final' ? a.final : a.deposit, who = q.organization || q.name;
  await resend({ to: [NOTIFY()], subject: (which === 'final' ? 'Final payment' : 'Deposit') + ' paid: Quote #' + q.id + ' ' + who + ' (' + money(amt) + ')',
    html: box('Payment in', [esc(who) + ' paid the ' + (which === 'final' ? 'final 50%' : '50% deposit') + ' of <b>' + money(amt) + '</b> on quote #' + q.id + ' through Stripe.'], ['Open Cre8 HQ', 'https://hq.cantwaittocre8.com/#quotes']),
    text: who + ' paid the ' + (which === 'final' ? 'final 50%' : '50% deposit') + ' of ' + money(amt) + ' on quote #' + q.id + ' through Stripe.' }).catch(() => {});
  if (which === 'deposit') await thankDeposit(pool, q, pay);
}

// One day after the final 50% is paid, ask for a Google review (once per order)
const REVIEW_URL = 'https://g.page/r/CeCLkLzJXNIJEAE/review';
async function reviewSweep(pool) {
  try {
    await ensureTables(pool);
    const due = (await pool.query(
      "SELECT * FROM cre8_quotes WHERE email IS NOT NULL AND email <> '' " +
      "AND details->'payment'->>'final_paid' IS NOT NULL AND details->>'review_asked' IS NULL " +
      "AND (details->'payment'->>'final_paid')::timestamptz < now() - interval '24 hours' " +
      "AND (details->'payment'->>'final_paid')::timestamptz > now() - interval '14 days' LIMIT 20")).rows;
    for (const q of due) {
      // claim it first so a restart never sends twice
      const claimed = await pool.query("UPDATE cre8_quotes SET details = jsonb_set(details, '{review_asked}', to_jsonb(now()::text)) WHERE id = $1 AND details->>'review_asked' IS NULL", [q.id]);
      if (!claimed.rowCount) continue;
      const name = first(q.name);
      await resend({ to: [q.email], reply_to: REPLY_TO(), subject: 'How Did We Do, ' + name + '?',
        html: box('Thank you, ' + esc(name) + '!', [
          'We loved making your order <b>#' + q.id + '</b>. If you are happy with how it came out, a quick Google review helps a small Leonardo shop more than anything.',
          'It takes about 30 seconds. One or two lines about what we made for you is perfect.'], ['Leave a Google review', REVIEW_URL]),
        text: 'Hi ' + name + ',\n\nThank you! We loved making your order #' + q.id + '. If you are happy with how it came out, a quick Google review helps a small Leonardo shop more than anything. It takes about 30 seconds:\n' + REVIEW_URL +
          '\n\nSomething not right? Reply to this email and we will make it right.\n\nCan\'t Wait to Cre8\n37 Center Ave, Leonardo, NJ 07737' }).catch((e) => console.error('cre8pay: review email', e.message));
    }
  } catch (e) { console.error('cre8pay: review sweep', e.message); }
}

function routes(app, pool, ADMIN_KEY) {
  const rt = setInterval(() => reviewSweep(pool), 60 * 60 * 1000); if (rt.unref) rt.unref();
  setTimeout(() => reviewSweep(pool), 90 * 1000).unref();

  app.post('/api/admin/cre8/quotes/:id/payment', async (req, res) => {
    if (!ADMIN_KEY || req.get('x-admin-key') !== ADMIN_KEY) return res.status(401).json({ error: 'unauthorized' });
    const b = req.body || {}, which = b.which === 'final' ? 'final' : 'deposit';
    if (b.which === 'manual_final') {
      // Balance paid at pickup by cash, Zelle or Venmo: mark paid in full (this also schedules the Google review request)
      try {
        await ensureTables(pool);
        const q = (await pool.query('SELECT * FROM cre8_quotes WHERE id = $1', [parseInt(req.params.id, 10)])).rows[0];
        if (!q) return res.status(404).json({ error: 'not_found' });
        const pay = Object.assign({}, (q.details || {}).payment);
        if (!pay.deposit_paid) return res.status(400).json({ error: 'no_deposit', message: 'Record the deposit first.' });
        if (pay.final_paid) return res.status(400).json({ error: 'paid', message: 'The final payment is already recorded.' });
        pay.final_paid = new Date().toISOString(); pay.final_via = String(b.via || 'outside Stripe').slice(0, 40);
        await savePay(pool, q.id, pay, null);
        return res.json({ ok: true, payment: pay });
      } catch (e) { console.error('cre8pay: manual final', e.message); return res.status(500).json({ error: 'failed', message: 'Could not record the payment.' }); }
    }
    if (b.which === 'manual_deposit') {
      // First 50% already paid outside Stripe (Zelle, Venmo, cash): record it so the final link and Ready email work
      try {
        await ensureTables(pool);
        const q = (await pool.query('SELECT * FROM cre8_quotes WHERE id = $1', [parseInt(req.params.id, 10)])).rows[0];
        if (!q) return res.status(404).json({ error: 'not_found' });
        const pay = Object.assign({}, (q.details || {}).payment);
        if (pay.deposit_paid) return res.status(400).json({ error: 'paid', message: 'The deposit is already recorded.' });
        const total = Math.round(parseFloat(String(b.total).replace(/[^0-9.]/g, '')) * 100);
        if (!Number.isFinite(total) || total < 100 || total > 5000000) return res.status(400).json({ error: 'bad_total', message: 'Enter the order total in dollars.' });
        pay.total_cents = total; pay.deposit_paid = new Date().toISOString(); pay.deposit_via = String(b.via || 'outside Stripe').slice(0, 40);
        await savePay(pool, q.id, pay, ['new', 'quoted'].includes(q.status) ? 'approved' : null);
        await thankDeposit(pool, q, pay);
        return res.json({ ok: true, payment: pay, thanked: !!q.email });
      } catch (e) { console.error('cre8pay: manual', e.message); return res.status(500).json({ error: 'failed', message: 'Could not record the deposit.' }); }
    }
    try {
      await ensureTables(pool);
      const q = (await pool.query('SELECT * FROM cre8_quotes WHERE id = $1', [parseInt(req.params.id, 10)])).rows[0];
      if (!q) return res.status(404).json({ error: 'not_found' });
      if (!q.email) return res.status(400).json({ error: 'no_email', message: 'No email on this quote.' });
      if (!STRIPE_KEY() || /^pk_/.test(STRIPE_KEY())) return res.status(400).json({ error: 'no_stripe', message: 'Stripe is not set up on the server.' });
      const pay = Object.assign({}, (q.details || {}).payment);
      if (which === 'deposit') {
        if (pay.deposit_paid) return res.status(400).json({ error: 'paid', message: 'The deposit is already paid.' });
        const total = Math.round(parseFloat(String(b.total).replace(/[^0-9.]/g, '')) * 100);
        if (!Number.isFinite(total) || total < 100 || total > 5000000) return res.status(400).json({ error: 'bad_total', message: 'Enter the order total in dollars.' });
        pay.total_cents = total;
      } else {
        if (!pay.deposit_paid) return res.status(400).json({ error: 'no_deposit', message: 'The deposit has not been paid yet.' });
        if (pay.final_paid) return res.status(400).json({ error: 'paid', message: 'The final payment is already paid.' });
      }
      const a = amounts(pay), amt = which === 'final' ? a.final : a.deposit, link = payLink(q, which), name = first(q.name);
      const ok = await resend({ to: [q.email], reply_to: REPLY_TO(),
        subject: which === 'final' ? 'Your Cre8 Order #' + q.id + ' Is Approved: Final Payment' : 'Your Cre8 Order #' + q.id + ': 50% Deposit To Start',
        html: box(which === 'final' ? 'Your project is approved, ' + esc(name) + '.' : 'Ready to start, ' + esc(name) + '?',
          which === 'final'
            ? ['The remaining 50% for order <b>#' + q.id + '</b> is <b>' + money(amt) + '</b> (total ' + money(a.total) + ', deposit paid). Pay securely by card below.']
            : ['Your order <b>#' + q.id + '</b> total is <b>' + money(a.total) + '</b>. A 50% deposit of <b>' + money(amt) + '</b> starts production.', 'The remaining ' + money(a.final) + ' is due once you approve the finished project. Pay securely by card below.'],
          ['Pay ' + money(amt), link]),
        text: 'Hi ' + name + ',\n\n' + (which === 'final'
          ? 'Your project is approved. The remaining 50% for order #' + q.id + ' is ' + money(amt) + ' (total ' + money(a.total) + ', deposit paid).'
          : 'Your order #' + q.id + ' total is ' + money(a.total) + '. A 50% deposit of ' + money(amt) + ' starts production. The remaining ' + money(a.final) + ' is due once you approve the finished project.') +
          '\n\nPay securely by card: ' + link + '\n\nQuestions? Reply to this email, or call or text 732-720-9211.\n\nCan\'t Wait to Cre8\n37 Center Ave, Leonardo, NJ 07737' });
      if (!ok) return res.status(502).json({ error: 'email_failed', message: 'Email did not send. Try again.' });
      pay[which + '_sent'] = new Date().toISOString();
      await savePay(pool, q.id, pay, which === 'deposit' && q.status === 'new' ? 'quoted' : null);
      res.json({ ok: true, payment: pay, link });
    } catch (e) { console.error('cre8pay: send', e.message); res.status(500).json({ error: 'failed', message: 'Could not send the payment link.' }); }
  });

  app.get('/api/cre8/pay/:id/:token/:which', async (req, res) => {
    const which = req.params.which === 'final' ? 'final' : 'deposit';
    const page = (msg) => res.status(200).type('html').send('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Can\'t Wait to Cre8</title><body style="font-family:Arial,sans-serif;background:#fbf8f3;padding:40px 16px"><div style="max-width:480px;margin:0 auto;background:#fff;border:1px solid #e6e0d6;border-radius:14px;padding:24px;font-size:17px;line-height:1.5"><b style="color:#d6145a">Can\'t Wait to Cre8</b><p>' + msg + '</p><p style="color:#666;font-size:15px">Questions? Call or text 732-720-9211.</p><p><a href="' + SITE + '">cantwaittocre8.com</a></p></div>');
    try {
      await ensureTables(pool);
      const q = await loadByToken(pool, req.params.id, req.params.token);
      if (!q) return page('This payment link is not valid. Text us at 732-720-9211 and we will send a new one.');
      const pay = (q.details || {}).payment || {};
      if (pay[which + '_paid']) return page('This payment is already done. Thank you!');
      if (which === 'final' && !pay.deposit_paid) return page('The deposit needs to be paid first.');
      const a = amounts(pay), amt = which === 'final' ? a.final : a.deposit;
      if (!amt) return page('This order does not have a total yet. Text us at 732-720-9211.');
      if (!STRIPE_KEY() || /^pk_/.test(STRIPE_KEY())) return page('Online payment is not available right now. Text us at 732-720-9211 and we will help.');
      const s = await stripe('POST', 'checkout/sessions', {
        mode: 'payment', customer_email: q.email || undefined, client_reference_id: 'cre8quote-' + q.id,
        success_url: SITE + '/api/cre8/pay/' + q.id + '/' + q.token + '/' + which + '/done?sid={CHECKOUT_SESSION_ID}',
        cancel_url: SITE + '/',
        metadata: { cre8_quote: String(q.id), which },
        payment_intent_data: { description: (which === 'final' ? 'Final 50%' : '50% deposit') + ': Cre8 order #' + q.id, metadata: { cre8_quote: String(q.id), which } },
        line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: amt, product_data: { name: 'Cre8 order #' + q.id + (which === 'final' ? ' (final 50%)' : ' (50% deposit)'), description: (q.organization || q.name) + ', total ' + money(a.total) } } }]
      });
      res.redirect(303, s.url);
    } catch (e) { console.error('cre8pay: checkout', e.message); page('Payment could not start. Try again in a minute, or text 732-720-9211.'); }
  });

  // Return trip from Stripe: confirm the session (the webhook does the same, whichever lands first)
  app.get('/api/cre8/pay/:id/:token/:which/done', async (req, res) => {
    const which = req.params.which === 'final' ? 'final' : 'deposit';
    try {
      const q = await loadByToken(pool, req.params.id, req.params.token);
      if (q && req.query.sid && STRIPE_KEY()) {
        const s = await stripe('GET', 'checkout/sessions/' + encodeURIComponent(String(req.query.sid))).catch(() => null);
        if (s && s.payment_status === 'paid' && s.metadata && s.metadata.cre8_quote === String(q.id)) await markQuotePaid(pool, q.id, which, s.id);
      }
    } catch (e) { console.error('cre8pay: done', e.message); }
    res.type('html').send('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Payment received | Can\'t Wait to Cre8</title><body style="font-family:Arial,sans-serif;background:#fbf8f3;padding:40px 16px"><div style="max-width:480px;margin:0 auto;background:#fff;border:1px solid #e6e0d6;border-radius:14px;padding:24px;font-size:17px;line-height:1.5"><b style="color:#d6145a">Can\'t Wait to Cre8</b><h1 style="font-size:26px;margin:8px 0">Payment received. Thank you!</h1><p>' + (which === 'final' ? 'Your order is paid in full. We will email you when it is ready.' : 'Your deposit is in, so your project is on our schedule. We will email you as it moves along.') + ' Stripe is sending your receipt.</p><p style="color:#666;font-size:15px">Questions? Call or text 732-720-9211.</p><p><a href="' + SITE + '">cantwaittocre8.com</a></p></div>');
  });
}

module.exports = { routes, markQuotePaid, reviewSweep };
