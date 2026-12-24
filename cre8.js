// Can't Wait to Cre8 (print shop) quote requests with file uploads.
// Three public steps so big files never hit the 1mb JSON limit:
//   POST /api/cre8/quote                      JSON form fields -> { id, token }
//   POST /api/cre8/quote/:id/file?token&name  raw file body (one file per call, max 10MB, max 10 files)
//   POST /api/cre8/quote/:id/done?token       sends the shop alert and the customer confirmation
// Admin (x-admin-key):
//   GET    /api/admin/cre8/quotes             latest 300 with file list
//   GET    /api/admin/cre8/file/:fileId       download one file
//   POST   /api/admin/cre8/quotes/:id         { status, notes }
//   DELETE /api/admin/cre8/quotes/:id         removes the quote and its files
//   DELETE /api/admin/cre8/finished           removes every quote marked done or lost, with its files
// Contact page:
//   POST   /api/cre8/contact                  { name, email, phone, topic, contact_preference, message } saved, then emailed
//   GET    /api/admin/cre8/messages           latest 300 (x-admin-key)
//   DELETE /api/admin/cre8/messages/:id
// Files live in Postgres (cre8_files.data, bytea). Watch database size on Render.
// Env (all optional): CRE8_NOTIFY (who gets the alert, default ksimmonds@cantwaittocre8.com),
//   CRE8_FROM (sender, default Can't Wait to Cre8 <ksimmonds@cantwaittocre8.com>; if Resend rejects it because the
//   domain is not verified yet, the email is resent from BOOKING_FROM or AUTH_FROM so nothing is lost),
//   CRE8_REPLY_TO, CRE8_ADMIN_URL.
const express = require('express');
const crypto = require('crypto');
const ship = require('./cre8ship');

const MAX_FILE = 10 * 1024 * 1024, MAX_FILES = 10, MAX_TOTAL = 60 * 1024 * 1024;
const ATTACH_LIMIT = 15 * 1024 * 1024; // attach files to the shop alert only if they fit comfortably under Resend's limit
const STATUSES = ['new', 'quoted', 'approved', 'in production', 'ready', 'done', 'lost'];
const OK_TYPES = /^(image\/(png|jpe?g|svg\+xml|heic|heif|webp|gif)|application\/(pdf|postscript|illustrator|octet-stream|x-photoshop|vnd\.adobe\.photoshop)|image\/vnd\.adobe\.photoshop)$/i;

const NOTIFY = () => String(process.env.CRE8_NOTIFY || 'ksimmonds@cantwaittocre8.com').trim();
const FROM = () => process.env.CRE8_FROM || "Can't Wait to Cre8 <ksimmonds@cantwaittocre8.com>";
const FALLBACK_FROM = () => process.env.BOOKING_FROM || process.env.AUTH_FROM || '';
const REPLY_TO = () => process.env.CRE8_REPLY_TO || NOTIFY();
const ADMIN_URL = () => process.env.CRE8_ADMIN_URL || 'https://hq.cantwaittocre8.com/#quotes';

