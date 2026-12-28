import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq, sql } from 'drizzle-orm';
import { loadConfig } from './config';
import { openDatabase, type Database } from './db/client';
import { products, sources } from './db/schema';
import { resetYalidineGates } from './modules/carriers/providers/yalidine';
import { buildApp } from './app';
import { ensureBootstrap, fillSingleOptions } from './seed';

let app: FastifyInstance;
let database: Database;
let adminCookie: string;
let source: typeof sources.$inferSelect;

const lead = (id: string, extra: Record<string, unknown> = {}) => ({
  id: `l:${id}`,
  created_time: '2026-09-28T10:00:00+01:00',
  form_name: 'pants offer 3 - 4999 - DZ - More volume',
  full_name: `Client ${id}`,
  phone_number: 'p:+213556251779',
  'رقمك_الخاص_للتواصل_معاك': '0556 25 17 79',
  'الولاية': 'الجزائر',
  'البلدية': 'باب الزوار',
  'المقاس': '42',
  'الألوان': 'أسود_رمادي_بني',
  ...extra,
});

async function login(email: string, password: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
  expect(res.statusCode).toBe(200);
  const cookie = res.cookies.find((c) => c.name === 'touraya_session')!;
  return `${cookie.name}=${cookie.value}`;
}

const api = (method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, payload?: unknown, cookie = adminCookie) =>
  app.inject({ method, url: `/api${url}`, payload: payload as object, headers: { cookie } });

const ingest = (sheetName: string, rows: Record<string, unknown>[], token = source.token) =>
  app.inject({
    method: 'POST',
    url: '/api/ingest/sheets',
    headers: { 'x-touraya-token': token },
    payload: { spreadsheetId: source.spreadsheetId, sheetName, rows: rows.map((values, i) => ({ rowNumber: i + 2, values })) },
  });

const find = async (q: string) => (await api('GET', `/orders?q=${encodeURIComponent(q)}`)).json().items[0];

beforeAll(async () => {
  process.env.ADMIN_EMAIL = 'admin@test.dz';
  process.env.ADMIN_PASSWORD = 'secret-pass';
  // Embedded PGlite by default; set TEST_DATABASE_URL to run against a real (empty) Postgres.
  database = await openDatabase({ url: process.env.TEST_DATABASE_URL, pgliteDir: 'memory' });
  await ensureBootstrap(database.db, () => {});
  app = await buildApp(loadConfig({ NODE_ENV: 'test', APP_SECRET: 'test-secret-1234567890' }), database.db);
  adminCookie = await login('admin@test.dz', 'secret-pass');
  const [row] = await database.db.select().from(sources).where(eq(sources.name, 'pants offer 3 - 4999 - DZ - More volume'));
  source = row!;

  // Catalog: pants come in sizes and colors; 5 pieces of each variant in stock.
  const [pants] = await database.db.select().from(products).where(eq(products.sku, 'PANTS'));
  await api('PUT', `/products/${pants!.id}`, { name: 'Pants', sku: 'PANTS', sizes: ['40', '42'], colors: ['أسود', 'رمادي', 'بني'], costPrice: 900 });
  const list = (await api('GET', '/products')).json();
  for (const v of list.find((p: { sku: string }) => p.sku === 'PANTS').variants.filter((x: { active: boolean }) => x.active))
    await api('POST', '/inventory/movements', { variantId: v.id, type: 'purchase', quantity: 5 });
});

afterAll(async () => {
  await app.close();
  await database.close();
});

describe('catalog', () => {
  it('creates one variant per size × color with stock', async () => {
    const pants = (await api('GET', '/products')).json().find((p: { sku: string }) => p.sku === 'PANTS');
    const active = pants.variants.filter((v: { active: boolean }) => v.active);
    expect(active).toHaveLength(6);
    expect(active[0]).toMatchObject({ stock: 5, reserved: 0, available: 5 });
    const offers = (await api('GET', '/offers')).json();
    expect(offers.find((o: { name: string }) => o.name === 'pants 3pcs 4999')).toMatchObject({ units: 3, price: 4999, productId: pants.id });
  });
});

describe('ingestion', () => {
  it('rejects bad tokens and foreign spreadsheets', async () => {
    expect((await ingest('Sheet1', [lead('1')], 'nope')).statusCode).toBe(401);
    const res = await app.inject({
      method: 'POST',
      url: '/api/ingest/sheets',
      headers: { 'x-touraya-token': source.token },
      payload: { spreadsheetId: 'another-sheet-id', sheetName: 'Sheet1', rows: [] },
    });
    expect(res.statusCode).toBe(409);
  });

  it('creates orders, skips old leads and never duplicates', async () => {
    const res = await ingest('Sheet1', [
      lead('100'),
      lead('101', { 'رقمك_الخاص_للتواصل_معاك': '055625177', phone_number: 'p:+213661000101', full_name: 'Client 101' }),
      lead('102', { created_time: '2026-09-20T10:00:00+01:00' }),
      lead('100'),
      {},
    ]);
    expect(res.json().errors).toEqual([]);
    expect(res.json()).toMatchObject({ created: 2, duplicates: 1, skipped: 2 });
    // Same lead moved to Sheet2, script re-run: still no duplicate.
    expect((await ingest('Sheet2', [lead('100'), lead('101')])).json()).toMatchObject({ created: 0, duplicates: 2 });
  });

  it('normalises phone, location, offer, price and drafts one piece per color', async () => {
    const a = await find('Client 100');
    expect(a).toMatchObject({ phone: '0556251779', wilayaCode: 16, communeName: 'Bab Ezzouar', offerName: 'pants 3pcs 4999', price: 4999, units: 3, itemsLabel: '42 أسود + 42 رمادي + 42 بني', flags: [] });
    const b = await find('Client 101');
    expect(b).toMatchObject({ phone: '0661000101', phoneIssue: 'customer_invalid_used_facebook', flags: ['phone'] });
  });

  it('flags a second open order of the same customer as a possible duplicate', async () => {
    await ingest('Sheet1', [lead('103', { full_name: 'Client 103 again' })]);
    const dup = await find('Client 103');
    expect(dup.flags).toContain('duplicate');
    const detail = (await api('GET', `/orders/${dup.id}`)).json();
    expect(detail.duplicateOf.reference).toBe((await find('Client 100')).reference);
    expect((await api('GET', '/orders?problem=duplicate')).json().total).toBe(1);
  });

  it('accepts any JSON through a webhook source (website, Make, Zapier)', async () => {
    const created = (await api('POST', '/sources', { name: 'Site', type: 'webhook', offerId: null, importFrom: '2026-01-01' })).json();
    const { url } = (await api('GET', `/sources/${created.id}/endpoint`)).json();
    const res = await app.inject({
      method: 'POST',
      url: new URL(url).pathname,
      payload: { id: 'site-1', name: 'Web Client', phone: '0770 33 10 38', wilaya: 'Oran', commune: 'Bir El Djir', offer: 'suit white - 6500' },
    });
    expect(res.json()).toMatchObject({ created: 1 });
    expect(await find('Web Client')).toMatchObject({ phone: '0770331038', wilayaCode: 31, offerName: 'suit white - 6500', price: 6500, units: 1 });
  });
});

describe('agent workflow', () => {
  let agentA: string;
  let agentB: string;

  it('hands each agent a different order (queue lock)', async () => {
    await api('POST', '/users', { name: 'Agent A', email: 'a@test.dz', password: 'agent-pass', role: 'agent' });
    await api('POST', '/users', { name: 'Agent B', email: 'b@test.dz', password: 'agent-pass', role: 'agent' });
    agentA = await login('a@test.dz', 'agent-pass');
    agentB = await login('b@test.dz', 'agent-pass');
    const first = (await api('POST', '/orders/queue/next', {}, agentA)).json().id;
    const second = (await api('POST', '/orders/queue/next', {}, agentB)).json().id;
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(first).not.toBe(second);
    // Asking again returns the same locked order to its agent.
    expect((await api('POST', '/orders/queue/next', {}, agentA)).json().id).toBe(first);
  });

  it('schedules the retry after "no answer" and takes the order out of the queue', async () => {
    const id = (await api('POST', '/orders/queue/next', {}, agentA)).json().id;
    const res = (await api('POST', `/orders/${id}/status`, { status: 'call_1' }, agentA)).json();
    expect(res).toMatchObject({ status: 'call_1', callAttempts: 1, assignedToName: 'Agent A' });
    expect(new Date(res.nextCallAt).getTime()).toBeGreaterThan(Date.now() + 30 * 60_000);
    expect((await api('POST', '/orders/queue/next', {}, agentA)).json().id).not.toBe(id);
  });

  it('agents cannot set system statuses or export', async () => {
    const other = await find('Client 101');
    expect((await api('POST', `/orders/${other.id}/status`, { status: 'delivered' }, agentB)).statusCode).toBe(403);
    expect((await api('GET', '/shipping/exports', undefined, agentB)).statusCode).toBe(403);
  });

  it('confirms with comments, cancels with a reason', async () => {
    const order = await find('Client 100');
    await api('POST', `/orders/${order.id}/comments`, { body: 'يريد التفكير' });
    const detail = (await api('POST', `/orders/${order.id}/status`, { status: 'confirmed', comment: 'أكد لون مختلف' })).json();
    expect(detail).toMatchObject({ status: 'confirmed', commentCount: 2, lastComment: 'أكد لون مختلف' });
    // Confirmed pieces are reserved.
    const pants = (await api('GET', '/products')).json().find((p: { sku: string }) => p.sku === 'PANTS');
    expect(pants.variants.find((v: { size: string; color: string }) => v.size === '42' && v.color === 'أسود')).toMatchObject({ stock: 5, reserved: 1, available: 4 });

    const dup = await find('Client 103');
    expect((await api('POST', `/orders/${dup.id}/status`, { status: 'cancelled', cancelReason: 'طلب مكرر' })).json()).toMatchObject({ status: 'cancelled', cancelReason: 'طلب مكرر' });
  });

  it('edits pieces and offer, re-pricing from the offer list', async () => {
    const order = await find('Client 101');
    const offers = (await api('GET', '/offers')).json();
    const two = offers.find((o: { name: string }) => o.name === 'pants 2pcs 3500');
    const res = (await api('PATCH', `/orders/${order.id}`, { offerId: two.id, reason: 'غير العرض' })).json();
    expect(res).toMatchObject({ offerId: two.id, price: 3500, units: 2, commentCount: 1 });
    const pants = (await api('GET', '/products')).json().find((p: { sku: string }) => p.sku === 'PANTS');
    const items = [
      { productId: pants.id, size: '40', color: 'أسود', quantity: 1 },
      { productId: pants.id, size: '40', color: 'بني', quantity: 1 },
    ];
    expect((await api('PATCH', `/orders/${order.id}`, { items })).json()).toMatchObject({ itemsLabel: '40 أسود + 40 بني', flags: ['phone'] });
  });
});

