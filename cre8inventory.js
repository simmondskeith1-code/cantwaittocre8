// Cre8 HQ inventory: blanks, supplies and stock counts for the Can't Wait to Cre8 shop.
// Admin only (x-admin-key). Every count change is logged so a miscount can be traced.
//   GET    /api/admin/cre8/inventory            all items + recent log
//   POST   /api/admin/cre8/inventory            add an item {category,item,color,size,qty,unit_cost,low_at,notes}
//   PATCH  /api/admin/cre8/inventory/:id        edit fields, or {delta:+1/-1} to count up/down
//   DELETE /api/admin/cre8/inventory/:id
const CATS = ['Shirts', 'Hoodies', 'Hats', 'Drinkware', 'Stickers and paper', 'Magnets', 'Wood and engraving', 'Printing supplies', 'Other'];

// One-time starting stock, added only if that seed has never run.
const SEEDS = {
  'start-2026-12-24': [
    // Jiffy order arriving Tue Dec 22: Bella+Canvas 3001C, 1 of each
    ...['S', 'M', 'L', 'XL', '2XL'].map((s) => ['Shirts', 'Bella+Canvas 3001C Unisex Jersey Tee', 'Black', s, 1, s === '2XL' ? 7.18 : 5.72]),
    ...['S', 'M', 'L', 'XL', '2XL'].map((s, i) => ['Shirts', 'Bella+Canvas 3001C Unisex Jersey Tee', 'White', s, 1, s === '2XL' ? 7.41 : 4.58]),
    // Same order: Gildan G500 Heavy Cotton
    ...[['S', 3, 2.28], ['M', 3, 2.98], ['L', 4, 2.98], ['XL', 3, 2.98], ['2XL', 4, 5.92]].map(([s, q, c]) => ['Shirts', 'Gildan G500 Heavy Cotton Tee', 'Black', s, q, c]),
    ...[['S', 3, 1.81], ['M', 3, 2.78], ['L', 3, 2.78], ['XL', 3, 2.78], ['2XL', 3, 5.34]].map(([s, q, c]) => ['Shirts', 'Gildan G500 Heavy Cotton Tee', 'White', s, q, c]),
    // Stock already on hand (Keith's count)
    ['Shirts', 'Gildan Softstyle Tee', '', 'S', 2, null], ['Shirts', 'Gildan Softstyle Tee', '', 'L', 2, null], ['Shirts', 'Gildan Softstyle Tee', '', 'XL', 1, null],
    ['Shirts', 'Gildan Light Cotton Tee', '', 'S', 2, null], ['Shirts', 'Gildan Light Cotton Tee', '', 'M', 1, null], ['Shirts', 'Gildan Light Cotton Tee', '', 'L', 2, null], ['Shirts', 'Gildan Light Cotton Tee', '', 'XL', 2, null],
    ['Magnets', 'Magnets', '', '', 200, null],
  ],
  'laminate-2026-12-24': [['Stickers and paper', 'Laminating sheets', '', '', 80, null]],
  // Keith's count Jan 1: Next Level cotton blend tees, $3.58 each
  'next-level-2027-01-01': [
    ['Shirts', 'Next Level Cotton Blend Tee', 'Black', 'M', 4, 3.58], ['Shirts', 'Next Level Cotton Blend Tee', 'Black', 'XL', 2, 3.58],
    ['Shirts', 'Next Level Cotton Blend Tee', 'White', 'XL', 2, 3.58],
  ],
  // Keith's count Jan 1: Made Blanks tees
  'made-blanks-2027-01-01': [
    ['Shirts', 'Made Blanks Tee', 'Black', 'S', 2, 4.27], ['Shirts', 'Made Blanks Tee', 'Black', 'M', 3, 4.27],
    ['Shirts', 'Made Blanks Tee', 'Black', 'L', 2, 4.27], ['Shirts', 'Made Blanks Tee', 'Black', 'XL', 1, 4.27],
    ['Shirts', 'Made Blanks Tee', 'White', 'S', 1, 4.27], ['Shirts', 'Made Blanks Tee', 'White', 'L', 1, 4.27],
  ],
};
// One-time fixes to rows already in the table, each run once by name.
const FIXES = {
  'made-blanks-cost-2027-01-01': ["UPDATE cre8_inventory SET unit_cost=4.27, updated=now() WHERE item='Made Blanks Tee' AND unit_cost IS NULL"],
  'white-gildan-2026-12-24': ["UPDATE cre8_inventory SET color='White', updated=now() WHERE item IN ('Gildan Softstyle Tee','Gildan Light Cotton Tee') AND color=''"],
  // Keith's Dec 24 counts: magnets $12.99/100 and 16 used; Scotch $33.86/50 down to 46; Avery $17.98/50, 50 on hand
  'costs-laminate-2026-12-24': [
    'ALTER TABLE cre8_inventory ALTER COLUMN unit_cost TYPE NUMERIC(10,4)',
    async (pool) => {
      const set = async (where, args, f) => {
        const cur = (await pool.query('SELECT * FROM cre8_inventory WHERE ' + where + ' ORDER BY id LIMIT 1', args)).rows[0];
        if (!cur) return null;
        const qty = f.qty(cur.qty), item = f.item || cur.item;
        await pool.query('UPDATE cre8_inventory SET item=$2, qty=$3, unit_cost=$4, updated=now() WHERE id=$1', [cur.id, item, qty, f.cost]);
        if (qty !== cur.qty) await pool.query('INSERT INTO cre8_inventory_log (item_id,label,change,qty_after) VALUES ($1,$2,$3,$4)', [cur.id, item, qty - cur.qty, qty]);
        return cur;
      };
      await set("item='Magnets'", [], { qty: (q) => Math.max(0, q - 16), cost: 0.1299 });
      await set("item IN ('Laminating sheets','Scotch laminating sheets')", [], { item: 'Scotch laminating sheets', qty: () => 46, cost: 0.6772 });
      const has = await pool.query("SELECT 1 FROM cre8_inventory WHERE item='Avery laminating sheets'");
      if (!has.rowCount) {
        const r = await pool.query("INSERT INTO cre8_inventory (category,item,qty,unit_cost) VALUES ('Stickers and paper','Avery laminating sheets',50,0.3596) RETURNING id");
        await pool.query("INSERT INTO cre8_inventory_log (item_id,label,change,qty_after) VALUES ($1,'Avery laminating sheets',50,50)", [r.rows[0].id]);
      }
    },
  ],
};