let ready = null;
function ensureTables(pool) {
  if (!ready) {
    ready = pool.query(`
      CREATE TABLE IF NOT EXISTS cre8_quotes (
        id SERIAL PRIMARY KEY,
        token TEXT NOT NULL,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        phone TEXT NOT NULL DEFAULT '',
        organization TEXT NOT NULL DEFAULT '',
        quantity INTEGER,
        need_by DATE,
        details JSONB NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'new',
        notes TEXT NOT NULL DEFAULT '',
        emailed BOOLEAN NOT NULL DEFAULT false,
        completed BOOLEAN NOT NULL DEFAULT false,
        created TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS cre8_files (
        id SERIAL PRIMARY KEY,
        quote_id INTEGER NOT NULL REFERENCES cre8_quotes(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'application/octet-stream',
        size INTEGER NOT NULL,
        data BYTEA NOT NULL,
        created TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS cre8_files_quote ON cre8_files(quote_id);
    `).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const line = (s, n) => String(s == null ? '' : s).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const text = (s, n) => String(s == null ? '' : s).replace(/\r\n/g, '\n').trim().slice(0, n);
function cleanEmail(e) { const s = String(e || '').trim().toLowerCase().slice(0, 200); return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null; }
function list(v, n) { return (Array.isArray(v) ? v : v ? [v] : []).map((x) => line(x, 80)).filter(Boolean).slice(0, n); }
function int(v, max) { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : null; }
function safeName(n) { return line(n, 140).replace(/[\\/:*?"<>|]+/g, '_') || 'file'; }
function isAdmin(req, KEY) { return !!KEY && req.get('x-admin-key') === KEY; }

const hits = new Map();
function limited(key, max) {
  const now = Date.now(), arr = (hits.get(key) || []).filter((t) => now - t < 3600000);
  arr.push(now); hits.set(key, arr);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < 3600000)) hits.delete(k);
  return arr.length > max;
}

const SIZE_KEYS = ['youth_s', 'youth_m', 'youth_l', 's', 'm', 'l', 'xl', '2xl', '3xl', '4xl_plus'];
const SIZE_LABEL = { youth_s: 'YS', youth_m: 'YM', youth_l: 'YL', s: 'S', m: 'M', l: 'L', xl: 'XL', '2xl': '2XL', '3xl': '3XL', '4xl_plus': '4XL+' };

const APPAREL = ['Apparel', 'Hats', 'Beanies'];
const ENGRAVABLE = ['Tumblers / Drinkware', 'Wood (signs, puzzles, plaques)', 'Metal / Glass / Acrylic', 'Leather', 'Journals / Notebooks'];
// Drop answers that belong to products the customer did not pick (old browser tabs or drafts can still send them)
function scopeDetails(d) {
  const has = (p) => d.products.includes(p);
  const wipe = (keys) => keys.forEach((k) => { d[k] = Array.isArray(d[k]) ? [] : ''; });
  if (!APPAREL.some(has)) { wipe(['garment', 'garment_other', 'garment_color', 'mockup_garment', 'mockup_color', 'mockup_front', 'mockup_back']); d.sizes = {}; }
  if (!(d.method === 'Laser Engraving' || ENGRAVABLE.some(has))) wipe(['engrave_item', 'engrave_text', 'engrave_font', 'engrave_design']);
  if (!has('Phone Cases')) wipe(['phone_model', 'phone_case_style']);
  if (!has('Stickers / Decals')) wipe(['sticker_type', 'sticker_size', 'sticker_finish']);
  if (d.sticker_type !== 'Cut to shape') d.sticker_size = '';
  if (d.sticker_type === 'UV permasticker') d.sticker_finish = '';
  if (!has('Tumblers / Drinkware')) wipe(['drink_sizes']);
  if (!has('Your Own Item')) wipe(['own_item']);
  return d;
}

function parseDetails(b) {
  const sizes = {};
  SIZE_KEYS.forEach((k) => { const n = int(b['size_' + k], 100000); if (n) sizes[k] = n; });
  return scopeDetails({
    idea: text(b.idea, 4000),
    occasion: line(b.occasion, 60),
    products: list(b.product, 16),
    method: line(b.method, 60),
    garment: line(b.garment, 120),
    garment_other: line(b.garment_other, 160),
    garment_color: line(b.garment_color, 120),
    locations: list(b.locations, 10),
    sizes,
    design_status: line(b.design_status, 60),
    budget: line(b.budget, 40),
    delivery: line(b.delivery, 40),
    contact_preference: line(b.contact_preference, 20),
    referral: line(b.referral, 60),
    own_item: line(b.own_item, 200), // customer's own product to brand
    same_day: b.same_day === 'yes' ? 'Requested (+$35 rush fee, confirm by phone)' : '',
    drink_sizes: list(b.drink_size, 4).filter((x) => ['11 oz mug', '20 oz tumbler', '30 oz tumbler', '40 oz tumbler'].includes(x)), // drinkware orders
    phone_model: line(b.phone_model, 80), // phone case orders: which phone
    sticker_type: ['Cut to shape', 'Sticker sheet', 'UV permasticker', 'Not sure, recommend one'].includes(b.sticker_type) ? b.sticker_type : '', // sticker orders
    sticker_size: ['2 in', '3 in', '4 in'].includes(b.sticker_size) ? b.sticker_size : '',
    sticker_finish: ['Laminated', 'Unlaminated'].includes(b.sticker_finish) ? b.sticker_finish : '',
    phone_case_style: b.phone_case_style === '3D raised texture' ? '3D raised texture' : (b.phone_case_style ? '2D flat print' : ''),
    finish: b.finish === 'Raised texture' ? 'Raised texture' : (b.finish ? 'Flat' : ''), // print finish
    // From the mockup tool on the site: garment, color and the design's size and position per side (in inches)
    mockup_garment: line(b.mockup_garment, 40),
    mockup_color: line(b.mockup_color, 40),
    mockup_front: line(b.mockup_front, 300),
    mockup_back: line(b.mockup_back, 300),
    // From the engraving mockup: item, text, font, and logo plus size and position in inches
    engrave_item: line(b.engrave_item, 60),
    engrave_text: line(b.engrave_text, 160),
    engrave_font: line(b.engrave_font, 40),
    engrave_design: line(b.engrave_design, 300)
  });
}

function summaryRows(q) {
  const d = q.details || {};
  const sizes = Object.keys(d.sizes || {}).map((k) => SIZE_LABEL[k] + ' ' + d.sizes[k]).join(', ');
  const garment = d.garment === 'Other' ? (d.garment_other || 'Other') : d.garment;
  return [
    ['Name', q.name], ['Business or group', q.organization], ['Email', q.email], ['Phone', q.phone],
    ['Best way to reach', d.contact_preference], ['For', d.occasion], ['Products', (d.products || []).join(', ')],
    ['Method', d.method], ['Print finish', d.finish], ['Their own item', d.own_item], ['Drinkware sizes', (d.drink_sizes || []).join(', ')], ['Phone model', d.phone_model], ['Case style', d.phone_case_style], ['Sticker type', d.sticker_type], ['Sticker size', d.sticker_size], ['Sticker finish', d.sticker_finish], ['Garment', garment], ['Garment color', d.garment_color],
    ['Print locations', (d.locations || []).join(', ')], ['Sizes', sizes], ['Quantity', q.quantity],
    ['Need by', q.need_by ? new Date(q.need_by).toISOString().slice(0, 10) : ''], ['Same-day rush', d.same_day], ['Budget', d.budget],
    ['Pickup or ship', d.delivery],
    ['Ship to', d.ship_to ? [d.ship_to.line1, d.ship_to.line2, d.ship_to.city + ', ' + d.ship_to.state + ' ' + d.ship_to.zip].filter(Boolean).join(', ') + (d.ship_to.checked ? ' (checked with USPS)' : '') : ''],
    ['Shipping estimate', d.ship_estimate_cents != null ? '$' + (d.ship_estimate_cents / 100).toFixed(2) + ' USPS Ground Advantage' + (d.ship_packages > 1 ? ', ' + d.ship_packages + ' boxes' : '') + (d.ship_lb ? ', about ' + d.ship_lb + ' lb' : '') + ' (estimate; check the real weight before invoicing)' : ''], ['Design status', d.design_status], ['Heard about us', d.referral],
    ['Mockup', [d.mockup_color, d.mockup_garment].filter(Boolean).join(' ')], ['Mockup front', d.mockup_front], ['Mockup back', d.mockup_back],
    ['Engraving item', d.engrave_item], ['Engraving text', d.engrave_text], ['Engraving font', d.engrave_font], ['Engraving placement', d.engrave_design]
  ].filter((r) => r[1] !== '' && r[1] != null);
}

async function resend(payload) {
  if (!process.env.RESEND_API_KEY) return false;
  const send = (from) => fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign({}, payload, { from }))
  });
  let r = await send(FROM());
  if (r.ok) return true;
  const why = (await r.text().catch(() => '')).slice(0, 300);
  // 403 / 422 from Resend usually means the cantwaittocre8.com domain is not verified in Resend yet: resend from the old sender
  if ((r.status === 403 || r.status === 422) && FALLBACK_FROM() && FALLBACK_FROM() !== FROM()) {
    console.warn('cre8: sender rejected, using fallback sender.', r.status, why);
    r = await send(FALLBACK_FROM());
    if (r.ok) return true;
  }
  console.error('cre8: email failed', r.status, why || (await r.text().catch(() => '')).slice(0, 300));
  return false;
}