describe('carriers, shipping and stock', () => {
  let orderId: string;

  it('shows the delivery price for the customer wilaya', async () => {
    const [carrier] = (await api('GET', '/carriers')).json();
    await api('PUT', `/carriers/${carrier.id}/rates`, [{ wilayaCode: 16, homeFee: 400, deskFee: 250 }]);
    orderId = (await find('Client 100')).id;
    expect((await api('GET', `/orders/${orderId}`)).json().deliveryFee).toBe(400);
    expect((await api('PATCH', `/orders/${orderId}`, { deliveryType: 'stopdesk', stopdeskId: '163001' })).json().deliveryFee).toBe(250);
    await api('PATCH', `/orders/${orderId}`, { deliveryType: 'home', stopdeskId: null });
  });

  it('exports after review and takes the pieces out of stock', async () => {
    const other = (await find('Client 101')).id;
    const preview = (await api('POST', '/shipping/preview', { ids: [orderId, other] })).json();
    expect(preview.headers[0]).toBe('Wilaya de départ');
    expect(preview.rows.find((r: { id: string }) => r.id === orderId).errors).toEqual([]);
    expect(preview.rows.find((r: { id: string }) => r.id === other).errors.length).toBeGreaterThan(0);
    expect((await api('POST', '/shipping/exports', { ids: [orderId, other] })).statusCode).toBe(422);

    const batch = (await api('POST', '/shipping/exports', { ids: [orderId] })).json();
    expect((await api('GET', `/orders/${orderId}`)).json().status).toBe('ready_for_carrier');
    const file = await api('GET', `/shipping/exports/${batch.id}/file`);
    expect(file.headers['content-type']).toContain('spreadsheetml');

    const pants = (await api('GET', '/products')).json().find((p: { sku: string }) => p.sku === 'PANTS');
    expect(pants.variants.find((v: { size: string; color: string }) => v.size === '42' && v.color === 'أسود')).toMatchObject({ stock: 4, reserved: 0 });
    const moves = (await api('GET', '/inventory/movements')).json();
    expect(moves.filter((m: { type: string }) => m.type === 'ship')).toHaveLength(3);
  });

  it('carrier webhook marks the parcel returned, then the return is restocked', async () => {
    const reference = (await api('GET', `/orders/${orderId}`)).json().reference;
    expect((await app.inject({ method: 'GET', url: '/api/webhooks/yalidine?crc_token=abc123' })).body).toBe('abc123');
    const res = await app.inject({
      method: 'POST',
      url: '/api/webhooks/yalidine',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ type: 'parcel_status_updated', events: [{ data: { order_id: reference, tracking: 'yal-1', status: 'Retourné au vendeur' } }] }),
    });
    expect(res.json()).toMatchObject({ ok: true, applied: 1 });
    expect((await api('GET', `/orders/${orderId}`)).json()).toMatchObject({ status: 'returned', carrierTracking: 'yal-1' });

    expect((await api('POST', `/orders/${orderId}/return-received`, { condition: 'restock' })).json().status).toBe('return_received');
    const pants = (await api('GET', '/products')).json().find((p: { sku: string }) => p.sku === 'PANTS');
    expect(pants.variants.find((v: { size: string; color: string }) => v.size === '42' && v.color === 'أسود').stock).toBe(5);
  });

  it('the customer history now warns about the return', async () => {
    await ingest('Sheet1', [lead('104', { full_name: 'Client 104 returns' })]);
    const next = await find('Client 104');
    expect(next.risk).toBe('watch');
    // A parcel was already sent to this phone: small "ordered before" warning.
    expect(next.flags).toContain('repeat');
  });

  it('sends parcels through the API with configurable extra fields (can_open)', async () => {
    const [carrier] = (await api('GET', '/carriers')).json();
    await api('PUT', `/carriers/${carrier.id}`, { ...carrier, apiEnabled: true, credentials: { apiId: 'id', apiToken: 'token' } });
    const order = await find('Client 104');
    await api('PATCH', `/orders/${order.id}`, {}); // no-op
    await api('POST', `/orders/${order.id}/status`, { status: 'confirmed' });

    let sent: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ [String(sent[0]!.order_id)]: { success: true, tracking: 'yal-API1' } }), { status: 200 });
    }));
    const res = (await api('POST', '/shipping/send', { ids: [order.id] })).json();
    vi.unstubAllGlobals();
    expect(res.results[0]).toMatchObject({ ok: true, tracking: 'yal-API1' });
    expect(sent[0]).toMatchObject({ can_open: false, is_stopdesk: false, product_list: 'p 3pcs 4999', to_wilaya_name: 'Alger' });
    // No dimensions: Yalidine would mark the parcel "over 5 kg".
    expect(sent[0]).not.toHaveProperty('weight');
    expect(sent[0]).not.toHaveProperty('length');
    expect((await api('GET', `/orders/${order.id}`)).json().status).toBe('sent_to_carrier');
  });

  it('explains the Cloudflare 403 / 1106 error', async () => {
    const [carrier] = (await api('GET', '/carriers')).json();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('error code: 1106', { status: 403, headers: { 'cf-ray': 'a420504a18840f8d-EWR' } })));
    const res = (await api('POST', `/carriers/${carrier.id}/test`)).json();
    vi.unstubAllGlobals();
    expect(res).toMatchObject({ ok: false, status: 403, cfRay: 'a420504a18840f8d-EWR' });
    expect(res.message).toContain('1106');
  });

  it('follows the parcel to delivery: out for delivery, failed attempt with its reason, hourly check, no going back', async () => {
    const order = await find('Client 104');
    const hook = (status: string, reason?: string) =>
      app.inject({
        method: 'POST',
        url: '/api/webhooks/yalidine',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ type: 'parcel_status_updated', events: [{ data: { tracking: 'yal-API1', status, ...(reason ? { reason } : {}) } }] }),
      });
    const detail = async () => (await api('GET', `/orders/${order.id}`)).json();

    await hook('Sorti en livraison');
    expect((await detail()).status).toBe('out_for_delivery');
    await hook('Tentative échouée', 'Client ne répond pas');
    expect(await detail()).toMatchObject({ status: 'delivery_failed', carrierStatus: 'Tentative échouée — Client ne répond pas' });
    // The same news twice (webhook + hourly check) is recorded once.
    expect((await hook('Tentative échouée', 'Client ne répond pas')).json()).toMatchObject({ applied: 0 });

    // Hourly check (missed webhook): the carrier says delivered.
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      expect(String(url)).toContain('/parcels/?tracking=yal-API1');
      return new Response(JSON.stringify({ data: [{ tracking: 'yal-API1', last_status: 'Livré' }] }), { status: 200 });
    }));
    const sync = (await api('POST', '/shipping/sync')).json();
    vi.unstubAllGlobals();
    expect(sync).toMatchObject({ checked: 1, applied: 1 });
    expect((await detail()).status).toBe('delivered');

    // An older event arriving late never moves it back.
    await hook('Centre');
    expect((await detail()).status).toBe('delivered');

    // Payment news: in the history, the parcel's status and label stay.
    const paid = await app.inject({
      method: 'POST',
      url: '/api/webhooks/yalidine',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ type: 'parcel_payment_updated', events: [{ event_type: 'parcel_payment_updated', data: { tracking: 'yal-API1', payment_status: 'receivable' } }] }),
    });
    expect(paid.json()).toMatchObject({ applied: 1 });
    expect(await detail()).toMatchObject({ status: 'delivered', carrierStatus: 'Livré' });
    const timeline = (await api('GET', `/orders/${order.id}/timeline`)).json();
    expect(JSON.stringify(timeline)).toContain('receivable');
  });

  it('never links a parcel whose visible name letters belong to someone else', async () => {
    type Item = { id: string; customerName: string; phone: string | null; status: string; wilayaCode: number | null; price: number; carrierTracking: string | null };
    const items: Item[] = (await api('GET', '/orders?pageSize=100')).json().items;
    const o = items.find((i) => !i.carrierTracking && i.status !== 'cancelled' && i.phone && /^[a-z]/i.test(i.customerName) && !/^[qz]/i.test(i.customerName))!;
    const phone = o.phone!;
    const parcel = { tracking: 'yal-CLASH', order_id: '', firstname: 'Q*****', familyname: 'Z****', contact_phone: phone[0] + '********' + phone[phone.length - 1], to_wilaya_id: o.wilayaCode ?? undefined, price: o.price, date_creation: '2099-01-01 10:00:00', last_status: 'Livré' };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify({ has_more: false, data: String(url).includes('page=1&') ? [parcel] : [] }), { status: 200 })));
    const preview = (await api('POST', '/shipping/link-existing', { apply: false })).json();
    vi.unstubAllGlobals();
    expect(preview.links.find((l: { tracking: string }) => l.tracking === 'yal-CLASH')).toBeUndefined();
  });

  it('links parcels sent before the platform to their orders (reference, then masked clues), without moving stock', async () => {
    type Item = { id: string; reference: string; customerName: string; phone: string | null; status: string; wilayaCode: number | null; price: number; carrierTracking: string | null; createdAt: string };
    const items: Item[] = (await api('GET', '/orders?pageSize=100')).json().items;
    const free = items.filter((o) => !o.carrierTracking && o.status !== 'cancelled' && o.phone && o.wilayaCode);
    const byRef = free[0]!;
    const target = free.find((o) => o.id !== byRef.id && o.price > 0)!;
    // Yalidine lists hide phones and names: "0********1", "C*****t".
    const mask = (s: string) => s[0] + '*'.repeat(s.length - 2) + s[s.length - 1];
    const moves = (await api('GET', '/inventory/movements')).json().length;
    const parcels = [
      { tracking: 'yal-OLD1', order_id: byRef.reference, firstname: '/', familyname: 'X***', contact_phone: '0********1', date_creation: '2099-01-01 10:00:00', last_status: 'Centre' },
      { tracking: 'yal-OLD2', order_id: '', firstname: '/', familyname: target.customerName.split(' ').map(mask).join(' '), contact_phone: mask(target.phone!), to_wilaya_id: target.wilayaCode, price: target.price, date_creation: '2099-01-01 11:00:00', last_status: 'Livré' },
      { tracking: 'yal-OLD3', order_id: 'x', firstname: '/', familyname: 'N*****y', contact_phone: '0********9', to_wilaya_id: 58, price: 1, date_creation: '2099-01-01 12:00:00', last_status: 'Livré' },
      { tracking: 'yal-API1', order_id: '', firstname: '/', familyname: 'K***n', contact_phone: '0********8', date_creation: '2099-01-01 12:00:00', last_status: 'Livré' },
    ];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify({ has_more: false, data: String(url).includes('page=1&') ? parcels : [] }), { status: 200 })));
    const preview = (await api('POST', '/shipping/link-existing', { apply: false })).json();
    expect(preview).toMatchObject({ parcels: 4, alreadyLinked: 1 });
    expect(preview.unlinked.map((u: { tracking: string }) => u.tracking)).toEqual(['yal-OLD3']);
    expect(preview.links).toEqual([
      expect.objectContaining({ orderId: byRef.id, tracking: 'yal-OLD1', to: 'carrier_received', clues: ['reference'] }),
      expect.objectContaining({ orderId: target.id, tracking: 'yal-OLD2', to: 'delivered', strong: true, clues: expect.arrayContaining(['phone', 'wilaya', 'price', 'name']) }),
    ]);
    expect((await api('GET', `/orders/${byRef.id}`)).json().carrierTracking).toBeNull(); // preview changes nothing

    await api('POST', '/shipping/link-existing', { apply: true, trackings: ['yal-OLD1', 'yal-OLD2'] });
    vi.unstubAllGlobals();
    expect((await api('GET', `/orders/${byRef.id}`)).json()).toMatchObject({ status: 'carrier_received', carrierTracking: 'yal-OLD1', carrierStatus: 'Centre' });
    expect((await api('GET', `/orders/${target.id}`)).json()).toMatchObject({ status: 'delivered', carrierTracking: 'yal-OLD2' });
    expect((await api('GET', '/inventory/movements')).json().length).toBe(moves);

    // A wrong match is undone: back to the earlier status, no parcel, still no stock movement.
    const unlinked = (await api('POST', '/shipping/unlink', { orderId: byRef.id })).json();
    expect(unlinked).toMatchObject({ status: byRef.status });
    expect((await api('GET', `/orders/${byRef.id}`)).json()).toMatchObject({ status: byRef.status, carrierTracking: null });
    expect((await api('GET', '/inventory/movements')).json().length).toBe(moves);

    // Linked by hand: the parcel's status is read from the carrier.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: [{ tracking: 'yal-MAN1', last_status: 'Livré' }] }), { status: 200 })));
    const manual = (await api('POST', '/shipping/link-manual', { tracking: 'yal-MAN1', reference: byRef.reference })).json();
    vi.unstubAllGlobals();
    expect(manual).toMatchObject({ ok: true, status: 'delivered' });
    expect((await api('GET', `/orders/${byRef.id}`)).json()).toMatchObject({ status: 'delivered', carrierTracking: 'yal-MAN1' });
    expect((await api('POST', '/shipping/link-manual', { tracking: 'yal-MAN1', reference: target.reference })).statusCode).toBe(409);
  });

  it('delivery statistics count parcels only: rates, money, payments, failure reasons', async () => {
    const s = (await api('GET', '/stats/shipping')).json();
    const crm = (await api('GET', '/stats')).json();
    expect(s.totals.parcels).toBeGreaterThan(0);
    expect(s.totals.parcels).toBeLessThan(crm.totals.all); // new / cancelled orders are not parcels
    expect(s.totals.parcels).toBe(s.byStatus.reduce((n: number, x: { count: number }) => n + x.count, 0));
    const finished = s.totals.delivered + s.totals.returned;
    expect(s.totals.deliveryRate).toBeCloseTo((s.totals.delivered / finished) * 100, 0);
    expect(s.totals.deliveryRate + s.totals.returnRate).toBeCloseTo(100, 0);
    expect(s.payments).toEqual(expect.arrayContaining([expect.objectContaining({ status: 'receivable', count: 1 })]));
    expect(s.failReasons).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'Client ne répond pas' })]));
    expect(s.byWilaya.length).toBeGreaterThan(0);
    expect((await api('GET', '/stats/shipping?from=2100-01-01')).json().totals.parcels).toBe(0);
  });

  it('says the database is down (Neon quota) instead of a bare server error', async () => {
    const spy = vi.spyOn(app.db, 'select').mockImplementationOnce(() => {
      throw new Error('Your account or project has exceeded the compute time quota. Upgrade your plan to increase limits.');
    });
    const res = await api('GET', '/carriers');
    spy.mockRestore();
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toContain('Neon');
  });

  it('after a Yalidine ban the platform stops calling it instead of prolonging the ban', async () => {
    const [carrier] = (await api('GET', '/carriers')).json();
    const banned = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'Rate limit exceeded, access temporarily banned', code: 429 } }), { status: 429 }));
    vi.stubGlobal('fetch', banned);
    const first = (await api('POST', `/carriers/${carrier.id}/test`)).json();
    const again = (await api('POST', `/carriers/${carrier.id}/test`)).json();
    await api('POST', '/shipping/sync');
    vi.unstubAllGlobals();
    resetYalidineGates();
    expect(first).toMatchObject({ ok: false, status: 429 });
    expect(first.message).toContain('حظر مؤقت');
    expect(again.message).toContain('لن تتصل به قبل');
    expect(banned).toHaveBeenCalledTimes(1); // only the first request reached Yalidine
  });

  it('agents send confirmed orders themselves when the setting allows it', async () => {
    const agent = await login('a@test.dz', 'agent-pass');
    expect((await api('GET', '/auth/me', undefined, agent)).json().permissions).toContain('shipping.send');
    expect((await api('POST', '/shipping/preview', { ids: [] }, agent)).statusCode).not.toBe(403);
    expect((await api('GET', '/shipping/exports', undefined, agent)).statusCode).toBe(403); // files stay with managers
    const settings = (await api('GET', '/settings')).json();
    await api('PUT', '/settings', { ...settings, agentsCanShip: false });
    expect((await api('POST', '/shipping/send', { ids: [] }, agent)).statusCode).toBe(403);
    expect((await api('GET', '/auth/me', undefined, agent)).json().permissions).not.toContain('shipping.send');
    await api('PUT', '/settings', { ...settings, agentsCanShip: true });
  });
});

