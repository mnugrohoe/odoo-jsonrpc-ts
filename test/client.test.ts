import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Command,
  OdooAuthError,
  OdooClient,
  OdooHttpError,
  OdooRpcError,
  OdooTimeoutError,
  falseToNull,
  m2o,
  type RequestInfo,
} from '../src/index.ts';
import { DB, LOGIN, PASSWORD, UID, startMockOdoo, type MockServer } from './mock-odoo.ts';

let srv: MockServer;
const make = (extra: Partial<ConstructorParameters<typeof OdooClient>[0]> = {}) =>
  new OdooClient({ url: srv.url, db: DB, username: LOGIN, password: PASSWORD, ...extra });

before(async () => {
  srv = await startMockOdoo({ records: 1234 });
});
after(() => srv.close());

describe('auth', () => {
  test('version needs no auth', async () => {
    const v = await make().version();
    assert.equal(v.server_serie, '16.0');
  });

  test('authenticates once even with concurrent calls (single-flight)', async () => {
    const before = srv.stats.authCalls;
    const odoo = make();
    await Promise.all([
      odoo.searchCount('product.product'),
      odoo.search('product.product', [], { limit: 1 }),
      odoo.searchRead('product.product', [], { fields: ['name'], limit: 2 }),
    ]);
    assert.equal(srv.stats.authCalls - before, 1);
    assert.equal(odoo.userId, UID);
  });

  test('uid option skips authenticate', async () => {
    const before = srv.stats.authCalls;
    await make({ uid: UID }).searchCount('product.product');
    assert.equal(srv.stats.authCalls, before);
  });

  test('wrong password → OdooAuthError', async () => {
    await assert.rejects(make({ password: 'nope' }).searchCount('product.product'), OdooAuthError);
  });

  test('wrong cached uid → OdooAuthError and uid reset', async () => {
    const odoo = make({ uid: 999 });
    await assert.rejects(odoo.searchCount('product.product'), OdooAuthError);
    assert.equal(odoo.userId, undefined);
    assert.equal(await odoo.searchCount('product.product'), 1234); // re-authenticates
  });
});

describe('CRUD', () => {
  test('searchRead with fields/limit/offset', async () => {
    const rows = await make().searchRead('product.product', [['qty_available', '>', 5]], {
      fields: ['name', 'default_code'],
      limit: 3,
      offset: 1,
    });
    assert.equal(rows.length, 3);
    assert.deepEqual(Object.keys(rows[0]!).sort(), ['default_code', 'id', 'name']);
  });

  test('searchReadAll pages in parallel and keeps order', async () => {
    const rows = await make().searchReadAll('product.product', [], { fields: ['id'], pageSize: 100 });
    assert.equal(rows.length, 1234);
    assert.deepEqual(
      rows.map((r) => r.id),
      Array.from({ length: 1234 }, (_, i) => i + 1),
    );
  });

  test('read / readOne', async () => {
    const odoo = make();
    assert.deepEqual(await odoo.read('product.product', []), []);
    const [r] = await odoo.read('product.product', 5, ['default_code']);
    assert.equal(r!.default_code, 'SP-000005');
    assert.equal(await odoo.readOne('product.product', 999999), null);
  });

  test('create / createMany / write / unlink', async () => {
    const p = make().model('product.product');
    const id = await p.create({ name: 'X' });
    assert.equal(typeof id, 'number');
    const ids = await p.createMany([{ name: 'A' }, { name: 'B' }]);
    assert.equal(ids.length, 2);
    assert.equal(await p.write(ids, { name: 'C' }), true);
    assert.equal(await p.unlink(ids), true);
  });

  test('method returning None → null', async () => {
    assert.equal(await make().call('x.none', 'anything'), null);
  });
});

describe('context', () => {
  test('base context merged with per-call context', async () => {
    const odoo = make({ context: { lang: 'id_ID', tz: 'Asia/Jakarta' } });
    const ctx = await odoo.call('product.product', 'echo_context', [], { context: { tz: 'UTC', x: 1 } });
    assert.deepEqual(ctx, { lang: 'id_ID', tz: 'UTC', x: 1 });
  });
});

describe('errors / resilience', () => {
  test('UserError → OdooRpcError with kind + message', async () => {
    await assert.rejects(make().call('x.error', 'action_confirm', [[1]]), (e: unknown) => {
      assert.ok(e instanceof OdooRpcError);
      assert.equal(e.kind, 'user_error');
      assert.equal(e.message, 'Stok tidak cukup');
      assert.equal(e.exceptionName, 'odoo.exceptions.UserError');
      return true;
    });
  });

  test('retries reads on 503', async () => {
    const odoo = make();
    await odoo.authenticate();
    srv.state.fail503 = 2;
    const attempts: number[] = [];
    const o2 = make({ uid: UID, onRequest: (i: RequestInfo) => attempts.push(i.attempt) });
    assert.equal(await o2.searchCount('product.product'), 1234);
    assert.deepEqual(attempts, [1, 2, 3]);
  });

  test('does NOT retry writes', async () => {
    srv.state.fail503 = 1;
    await assert.rejects(make({ uid: UID }).create('product.product', { name: 'x' }), OdooHttpError);
    srv.state.fail503 = 0;
  });

  test('timeout', async () => {
    const slow = await startMockOdoo({ latencyMs: 300 });
    try {
      const odoo = new OdooClient({ url: slow.url, db: DB, username: LOGIN, password: PASSWORD, uid: UID, timeoutMs: 50, retries: 0 });
      await assert.rejects(odoo.searchCount('product.product'), OdooTimeoutError);
    } finally {
      await slow.close();
    }
  });

  test('dedupes identical concurrent reads', async () => {
    const odoo = make({ uid: UID });
    const before = srv.stats.jsonCalls;
    const q = () => odoo.searchRead('product.product', [['id', '<', 10]], { fields: ['name'] });
    const [a, b, c] = await Promise.all([q(), q(), q()]);
    assert.equal(srv.stats.jsonCalls - before, 1);
    assert.deepEqual(a, b);
    assert.deepEqual(b, c);
  });

  test('maxConcurrency caps in-flight requests', async () => {
    const slow = await startMockOdoo({ latencyMs: 30, records: 50 });
    try {
      const odoo = new OdooClient({ url: slow.url, db: DB, username: LOGIN, password: PASSWORD, uid: UID, maxConcurrency: 2, dedupeReads: false });
      const t = performance.now();
      await Promise.all(Array.from({ length: 6 }, () => odoo.searchCount('product.product')));
      const ms = performance.now() - t;
      assert.ok(ms >= 85, `expected >= 3 waves of 30ms, got ${ms.toFixed(0)}ms`);
    } finally {
      await slow.close();
    }
  });
});

describe('utils', () => {
  test('m2o / falseToNull / Command', () => {
    assert.deepEqual(m2o([3, 'Cat']), { id: 3, name: 'Cat' });
    assert.equal(m2o(false), null);
    assert.deepEqual(falseToNull({ id: 1, barcode: false, active: false }, ['active']), {
      id: 1,
      barcode: null,
      active: false,
    });
    assert.deepEqual(Command.set([1, 2]), [6, 0, [1, 2]]);
  });
});
