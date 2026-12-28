import { and, count, eq, ilike, isNull, sql } from 'drizzle-orm';
import { defaultCarrierConfig, nextProductColor } from '@touraya/shared';
import type { Db } from './db/client';
import { carriers, forms, offers, products, settings, sources, users, variants } from './db/schema';
import { hashPassword, randomToken } from './lib/crypto';
import { saveProduct, syncVariants } from './modules/catalog/service';
import { backfillForms, reapplyFormOffers } from './modules/forms/service';
import { ingestRows } from './modules/ingest/service';
import { moveStock } from './modules/inventory/service';

export const DEFAULT_IMPORT_FROM = '2026-09-27';

/** Current catalog: products, and the offers sold on Facebook with their coded carrier names. */
const CATALOG = [
  {
    product: { name: 'Pants', sku: 'PANTS' },
    offers: [
      { name: 'pants 2pcs 3500', carrierName: 'p 2pcs 3500', units: 2, price: 3500, aliases: ['pants offer 2', 'pants 2pcs'] },
      { name: 'pants 3pcs 4999', carrierName: 'p 3pcs 4999', units: 3, price: 4999, aliases: ['pants offer 3', 'pants 3pcs'] },
    ],
  },
  {
    product: { name: 'Suit white', sku: 'SUIT-W' },
    offers: [{ name: 'suit white - 6500', carrierName: 's white - 6500', units: 1, price: 6500, aliases: ['suit white'] }],
  },
];

/**
 * Products added after the first install, created once on the next start
 * (nothing is touched if a product with the same name already exists).
 * The form is linked when its leads have arrived, and its previous orders not
 * shipped yet are put on the offer each customer chose.
 */
const CATALOG_ADDITIONS = [
  {
    key: 'catalog.pants02',
    product: { name: 'Pants 02', sku: 'P02', sizes: ['38-44'], colors: ['أسود', 'بني', 'رمادي', 'أزرق غامق'] },
    offers: [
      { name: 'pants02 2pcs 3999', carrierName: 'p02 2pcs 3999', units: 2, price: 3999, aliases: ['2_بـ_3999_دج'] },
      { name: 'pants02 3pcs 5500', carrierName: 'p02 3pcs 5500', units: 3, price: 5500, aliases: ['3_بـ_5500_دج'] },
    ],
    form: 'pants03 offer 2-3',
    /** Same cost per piece as this product. */
    costFrom: 'PANTS',
  },
  {
    key: 'catalog.pants01',
    product: { name: 'Pants 01', sku: 'P01', sizes: ['46', '48', '50', '52', '54'], colors: ['أخضر فاتح', 'أزرق', 'أسود', 'بني', 'كحلي', 'بيج', 'بني غامق', 'رمادي'] },
    offers: [
      { name: 'pants01 1pc 2500', carrierName: 'p01 1pc 2500', units: 1, price: 2500, aliases: ['1_بـ_2500_دج'] },
      { name: 'pants01 2pcs 3999', carrierName: 'p01 2pcs 3999', units: 2, price: 3999, aliases: ['2_بـ_3999_دج'] },
      { name: 'pants01 3pcs 5400', carrierName: 'p01 3pcs 5400', units: 3, price: 5400, aliases: ['3_بـ_5400_دج'] },
    ],
    form: 'pants01 offer 2-3',
    costFrom: 'PANTS',
  },
];

/** The five offer sheets in use (order as listed in the project brief — check the ids in Admin → Sources). */
const SOURCES = [
  { name: 'pants offer 2-3500 - DZ - More volume', spreadsheetId: '1XGaQQv1aSSQlypaw8qXGYUSg0lbGeYDiI9BGhfeNbBk', formType: 'new', offer: 'pants 2pcs 3500' },
  { name: 'pants offer 3 - 4999 - DZ - More volume', spreadsheetId: '1xqtV0XoRzd4aUfxki4ck3ccQilD_Yv_eQXYSJY01hyA', formType: 'new', offer: 'pants 3pcs 4999' },
  { name: 'suit white - 6500 - DZ - More volume', spreadsheetId: '1DjOF64z44rNrXw6m2895qQFBV19EEfnXd6QtP-s5Ihs', formType: 'new', offer: 'suit white - 6500' },
  { name: 'pants 2pcs 3500 (قديم)', spreadsheetId: '19UVzb17QrK62iA1LnugbQdQ_MseL6_SIFj7-VV-gEuU', formType: 'legacy', offer: 'pants 2pcs 3500' },
  { name: 'pants 3pcs 4999 (قديم)', spreadsheetId: '1a0LDp0LuDOru4cgvkrrDOWbBx3e79DZjkB5XAHUxlaA', formType: 'legacy', offer: 'pants 3pcs 4999' },
] as const;