describe('admin', () => {
  it('soft-deletes, restores and deletes by filter', async () => {
    const before = (await api('GET', '/orders')).json().total;
    const one = (await find('Web Client')).id;
    expect((await api('POST', '/orders/bulk', { action: 'delete', ids: [one] })).json().affected).toBe(1);
    expect((await api('GET', '/orders')).json().total).toBe(before - 1);
    await api('POST', '/orders/bulk', { action: 'restore', ids: [one] });
    expect((await api('POST', '/orders/delete-by-filter', { filter: { q: 'Web Client' }, confirmCount: 5 })).statusCode).toBe(409);
    expect((await api('POST', '/orders/delete-by-filter', { filter: { q: 'Web Client' }, confirmCount: 1 })).json().affected).toBe(1);
  });

  it('filters by date (Algeria days)', async () => {
    expect((await api('GET', '/orders?from=2026-09-28&to=2026-09-28')).json().total).toBe(4);
    expect((await api('GET', '/orders?from=2026-09-29')).json().total).toBe(0);
  });

  it('computes stats with return rate and cancel reasons', async () => {
    const stats = (await api('GET', '/stats')).json();
    expect(stats.totals).toMatchObject({ returned: 1, cancelled: 1 });
    expect(stats.cancelReasons).toEqual([{ reason: 'طلب مكرر', count: 1 }]);
    expect(stats.byWilaya[0]).toMatchObject({ wilayaCode: 16, returned: 1 });
  });

  it('lists sources and renders the Apps Script', async () => {
    const list = (await api('GET', '/sources')).json();
    expect(list.find((s: { id: number }) => s.id === source.id)).toMatchObject({ orderCount: 4 });
    expect(list[0].token).toBeUndefined();
    const script = (await api('GET', `/sources/${source.id}/apps-script`)).body;
    expect(script).toContain('function setupTouraya');
    expect(script).toContain(source.token);
  });

  it('blacklists a customer', async () => {
    const order = (await api('GET', `/orders/${(await find('Client 104')).id}`)).json();
    await api('PUT', `/customers/${order.customer.id}/blacklist`, { blacklisted: true, reason: 'يرفض الاستلام' });
    expect((await find('Client 104')).flags).toContain('blacklisted');
  });
});