async function sendShopAlert(pool, q) {
  const files = (await pool.query('SELECT id, name, type, size FROM cre8_files WHERE quote_id = $1 ORDER BY id', [q.id])).rows;
  const total = files.reduce((a, f) => a + f.size, 0);
  let attachments = [];
  if (files.length && total <= ATTACH_LIMIT) {
    const data = (await pool.query('SELECT name, data FROM cre8_files WHERE quote_id = $1 ORDER BY id', [q.id])).rows;
    attachments = data.map((f) => ({ filename: f.name, content: Buffer.from(f.data).toString('base64') }));
  }
  const rows = summaryRows(q);
  const d = q.details || {};
  const fileNote = !files.length ? 'No files uploaded.'
    : files.length + ' file(s), ' + (total / 1048576).toFixed(1) + 'MB. ' + (attachments.length ? 'Attached to this email.' : 'Too large to attach, open the admin page.');
  const subject = 'New Cre8 Quote #' + q.id + ': ' + (q.organization || q.name) + (q.quantity ? ' (' + q.quantity + ' pcs)' : '');
  const html = '<div style="font-family:Arial,sans-serif;font-size:15px;color:#111;max-width:620px">' +
    '<h2 style="margin:0 0 10px">New quote request #' + q.id + '</h2>' +
    '<p style="white-space:pre-wrap;background:#f6f3ee;border-radius:8px;padding:12px 14px;margin:0 0 14px">' + esc(d.idea) + '</p>' +
    '<table style="border-collapse:collapse;width:100%">' + rows.map((r) => '<tr><td style="padding:5px 10px 5px 0;color:#666;vertical-align:top;white-space:nowrap">' + esc(r[0]) + '</td><td style="padding:5px 0">' + esc(r[1]) + '</td></tr>').join('') + '</table>' +
    '<p style="margin:14px 0 6px"><b>Files:</b> ' + esc(fileNote) + '</p>' +
    (files.length ? '<ul style="margin:0 0 14px">' + files.map((f) => '<li>' + esc(f.name) + ' (' + Math.round(f.size / 1024) + 'KB)</li>').join('') + '</ul>' : '') +
    '<p><a href="' + esc(ADMIN_URL()) + '" style="display:inline-block;background:#111;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:700">Open Cre8 Admin</a></p>' +
    '<p style="color:#666;font-size:13px">' + (q.email ? 'Reply to this email to answer the customer directly.' : '<b>No email given. Text or call ' + esc(q.phone) + '.</b>') + '</p></div>';
  const txt = 'New quote request #' + q.id + '\n\n' + d.idea + '\n\n' + rows.map((r) => r[0] + ': ' + r[1]).join('\n') + '\n\nFiles: ' + fileNote + '\n' + files.map((f) => '- ' + f.name).join('\n') + '\n\nAdmin: ' + ADMIN_URL();
  const payload = { to: [NOTIFY()], subject, html, text: txt };
  if (q.email) payload.reply_to = q.email;
  if (attachments.length) payload.attachments = attachments;
  let ok = await resend(payload);
  if (!ok && attachments.length) { delete payload.attachments; payload.html = payload.html.replace('Attached to this email.', 'Could not attach, open the admin page.'); ok = await resend(payload); }
  return ok;
}

