// Can't Wait to Cre8: website client onboarding portal.
// Keith creates a client in HQ (CLIENTS tab) with their package. The client gets one private link that walks them from
// signed agreement and deposit to launch: sign the Website Service Agreement, pay the 50% deposit (Stripe), answer the
// intake questions, upload logo and photos, give account access, review the design preview (2 rounds included), pay
// the final 50% at launch, then message Cre8 any time.
//
// Public (secret link, never indexed):
//   GET  /onboard/:id/:token                        the portal page (views/cre8-onboard.html)
//   GET  /api/cre8/onboard/:id/:token               portal data (confirms a returning Stripe payment)
//   POST /api/cre8/onboard/:id/:token/sign          { name, title, email, consent: true } signs the service agreement
//   POST /api/cre8/onboard/:id/:token/pay           { which: 'deposit'|'final' } -> { url } Stripe Checkout or the saved pay link
//   POST /api/cre8/onboard/:id/:token/intake        { answers, submit } saves answers (submit=true sends them to Keith)
//   POST /api/cre8/onboard/:id/:token/check         { key, done } client ticks an access item
//   POST /api/cre8/onboard/:id/:token/file?kind=&name=   raw file body (image or PDF, 10 MB max, 40 files max)
//   POST /api/cre8/onboard/:id/:token/feedback      { action: 'approve'|'changes', notes }
//   POST /api/cre8/onboard/:id/:token/message       { body }
//   POST /api/cre8/onboard/stripe-webhook           checkout.session.completed (signature checked)
// Admin (x-admin-key):
//   GET    /api/admin/cre8/clients                  all clients (no file bytes)
//   POST   /api/admin/cre8/clients                  create { client_name, business, email, phone, package, care, addons, extra_pages, founding, website_cents? }
//   PATCH  /api/admin/cre8/clients/:id              { stage, preview_url, live_url, agreement_url, deposit_link, final_link, notes, confirm: {key: bool},
//                                                     mark_paid: 'deposit'|'final', final_ready: true, email_client: true }
//   POST   /api/admin/cre8/clients/:id/message      { body } reply to the client (emails them)
//   POST   /api/admin/cre8/clients/:id/welcome      emails the portal link
//   GET    /api/admin/cre8/clients/:id/files/:fid   download one upload
//   DELETE /api/admin/cre8/clients/:id
// Env: CRE8_STRIPE_SECRET_KEY (sk_ or rk_, test or live), CRE8_STRIPE_WEBHOOK_SECRET (whsec_). Without a Stripe key,
// Keith pastes a Stripe payment link per client (deposit_link / final_link) and marks it paid in HQ.
// The agreement text is saved with each client when they sign, with a SHA-256 hash, time, IP and browser.
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const express = require('express');
const { resend } = require('./cre8');

const SITE = 'https://cantwaittocre8.com';
const VERSION = '2026-12-15';
const NOTIFY = () => String(process.env.CRE8_NOTIFY || 'ksimmonds@cantwaittocre8.com').trim();
const STRIPE_KEY = () => String(process.env.CRE8_STRIPE_SECRET_KEY || '').trim();
const MAX_FILE = 10 * 1048576, MAX_FILES = 40;