describe('fixes from the first real use', () => {
  it('the source offer wins over ad / campaign names (the 2pcs vs 3pcs bug)', async () => {
    // Legacy-form source configured for "pants 3pcs 4999", but the ad is named after the 2pcs offer.
    const res = await ingest('Sheet1', [lead('200', { full_name: 'Client 200', form_name: 'old form', campaign_name: 'pants offer 2 - 3500', ad_name: 'pants 2pcs' })]);
    expect(res.json().created).toBe(1);
    expect(await find('Client 200')).toMatchObject({ offerName: 'pants 3pcs 4999', price: 4999 });
  });

  it('an offer chosen by the customer in the form still wins', async () => {
    await ingest('Sheet1', [lead('201', { full_name: 'Client 201', 'العرض': 'suit white - 6500' })]);
    expect(await find('Client 201')).toMatchObject({ offerName: 'suit white - 6500', price: 6500 });
  });

  it('finds wilaya and commune inside a free-text address (legacy forms)', async () => {
    const { 'الولاية': _w, 'البلدية': _c, ...rest } = lead('202', { full_name: 'Client 202' });
    await ingest('Sheet1', [{ ...rest, 'العنوان': 'حي 20 أوت بوفاريك البليدة' }]);
    expect(await find('Client 202')).toMatchObject({ wilayaCode: 9, communeName: 'Boufarik' });
  });

  it('bulk "change offer" fixes orders that came in with the wrong offer', async () => {
    const offers = (await api('GET', '/offers')).json();
    const two = offers.find((o: { name: string }) => o.name === 'pants 2pcs 3500');
    const order = await find('Client 200');
    expect((await api('POST', '/orders/bulk', { action: 'offer', ids: [order.id], offerId: two.id })).json().affected).toBe(1);
    expect(await find('Client 200')).toMatchObject({ offerName: 'pants 2pcs 3500', price: 3500, units: 2 });
  });

  it('reprocess fills empty fields after fixing the column mapping, never overwriting edits', async () => {
    const { 'الولاية': _w, 'البلدية': _c, ...rest } = lead('203', { full_name: 'Client 203' });
    // A free-text address in an unknown column is not taken by itself (only clear answers are).
    await ingest('Sheet1', [{ ...rest, 'مكان التوصيل': 'حي 20 أوت بوفاريك البليدة' }]);
    expect(await find('Client 203')).toMatchObject({ wilayaCode: null, communeName: null });
    // Admin maps the unknown column to "address", then reprocesses.
    await api('PUT', `/sources/${source.id}`, { ...source, fieldMap: { address: ['مكان التوصيل'] } });
    const res = (await api('POST', `/sources/${source.id}/reprocess`)).json();
    expect(res.updated).toBeGreaterThanOrEqual(1);
    expect(await find('Client 203')).toMatchObject({ wilayaCode: 9, communeName: 'Boufarik' });
  });

  it('removes a source: stops receiving, keeps its orders', async () => {
    const created = (await api('POST', '/sources', { name: 'To remove', type: 'webhook', offerId: null, importFrom: '2026-01-01' })).json();
    const { url } = (await api('GET', `/sources/${created.id}/endpoint`)).json();
    await app.inject({ method: 'POST', url: new URL(url).pathname, payload: { id: 'rm-1', name: 'Removed source client', phone: '0770111222' } });
    expect((await app.inject({ method: 'DELETE', url: `/api/sources/${created.id}`, headers: { cookie: adminCookie } })).json()).toEqual({ ok: true });
    expect((await api('GET', '/sources')).json().some((s: { id: number }) => s.id === created.id)).toBe(false);
    // The old link no longer accepts orders, the existing order stays.
    expect((await app.inject({ method: 'POST', url: new URL(url).pathname, payload: { id: 'rm-2', name: 'x', phone: '0770111223' } })).statusCode).toBe(401);
    expect((await find('Removed source client')).sourceName).toBe('To remove');
  });

  it('removes offers, products and employees without losing history', async () => {
    const del = (url: string) => app.inject({ method: 'DELETE', url: `/api${url}`, headers: { cookie: adminCookie } });
    const offers = (await api('GET', '/offers')).json();
    const suit = offers.find((o: { name: string }) => o.name === 'suit white - 6500');
    expect((await del(`/offers/${suit.id}`)).statusCode).toBe(200);
    expect((await api('GET', '/offers')).json().some((o: { id: number }) => o.id === suit.id)).toBe(false);
    expect((await find('Client 201')).offerName).toBe('suit white - 6500'); // past order keeps its offer

    const product = (await api('GET', '/products')).json().find((p: { sku: string }) => p.sku === 'SUIT-W');
    expect((await del(`/products/${product.id}`)).statusCode).toBe(200);
    expect((await api('GET', '/products')).json().some((p: { id: number }) => p.id === product.id)).toBe(false);

    const agent = (await api('GET', '/users')).json().find((u: { email: string }) => u.email === 'b@test.dz');
    expect((await del(`/users/${agent.id}`)).statusCode).toBe(200);
    expect((await api('GET', '/users')).json().some((u: { id: number }) => u.id === agent.id)).toBe(false);
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'b@test.dz', password: 'agent-pass' } })).statusCode).toBe(401);
    // The same e-mail can be used again for a new account.
    expect((await api('POST', '/users', { name: 'Agent B2', email: 'b@test.dz', password: 'agent-pass', role: 'agent' })).statusCode).toBe(200);
    // An admin cannot remove themself.
    const me = (await api('GET', '/auth/me')).json();
    expect((await del(`/users/${me.id}`)).statusCode).toBe(400);
  });
});