async function sendCustomerConfirm(q) {
  if (!q.email) return true; // phone-only request: we text them instead
  const first = String(q.name || '').trim().split(/\s+/)[0] || 'there';
  const d = q.details || {};
  const html = '<div style="background:#fbf8f3;padding:24px 12px"><div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #e6e0d6;border-radius:14px;padding:26px 22px;font-family:Arial,sans-serif;font-size:16px;line-height:1.55;color:#111">' +
    '<div style="font-size:12px;letter-spacing:1.5px;text-transform:uppercase;color:#ff3d7f;font-weight:700">Can\'t Wait to Cre8</div>' +
    '<h1 style="margin:6px 0 14px;font-size:26px">We got your idea, ' + esc(first) + '.</h1>' +
    '<p style="margin:0 0 14px">Your request number is <b>#' + q.id + '</b>. We will send your mockup and quote, usually within 1 business day.</p>' +
    '<p style="margin:0 0 6px;color:#666;font-size:14px">What you told us:</p>' +
    '<p style="white-space:pre-wrap;background:#fbf8f3;border-radius:8px;padding:12px 14px;margin:0 0 14px;font-size:15px">' + esc(d.idea) + '</p>' +
    '<p style="margin:0 0 14px">Small orders are done in 3 days once you approve the proof and payment is in. Larger orders get a firm completion date with your quote.</p>' +
    '<p style="margin:0;color:#666;font-size:14px">Need to add something? Reply to this email, or call or text 732-720-9211.<br>37 Center Ave, Leonardo, NJ 07737</p></div></div>';
  const txt = 'Hi ' + first + ',\n\nWe got your idea. Your request number is #' + q.id + '. We will send your mockup and quote, usually within 1 business day.\n\nWhat you told us:\n' + d.idea + '\n\nSmall orders are done in 3 days once you approve the proof and payment is in. Larger orders get a firm completion date with your quote.\n\nNeed to add something? Reply to this email, or call or text 732-720-9211.\n\nCan\'t Wait to Cre8\n37 Center Ave, Leonardo, NJ 07737';
  return resend({ to: [q.email], reply_to: REPLY_TO(), subject: 'We Got Your Idea: Cre8 Request #' + q.id, html, text: txt });
}

// Status emails sent from the HQ quote card: "started" and "ready" (pickup or mailed)
async function sendStatusEmail(q, kind, mail, tracking) {
  if (!q.email) return false;
  const first = String(q.name || '').trim().split(/\s+/)[0] || 'there';
  const ref = '#' + q.id;
  let subject, head, body, txt;
  if (kind === 'started') {
    subject = 'Your Cre8 Project ' + ref + ' Is Underway';
    head = 'We started your project, ' + esc(first) + '.';
    body = '<p style="margin:0 0 14px">Your order <b>' + ref + '</b> is in production now. We will email you as soon as it is ' + (mail ? 'shipped' : 'ready for pickup') + '.</p>';
    txt = 'Hi ' + first + ',\n\nWe started your project. Your order ' + ref + ' is in production now. We will email you as soon as it is ' + (mail ? 'shipped' : 'ready for pickup') + '.';
  } else if (mail) {
    subject = 'Your Cre8 Project ' + ref + ' Is Done And On The Way';
    head = 'Your project is done, ' + esc(first) + '.';
    body = '<p style="margin:0 0 14px">Your order <b>' + ref + '</b> is finished and packed for the mail.' + (tracking ? '' : ' We will send tracking once it ships.') + '</p>' +
      (tracking ? '<p style="margin:0 0 14px">Tracking number: <b>' + esc(tracking) + '</b><br><a href="https://tools.usps.com/go/TrackConfirmAction?tLabels=' + encodeURIComponent(tracking) + '" style="color:#111">Track it with USPS</a></p>' : '');
    txt = 'Hi ' + first + ',\n\nYour project is done. Your order ' + ref + ' is finished and packed for the mail.' + (tracking ? '\n\nTracking number: ' + tracking + '\nhttps://tools.usps.com/go/TrackConfirmAction?tLabels=' + encodeURIComponent(tracking) : ' We will send tracking once it ships.');
  } else {
    subject = 'Your Cre8 Project ' + ref + ' Is Ready For Pickup';
    head = 'Your project is ready, ' + esc(first) + '.';
    body = '<p style="margin:0 0 14px">Your order <b>' + ref + '</b> is done and ready for pickup.</p>' +
      '<p style="margin:0 0 14px"><b>37 Center Ave, Leonardo, NJ 07737</b><br>Monday to Friday 9 AM to 5 PM<br>Saturday 10 AM to 2 PM<br>Street parking out front.</p>';
    txt = 'Hi ' + first + ',\n\nYour project is ready. Your order ' + ref + ' is done and ready for pickup.\n\n37 Center Ave, Leonardo, NJ 07737\nMonday to Friday 9 AM to 5 PM\nSaturday 10 AM to 2 PM\nStreet parking out front.';
  }
  // Second half: when the deposit is recorded and a balance is open, the Ready email carries the final 50% link
  const pay = (q.details || {}).payment || {};
  if (kind === 'ready' && pay.deposit_paid && !pay.final_paid && pay.total_cents) {
    const dep = Math.round(pay.total_cents / 2), fin = pay.total_cents - dep, m = (c) => '$' + (c / 100).toFixed(2).replace(/\.00$/, '');
    const link = 'https://cantwaittocre8.com/api/cre8/pay/' + q.id + '/' + q.token + '/final';
    body += '<p style="margin:0 0 14px;padding:12px 14px;background:#fbf8f3;border-radius:10px">This is the <b>second and final 50%</b> of your ' + m(pay.total_cents) + ' order. We already received your first 50% (' + m(dep) + '). Balance due: <b>' + m(fin) + '</b>' + (mail ? ', before we ship.' : ', before or at pickup.') + '</p>' +
      '<p style="margin:6px 0 18px"><a href="' + link + '" style="display:inline-block;background:#111;color:#fff;padding:13px 22px;border-radius:10px;text-decoration:none;font-weight:700">Pay final 50% (' + m(fin) + ')</a></p>';
    txt += '\n\nThis is the second and final 50% of your ' + m(pay.total_cents) + ' order. We already received your first 50% (' + m(dep) + '). Balance due: ' + m(fin) + (mail ? ', before we ship.' : ', before or at pickup.') + '\nPay securely by card: ' + link;
  }
  const html = '<div style="background:#fbf8f3;padding:24px 12px"><div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #e6e0d6;border-radius:14px;padding:26px 22px;font-family:Arial,sans-serif;font-size:16px;line-height:1.55;color:#111">' +
    '<div style="font-size:12px;letter-spacing:1.5px;text-transform:uppercase;color:#ff3d7f;font-weight:700">Can\'t Wait to Cre8</div>' +
    '<h1 style="margin:6px 0 14px;font-size:26px">' + head + '</h1>' + body +
    '<p style="margin:0;color:#666;font-size:14px">Questions? Reply to this email, or call or text 732-720-9211.</p></div></div>';
  txt += '\n\nQuestions? Reply to this email, or call or text 732-720-9211.\n\nCan\'t Wait to Cre8\n37 Center Ave, Leonardo, NJ 07737';
  return resend({ to: [q.email], reply_to: REPLY_TO(), subject, html, text: txt });
}