// Prices and inclusions match cantwaittocre8.com/websites. Cents. founding = first 5 clients.
const PACKAGES = {
  launch: { name: 'Launch Site', standard: 150000, founding: 95000, pages: 3, timeline: 'about 2 weeks',
    includes: ['Up to 3 pages', 'Mobile-first custom design', 'Contact form to your inbox', 'Google reviews and map', 'Set up so Google can find and list every page', 'Domain connected without breaking your email'] },
  growth: { name: 'Growth Site', standard: 320000, founding: 200000, pages: 6, timeline: '3 to 4 weeks',
    includes: ['Up to 6 pages', 'Everything in Launch', 'Quote or booking form with file uploads', 'Your own admin dashboard for leads', 'One interactive feature (calculator, showcase or gallery filters)', 'Page slide transitions and scroll effects', 'Google search setup, with a 30-day report'] },
  signature: { name: 'Signature Build', standard: 550000, founding: 350000, pages: null, timeline: 'quoted after discovery',
    includes: ['Everything in Growth', 'Custom tools (like our mockup builder)', 'Online payments or ordering', 'Client or member areas', 'Priority build slot'] }
};
const CARE = {
  essential: { name: 'Essential Care', standard: 5900, founding: 3900, desc: 'Monitoring, backups, security fixes, 30 min of edits a month, reply within 2 business days' },
  plus: { name: 'Plus Care', standard: 14900, founding: 9500, desc: 'Everything in Essential, 2 hours of edits, monthly leads and traffic report, reply within 1 business day' },
  partner: { name: 'Partner Care', standard: 29900, founding: 18900, desc: 'Everything in Plus, 4 hours of edits, one new section each quarter, same-day reply on weekdays' },
  local: { name: 'Local Search (includes Plus Care)', standard: 45000, founding: 45000, desc: 'Monthly Google profile, review and new-page work with a Search Report every month. 3 month minimum. No ranking is guaranteed.' },
  none: { name: 'No care plan', standard: 0, founding: 0, desc: 'Site handed over at launch. Fixes and edits after launch are $85/hour, 1 hour minimum.' }
};
const ADDONS = {
  logo: { name: 'Logo refresh', standard: 20000, founding: 12500 },
  copy: { name: 'Copywriting', standard: 25000, founding: 15000 },
  photos: { name: 'Photo cleanup (up to 20)', standard: 15000, founding: 9500 },
  payments: { name: 'Online payments (Stripe or Square)', standard: 45000, founding: 29500 },
  page: { name: 'Extra page', standard: 25000, founding: 15000 }
};
// What the client gives Cre8. Each item: client ticks it, Keith confirms it.
const ACCESS_ITEMS = [
  ['agreement', 'Sign the account access agreement', 'Keith sends this link. It lists exactly which accounts we touch and protects your passwords.'],
  ['domain', 'Give us delegate access to your domain', 'GoDaddy: Account Settings, Delegate Access, invite ksimmonds@cantwaittocre8.com with "Products & Domains" access. Other registrars have the same setting. Never send your password.'],
  ['gbp', 'Add us as a Manager on your Google Business Profile', 'Google Business Profile, Menu, Business Profile settings, Managers, Add, ksimmonds@cantwaittocre8.com, Manager.'],
  ['hosting', 'Hosting account in your name', 'We set this up together on a short call so the site, and the bill, stay yours.'],
  ['email', 'Tell us who runs your business email', 'Google Workspace, Microsoft 365, GoDaddy email or other. We protect those settings when we connect your domain.'],
  ['social', 'Share your social links', 'Instagram, Facebook, TikTok or others, so the site links to them.']
];
const STAGES = ['Agreement and deposit', 'Your answers and files', 'Design preview', 'Build and test', 'Launch', 'Live'];
// Intake questions: [key, label, help, kind] kind: line | text
const INTAKE = [
  ['The basics', [
    ['biz_name', 'Business name as customers should see it', '', 'line'],
    ['one_liner', 'What you do, in one sentence', 'Example: Custom shirts and laser engraved gifts in Leonardo, made fast.', 'line'],
    ['address', 'Address (or "service area only")', '', 'line'],
    ['phone', 'Phone number for the site', '', 'line'],
    ['lead_email', 'Email where leads should go', '', 'line'],
    ['hours', 'Hours', 'Example: Mon to Fri 9 to 5, Sat 10 to 2, closed Sunday', 'line'],
    ['area', 'Towns or areas you serve', '', 'line']
  ]],
  ['Your customers', [
    ['best_customers', 'Who are your best customers?', 'Age, type of business, what they usually need.', 'text'],
    ['why_you', 'The top 3 reasons people pick you over others', '', 'text'],
    ['questions', 'Questions customers ask you most', 'One per line. These become the answers Google and AI search pull from.', 'text'],
    ['main_action', 'The one thing a visitor should do', 'Call, text, book, request a quote, order online, visit the shop...', 'line'],
    ['success', 'What would make this site a win in 90 days?', '', 'text']
  ]],
  ['Services and prices', [
    ['services', 'List your services', 'One per line: name, a short description, starting price if you show prices.', 'text']
  ]],
  ['Look and feel', [
    ['colors', 'Brand colors, if you have them', 'Hex codes or just "red and black".', 'line'],
    ['likes', '2 or 3 websites you like, and what you like about each', '', 'text'],
    ['vibe', '3 words that describe your brand', '', 'line'],
    ['avoid', 'Anything you do not want on the site', '', 'text']
  ]],
  ['Your story and proof', [
    ['story', 'Why did you start this business?', 'A few honest sentences is plenty. We shape it.', 'text'],
    ['team', 'Who is on the team? (names and roles)', '', 'text'],
    ['reviews', 'Link to your Google reviews, or paste testimonials you have permission to use', '', 'text'],
    ['socials', 'Social media links', '', 'text']
  ]],
  ['Tech', [
    ['current_site', 'Current website, if any', '', 'line'],
    ['domain', 'Your domain name and where it was bought', 'Example: mybusiness.com at GoDaddy', 'line'],
    ['extras', 'Anything else the site must do', 'Bookings, menus, online ordering, a members area...', 'text']
  ]]
];