const isEmpty = async (db: Db, table: typeof users | typeof products | typeof sources | typeof carriers) =>
  ((await db.select({ n: count() }).from(table))[0]?.n ?? 0) === 0;

/** Default Drive folder read by the single Apps Script. */
export const DRIVE_FOLDER = 'Touraya Leads';

/** Idempotent first-run setup: admin account, catalog, default carrier and sources. */
export async function ensureBootstrap(db: Db, log: (msg: string) => void = console.log) {
  if (await isEmpty(db, users)) {
    const email = (process.env.ADMIN_EMAIL ?? 'admin@touraya.local').toLowerCase();
    const password = process.env.ADMIN_PASSWORD ?? 'touraya-admin';
    await db.insert(users).values({ name: 'Admin', email, role: 'admin', passwordHash: await hashPassword(password) });
    log(`Created admin account ${email}${process.env.ADMIN_PASSWORD ? '' : ` / ${password} — change it after first login`}`);
  }

  if (await isEmpty(db, products)) {
    for (const entry of CATALOG) {
      const [p] = await db.insert(products).values(entry.product).returning();
      await syncVariants(db, p!);
      await db.insert(offers).values(entry.offers.map((o) => ({ ...o, productId: p!.id })));
    }
  }

  if (await isEmpty(db, carriers)) {
    await db.insert(carriers).values({ name: 'Yalidine', provider: 'yalidine', isDefault: true, config: defaultCarrierConfig('yalidine') });
  }

  if (await isEmpty(db, sources)) {
    const allOffers = await db.select().from(offers);
    await db.insert(sources).values(
      SOURCES.map((s) => ({
        name: s.name,
        type: 'google_sheet' as const,
        spreadsheetId: s.spreadsheetId,
        formType: s.formType,
        offerId: allOffers.find((o) => o.name === s.offer)?.id ?? null,
        importFrom: DEFAULT_IMPORT_FROM,
        token: randomToken(),
      })),
    );
  }

  // One Drive folder connection for every new form/sheet (added to existing installs too).
  const [drive] = await db.select({ id: sources.id }).from(sources).where(eq(sources.type, 'google_drive'));
  if (!drive) {
    await db.insert(sources).values({ name: 'Google Drive — Touraya Leads', type: 'google_drive', folderName: DRIVE_FOLDER, importFrom: DEFAULT_IMPORT_FROM, token: randomToken() });
  }

  await fillSingleOptions(db);

  // Orders imported before forms existed get their form (statistics per form cover the history).
  const linked = await backfillForms(db);
  if (linked) log(`Linked ${linked} existing orders to their Facebook forms`);

  await addCatalogAdditions(db, log);
  await fillProductColors(db);
}

/** Products saved before colors existed get one each (first come, first color). */
export async function fillProductColors(db: Db) {
  const all = await db.select({ id: products.id, color: products.color }).from(products).orderBy(products.id);
  const used = all.map((p) => p.color).filter(Boolean);
  for (const p of all) {
    if (p.color) continue;
    const color = nextProductColor(used);
    used.push(color);
    await db.update(products).set({ color }).where(eq(products.id, p.id));
  }
}

export async function addCatalogAdditions(db: Db, log: (msg: string) => void = console.log) {
  for (const add of CATALOG_ADDITIONS) {
    // Cost per piece not typed yet: the same as the product it copies.
    await db.execute(sql`
      update products p set cost_price = src.cost_price, updated_at = now()
      from products src
      where lower(p.name) = lower(${add.product.name}) and p.deleted_at is null and p.cost_price = 0
        and src.sku = ${add.costFrom} and src.deleted_at is null and src.cost_price > 0`);
    const [done] = await db.select().from(settings).where(eq(settings.key, add.key));
    if (done) continue;
    let [product] = await db.select().from(products).where(and(ilike(products.name, add.product.name), isNull(products.deletedAt)));
    if (!product) {
      product = await saveProduct(db, { ...add.product, color: '', costPrice: 0, lowStockAlert: 3, active: true });
      log(`Added product ${add.product.name}`);
    }
    const existing = await db.select().from(offers).where(and(eq(offers.productId, product!.id), isNull(offers.deletedAt)));
    const productOffers = [];
    for (const o of add.offers) {
      let row = existing.find((e) => e.name.toLowerCase() === o.name.toLowerCase());
      if (!row) [row] = await db.insert(offers).values({ ...o, productId: product!.id }).returning();
      productOffers.push(row!);
    }
    // Wait for the form's first leads before closing this addition.
    const matching = await db.select().from(forms).where(ilike(forms.name, `%${add.form}%`));
    if (!matching.length) continue;
    for (const form of matching) {
      if (!productOffers.some((o) => o.id === form.offerId)) {
        await db.update(forms).set({ offerId: (productOffers.find((o) => o.units === 2) ?? productOffers[0]!).id, linkedBy: 'manual', updatedAt: new Date() }).where(eq(forms.id, form.id));
      }
      const res = await reapplyFormOffers(db, form.id, null);
      log(`Form ${form.name}: ${res.updated}/${res.checked} previous orders put on their offer`);
    }
    await db.insert(settings).values({ key: add.key, value: { at: new Date().toISOString() } }).onConflictDoNothing();
  }
}