async function loadQuote(pool, id, token) {
  const r = await pool.query('SELECT * FROM cre8_quotes WHERE id = $1', [id]);
  const q = r.rows[0];
  if (!q || !token || q.token.length !== String(token).length) return null;
  return crypto.timingSafeEqual(Buffer.from(q.token), Buffer.from(String(token))) ? q : null;
}

// Safety net: if a browser closes before /done, send the emails anyway after 20 minutes.
async function sweep(pool) {
  try {
    await ensureTables(pool);
    const r = await pool.query("UPDATE cre8_quotes SET completed = true WHERE completed = false AND created < now() - interval '20 minutes' RETURNING *");
    for (const q of r.rows) {
      let shop = false;
      try { shop = await sendShopAlert(pool, q); } catch (e) { console.error('cre8: sweep alert', e.message); }
      try { await sendCustomerConfirm(q); } catch (e) { console.error('cre8: sweep confirm', e.message); }
      if (shop) await pool.query('UPDATE cre8_quotes SET emailed = true WHERE id = $1', [q.id]).catch(() => {});
    }
  } catch (e) { console.error('cre8: sweep failed', e.message); }
}

// The upload token and file name travel in headers (X-Cre8-Token, X-File-Name) so they never land in URLs or logs.
// The query string is still accepted so older copies of the page keep working.
function tokenOf(req) { return String(req.get('x-cre8-token') || req.query.token || ''); }
function fileNameOf(req) {
  const h = req.get('x-file-name');
  if (h) { try { return decodeURIComponent(h); } catch (e) { return h; } }
  return req.query.name;
}

let msgReady = null;
function ensureMessages(pool) {
  if (!msgReady) {
    msgReady = pool.query(`CREATE TABLE IF NOT EXISTS cre8_messages (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      topic TEXT NOT NULL DEFAULT '',
      contact_preference TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL,
      emailed BOOLEAN NOT NULL DEFAULT false,
      created TIMESTAMPTZ NOT NULL DEFAULT now()
    )`).catch((e) => { msgReady = null; throw e; });
  }
  return msgReady;
}

async function sendContactMail(m) {
  const rows = [['Name', m.name], ['Email', m.email], ['Phone', m.phone], ['Topic', m.topic], ['Best way to reach', m.contact_preference]].filter((r) => r[1]);
  return resend({
    to: [NOTIFY()], reply_to: m.email,
    subject: 'Cre8 Contact: ' + (m.topic || 'Message') + ' from ' + m.name,
    text: rows.map((r) => r[0] + ': ' + r[1]).join('\n') + '\n\n' + m.message + '\n\nReply to this email to answer them directly.',
    html: '<div style="font-family:Arial,sans-serif;font-size:15px;color:#111;max-width:600px">' +
      '<table style="border-collapse:collapse">' + rows.map((r) => '<tr><td style="padding:4px 12px 4px 0;color:#666">' + esc(r[0]) + '</td><td>' + esc(r[1]) + '</td></tr>').join('') + '</table>' +
      '<p style="white-space:pre-wrap;background:#f6f3ee;border-radius:8px;padding:12px 14px">' + esc(m.message) + '</p>' +
      '<p style="color:#666;font-size:13px">Reply to this email to answer them directly.</p></div>'
  });
}