describe('pieces, price tiers, returns and live events', () => {
  let pantsId: number;
  const pieces = (n: number, size = '40', color = 'أسود') => Array.from({ length: n }, () => ({ productId: pantsId, size, color, quantity: 1 }));

  it('changing the number of pieces re-prices from the product tiers (1 = 2100, 2 = 3500, 3 = 4999)', async () => {
    const pants = (await api('GET', '/products')).json().find((p: { sku: string }) => p.sku === 'PANTS');
    pantsId = pants.id;
    await api('POST', '/offers', { productId: pantsId, name: 'pants 1pc 2100', carrierName: 'p 1pc 2100', units: 1, price: 2100 });
    await ingest('Sheet1', [lead('300', { full_name: 'Client 300' })]); // 3pcs offer (source default)
    const order = await find('Client 300');
    expect(order).toMatchObject({ price: 4999, units: 3 });

    expect((await api('PATCH', `/orders/${order.id}`, { items: pieces(1) })).json()).toMatchObject({ price: 2100, offerName: 'pants 1pc 2100', units: 1 });
    expect((await api('PATCH', `/orders/${order.id}`, { items: pieces(2) })).json()).toMatchObject({ price: 3500, offerName: 'pants 2pcs 3500' });
    const four = (await api('PATCH', `/orders/${order.id}`, { items: pieces(4) })).json();
    expect(four).toMatchObject({ price: 7000, units: 4, suggestedPrice: { price: 7000 } });
    // A price typed by the agent is kept.
    expect((await api('PATCH', `/orders/${order.id}`, { items: pieces(3), price: 4500 })).json()).toMatchObject({ price: 4500, units: 3 });
  });

  it('mixed pieces: 2 black + 1 brown, sizes 40 and 42', async () => {
    const order = await find('Client 300');
    const items = [
      { productId: pantsId, size: '40', color: 'أسود', quantity: 1 },
      { productId: pantsId, size: '42', color: 'أسود', quantity: 1 },
      { productId: pantsId, size: '42', color: 'بني', quantity: 1 },
    ];
    const res = (await api('PATCH', `/orders/${order.id}`, { items })).json();
    expect(res.itemsLabel).toBe('40 أسود + 42 أسود + 42 بني');
    expect(res.items.every((i: { variantId: number | null }) => i.variantId !== null)).toBe(true);
    expect(res.price).toBe(4500); // same number of pieces: price untouched
  });

  it('new colors/sizes asked by the customer are added from the order, then the pieces are filled', async () => {
    await ingest('Sheet1', [lead('301', { full_name: 'Client 301', 'المقاس': '54', 'الألوان': 'البيج الفاتح|الاحمر العنابي|البني' })]);
    const order = await find('Client 301');
    expect(order.flags).toContain('variants');
    await api('POST', `/products/${pantsId}/options`, { sizes: ['54'], colors: ['البيج الفاتح', 'الاحمر العنابي'] });
    const res = (await api('POST', `/orders/${order.id}/redraft`)).json();
    expect(res.itemsLabel).toBe('54 البيج الفاتح + 54 الاحمر العنابي + 54 بني');
    expect(res.flags).not.toContain('variants');
  });

  it('agents can add options but not edit products', async () => {
    const agent = await login('a@test.dz', 'agent-pass');
    expect((await api('POST', `/products/${pantsId}/options`, { colors: ['أخضر'] }, agent)).statusCode).toBe(200);
    expect((await api('PUT', `/products/${pantsId}`, { name: 'x' }, agent)).statusCode).toBe(403);
  });

  it('returns: registered by hand, checked in piece by piece, linked to another order, in stock and stats', async () => {
    const order = await find('Client 300');
    await api('POST', `/orders/${order.id}/status`, { status: 'confirmed' });
    await api('POST', '/shipping/exports', { ids: [order.id] });
    const stockOf = async (size: string, color: string) =>
      (await api('GET', '/products')).json().find((p: { id: number }) => p.id === pantsId).variants.find((v: { size: string; color: string }) => v.size === size && v.color === color).stock;
    const before = { s40: await stockOf('40', 'أسود'), s42: await stockOf('42', 'أسود'), b42: await stockOf('42', 'بني') };

    // No carrier webhook: the manager registers the return by hand.
    expect((await api('POST', `/orders/${order.id}/status`, { status: 'returned' })).json().status).toBe('returned');

    const detail = (await api('GET', `/orders/${order.id}`)).json();
    const [p1, p2, p3] = detail.items;
    const statsBefore = (await api('GET', '/stats')).json().returns;
    const other = await find('Client 301');
    const res = (await api('POST', `/orders/${order.id}/return-received`, {
      items: [{ itemId: p1.id, condition: 'restock' }, { itemId: p2.id, condition: 'damaged' }, { itemId: p3.id, condition: 'kept' }],
      linkOrderReference: other.reference,
    })).json();
    expect(res).toMatchObject({ status: 'return_received', related: { reference: other.reference } });
    expect(res.items.map((i: { returnCondition: string }) => i.returnCondition)).toEqual(['restock', 'damaged', 'kept']);
    expect((await api('GET', `/orders/${other.id}`)).json().related.reference).toBe(res.reference);

    expect(await stockOf('40', 'أسود')).toBe(before.s40 + 1); // back on the shelf
    expect(await stockOf('42', 'أسود')).toBe(before.s42); // in then written off
    expect(await stockOf('42', 'بني')).toBe(before.b42); // never came back
    const moves = (await api('GET', '/inventory/movements')).json().filter((m: { orderReference: string }) => m.orderReference === res.reference);
    expect(moves.map((m: { type: string }) => m.type).sort()).toEqual(['damaged', 'return', 'return', 'ship', 'ship', 'ship']);

    const after = (await api('GET', '/stats')).json().returns;
    expect(after.restocked - statsBefore.restocked).toBe(1);
    expect(after.damaged - statsBefore.damaged).toBe(1);
    expect(after.kept - statsBefore.kept).toBe(1);
    expect(after.lossCost - statsBefore.lossCost).toBe(1800); // 2 pieces × 900 cost
    expect(after.topVariants.length).toBeGreaterThan(0);
  });

  it('re-order creates a linked new order for the same customer', async () => {
    const order = await find('Client 300');
    const created = (await api('POST', `/orders/${order.id}/reorder`, { status: 'confirmed' })).json();
    expect(created).toMatchObject({ status: 'confirmed', customerName: 'Client 300', units: 3, related: { id: order.id } });
    expect(created.id).not.toBe(order.id);
  });

  it('the carrier file labels a 4-piece order with the real offer combination', async () => {
    await ingest('Sheet1', [lead('302', { full_name: 'Client 302' })]);
    const order = await find('Client 302');
    await api('PATCH', `/orders/${order.id}`, { items: pieces(4) });
    await api('POST', `/orders/${order.id}/status`, { status: 'confirmed' });
    const preview = (await api('POST', '/shipping/preview', { ids: [order.id] })).json();
    expect(preview.rows[0].cells[preview.headers.indexOf('produit')]).toBe('2 × p 2pcs 3500');
  });

  it('a product is saved with its price by quantity; the lines become its offers', async () => {
    const created = (await api('POST', '/products', {
      name: 'Shirt', sku: 'SHIRT', sizes: ['M'], colors: ['أبيض'],
      tiers: [{ units: 1, price: 1500 }, { units: 2, price: 2800, name: 'shirt offer 2' }],
      stockIn: [{ size: 'M', color: 'أبيض', quantity: 12 }],
    })).json();
    const shirt = created.find((p: { sku: string }) => p.sku === 'SHIRT');
    expect(shirt.variants[0]).toMatchObject({ size: 'M', color: 'أبيض', stock: 12 }); // first stock entered with the product
    const tiersOf = async () => (await api('GET', '/offers')).json().filter((o: { productId: number }) => o.productId === shirt.id);
    const first = await tiersOf();
    expect(first.map((o: { units: number; price: number; carrierName: string; name: string }) => [o.units, o.price, o.carrierName, o.name])).toEqual([
      [1, 1500, 's 1pc 1500', 'Shirt 1pc 1500'],
      [2, 2800, 's 2pcs 2800', 'shirt offer 2'],
    ]);
    // Edit: new price for 2 (same offer kept), add 3, remove 1.
    const two = first.find((o: { units: number }) => o.units === 2);
    await api('PUT', `/products/${shirt.id}`, {
      name: 'Shirt', sku: 'SHIRT', sizes: ['M'], colors: ['أبيض'],
      tiers: [{ id: two.id, units: 2, price: 2700, name: two.name, carrierName: '' }, { units: 3, price: 3900 }],
    });
    const after = await tiersOf();
    expect(after.map((o: { id: number; units: number; price: number }) => [o.units, o.price])).toEqual([[2, 2700], [3, 3900]]);
    expect(after[0].id).toBe(two.id);
    // Same quantity twice is refused.
    const dup = await api('PUT', `/products/${shirt.id}`, { name: 'Shirt', tiers: [{ units: 2, price: 1 }, { units: 2, price: 2 }] });
    expect(dup.statusCode).toBe(400);
  });

  it('a first-time customer has no "ordered before" warning', async () => {
    await ingest('Sheet1', [lead('305', { full_name: 'Client 305 first', 'رقمك_الخاص_للتواصل_معاك': '0669 11 22 33', phone_number: 'p:+213669112233' })]);
    expect((await find('Client 305')).flags).not.toContain('repeat');
  });

  it('a product with one size: pieces always carry it (new and old orders)', async () => {
    const list = (await api('POST', '/products', { name: 'Skirt', sku: 'SKIRT', sizes: ['Standard'], colors: ['أسود', 'بيج'], tiers: [{ units: 1, price: 2200 }] })).json();
    const skirt = list.find((p: { sku: string }) => p.sku === 'SKIRT');
    await ingest('Sheet1', [lead('306', { full_name: 'Client 306 skirt' })]);
    const order = await find('Client 306');
    await api('PATCH', `/orders/${order.id}`, { items: [{ productId: skirt.id, size: null, color: 'بيج', quantity: 1 }] });
    const piece = async () => (await api('GET', `/orders/${order.id}`)).json().items[0];
    expect(await piece()).toMatchObject({ size: 'Standard', color: 'بيج' });
    expect((await piece()).variantId).not.toBeNull();
    // An order saved before this rule: fixed once at start-up.
    await database.db.execute(sql`update order_items set size = '', variant_id = null where order_id = ${order.id}`);
    await fillSingleOptions(database.db);
    expect(await piece()).toMatchObject({ size: 'Standard', color: 'بيج' });
    expect((await piece()).variantId).not.toBeNull();
  });

  it('an order deleted for good is not imported again when the sheet re-sends its lead', async () => {
    await ingest('Sheet1', [lead('307', { full_name: 'Client 307 test' })]);
    const order = await find('Client 307');
    await api('POST', '/orders/bulk', { action: 'delete', ids: [order.id] });
    expect((await api('POST', '/orders/bulk', { action: 'purge', ids: [order.id] })).json()).toMatchObject({ affected: 1 });
    const again = (await ingest('Sheet1', [lead('307', { full_name: 'Client 307 test' })])).json();
    expect(again.results[0]).toMatchObject({ result: 'skipped', reason: 'deleted' });
    expect(await find('Client 307')).toBeUndefined();
  });

  it('pushes new orders to open browsers (live notifications)', async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as { port: number };
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/api/events/stream`, { headers: { cookie: adminCookie }, signal: controller.signal });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    let text = '';
    const readUntil = async (needle: string) => {
      while (!text.includes(needle)) text += new TextDecoder().decode((await reader.read()).value);
    };
    await readUntil('event: ready');
    await ingest('Sheet1', [lead('303', { full_name: 'Client 303' })]);
    await readUntil('event: order.created');
    controller.abort();
  });
});

describe('Facebook Lead Ads connected directly', () => {
  // A fake Graph API: pages, forms, leads, and Meta checking the webhook address like the real one does.
  let graphServer: import('node:http').Server;
  const lead = (id: string, name: string, colors: string[]) => ({
    id,
    created_time: new Date().toISOString().replace('Z', '+0000').replace(/\.\d+/, ''),
    form_id: 'F1',
    ad_name: 'video A',
    campaign_name: 'skirt oct',
    platform: 'fb',
    field_data: [
      { name: 'full_name', values: [name] },
      { name: 'phone_number', values: ['+213661445566'] },
      { name: 'رقمك_الخاص_للتواصل_معاك', values: ['0661445566'] },
      { name: 'conditional_question_1', values: ['وهران'] },
      { name: 'conditional_question_2', values: ['بئر الجير'] },
      { name: 'المقاس', values: ['42'] },
      { name: 'اختاري_الالوان', values: colors },
    ],
  });
  const leads: Record<string, ReturnType<typeof lead>> = { L1: lead('L1', 'FB direct 1', ['أسود', 'رمادي']), L2: lead('L2', 'FB direct 2', ['بني']), L3: { ...lead('L3', 'Brand page lead', ['بني']), form_id: 'F2' } };
  const creds = { appId: '123456', appSecret: 'app-secret-abcdef', token: 'system-user-token-0123456789' };
  const sign = (body: string) => `sha256=${require('node:crypto').createHmac('sha256', creds.appSecret).update(body).digest('hex')}`;

  beforeAll(async () => {
    const http = await import('node:http');
    graphServer = http.createServer(async (req, res) => {
      const url = new URL(req.url!, 'http://graph');
      const send = (code: number, body: unknown) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      const p = url.pathname;
      if (p === '/me/accounts') return send(200, { data: [{ id: 'PAGE1', name: 'Touraya', access_token: 'page-token' }, { id: 'PAGE2', name: 'Touraya Brand', access_token: 'page2-token' }] });
      if (p === `/${creds.appId}/subscriptions` && req.method === 'POST') {
        const check = await app.inject({ method: 'GET', url: `/api/meta/webhook?hub.mode=subscribe&hub.verify_token=${url.searchParams.get('verify_token')}&hub.challenge=42` });
        return check.body === '42' ? send(200, { success: true }) : send(400, { error: { message: 'verify failed', code: 2200 } });
      }
      if (p === '/PAGE1/subscribed_apps' || p === '/PAGE2/subscribed_apps') return send(200, { success: true });
      if (p === '/PAGE2/leadgen_forms') return send(200, { data: [{ id: 'F2', name: 'pants 2pcs 3500 - brand' }] });
      if (p === '/F2/leads') return send(200, { data: [] });
      if (p === '/F2') return send(200, { id: 'F2', name: 'pants 2pcs 3500 - brand' });
      if (p === '/PAGE1/leadgen_forms') return send(200, { data: [{ id: 'F1', name: 'pants 2pcs 3500 - fb direct' }] });
      if (p === '/F1/leads') return send(200, { data: [leads.L1] });
      if (p === '/F1') return send(200, { id: 'F1', name: 'pants 2pcs 3500 - fb direct' });
      const one = leads[p.slice(1)];
      if (one) return send(200, one);
      return send(404, { error: { message: 'unknown path ' + p, code: 100 } });
    });
    await new Promise<void>((r) => graphServer.listen(0, '127.0.0.1', r));
    process.env.META_GRAPH_URL = `http://127.0.0.1:${(graphServer.address() as { port: number }).port}`;
  });
  afterAll(() => graphServer.close());

  it('lists the pages of the token, connects one and brings its recent leads (all chosen colors)', async () => {
    expect((await api('POST', '/meta/pages', creds)).json()).toEqual([{ id: 'PAGE1', name: 'Touraya' }, { id: 'PAGE2', name: 'Touraya Brand' }]);
    const res = await api('POST', '/meta/connect', { ...creds, pageId: 'PAGE1' });
    expect(res.json()).toMatchObject({ pageName: 'Touraya', created: 1 });
    expect((await api('GET', '/meta')).json()).toMatchObject({ connected: true, pages: [{ pageName: 'Touraya', lastError: null }] });
    const order = await find('FB direct 1');
    const detail = (await api('GET', `/orders/${order.id}`)).json();
    expect(detail).toMatchObject({ offerName: 'pants 2pcs 3500', wilayaCode: 31, communeName: 'Bir El Djir' });
    expect(detail.items.map((i: { color: string }) => i.color)).toEqual(['أسود', 'رمادي']); // multi-select kept whole
    // Secrets never leave the server.
    expect(JSON.stringify((await api('GET', '/sources')).json())).not.toContain('page-token');
  });

  it('a webhook with a valid signature imports the new lead; a forged one is refused', async () => {
    const body = JSON.stringify({ object: 'page', entry: [{ id: 'PAGE1', changes: [{ field: 'leadgen', value: { leadgen_id: 'L2', page_id: 'PAGE1', form_id: 'F1' } }] }] });
    const forged = await app.inject({ method: 'POST', url: '/api/meta/webhook', payload: body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=00' } });
    expect(forged.statusCode).toBe(403);
    expect((await api('GET', '/meta')).json().pages[0].lastError).toContain('App Secret'); // the admin sees why
    const ok = await app.inject({ method: 'POST', url: '/api/meta/webhook', payload: body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) } });
    expect(ok.statusCode).toBe(200);
    for (let i = 0; i < 50 && !(await find('FB direct 2')); i++) await new Promise((r) => setTimeout(r, 20));
    expect(await find('FB direct 2')).toMatchObject({ customerName: 'FB direct 2' });
    expect((await api('GET', '/meta')).json().pages[0]).toMatchObject({ lastError: null, lastWebhookAt: expect.any(String) });
  });

  it('a second page connects beside the first; its leads land in its own source', async () => {
    expect((await api('POST', '/meta/connect', { ...creds, pageId: 'PAGE2' })).json()).toMatchObject({ pageName: 'Touraya Brand' });
    const pages = (await api('GET', '/meta')).json().pages as { id: number; pageName: string }[];
    expect(pages.map((p) => p.pageName)).toEqual(['Touraya', 'Touraya Brand']);
    const body = JSON.stringify({ object: 'page', entry: [{ id: 'PAGE2', changes: [{ field: 'leadgen', value: { leadgen_id: 'L3', page_id: 'PAGE2', form_id: 'F2' } }] }] });
    expect((await app.inject({ method: 'POST', url: '/api/meta/webhook', payload: body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) } })).statusCode).toBe(200);
    for (let i = 0; i < 50 && !(await find('Brand page lead')); i++) await new Promise((r) => setTimeout(r, 20));
    const order = (await api('GET', `/orders/${(await find('Brand page lead')).id}`)).json();
    expect(order.sourceName).toContain('Touraya Brand');
    // Disconnecting one page leaves the other.
    await app.inject({ method: 'DELETE', url: `/api/meta/${pages[1]!.id}`, headers: { cookie: adminCookie } });
    expect((await api('GET', '/meta')).json().pages.map((p: { pageName: string }) => p.pageName)).toEqual(['Touraya']);
  });

  it('the same lead coming again from the Google Sheet is not duplicated', async () => {
    const res = (await ingest('Sheet1', [{ id: 'l:L1', created_time: new Date().toISOString(), full_name: 'FB direct 1', phone_number: 'p:+213661445566' }])).json();
    expect(res.results[0].result).toBe('duplicate');
  });

  it('serves the public privacy page Meta asks for', async () => {
    const res = await app.inject({ method: 'GET', url: '/privacy' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('سياسة الخصوصية');
  });
});