/**
 * Pieces of products that have a single size (or color) but were saved
 * without it get it, and their stock variant — only for goods still in the
 * warehouse. Idempotent: nothing to do once filled.
 */
export async function fillSingleOptions(db: Db) {
  await db.execute(sql`
    update order_items oi set size = p.sizes->>0
    from products p, orders o
    where p.id = oi.product_id and o.id = oi.order_id and o.stock_out = false and oi.size = '' and jsonb_array_length(p.sizes) = 1`);
  await db.execute(sql`
    update order_items oi set color = p.colors->>0
    from products p, orders o
    where p.id = oi.product_id and o.id = oi.order_id and o.stock_out = false and oi.color = '' and jsonb_array_length(p.colors) = 1`);
  await db.execute(sql`
    update order_items oi set variant_id = v.id
    from variants v, orders o
    where oi.variant_id is null and o.id = oi.order_id and o.stock_out = false
      and v.product_id = oi.product_id and v.size = oi.size and v.color = oi.color and v.active`);
}

/** Fake options, stock and leads to try the UI locally (npm run db:seed -- --demo). */
export async function seedDemo(db: Db) {
  const [pants] = await db.select().from(products).where(eq(products.sku, 'PANTS'));
  if (pants) {
    const [p] = await db
      .update(products)
      .set({ sizes: ['38', '40', '42', '44', '46'], colors: ['أسود', 'رمادي', 'بني', 'أزرق', 'بيج'], costPrice: 900 })
      .where(eq(products.id, pants.id))
      .returning();
    await syncVariants(db, p!);
    const vs = await db.select().from(variants).where(eq(variants.productId, pants.id));
    await moveStock(db, vs.map((v, i) => ({ variantId: v.id, type: 'purchase' as const, quantity: 4 + (i % 5) * 3, note: 'مخزون تجريبي' })));
  }

  const [source] = await db.select().from(sources).where(eq(sources.name, SOURCES[1].name));
  if (!source) return;
  const names = ['Karim Benali', 'Sara Haddad', 'Yacine Mebarki', 'Amina Cherif', 'Walid Bouzid', 'Nadia Kaci', 'Riad Saadi', 'Lina Ferhat'];
  const places = [['الجزائر', 'باب الزوار'], ['وهران', 'بئر الجير'], ['سطيف', 'العلمة'], ['بجاية', 'أقبو'], ['قسنطينة', 'الخروب'], ['البليدة', 'بوفاريك'], ['تيزي وزو', 'عزازقة'], ['باتنة', 'بريكة']];
  const rows = Array.from({ length: 40 }, (_, i) => {
    const [wilaya, commune] = places[i % places.length]!;
    const phone = `05${String(50000000 + i * 1234567).slice(0, 8)}`;
    return {
      rowNumber: i + 2,
      values: {
        id: `l:demo${1000 + i}`,
        created_time: new Date(Date.now() - i * 3 * 3600 * 1000).toISOString(),
        form_name: source.name,
        full_name: names[i % names.length],
        phone_number: `p:+213${phone.slice(1)}`,
        'رقمك_الخاص_للتواصل_معاك': i % 7 === 3 ? phone.slice(0, 8) : phone,
        'الولاية': wilaya,
        'البلدية': i % 9 === 4 ? `${commune}x` : commune,
        'المقاس': ['40', '42', '44', '38', 'L'][i % 5],
        'الألوان_المطلوبة': ['أسود_رمادي_بني', 'أزرق_بيج_أسود', 'أسود_أحمر'][i % 3],
      },
    };
  });
  const result = await ingestRows(db, source, { sheetName: 'Sheet1', rows }, { importFrom: '2000-01-01' });
  console.log(`Demo: ${result.created} orders created, ${result.duplicates} duplicates`);
}