const line = (s, n) => String(s == null ? '' : s).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const text = (s, n) => String(s == null ? '' : s).replace(/\r\n/g, '\n').trim().slice(0, n);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cleanEmail = (e) => { const s = String(e || '').trim().toLowerCase().slice(0, 200); return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : ''; };
const cleanUrl = (u) => { const s = String(u || '').trim().slice(0, 500); return /^https:\/\/[^\s"'<>]+$/i.test(s) ? s : ''; };
const money = (c) => '$' + (Math.round(c) / 100).toLocaleString('en-US', { minimumFractionDigits: c % 100 ? 2 : 0, maximumFractionDigits: 2 });

// ---------- pricing ----------
function quote(c) {
  const tier = c.founding ? 'founding' : 'standard';
  const pkg = PACKAGES[c.package] || PACKAGES.launch;
  const website = c.website_cents != null ? c.website_cents : pkg[tier];
  const adds = [];
  (c.addons || []).forEach((k) => { if (ADDONS[k] && k !== 'page') adds.push({ key: k, name: ADDONS[k].name, cents: ADDONS[k][tier] }); });
  const ep = Math.max(0, Math.min(30, parseInt(c.extra_pages, 10) || 0));
  if (ep) adds.push({ key: 'page', name: ep + ' extra page' + (ep > 1 ? 's' : ''), cents: ADDONS.page[tier] * ep });
  const upfront = website + adds.reduce((s, a) => s + a.cents, 0);
  const deposit = Math.round(upfront / 2);
  const care = CARE[c.care] || CARE.none;
  return { package: pkg.name, packageKey: c.package, includes: pkg.includes, timeline: pkg.timeline, pages: pkg.pages, website, standardWebsite: pkg.standard,
    founding: !!c.founding, addons: adds, upfront, deposit, final: upfront - deposit, care: { key: c.care, name: care.name, desc: care.desc, monthly: care[tier] } };
}

// ---------- the service agreement ----------
function agreementSections(c) {
  const q = quote(c), who = c.business || c.client_name;
  const scope = [q.package + ' for ' + money(q.website) + (q.founding ? ' (founding client price)' : '')].concat(q.includes)
    .concat(q.addons.map((a) => a.name + ': ' + money(a.cents)));
  return [
    ['Parties', `This Website Service Agreement is between Can't Wait to Cre8, 37 Center Ave, Leonardo, New Jersey 07737 ("Cre8"), and ${who} ("Client"), signed by the person named below.`],
    ['1. What Cre8 will build', 'Cre8 will design, build, test and launch Client\'s website as described here:', scope],
    ['2. Price and payment', `The total for the build is ${money(q.upfront)}. Client pays 50% (${money(q.deposit)}) to start, and the remaining 50% (${money(q.final)}) when the finished site is approved and before it goes live on Client's domain. Payments are made by card through Stripe. Hosting, the domain name and any paid third-party services are billed to Client directly by those providers.`],
    ['3. Timeline', `The expected timeline is ${q.timeline} from the day Cre8 has the deposit, Client's answers, logo and photos, and the account access in this portal. Time Client takes to send content, give feedback or grant access is added to the timeline.`],
    ['4. Design preview and changes', 'Cre8 will show Client a design preview of the home page before building the rest. Two rounds of changes to the design are included. Further rounds, or changes to pages already approved, are billed at $85 per hour with Client\'s approval first.'],
    ['5. Client responsibilities', 'Client will provide accurate business information, content and images Client has the right to use, and the account access listed in this portal. Client is responsible for the accuracy of prices, claims, licenses and legal notices on the site. If Client does not respond for 30 days, Cre8 may pause the project; restarting is scheduled around Cre8\'s other work.'],
    ['6. Care plan', q.care.monthly ? `Client chose ${q.care.name} at ${money(q.care.monthly)} per month: ${q.care.desc}. The first month after launch is free. After that it is billed monthly and continues until either party gives 30 days' written notice.${q.founding ? ' The founding rate is kept for the first 12 months.' : ''}` : 'Client chose no care plan. Cre8 hands the site over at launch. Fixes and edits after launch are $85 per hour, 1 hour minimum.'],
    ['7. Ownership', 'When the final payment is made, Client owns the website\'s design, pages and content made for Client, and every account is in Client\'s name. Cre8 keeps ownership of its general tools, code libraries and know-how, and gives Client a permanent license to use them as part of the site. Cre8 may show the finished site in its portfolio unless Client asks it not to in writing.'],
    ['8. Cancellation', 'Either party may cancel in writing. The deposit pays for planning and design work and is not refundable once the design preview has been started. If Client cancels after the design is approved, work completed up to that point is billed at $85 per hour, up to the full price, less payments already made.'],
    ['9. Search results', 'Cre8 builds every site so search engines can read it. No one can guarantee a ranking, a number of visitors or sales, and Cre8 does not.'],
    ['10. Liability', 'Cre8 is not responsible for outages, policy changes or security failures of third-party services, or for changes made by Client or others Client gives access to. Except for gross negligence or willful misconduct, Cre8\'s total liability is limited to the amount Client paid Cre8 under this Agreement.'],
    ['11. Electronic signature and law', 'The parties agree to sign electronically. Client\'s typed name and confirmation below have the same effect as a handwritten signature under the federal E-SIGN Act and the New Jersey Uniform Electronic Transactions Act. This Agreement is governed by New Jersey law and works together with the Client Access Authorization for account access.']
  ];
}
const canonical = (secs) => secs.map((s) => s[0] + '\n' + s[1] + (Array.isArray(s[2]) ? '\n' + s[2].map((i) => '- ' + i).join('\n') : '')).join('\n\n') + '\n\nVersion ' + VERSION;

// ---------- storage ----------
let ready = null;
function ensure(pool) {
  if (!ready) {
    ready = (async () => {
      await pool.query(`CREATE TABLE IF NOT EXISTS cre8_clients (
        id SERIAL PRIMARY KEY, token TEXT NOT NULL, created TIMESTAMPTZ NOT NULL DEFAULT now(), updated TIMESTAMPTZ NOT NULL DEFAULT now(),
        client_name TEXT NOT NULL, business TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '',
        package TEXT NOT NULL DEFAULT 'launch', care TEXT NOT NULL DEFAULT 'essential', addons JSONB NOT NULL DEFAULT '[]', extra_pages INT NOT NULL DEFAULT 0,
        founding BOOLEAN NOT NULL DEFAULT true, website_cents INT,
        stage INT NOT NULL DEFAULT 0, viewed TIMESTAMPTZ,
        signed TIMESTAMPTZ, signer_name TEXT, signer_title TEXT, signer_email TEXT, agreement JSONB, text_hash TEXT, ip TEXT, user_agent TEXT,
        deposit_paid TIMESTAMPTZ, final_paid TIMESTAMPTZ, final_ready BOOLEAN NOT NULL DEFAULT false,
        deposit_session TEXT, final_session TEXT, deposit_link TEXT NOT NULL DEFAULT '', final_link TEXT NOT NULL DEFAULT '',
        intake JSONB NOT NULL DEFAULT '{}', intake_submitted TIMESTAMPTZ,
        checks JSONB NOT NULL DEFAULT '{}', confirmed JSONB NOT NULL DEFAULT '{}',
        agreement_url TEXT NOT NULL DEFAULT '', preview_url TEXT NOT NULL DEFAULT '', live_url TEXT NOT NULL DEFAULT '',
        rounds_used INT NOT NULL DEFAULT 0, design_approved TIMESTAMPTZ, feedback JSONB NOT NULL DEFAULT '[]',
        notes TEXT NOT NULL DEFAULT ''
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS cre8_client_files (
        id SERIAL PRIMARY KEY, client_id INT NOT NULL REFERENCES cre8_clients(id) ON DELETE CASCADE,
        kind TEXT NOT NULL DEFAULT 'photo', name TEXT NOT NULL DEFAULT '', type TEXT NOT NULL DEFAULT '', size INT NOT NULL DEFAULT 0,
        data BYTEA NOT NULL, created TIMESTAMPTZ NOT NULL DEFAULT now())`);
      await pool.query(`CREATE TABLE IF NOT EXISTS cre8_client_msgs (
        id SERIAL PRIMARY KEY, client_id INT NOT NULL REFERENCES cre8_clients(id) ON DELETE CASCADE,
        who TEXT NOT NULL, body TEXT NOT NULL, created TIMESTAMPTZ NOT NULL DEFAULT now())`);
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}
async function load(pool, id, token) {
  await ensure(pool);
  const r = (await pool.query('SELECT * FROM cre8_clients WHERE id = $1', [parseInt(id, 10) || 0])).rows[0];
  if (!r || String(token || '').length !== 32) return null;
  const a = Buffer.from(r.token), b = Buffer.from(String(token));
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? r : null;
}
const linkOf = (c) => SITE + '/onboard/' + c.id + '/' + c.token;
const first = (n) => String(n || '').trim().split(/\s+/)[0] || 'there';

// The stage the client is really in (Keith can push it forward; facts pull it forward too)
function stageOf(c) {
  let s = c.stage || 0;
  if (s < 1 && c.signed && c.deposit_paid) s = 1;
  if (s < 2 && c.preview_url) s = 2;
  if (s < 3 && c.design_approved) s = 3;
  if (s < 4 && c.final_ready) s = 4;
  if (c.final_paid && c.live_url) s = 5;
  return Math.min(s, 5);
}

async function publicView(pool, c) {
  const files = (await pool.query('SELECT id, kind, name, type, size, created FROM cre8_client_files WHERE client_id = $1 ORDER BY id', [c.id])).rows;
  const msgs = (await pool.query('SELECT who, body, created FROM cre8_client_msgs WHERE client_id = $1 ORDER BY id', [c.id])).rows;
  return {
    id: c.id, client_name: c.client_name, business: c.business, email: c.email, stage: stageOf(c), stages: STAGES,
    quote: quote(c), agreement: { version: VERSION, sections: c.signed && c.agreement ? c.agreement : agreementSections(c), signed: c.signed, signer_name: c.signer_name, signer_title: c.signer_title },
    paid: { deposit: c.deposit_paid, final: c.final_paid }, final_ready: c.final_ready, payOnline: !!STRIPE_KEY() && !/^pk_/.test(STRIPE_KEY()),
    hasLink: { deposit: !!c.deposit_link, final: !!c.final_link },
    intake: c.intake || {}, intake_submitted: c.intake_submitted, questions: INTAKE,
    access: ACCESS_ITEMS.map(([k, t, h]) => ({ key: k, title: t, help: h, done: !!(c.checks || {})[k], confirmed: !!(c.confirmed || {})[k] })),
    agreement_url: c.agreement_url, preview_url: c.preview_url, live_url: c.live_url,
    rounds_used: c.rounds_used, rounds_included: 2, design_approved: c.design_approved, feedback: c.feedback || [],
    files: files.map((f) => ({ id: f.id, kind: f.kind, name: f.name, size: f.size, created: f.created })), maxFiles: MAX_FILES, maxMB: MAX_FILE / 1048576,
    messages: msgs
  };
}

// ---------- Stripe ----------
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
  const r = await fetch('https://api.stripe.com/v1/' + p + (method === 'GET' && body ? '?' + body : ''),
    { method, headers: { Authorization: 'Bearer ' + STRIPE_KEY(), 'Content-Type': 'application/x-www-form-urlencoded' }, body: method === 'GET' ? undefined : body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || 'Stripe error ' + r.status);
  return j;
}
function verifyStripe(raw, header, secret) {
  if (!raw || !header || !secret) return false;
  let t = null; const sigs = [];
  String(header).split(',').forEach((p) => { const [k, v] = p.trim().split('='); if (k === 't') t = parseInt(v, 10); if (k === 'v1') sigs.push(v); });
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const expected = crypto.createHmac('sha256', secret).update(t + '.' + raw.toString('utf8')).digest('hex');
  return sigs.some((s) => s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
}
async function markPaid(pool, id, which, via) {
  const col = which === 'final' ? 'final_paid' : 'deposit_paid';
  const r = await pool.query(`UPDATE cre8_clients SET ${col} = now(), updated = now() WHERE id = $1 AND ${col} IS NULL RETURNING *`, [id]);
  const c = r.rows[0];
  if (!c) return;
  const q = quote(c), amt = which === 'final' ? q.final : q.deposit, who = c.business || c.client_name;
  await mail({ to: [NOTIFY()], subject: (which === 'final' ? 'Final payment' : 'Deposit') + ' paid: ' + who + ' (' + money(amt) + ')',
    html: box('Hi Keith,', [esc(who) + ' paid the ' + (which === 'final' ? 'final 50%' : '50% deposit') + ' of ' + money(amt) + (via ? ' (' + esc(via) + ')' : '') + '.',
      which === 'final' ? 'Switch the domain over and mark the site live in HQ.' : 'Their intake questions and uploads are unlocked in the portal.'], linkOf(c), 'Open their portal') });
  if (c.email) await mail({ to: [c.email], reply_to: NOTIFY(), subject: 'Payment received, thank you',
    html: box('Hi ' + esc(first(c.client_name)) + ',', ['We received your ' + (which === 'final' ? 'final payment' : 'deposit') + ' of ' + money(amt) + '. A receipt from Stripe is on its way.',
      which === 'final' ? 'Next we connect your domain and take the site live. We will tell you the moment it is up.' : 'Next step: answer the questions in your portal and upload your logo and photos. The sooner those are in, the sooner you see your design.'], linkOf(c), 'Open your portal') });
}

// ---------- email ----------
function box(greet, paras, url, label) {
  return '<div style="font-family:Arial,sans-serif;font-size:15px;color:#111;max-width:560px"><p>' + greet + '</p>' + paras.map((p) => '<p>' + p + '</p>').join('') +
    (url ? '<p><a href="' + url + '" style="display:inline-block;background:#ff3d7f;color:#fff;padding:11px 18px;border-radius:999px;text-decoration:none;font-weight:700">' + esc(label || 'Open') + '</a></p>' : '') +
    '<p style="color:#666;font-size:13px">Can\'t Wait to Cre8, 37 Center Ave, Leonardo, NJ. Call or text 732-720-9211.</p></div>';
}
const mail = (p) => resend(p).catch(() => false);
const toKeith = (c, subject, paras) => mail({ to: [NOTIFY()], subject: subject + ': ' + (c.business || c.client_name), html: box('Hi Keith,', paras, linkOf(c), 'Open their portal') });

const hits = new Map();
function limited(key, max) {
  const now = Date.now(), h = (hits.get(key) || []).filter((t) => now - t < 3600000);
  h.push(now); hits.set(key, h); if (hits.size > 5000) hits.clear();
  return h.length > max;
}

function routes(app, pool, ADMIN_KEY) {
  if (!pool) return;
  const isAdmin = (req) => !!ADMIN_KEY && req.get('x-admin-key') === ADMIN_KEY;
  const gone = (res) => res.status(404).json({ error: 'missing', message: 'This portal link is not valid. Ask Cre8 for a new one.' });
  const page = (res, file) => { res.set('X-Robots-Tag', 'noindex, nofollow'); res.set('Cache-Control', 'no-store'); res.set('Referrer-Policy', 'no-referrer'); res.type('html').send(fs.readFileSync(path.join(__dirname, 'views', file), 'utf8')); };

  app.get('/onboard/:id/:token', (req, res) => page(res, 'cre8-onboard.html'));
  app.get('/cre8-clients-admin', (req, res) => page(res, 'cre8-onboard-admin.html'));

  // portal data; confirms a payment when the client comes back from Stripe before the webhook lands
  app.get('/api/cre8/onboard/:id/:token', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      let c = await load(pool, req.params.id, req.params.token);
      if (!c) return gone(res);
      if (!c.viewed) pool.query('UPDATE cre8_clients SET viewed = now() WHERE id = $1', [c.id]).catch(() => {});
      if (STRIPE_KEY()) {
        for (const which of ['deposit', 'final']) {
          const sid = c[which + '_session'];
          if (sid && !c[which + '_paid']) {
            try { const s = await stripe('GET', 'checkout/sessions/' + encodeURIComponent(sid)); if (s.payment_status === 'paid') await markPaid(pool, c.id, which, 'Stripe'); } catch (e) { /* the webhook will catch it */ }
          }
        }
        c = await load(pool, req.params.id, req.params.token);
      }
      res.json(await publicView(pool, c));
    } catch (e) { console.error('cre8onboard: load', e.message); res.status(500).json({ error: 'failed', message: 'Could not load right now. Refresh in a minute.' }); }
  });

  app.post('/api/cre8/onboard/:id/:token/sign', async (req, res) => {
    try {
      const c = await load(pool, req.params.id, req.params.token);
      if (!c) return gone(res);
      if (c.signed) return res.json({ ok: true, already: true });
      const b = req.body || {}, name = line(b.name, 120), title = line(b.title, 120), email = cleanEmail(b.email);
      if (name.length < 3 || b.consent !== true) return res.status(400).json({ message: 'Type your full name and tick the box to sign.' });
      const secs = agreementSections(c), hash = crypto.createHash('sha256').update(canonical(secs)).digest('hex');
      await pool.query(`UPDATE cre8_clients SET signed = now(), signer_name = $2, signer_title = $3, signer_email = $4, agreement = $5, text_hash = $6, ip = $7, user_agent = $8,
        email = CASE WHEN email = '' THEN $4 ELSE email END, updated = now() WHERE id = $1`,
        [c.id, name, title, email || c.email, JSON.stringify(secs), hash, line(req.ip, 80), line(req.get('user-agent'), 300)]);
      toKeith(c, 'Service agreement signed', [esc(name) + (title ? ', ' + esc(title) : '') + ' signed the Website Service Agreement (' + esc(quote(c).package) + ', ' + money(quote(c).upfront) + ').', 'Signature hash ' + hash.slice(0, 16) + '...']);
      res.json({ ok: true });
    } catch (e) { console.error('cre8onboard: sign', e.message); res.status(500).json({ message: 'Could not save your signature. Try again.' }); }
  });

  app.post('/api/cre8/onboard/:id/:token/pay', async (req, res) => {
    try {
      const c = await load(pool, req.params.id, req.params.token);
      if (!c) return gone(res);
      const which = (req.body || {}).which === 'final' ? 'final' : 'deposit';
      if (!c.signed) return res.status(400).json({ message: 'Sign the agreement first.' });
      if (c[which + '_paid']) return res.status(400).json({ message: 'That payment is already done. Thank you.' });
      if (which === 'final' && !c.final_ready) return res.status(400).json({ message: 'The final payment opens when your finished site is ready for launch.' });
      const q = quote(c), amount = which === 'final' ? q.final : q.deposit;
      if (STRIPE_KEY() && !/^pk_/.test(STRIPE_KEY())) {
        const back = linkOf(c);
        const s = await stripe('POST', 'checkout/sessions', {
          mode: 'payment', success_url: back + '?paid=' + which, cancel_url: back,
          customer_email: c.email || c.signer_email || undefined, client_reference_id: 'cre8client-' + c.id,
          metadata: { cre8_client: String(c.id), which },
          payment_intent_data: { description: (which === 'final' ? 'Final 50%: ' : 'Deposit 50%: ') + q.package + ', ' + (c.business || c.client_name), metadata: { cre8_client: String(c.id), which } },
          line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: amount, product_data: { name: q.package + (which === 'final' ? ' (final 50% at launch)' : ' (50% deposit)'), description: c.business || c.client_name } } }]
        });
        await pool.query(`UPDATE cre8_clients SET ${which}_session = $2, updated = now() WHERE id = $1`, [c.id, s.id]);
        return res.json({ url: s.url });
      }
      const link = which === 'final' ? c.final_link : c.deposit_link;
      if (link) return res.json({ url: link });
      res.status(400).json({ message: 'Online payment for this step is not set up yet. Keith will text you a payment link.' });
    } catch (e) { console.error('cre8onboard: pay', e.message); res.status(500).json({ message: 'Payment could not start. Try again, or text 732-720-9211.' }); }
  });

  app.post('/api/cre8/onboard/stripe-webhook', async (req, res) => {
    if (!verifyStripe(req.rawBody, req.get('stripe-signature'), process.env.CRE8_STRIPE_WEBHOOK_SECRET)) return res.status(400).send('bad signature');
    try {
      const ev = req.body || {};
      if (ev.type === 'checkout.session.completed') {
        const s = ev.data && ev.data.object, m = (s && s.metadata) || {};
        if (m.cre8_client && s.payment_status === 'paid') await markPaid(pool, parseInt(m.cre8_client, 10), m.which === 'final' ? 'final' : 'deposit', 'Stripe');
        // print-shop quote deposits and final payments (cre8pay.js) share this webhook
        if (m.cre8_quote && s.payment_status === 'paid') await require('./cre8pay').markQuotePaid(pool, parseInt(m.cre8_quote, 10), m.which === 'final' ? 'final' : 'deposit', s.id);
      }
      res.json({ received: true });
    } catch (e) { console.error('cre8onboard: webhook', e.message); res.status(500).send('retry'); }
  });

  app.post('/api/cre8/onboard/:id/:token/intake', async (req, res) => {
    try {
      const c = await load(pool, req.params.id, req.params.token);
      if (!c) return gone(res);
      if (limited('in:' + c.id, 300)) return res.status(429).json({ message: 'Saving too fast. Wait a minute.' });
      const a = (req.body || {}).answers || {}, out = {};
      INTAKE.forEach(([, qs]) => qs.forEach(([k, , , kind]) => { if (a[k] != null) out[k] = kind === 'line' ? line(a[k], 300) : text(a[k], 4000); }));
      const submit = (req.body || {}).submit === true;
      await pool.query(`UPDATE cre8_clients SET intake = intake || $2::jsonb, intake_submitted = CASE WHEN $3 THEN now() ELSE intake_submitted END, updated = now() WHERE id = $1`,
        [c.id, JSON.stringify(out), submit]);
      if (submit) toKeith(c, 'Intake answers in', ['They submitted their intake answers. Read them in HQ, Clients.']);
      res.json({ ok: true, saved: new Date().toISOString() });
    } catch (e) { console.error('cre8onboard: intake', e.message); res.status(500).json({ message: 'Could not save. Your answers are still on this page; try again.' }); }
  });

  app.post('/api/cre8/onboard/:id/:token/check', async (req, res) => {
    try {
      const c = await load(pool, req.params.id, req.params.token);
      if (!c) return gone(res);
      const k = String((req.body || {}).key || '');
      if (!ACCESS_ITEMS.some((i) => i[0] === k)) return res.status(400).json({ message: 'Unknown item' });
      const done = (req.body || {}).done === true;
      await pool.query('UPDATE cre8_clients SET checks = checks || $2::jsonb, updated = now() WHERE id = $1', [c.id, JSON.stringify({ [k]: done ? new Date().toISOString() : null })]);
      if (done) toKeith(c, 'Access item done', ['They marked "' + esc(ACCESS_ITEMS.find((i) => i[0] === k)[1]) + '" as done. Confirm it in HQ.']);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ message: 'Could not save. Try again.' }); }
  });

  app.post('/api/cre8/onboard/:id/:token/file', express.raw({ type: () => true, limit: MAX_FILE }), async (req, res) => {
    try {
      const c = await load(pool, req.params.id, req.params.token);
      if (!c) return gone(res);
      if (limited('up:' + c.id, 80)) return res.status(429).json({ message: 'Too many uploads this hour. Try again later.' });
      const type = String(req.get('content-type') || '').toLowerCase();
      if (!/^image\/(png|jpe?g|webp|gif|svg\+xml|heic|heif)$|^application\/pdf$/.test(type)) return res.status(400).json({ message: 'Images or PDFs only.' });
      const buf = req.body;
      if (!Buffer.isBuffer(buf) || !buf.length) return res.status(400).json({ message: 'That file was empty.' });
      const n = (await pool.query('SELECT count(*)::int AS n FROM cre8_client_files WHERE client_id = $1', [c.id])).rows[0].n;
      if (n >= MAX_FILES) return res.status(400).json({ message: 'That is the ' + MAX_FILES + ' file limit. Text us for a shared folder.' });
      const kind = ['logo', 'photo', 'other'].includes(req.query.kind) ? req.query.kind : 'photo';
      const r = await pool.query('INSERT INTO cre8_client_files (client_id, kind, name, type, size, data) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, kind, name, size, created',
        [c.id, kind, line(req.query.name, 160) || kind, type, buf.length, buf]);
      res.json({ ok: true, file: r.rows[0] });
    } catch (e) {
      if (e.type === 'entity.too.large') return res.status(413).json({ message: 'That file is over 10 MB.' });
      console.error('cre8onboard: file', e.message); res.status(500).json({ message: 'Upload failed. Try again.' });
    }
  });

  app.post('/api/cre8/onboard/:id/:token/feedback', async (req, res) => {
    try {
      const c = await load(pool, req.params.id, req.params.token);
      if (!c) return gone(res);
      if (!c.preview_url) return res.status(400).json({ message: 'Your design preview is not ready yet.' });
      if (c.design_approved) return res.status(400).json({ message: 'The design is already approved.' });
      const action = (req.body || {}).action, notes = text((req.body || {}).notes, 4000);
      if (action === 'approve') {
        await pool.query(`UPDATE cre8_clients SET design_approved = now(), feedback = feedback || $2::jsonb, stage = GREATEST(stage, 3), updated = now() WHERE id = $1`,
          [c.id, JSON.stringify([{ at: new Date().toISOString(), action: 'approve', notes }])]);
        toKeith(c, 'Design approved', ['They approved the design preview.' + (notes ? ' Notes: ' + esc(notes) : ''), 'Build the rest of the site.']);
        return res.json({ ok: true });
      }
      if (notes.length < 5) return res.status(400).json({ message: 'Tell us what to change.' });
      const round = c.rounds_used + 1;
      await pool.query(`UPDATE cre8_clients SET rounds_used = rounds_used + 1, feedback = feedback || $2::jsonb, updated = now() WHERE id = $1`,
        [c.id, JSON.stringify([{ at: new Date().toISOString(), action: 'changes', round, notes }])]);
      toKeith(c, 'Design changes requested (round ' + round + (round > 2 ? ', billable' : ' of 2') + ')', ['<b>Their notes:</b><br>' + esc(notes).replace(/\n/g, '<br>')]);
      res.json({ ok: true, round });
    } catch (e) { console.error('cre8onboard: feedback', e.message); res.status(500).json({ message: 'Could not send. Try again.' }); }
  });

  app.post('/api/cre8/onboard/:id/:token/message', async (req, res) => {
    try {
      const c = await load(pool, req.params.id, req.params.token);
      if (!c) return gone(res);
      if (limited('msg:' + c.id, 30)) return res.status(429).json({ message: 'Too many messages this hour. Text 732-720-9211.' });
      const body = text((req.body || {}).body, 3000);
      if (body.length < 2) return res.status(400).json({ message: 'Write a message first.' });
      await pool.query('INSERT INTO cre8_client_msgs (client_id, who, body) VALUES ($1, $2, $3)', [c.id, 'client', body]);
      toKeith(c, 'New message', ['<b>' + esc(c.client_name) + ':</b><br>' + esc(body).replace(/\n/g, '<br>')]);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ message: 'Could not send. Try again.' }); }
  });

  // ---------- admin ----------
  app.get('/api/admin/cre8/clients', async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
    try {
      await ensure(pool);
      const rows = (await pool.query('SELECT * FROM cre8_clients ORDER BY updated DESC LIMIT 300')).rows;
      const files = (await pool.query('SELECT id, client_id, kind, name, type, size, created FROM cre8_client_files ORDER BY id')).rows;
      const msgs = (await pool.query('SELECT client_id, who, body, created FROM cre8_client_msgs ORDER BY id')).rows;
      res.json({
        packages: PACKAGES, care: CARE, addons: ADDONS, access: ACCESS_ITEMS, stages: STAGES, questions: INTAKE, payOnline: !!STRIPE_KEY() && !/^pk_/.test(STRIPE_KEY()),
        clients: rows.map((c) => Object.assign({}, c, { token: undefined, url: linkOf(c), stageNow: stageOf(c), quote: quote(c),
          files: files.filter((f) => f.client_id === c.id), messages: msgs.filter((m) => m.client_id === c.id) }))
      });
    } catch (e) { console.error('cre8onboard: list', e.message); res.status(500).json({ error: 'failed' }); }
  });

  app.post('/api/admin/cre8/clients', async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
    try {
      await ensure(pool);
      const b = req.body || {}, name = line(b.client_name, 120);
      if (!name) return res.status(400).json({ message: 'Client name is required.' });
      const pkg = PACKAGES[b.package] ? b.package : 'launch', care = CARE[b.care] ? b.care : 'none';
      const addons = (Array.isArray(b.addons) ? b.addons : []).filter((k) => ADDONS[k] && k !== 'page');
      const cents = b.website_cents != null && b.website_cents !== '' ? Math.max(0, Math.min(5000000, parseInt(b.website_cents, 10) || 0)) : null;
      const token = crypto.randomBytes(16).toString('hex');
      const r = await pool.query(`INSERT INTO cre8_clients (token, client_name, business, email, phone, package, care, addons, extra_pages, founding, website_cents)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
        [token, name, line(b.business, 160), cleanEmail(b.email), line(b.phone, 40), pkg, care, JSON.stringify(addons), Math.max(0, Math.min(30, parseInt(b.extra_pages, 10) || 0)), b.founding !== false, cents]);
      res.json({ ok: true, id: r.rows[0].id, url: linkOf(r.rows[0]) });
    } catch (e) { console.error('cre8onboard: create', e.message); res.status(500).json({ message: 'Could not create the client.' }); }
  });

  app.patch('/api/admin/cre8/clients/:id', async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
    try {
      await ensure(pool);
      const id = parseInt(req.params.id, 10) || 0, b = req.body || {};
      const c = (await pool.query('SELECT * FROM cre8_clients WHERE id = $1', [id])).rows[0];
      if (!c) return res.status(404).json({ error: 'missing' });
      const sets = [], vals = [id];
      const set = (col, v) => { vals.push(v); sets.push(col + ' = $' + vals.length); };
      if (b.stage != null) set('stage', Math.max(0, Math.min(5, parseInt(b.stage, 10) || 0)));
      ['preview_url', 'live_url', 'agreement_url', 'deposit_link', 'final_link'].forEach((k) => { if (b[k] != null) set(k, b[k] === '' ? '' : cleanUrl(b[k])); });
      if (b.notes != null) set('notes', text(b.notes, 8000));
      if (b.final_ready != null) set('final_ready', !!b.final_ready);
      if (b.confirm && typeof b.confirm === 'object') set('confirmed', JSON.stringify(Object.assign({}, c.confirmed, b.confirm)));
      if (sets.length) await pool.query('UPDATE cre8_clients SET ' + sets.join(', ') + ', updated = now() WHERE id = $1', vals);
      if (b.mark_paid === 'deposit' || b.mark_paid === 'final') await markPaid(pool, id, b.mark_paid, 'marked paid in HQ');
      const n = (await pool.query('SELECT * FROM cre8_clients WHERE id = $1', [id])).rows[0];
      // tell the client about the moments that need them
      if (b.email_client && n.email) {
        const who = first(n.client_name);
        if (b.preview_url && n.preview_url && !c.preview_url)
          await mail({ to: [n.email], reply_to: NOTIFY(), subject: 'Your design preview is ready', html: box('Hi ' + esc(who) + ',', ['Your home page design is ready to review. Open your portal, look it over on your phone and computer, then approve it or tell us what to change. Two rounds of changes are included.'], linkOf(n), 'Review your design') });
        if (b.final_ready && !c.final_ready)
          await mail({ to: [n.email], reply_to: NOTIFY(), subject: 'Your website is ready to launch', html: box('Hi ' + esc(who) + ',', ['Your site is built and tested. Take a final look in your portal. When you are happy, pay the final 50% (' + money(quote(n).final) + ') and we connect your domain and take it live.'], linkOf(n), 'Review and launch') });
        if (b.live_url && n.live_url && !c.live_url)
          await mail({ to: [n.email], reply_to: NOTIFY(), subject: 'You are live', html: box('Hi ' + esc(who) + ',', ['Your new website is live at <a href="' + esc(n.live_url) + '">' + esc(n.live_url) + '</a>. Google has been told about every page. Your portal stays open for questions and edit requests.'], linkOf(n), 'Open your portal') });
      }
      res.json({ ok: true });
    } catch (e) { console.error('cre8onboard: update', e.message); res.status(500).json({ message: 'Could not save.' }); }
  });

  app.post('/api/admin/cre8/clients/:id/welcome', async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
    try {
      const c = (await pool.query('SELECT * FROM cre8_clients WHERE id = $1', [parseInt(req.params.id, 10) || 0])).rows[0];
      if (!c) return res.status(404).json({ error: 'missing' });
      if (!c.email) return res.status(400).json({ message: 'Add the client\'s email first.' });
      const q = quote(c);
      const ok = await resend({ to: [c.email], reply_to: NOTIFY(), subject: 'Welcome to Cre8: your website starts here',
        html: box('Hi ' + esc(first(c.client_name)) + ',', ['Welcome aboard. Everything for your ' + esc(q.package) + ' lives in one private page: your agreement, payments, the questions we need answered, uploads, your design preview and messages with us.',
          'Step one takes about five minutes: read and sign the agreement, then pay the 50% deposit of ' + money(q.deposit) + '.', 'Keep this email. The link is private to you.'], linkOf(c), 'Open your client portal') }).catch(() => false);
      if (!ok) return res.status(500).json({ message: 'The email did not send. Copy the portal link and text it instead.' });
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ message: 'The email did not send.' }); }
  });

  app.post('/api/admin/cre8/clients/:id/message', async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
    try {
      const c = (await pool.query('SELECT * FROM cre8_clients WHERE id = $1', [parseInt(req.params.id, 10) || 0])).rows[0];
      if (!c) return res.status(404).json({ error: 'missing' });
      const body = text((req.body || {}).body, 3000);
      if (!body) return res.status(400).json({ message: 'Write a message first.' });
      await pool.query('INSERT INTO cre8_client_msgs (client_id, who, body) VALUES ($1, $2, $3)', [c.id, 'cre8', body]);
      if (c.email) await mail({ to: [c.email], reply_to: NOTIFY(), subject: 'New message from Cre8', html: box('Hi ' + esc(first(c.client_name)) + ',', [esc(body).replace(/\n/g, '<br>')], linkOf(c), 'Reply in your portal') });
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ message: 'Could not send.' }); }
  });

  app.get('/api/admin/cre8/clients/:id/files/:fid', async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
    try {
      const f = (await pool.query('SELECT name, type, data FROM cre8_client_files WHERE id = $1 AND client_id = $2', [parseInt(req.params.fid, 10) || 0, parseInt(req.params.id, 10) || 0])).rows[0];
      if (!f) return res.status(404).end();
      res.set('Content-Type', f.type || 'application/octet-stream');
      res.set('Content-Disposition', 'attachment; filename="' + String(f.name).replace(/[^\w.\- ]/g, '_') + '"');
      res.send(f.data);
    } catch (e) { res.status(500).end(); }
  });

  app.delete('/api/admin/cre8/clients/:id', async (req, res) => {
    if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
    try { await pool.query('DELETE FROM cre8_clients WHERE id = $1', [parseInt(req.params.id, 10) || 0]); res.json({ ok: true }); }
    catch (e) { res.status(500).json({ error: 'failed' }); }
  });
}

module.exports = { routes, quote, agreementSections, canonical, PACKAGES, CARE, ADDONS, VERSION };