describe('night pause', () => {
  it('night pause: nothing touches the database, the night\'s orders and parcel news come later', async () => {
    const settings = (await api('GET', '/settings')).json();
    const hour = (new Date().getUTCHours() + 1) % 24;
    await api('PUT', '/settings', { ...settings, nightPause: { enabled: true, from: hour, to: (hour + 1) % 24 } });
    const spy = vi.spyOn(app.db, 'select');

    // Sheets: "come back later" — the script keeps the rows and sends them again.
    const sheet = await ingest('Sheet1', [lead('night-1', { full_name: 'Night Client' })]);
    // Yalidine and Facebook webhooks: answered, nothing read (the morning check brings their news).
    const yal = await app.inject({ method: 'POST', url: '/api/webhooks/yalidine', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ type: 'parcel_status_updated', events: [{ data: { tracking: 'yal-1', status: 'Livré' } }] }) });
    const fb = await app.inject({ method: 'POST', url: '/api/meta/webhook', headers: { 'content-type': 'application/json' }, payload: '{"entry":[]}' });
    const reads = spy.mock.calls.length;
    spy.mockRestore();

    expect(sheet.statusCode).toBe(503);
    expect(yal.json()).toMatchObject({ ok: true, deferred: true });
    expect(fb.json()).toMatchObject({ ok: true, deferred: true });
    expect(reads).toBe(0);

    // The pause over: the same rows go in.
    await api('PUT', '/settings', { ...settings, nightPause: { enabled: false, from: 22, to: 8 } });
    expect((await ingest('Sheet1', [lead('night-1', { full_name: 'Night Client' })])).json()).toMatchObject({ created: 1 });
  });
});