const SIZE_ORDER = ['YS', 'YM', 'YL', 'XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', '4XL', '5XL', 'OS'];
const clean = (v, n = 120) => String(v == null ? '' : v).trim().slice(0, n);
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };

async function ensure(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS cre8_inventory (
    id SERIAL PRIMARY KEY, category TEXT NOT NULL DEFAULT 'Other', item TEXT NOT NULL, color TEXT NOT NULL DEFAULT '', size TEXT NOT NULL DEFAULT '',
    qty INTEGER NOT NULL DEFAULT 0, unit_cost NUMERIC(10,2), low_at INTEGER, notes TEXT NOT NULL DEFAULT '',
    created TIMESTAMPTZ NOT NULL DEFAULT now(), updated TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS cre8_inventory_log (
    id SERIAL PRIMARY KEY, item_id INTEGER, label TEXT NOT NULL, change INTEGER NOT NULL, qty_after INTEGER NOT NULL, at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS cre8_inventory_seeds (name TEXT PRIMARY KEY, at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  for (const [name, sqls] of Object.entries(FIXES)) {
    const claim = await pool.query('INSERT INTO cre8_inventory_seeds (name) VALUES ($1) ON CONFLICT DO NOTHING RETURNING name', [name]);
    if (claim.rowCount) for (const q of sqls) await (typeof q === 'function' ? q(pool) : pool.query(q));
  }
  for (const [name, rows] of Object.entries(SEEDS)) {
    const claim = await pool.query('INSERT INTO cre8_inventory_seeds (name) VALUES ($1) ON CONFLICT DO NOTHING RETURNING name', [name]);
    if (!claim.rowCount) continue;
    for (const [category, item, color, size, qty, cost] of rows) {
      const r = await pool.query('INSERT INTO cre8_inventory (category,item,color,size,qty,unit_cost,low_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
        [category, item, color, size, qty, cost, null]);
      await pool.query('INSERT INTO cre8_inventory_log (item_id,label,change,qty_after) VALUES ($1,$2,$3,$3)', [r.rows[0].id, [item, color, size].filter(Boolean).join(' '), qty]);
    }
  }
}

function routes(app, pool, ADMIN_KEY) {
  const ready = ensure(pool).catch((e) => console.error('cre8 inventory setup failed', e.message));
  const admin = (req, res, next) => {
    if (!ADMIN_KEY || req.get('x-admin-key') !== ADMIN_KEY) return res.status(401).json({ error: 'unauthorized' });
    ready.then(() => next());
  };
  const label = (r) => [r.item, r.color, r.size].filter(Boolean).join(' ');

  app.get('/api/admin/cre8/inventory', admin, async (req, res) => {
    try {
      const items = (await pool.query('SELECT * FROM cre8_inventory ORDER BY category, item, color, id')).rows;
      items.sort((a, b) => a.category.localeCompare(b.category) || a.item.localeCompare(b.item) || a.color.localeCompare(b.color) ||
        ((SIZE_ORDER.indexOf(a.size) + 1 || 99) - (SIZE_ORDER.indexOf(b.size) + 1 || 99)) || a.size.localeCompare(b.size));
      const log = (await pool.query('SELECT * FROM cre8_inventory_log ORDER BY at DESC, id DESC LIMIT 40')).rows;
      res.json({ items, log, categories: CATS });
    } catch (e) { res.status(500).json({ error: 'failed' }); }
  });

  app.post('/api/admin/cre8/inventory', admin, async (req, res) => {
    const b = req.body || {};
    const item = clean(b.item); if (!item) return res.status(400).json({ error: 'item name needed' });
    const category = CATS.includes(b.category) ? b.category : 'Other';
    const qty = Math.max(0, Math.round(num(b.qty) || 0));
    try {
      const r = (await pool.query('INSERT INTO cre8_inventory (category,item,color,size,qty,unit_cost,low_at,notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
        [category, item, clean(b.color, 60), clean(b.size, 20), qty, num(b.unit_cost), num(b.low_at) == null ? null : Math.max(0, Math.round(num(b.low_at))), clean(b.notes, 400)])).rows[0];
      await pool.query('INSERT INTO cre8_inventory_log (item_id,label,change,qty_after) VALUES ($1,$2,$3,$3)', [r.id, label(r), qty]);
      res.json({ item: r });
    } catch (e) { res.status(500).json({ error: 'failed' }); }
  });

  app.patch('/api/admin/cre8/inventory/:id', admin, async (req, res) => {
    const id = Number(req.params.id), b = req.body || {};
    try {
      const cur = (await pool.query('SELECT * FROM cre8_inventory WHERE id=$1', [id])).rows[0];
      if (!cur) return res.status(404).json({ error: 'not found' });
      let qty = cur.qty;
      if (b.delta != null) qty = Math.max(0, cur.qty + Math.round(num(b.delta) || 0));
      else if (b.qty != null) qty = Math.max(0, Math.round(num(b.qty) || 0));
      const f = {
        category: CATS.includes(b.category) ? b.category : cur.category,
        item: b.item != null && clean(b.item) ? clean(b.item) : cur.item,
        color: b.color != null ? clean(b.color, 60) : cur.color,
        size: b.size != null ? clean(b.size, 20) : cur.size,
        unit_cost: b.unit_cost !== undefined ? num(b.unit_cost) : cur.unit_cost,
        low_at: b.low_at !== undefined ? (num(b.low_at) == null ? null : Math.max(0, Math.round(num(b.low_at)))) : cur.low_at,
        notes: b.notes != null ? clean(b.notes, 400) : cur.notes,
      };
      const r = (await pool.query('UPDATE cre8_inventory SET category=$2,item=$3,color=$4,size=$5,qty=$6,unit_cost=$7,low_at=$8,notes=$9,updated=now() WHERE id=$1 RETURNING *',
        [id, f.category, f.item, f.color, f.size, qty, f.unit_cost, f.low_at, f.notes])).rows[0];
      if (qty !== cur.qty) await pool.query('INSERT INTO cre8_inventory_log (item_id,label,change,qty_after) VALUES ($1,$2,$3,$4)', [id, label(r), qty - cur.qty, qty]);
      res.json({ item: r });
    } catch (e) { res.status(500).json({ error: 'failed' }); }
  });

  app.delete('/api/admin/cre8/inventory/:id', admin, async (req, res) => {
    try {
      const r = (await pool.query('DELETE FROM cre8_inventory WHERE id=$1 RETURNING *', [Number(req.params.id)])).rows[0];
      if (r) await pool.query('INSERT INTO cre8_inventory_log (item_id,label,change,qty_after) VALUES ($1,$2,$3,0)', [r.id, label(r) + ' (removed)', -r.qty]);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: 'failed' }); }
  });
}

module.exports = { routes, CATS };