function routes(app, pool, ADMIN_KEY) {
  if (!pool) return;

  app.post('/api/cre8/contact', async (req, res) => {
    const b = req.body || {};
    if (b.website) return res.json({ ok: true }); // honeypot
    const m = { name: line(b.name, 120), email: cleanEmail(b.email), phone: line(b.phone, 40), topic: line(b.topic, 60),
      contact_preference: line(b.contact_preference, 20), message: text(b.message, 3000) };
    if (!m.name) return res.status(400).json({ error: 'name', message: 'Add your name.' });
    if (!m.email) return res.status(400).json({ error: 'email', message: 'Add a valid email so we can reply.' });
    if (m.message.length < 3) return res.status(400).json({ error: 'message', message: 'Add a message.' });
    if (limited('cip:' + String(req.ip || ''), 10) || limited('cem:' + m.email, 5)) return res.status(429).json({ error: 'busy', message: 'Too many messages. Try again in an hour.' });
    let id = null, emailed = false;
    try { await ensureMessages(pool); id = (await pool.query('INSERT INTO cre8_messages (name, email, phone, topic, contact_preference, message) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [m.name, m.email, m.phone, m.topic, m.contact_preference, m.message])).rows[0].id; }
    catch (e) { console.error('cre8: contact save failed', e.message); }
    try { emailed = await sendContactMail(m); } catch (e) { console.error('cre8: contact email', e.message); }
    if (id && emailed) pool.query('UPDATE cre8_messages SET emailed = true WHERE id = $1', [id]).catch(() => {});
    if (!id && !emailed) return res.status(502).json({ error: 'failed', message: 'Could not send right now.' });
    res.json({ ok: true });
  });

  app.get('/api/admin/cre8/messages', async (req, res) => {
    if (!isAdmin(req, ADMIN_KEY)) return res.status(401).json({ error: 'unauthorized' });
    try { await ensureMessages(pool); res.json({ messages: (await pool.query('SELECT * FROM cre8_messages ORDER BY id DESC LIMIT 300')).rows }); }
    catch (e) { res.status(500).json({ error: 'failed' }); }
  });

  app.delete('/api/admin/cre8/messages/:id', async (req, res) => {
    if (!isAdmin(req, ADMIN_KEY)) return res.status(401).json({ error: 'unauthorized' });
    try { await ensureMessages(pool); await pool.query('DELETE FROM cre8_messages WHERE id = $1', [parseInt(req.params.id, 10)]); res.json({ ok: true }); }
    catch (e) { res.status(500).json({ error: 'failed' }); }
  });
  const t = setInterval(() => sweep(pool), 5 * 60 * 1000); if (t.unref) t.unref();

  // Shipping: address check and estimate for the quote form, exact rate for the admin when invoicing.
  app.post('/api/cre8/address/check', async (req, res) => {
    if (limited('addr:' + String(req.ip || ''), 120)) return res.status(429).json({ ok: false, message: 'Too many address checks. Try again in a bit.' });
    const a = ship.cleanShipTo(req.body || {});
    if (a.bad) return res.status(400).json({ ok: false, message: 'Add the street, city, 2-letter state and ZIP.' });
    res.set('Cache-Control', 'no-store');
    res.json(await ship.checkAddress(a));
  });
  app.post('/api/cre8/shipping/estimate', async (req, res) => {
    if (limited('est:' + String(req.ip || ''), 240)) return res.status(429).json({ cents: null });
    const b = req.body || {}, products = Array.isArray(b.products) ? b.products.slice(0, 16).map((p) => line(p, 80)) : [];
    res.set('Cache-Control', 'no-store');
    res.json(await ship.estimate(line(b.zip, 10), products, b.quantity, line(b.garment, 120)).catch(() => ({ cents: null })));
  });
  app.post('/api/admin/cre8/shipping/rate', async (req, res) => {
    if (!isAdmin(req, ADMIN_KEY)) return res.status(401).json({ error: 'unauthorized' });
    const b = req.body || {};
    if (!ship.enabled()) return res.json({ cents: null, message: 'USPS is not connected yet. Add the USPS app keys on Render (USPS_CLIENT_ID and USPS_CLIENT_SECRET, or the PXP_USPS ones).' });
    if (!/^\d{5}/.test(String(b.zip || '')) || !(parseFloat(b.lb) > 0)) return res.status(400).json({ cents: null, message: 'Add a ZIP and a weight in pounds.' });
    const c = await ship.exact(String(b.zip).slice(0, 5), parseFloat(b.lb), b.l, b.w, b.h);
    res.json(c == null ? { cents: null, message: 'USPS did not return a price. Try again in a minute.' } : { cents: c });
  });

  app.post('/api/cre8/quote', async (req, res) => {
    const b = req.body || {};
    if (b.website) return res.json({ ok: true, id: 0, token: 'x' }); // honeypot: bots fill hidden fields
    const email = cleanEmail(b.email), name = line(b.name, 120);
    const details = parseDetails(b);
    if (!name) return res.status(400).json({ error: 'name', message: 'Add your name.' });
    if (!email) return res.status(400).json({ error: 'email', message: 'Add a valid email so we can send your quote.' });
    if (details.idea.length < 5) return res.status(400).json({ error: 'idea', message: 'Tell us what you want to create.' });
    if (b.rights_confirmed !== 'yes' && b.rights_confirmed !== true) return res.status(400).json({ error: 'rights', message: 'Confirm you have permission to use the artwork.' });
    if (limited('ip:' + String(req.ip || ''), 12) || limited('em:' + email, 6)) return res.status(429).json({ error: 'busy', message: 'Too many requests. Try again in an hour or text us.' });
    const needBy = /^\d{4}-\d{2}-\d{2}$/.test(String(b.need_by || '')) ? b.need_by : null;
    if (details.delivery === 'Ship it to me') {
      const a = ship.cleanShipTo(b);
      if (a.bad) return res.status(400).json({ error: 'ship', message: 'Add your shipping address: street, city, 2-letter state and ZIP.' });
      const chk = await ship.checkAddress(a);
      if (!chk.ok) return res.status(400).json({ error: 'ship', message: chk.message });
      details.ship_to = Object.assign({}, chk.address, { checked: !chk.unchecked });
      const est = await ship.estimate(details.ship_to.zip, details.products, b.quantity, details.garment).catch(() => ({ cents: null }));
      details.ship_estimate_cents = est.cents; details.ship_packages = est.packages || 0; details.ship_lb = est.lb || null;
    }
    const token = crypto.randomBytes(18).toString('hex');
    try {
      await ensureTables(pool);
      const r = await pool.query(
        'INSERT INTO cre8_quotes (token, name, email, phone, organization, quantity, need_by, details) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
        [token, name, email, line(b.phone, 40), line(b.organization, 140), int(b.quantity, 1000000), needBy, details]
      );
      res.json({ ok: true, id: r.rows[0].id, token });
    } catch (e) { console.error('cre8: save failed', e.message); res.status(500).json({ error: 'failed', message: 'Could not save right now. Try again in a minute.' }); }
  });

  app.post('/api/cre8/quote/:id/file', express.raw({ type: () => true, limit: MAX_FILE }), async (req, res) => {
    try {
      await ensureTables(pool);
      const q = await loadQuote(pool, parseInt(req.params.id, 10), tokenOf(req));
      if (!q) return res.status(403).json({ error: 'forbidden' });
      if (q.completed || Date.now() - new Date(q.created).getTime() > 2 * 3600000) return res.status(409).json({ error: 'closed', message: 'This request is closed. Reply to your confirmation email with the file.' });
      const buf = req.body;
      if (!Buffer.isBuffer(buf) || !buf.length) return res.status(400).json({ error: 'empty' });
      const type = line(req.get('content-type') || 'application/octet-stream', 100).split(';')[0];
      if (!OK_TYPES.test(type)) return res.status(415).json({ error: 'type', message: 'That file type is not supported.' });
      const c = (await pool.query('SELECT count(*)::int AS n, coalesce(sum(size),0)::bigint AS t FROM cre8_files WHERE quote_id = $1', [q.id])).rows[0];
      if (c.n >= MAX_FILES) return res.status(400).json({ error: 'too_many', message: 'Max ' + MAX_FILES + ' files.' });
      if (Number(c.t) + buf.length > MAX_TOTAL) return res.status(400).json({ error: 'too_big', message: 'Total upload limit reached.' });
      const r = await pool.query('INSERT INTO cre8_files (quote_id, name, type, size, data) VALUES ($1,$2,$3,$4,$5) RETURNING id', [q.id, safeName(fileNameOf(req)), type, buf.length, buf]);
      res.json({ ok: true, fileId: r.rows[0].id });
    } catch (e) { console.error('cre8: file failed', e.message); res.status(500).json({ error: 'failed' }); }
  });

  app.post('/api/cre8/quote/:id/done', async (req, res) => {
    try {
      await ensureTables(pool);
      const q = await loadQuote(pool, parseInt(req.params.id, 10), tokenOf(req));
      if (!q) return res.status(403).json({ error: 'forbidden' });
      if (q.completed) return res.json({ ok: true, id: q.id });
      await pool.query('UPDATE cre8_quotes SET completed = true WHERE id = $1', [q.id]);
      let shop = false;
      try { shop = await sendShopAlert(pool, q); } catch (e) { console.error('cre8: alert error', e.message); }
      try { await sendCustomerConfirm(q); } catch (e) { console.error('cre8: confirm error', e.message); }
      if (shop) await pool.query('UPDATE cre8_quotes SET emailed = true WHERE id = $1', [q.id]).catch(() => {});
      res.json({ ok: true, id: q.id });
    } catch (e) { console.error('cre8: done failed', e.message); res.status(500).json({ error: 'failed' }); }
  });

  app.get('/api/admin/cre8/quotes', async (req, res) => {
    if (!isAdmin(req, ADMIN_KEY)) return res.status(401).json({ error: 'unauthorized' });
    try {
      await ensureTables(pool);
      const q = (await pool.query('SELECT id, name, email, phone, organization, quantity, need_by, details, status, notes, emailed, completed, created FROM cre8_quotes ORDER BY id DESC LIMIT 300')).rows;
      const ids = q.map((x) => x.id);
      const f = ids.length ? (await pool.query('SELECT id, quote_id, name, type, size FROM cre8_files WHERE quote_id = ANY($1) ORDER BY id', [ids])).rows : [];
      const db = (await pool.query("SELECT coalesce(sum(size),0)::bigint AS t FROM cre8_files")).rows[0];
      q.forEach((x) => { x.files = f.filter((y) => y.quote_id === x.id); });
      res.json({ quotes: q, statuses: STATUSES, storedBytes: Number(db.t) });
    } catch (e) { console.error('cre8: admin list', e.message); res.status(500).json({ error: 'failed' }); }
  });

  app.get('/api/admin/cre8/file/:fileId', async (req, res) => {
    if (!isAdmin(req, ADMIN_KEY)) return res.status(401).json({ error: 'unauthorized' });
    try {
      await ensureTables(pool);
      const r = (await pool.query('SELECT name, type, data FROM cre8_files WHERE id = $1', [parseInt(req.params.fileId, 10)])).rows[0];
      if (!r) return res.status(404).json({ error: 'not_found' });
      res.set('Content-Type', r.type || 'application/octet-stream');
      res.set('Content-Disposition', (req.query.dl ? 'attachment' : 'inline') + '; filename="' + r.name.replace(/"/g, '') + '"');
      res.set('X-Content-Type-Options', 'nosniff');
      res.set('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'");
      res.send(Buffer.from(r.data));
    } catch (e) { res.status(500).json({ error: 'failed' }); }
  });

  app.post('/api/admin/cre8/quotes/:id', async (req, res) => {
    if (!isAdmin(req, ADMIN_KEY)) return res.status(401).json({ error: 'unauthorized' });
    const b = req.body || {}, sets = [], vals = [];
    if (b.status != null) { if (!STATUSES.includes(b.status)) return res.status(400).json({ error: 'bad_status' }); vals.push(b.status); sets.push('status = $' + vals.length); }
    if (b.notes != null) { vals.push(text(b.notes, 4000)); sets.push('notes = $' + vals.length); }
    if (!sets.length) return res.status(400).json({ error: 'nothing' });
    vals.push(parseInt(req.params.id, 10));
    try { await ensureTables(pool); await pool.query('UPDATE cre8_quotes SET ' + sets.join(', ') + ' WHERE id = $' + vals.length, vals); res.json({ ok: true }); }
    catch (e) { res.status(500).json({ error: 'failed' }); }
  });

  // Send the customer a "started" or "ready" email and move the quote's status to match
  app.post('/api/admin/cre8/quotes/:id/notify', async (req, res) => {
    if (!isAdmin(req, ADMIN_KEY)) return res.status(401).json({ error: 'unauthorized' });
    const b = req.body || {}, kind = b.kind === 'started' ? 'started' : b.kind === 'ready' ? 'ready' : null;
    if (!kind) return res.status(400).json({ error: 'bad_kind' });
    try {
      await ensureTables(pool);
      const q = (await pool.query('SELECT * FROM cre8_quotes WHERE id = $1', [parseInt(req.params.id, 10)])).rows[0];
      if (!q) return res.status(404).json({ error: 'not_found' });
      if (!q.email) return res.status(400).json({ error: 'no_email' });
      const mail = !!b.mail, tracking = line(b.tracking, 60);
      if (!(await sendStatusEmail(q, kind, mail, tracking))) return res.status(502).json({ error: 'email_failed' });
      const sent = Object.assign({}, (q.details || {}).notified, { [kind]: new Date().toISOString() });
      if (kind === 'ready') sent.ready_by = mail ? 'mail' : 'pickup';
      const pay = (q.details || {}).payment || {};
      if (kind === 'ready' && pay.deposit_paid && !pay.final_paid && pay.total_cents) {
        await pool.query("UPDATE cre8_quotes SET details = jsonb_set(details, '{payment}', $1::jsonb) WHERE id = $2", [JSON.stringify(Object.assign({}, pay, { final_sent: new Date().toISOString() })), q.id]);
      }
      await pool.query("UPDATE cre8_quotes SET status = $1, details = jsonb_set(details, '{notified}', $2::jsonb) WHERE id = $3",
        [kind === 'started' ? 'in production' : 'ready', JSON.stringify(sent), q.id]);
      res.json({ ok: true, notified: sent });
    } catch (e) { console.error('cre8: notify failed', e.message); res.status(500).json({ error: 'failed' }); }
  });

  app.delete('/api/admin/cre8/finished', async (req, res) => {
    if (!isAdmin(req, ADMIN_KEY)) return res.status(401).json({ error: 'unauthorized' });
    try {
      await ensureTables(pool);
      const f = (await pool.query("SELECT coalesce(sum(f.size),0)::bigint AS t FROM cre8_files f JOIN cre8_quotes q ON q.id = f.quote_id WHERE q.status IN ('done','lost')")).rows[0];
      const r = await pool.query("DELETE FROM cre8_quotes WHERE status IN ('done','lost') RETURNING id");
      res.json({ ok: true, deleted: r.rowCount, freedBytes: Number(f.t) });
    } catch (e) { console.error('cre8: clear finished', e.message); res.status(500).json({ error: 'failed' }); }
  });

  app.delete('/api/admin/cre8/quotes/:id', async (req, res) => {
    if (!isAdmin(req, ADMIN_KEY)) return res.status(401).json({ error: 'unauthorized' });
    try { await ensureTables(pool); await pool.query('DELETE FROM cre8_quotes WHERE id = $1', [parseInt(req.params.id, 10)]); res.json({ ok: true }); }
    catch (e) { res.status(500).json({ error: 'failed' }); }
  });
}

module.exports = { routes, ensureTables, resend };