describe('returned, then sent again to the same customer', () => {
  const hook = (reference: string, tracking: string, status: string) =>
    app.inject({
      method: 'POST',
      url: '/api/webhooks/yalidine',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ type: 'parcel_status_updated', events: [{ data: { order_id: reference, tracking, status } }] }),
    });
  const returnedOrder = async (id: string, tracking: string) => {
    await ingest('Sheet1', [lead(id, { full_name: `Resend ${id}`, phone_number: `p:+21366100${id}`, 'رقمك_الخاص_للتواصل_معاك': `066100${id}` })]);
    const order = await find(`Resend ${id}`);
    await api('POST', `/orders/${order.id}/status`, { status: 'confirmed' });
    await hook(order.reference, tracking, 'Retourné au vendeur');
    expect((await api('GET', `/orders/${order.id}`)).json()).toMatchObject({ status: 'returned', carrierTracking: tracking });
    return order as { id: string; reference: string };
  };

  it('delivered after all: counted as delivered, the old parcel\'s late news ignored', async () => {
    const order = await returnedOrder('9101', 'yal-R1');
    const before = (await api('GET', '/stats/shipping')).json().totals;
    const res = (await api('POST', `/orders/${order.id}/resend`, { mode: 'delivered', note: 'كانت خارج البيت' })).json();
    expect(res).toMatchObject({ status: 'delivered', carrierTracking: null });
    await hook(order.reference, 'yal-R1', 'Retourné au vendeur'); // late news of the parcel that came back
    expect((await api('GET', `/orders/${order.id}`)).json().status).toBe('delivered');
    const after = (await api('GET', '/stats/shipping')).json().totals;
    expect(after.delivered).toBe(before.delivered + 1);
    expect(after.returned).toBe(before.returned - 1);
    expect(after).toMatchObject({ resent: before.resent + 1, resentDelivered: before.resentDelivered + 1 });
  });

  it('sent again from the platform: back to confirmed (pieces back in stock), the new parcel is followed', async () => {
    const order = await returnedOrder('9102', 'yal-R2');
    const moves = (await api('GET', '/inventory/movements')).json().length;
    expect((await api('POST', `/orders/${order.id}/resend`, { mode: 'reship' })).json()).toMatchObject({ status: 'confirmed', carrierTracking: null });
    expect((await api('GET', '/inventory/movements')).json().length).toBeGreaterThan(moves); // the parcel's pieces come back
    await hook(order.reference, 'yal-R2', 'Retourné au vendeur'); // the old parcel
    expect((await api('GET', `/orders/${order.id}`)).json().status).toBe('confirmed');
    await hook(order.reference, 'yal-R3', 'Livré'); // the new parcel
    expect((await api('GET', `/orders/${order.id}`)).json()).toMatchObject({ status: 'delivered', carrierTracking: 'yal-R3' });
  });

  it('sent again by hand with its new tracking number; only returned orders can be sent again', async () => {
    const order = await returnedOrder('9103', 'yal-R4');
    expect((await api('POST', `/orders/${order.id}/resend`, { mode: 'sent', tracking: 'yal-R5' })).json()).toMatchObject({ status: 'sent_to_carrier', carrierTracking: 'yal-R5' });
    expect((await api('POST', `/orders/${order.id}/resend`, { mode: 'delivered' })).statusCode).toBe(400);
  });
});

describe('orders typed by hand', () => {
  it('creates the order with its pieces from the offer, flags a repeat customer, confirms on request', async () => {
    const offer = (await api('GET', '/offers')).json().find((o: { name: string }) => o.name === 'pants 2pcs 3500');
    const res = await api('POST', '/orders', {
      customerName: 'Site Client',
      phone: '0770 12 34 56',
      wilayaCode: 16,
      communeName: 'Bab Ezzouar',
      offerId: offer.id,
      size: '42',
      colors: 'أسود رمادي',
      origin: 'الموقع',
      note: 'طلبت من الموقع',
      confirmed: true,
    });
    expect(res.statusCode).toBe(200);
    const order = res.json();
    expect(order).toMatchObject({ customerName: 'Site Client', phone: '0770123456', wilayaCode: 16, price: offer.price, status: 'confirmed', sourceName: null, offerName: 'pants 2pcs 3500' });
    expect(order.items).toHaveLength(2);
    expect(order.items.map((i: { color: string }) => i.color)).toEqual(['أسود', 'رمادي']);
    const timeline = (await api('GET', `/orders/${order.id}/timeline`)).json();
    expect(JSON.stringify(timeline)).toContain('يدوي — الموقع');

    // Same customer again: flagged like any repeat order.
    const again = (await api('POST', '/orders', { customerName: 'Site Client', phone: '0770123456', origin: 'Instagram' })).json();
    expect(again.duplicateOf?.reference).toBe(order.reference);
    expect(again.status).toBe('new');

    expect((await api('POST', '/orders', { customerName: '', phone: '' })).statusCode).toBe(400);
  });
});

describe("the delivery company's own statistics", () => {
  it('reads every parcel of the account (also those not in the platform), with offers and costs from the platform, cached', async () => {
    const [carrier] = (await api('GET', '/carriers')).json();
    await api('PUT', `/carriers/${carrier.id}`, { ...carrier, apiEnabled: true, credentials: { apiId: 'id', apiToken: '' } });
    const linked = (await api('GET', '/orders?pageSize=100')).json().items.find((o: { carrierTracking: string | null }) => o.carrierTracking);
    const offer = (await api('GET', '/offers')).json()[0];
    const rows = [
      { tracking: linked.carrierTracking, order_id: linked.reference, date_creation: '2026-10-05 10:00:00', date_last_status: '2026-10-07 10:00:00', last_status: 'Livré', price: 3500, delivery_fee: 400, freeshipping: 0, to_wilaya_id: 16, product_list: 'x', payment_status: 'payed' },
      { tracking: 'yal-HAND1', order_id: '', date_creation: '2026-10-20 10:00:00', last_status: 'Retourné au vendeur', price: 4999, delivery_fee: 500, freeshipping: 1, to_wilaya_id: 31, product_list: offer.carrierName },
      { tracking: 'yal-HAND2', order_id: '', date_creation: '2026-11-01 10:00:00', last_status: 'Centre', price: 2000, to_wilaya_id: 9, product_list: 'robe manuelle' },
    ];
    const fetchMock = vi.fn(async (url: string) => new Response(JSON.stringify({ has_more: false, data: String(url).includes('page=1&') ? rows : [] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const s = (await api('GET', '/stats/carrier')).json();
    const again = (await api('GET', '/stats/carrier')).json();
    const calls = fetchMock.mock.calls.length;
    await api('GET', '/stats/carrier?refresh=1');
    vi.unstubAllGlobals();

    expect(s.totals).toMatchObject({ parcels: 3, delivered: 1, returned: 1, transit: 1, deliveryRate: 50, revenue: 3500, pending: 2000, lostSales: 4999 });
    expect(s.inPlatform).toBe(1);
    expect(s.byMonth.map((m: { key: string }) => m.key)).toEqual(['2026-11', '2026-10']);
    expect(s.byOffer.map((o: { key: string }) => o.key)).toEqual(expect.arrayContaining([offer.name, 'robe manuelle']));
    expect(s.payments).toEqual([{ status: 'payed', count: 1, amount: 3500 }]);
    expect(again.totals.parcels).toBe(3);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(calls); // refresh read again, the second call came from the cache
    expect(calls).toBe(1);
  });
});

describe('permissions given to one person', () => {
  it("an agent given the delivery company's statistics sees them, and nothing more", async () => {
    const created = (await api('POST', '/users', { name: 'Touraya', email: 'touraya-agent@test.dz', password: 'agent-pass-123', role: 'agent', extraPermissions: ['stats.carrier'] })).json();
    expect(created.extraPermissions).toEqual(['stats.carrier']);
    const cookie = await login('touraya-agent@test.dz', 'agent-pass-123');
    const me = (await api('GET', '/auth/me', undefined, cookie)).json();
    expect(me.permissions).toContain('stats.carrier');
    expect(me.permissions).not.toContain('stats.view');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ has_more: false, data: [] }), { status: 200 })));
    const carrier = await api('GET', '/stats/carrier?refresh=1', undefined, cookie);
    vi.unstubAllGlobals();
    expect(carrier.statusCode).toBe(200);
    expect((await api('GET', '/stats', undefined, cookie)).statusCode).toBe(403);
    // Taken back: refused at once.
    await api('PUT', `/users/${created.id}`, { extraPermissions: [] });
    expect((await api('GET', '/stats/carrier', undefined, cookie)).statusCode).toBe(403);
    // Only the grantable ones are accepted.
    expect((await api('PUT', `/users/${created.id}`, { extraPermissions: ['users.manage'] })).statusCode).toBe(400);
  });
});

describe('ad spend', () => {
  it('typed by day in dollars with the rate; profit after ads in the carrier statistics; only allowed people write', async () => {
    const offer = (await api('GET', '/offers')).json()[0];
    expect((await api('POST', '/ads', { day: '2026-10-05', amountUsd: 20, usdRate: 250, offerId: offer.id, note: 'video A' })).statusCode).toBe(200);
    expect((await api('POST', '/ads', { day: '2026-10-06', amountUsd: 12.5, usdRate: 252 })).statusCode).toBe(200);
    expect((await api('POST', '/ads', { day: 'x', amountUsd: -1, usdRate: 0 })).statusCode).toBe(400);
    const list = (await api('GET', '/ads')).json();
    expect(list.slice(0, 2)).toEqual([
      expect.objectContaining({ day: '2026-10-06', amountUsd: 12.5, usdRate: 252, offerName: null }),
      expect.objectContaining({ day: '2026-10-05', amountUsd: 20, offerName: offer.name, note: 'video A' }),
    ]);

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ has_more: false, data: [] }), { status: 200 })));
    const s = (await api('GET', '/stats/carrier?refresh=1')).json();
    vi.unstubAllGlobals();
    expect(s.totals).toMatchObject({ adsUsd: 32.5, ads: 20 * 250 + 12.5 * 252 });
    expect(s.totals.profitAfterAds).toBeCloseTo(s.totals.profit - (5000 + 3150));
    expect(s.adsByMonth).toEqual([{ key: '2026-10', usd: 32.5, da: 8150 }]);

    // The whole spend typed in one go: the overall figures use it, the months keep the days.
    expect((await api('PUT', '/ads/total', { usd: 500, usdRate: 255 })).json()).toEqual({ usd: 500, usdRate: 255 });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ has_more: false, data: [] }), { status: 200 })));
    const withTotal = (await api('GET', '/stats/carrier')).json();
    vi.unstubAllGlobals();
    expect(withTotal).toMatchObject({ adsSource: 'total', totals: { adsUsd: 500, ads: 127_500 } });
    expect(withTotal.adsByMonth).toEqual([{ key: '2026-10', usd: 32.5, da: 8150 }]);
    await app.inject({ method: 'PUT', url: '/api/ads/total', headers: { cookie: adminCookie, 'content-type': 'application/json' }, payload: 'null' });
    expect((await api('GET', '/ads/total')).json()).toBeNull();

    // An agent without the permission cannot write.
    const agent = await login('a@test.dz', 'agent-pass');
    expect((await api('POST', '/ads', { day: '2026-10-07', amountUsd: 5, usdRate: 250 }, agent)).statusCode).toBe(403);
    await app.inject({ method: 'DELETE', url: `/api/ads/${list[0].id}`, headers: { cookie: adminCookie } });
    expect((await api('GET', '/ads')).json().map((a: { id: number }) => a.id)).not.toContain(list[0].id);
  });
});

describe('one form, two offers (the customer picks in the form)', () => {
  it('each order takes the offer the customer chose; previous orders can be put back on their offer', async () => {
    // Added by the start-up step (no product or offer typed by hand).
    const product = (await api('GET', '/products')).json().find((p: { name: string }) => p.name === 'Pants 02');
    expect(product).toMatchObject({ sizes: ['38-44'], colors: ['أسود', 'بني', 'رمادي', 'أزرق غامق'] });
    const allOffers = (await api('GET', '/offers')).json();
    const two = allOffers.find((o: { name: string }) => o.name === 'pants02 2pcs 3999');
    const three = allOffers.find((o: { name: string }) => o.name === 'pants02 3pcs 5500');
    expect(two).toMatchObject({ productId: product.id, aliases: ['2_بـ_3999_دج'] });
    expect(three).toMatchObject({ productId: product.id, units: 3, price: 5500 });
    const row = (id: string, name: string, offer: string, colors: string) =>
      lead(id, { form_name: 'pants03 offer 2-3 - DZ', full_name: name, phone_number: `p:+2136677${id}`, 'رقمك_الخاص_للتواصل_معاك': `066677${id}`, 'الألوان': undefined, 'اختاري_العرض': offer, 'اختاري_الالوان': colors, 'المقاس': undefined });
    await ingest('Sheet1', [row('8801', 'Two Pieces', '2_بـ_3999_دج', 'الأزرق_الغامق | البني'), row('8802', 'Three Pieces', '3_بـ_5500_دج', 'الأسود | البني | الرمادي')]);

    const a = (await api('GET', `/orders/${(await find('Two Pieces')).id}`)).json();
    const b = (await api('GET', `/orders/${(await find('Three Pieces')).id}`)).json();
    expect(a).toMatchObject({ offerName: 'pants02 2pcs 3999', price: 3999 });
    expect(a.items.map((i: { size: string; color: string }) => `${i.size} ${i.color}`)).toEqual(['38-44 أزرق غامق', '38-44 بني']);
    expect(b).toMatchObject({ offerName: 'pants02 3pcs 5500', price: 5500 });
    expect(b.items).toHaveLength(3);

    // An order put on a wrong offer by hand, and confirmed: "apply to previous orders" fixes it.
    await api('PATCH', `/orders/${a.id}`, { offerId: three.id });
    await api('POST', `/orders/${a.id}/status`, { status: 'confirmed' });
    expect((await api('GET', `/orders/${a.id}`)).json().offerId).toBe(three.id);
    // Next start: the form now exists, so it is linked and its orders put back on their offer (once).
    await ensureBootstrap(database.db, () => {});
    expect((await api('GET', `/orders/${a.id}`)).json()).toMatchObject({ offerId: two.id, price: 3999, status: 'confirmed' });
    const form = (await api('GET', '/forms')).json().find((f: { name: string }) => f.name.includes('pants03 offer 2-3'));
    expect(form.offerId).toBe(two.id);
    await ensureBootstrap(database.db, () => {});
    expect((await api('GET', '/products')).json().filter((p: { name: string }) => p.name === 'Pants 02')).toHaveLength(1);

    // Each product has its own color, shown with its orders.
    const allProducts = (await api('GET', '/products')).json() as { name: string; sku: string; color: string; costPrice: number; id: number }[];
    expect(allProducts.every((p) => /^#[0-9a-f]{6}$/.test(p.color))).toBe(true);
    expect(new Set(allProducts.map((p) => p.color)).size).toBe(allProducts.length);
    const listed = (await api('GET', '/orders?pageSize=100')).json().items.find((o: { id: string }) => o.id === a.id);
    expect(listed.productColor).toBe(product.color);

    // Same cost per piece as the first Pants; once set it is the admin's (not copied again).
    const pants = allProducts.find((p) => p.sku === 'PANTS')!;
    const p02 = allProducts.find((p) => p.name === 'Pants 02')!;
    expect(pants.costPrice).toBeGreaterThan(0);
    expect(p02.costPrice).toBe(pants.costPrice);
    await api('PUT', `/products/${pants.id}`, { ...pants, costPrice: pants.costPrice + 50 });
    await ensureBootstrap(database.db, () => {});
    const after = (await api('GET', '/products')).json();
    expect(after.find((p: { name: string }) => p.name === 'Pants 02').costPrice).toBe(pants.costPrice);
    expect(after.find((p: { sku: string }) => p.sku === 'PANTS').color).toBe(pants.color);

    // Later fixes go through the button.
    await api('PATCH', `/orders/${a.id}`, { offerId: three.id });
    const res = (await api('POST', `/forms/${form.id}/reapply`)).json();
    expect(res).toMatchObject({ updated: 1, withoutOffer: 0 });
    expect((await api('GET', `/orders/${a.id}`)).json()).toMatchObject({ offerId: two.id, price: 3999, status: 'confirmed' });
  });
});

describe('Pants 01: same answers as Pants 02, told apart by the form', () => {
  it('orders of the pants01 form go on Pants 01 offers, with their colors', async () => {
    const product = (await api('GET', '/products')).json().find((p: { name: string }) => p.name === 'Pants 01');
    expect(product).toMatchObject({ sizes: ['46', '48', '50', '52', '54'] });
    expect(product.colors).toHaveLength(8);
    const row = (id: string, name: string, offer: string, colors: string) =>
      lead(id, { form_name: 'pants01 offer 2-3 - 3999 / 5400 - DZ', full_name: name, phone_number: `p:+2136688${id}`, 'رقمك': `066688${id}`, 'الألوان': undefined, 'العرض': offer, 'المقاس': '46', 'الالوان': colors });
    await ingest('Sheet1', [row('7701', 'Walid One', '3_بـ_5400_دج', 'الأخضر_الفاتح | البني_الغامق | البني'), row('7702', 'Walid Two', '2_بـ_3999_دج', 'الكحلي | الأسود')]);
    // The form arrived after the start: the next start links it to Pants 01 and fixes its orders.
    await ensureBootstrap(database.db, () => {});
    const a = (await api('GET', `/orders/${(await find('Walid One')).id}`)).json();
    const b = (await api('GET', `/orders/${(await find('Walid Two')).id}`)).json();
    expect(a).toMatchObject({ offerName: 'pants01 3pcs 5400', price: 5400 });
    expect(a.items.map((i: { size: string; color: string }) => `${i.size} ${i.color}`)).toEqual(['46 أخضر فاتح', '46 بني غامق', '46 بني']);
    expect(b).toMatchObject({ offerName: 'pants01 2pcs 3999', price: 3999 });
    // A new lead now goes straight to Pants 01 (the form is linked), not Pants 02.
    await ingest('Sheet1', [row('7703', 'Walid Three', '2_بـ_3999_دج', 'البيج')]);
    expect((await api('GET', `/orders/${(await find('Walid Three')).id}`)).json()).toMatchObject({ offerName: 'pants01 2pcs 3999' });
  });
});
