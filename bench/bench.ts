/**
 * Client-side overhead benchmark: odoo-jsonrpc-fast vs odoo-xmlrpc (npm).
 * Both talk to the same local Odoo-16 emulator with identical data, so the
 * difference is purely what happens inside Node (encoding, parsing, connections, auth).
 *
 *   npm run bench
 */
import { createRequire } from 'node:module';
import { OdooClient } from '../src/index.ts';
import { DB, LOGIN, PASSWORD, startMockOdoo } from '../test/mock-odoo.ts';

const require = createRequire(import.meta.url);
const XmlOdoo = require('odoo-xmlrpc');

const FIELDS = ['name', 'default_code', 'list_price', 'qty_available', 'categ_id', 'uom_id', 'barcode', 'write_date'];

function xmlCall(odoo: any, model: string, method: string, params: unknown[]): Promise<any> {
  return new Promise((res, rej) => odoo.execute_kw(model, method, params, (e: any, v: any) => (e ? rej(e) : res(v))));
}
function xmlConnect(odoo: any): Promise<number> {
  return new Promise((res, rej) => odoo.connect((e: any, v: any) => (e ? rej(e) : res(v))));
}

async function time(label: string, runs: number, fn: () => Promise<unknown>) {
  for (let i = 0; i < 3; i++) await fn(); // warm-up
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    await fn();
    samples.push(performance.now() - t);
  }
  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(samples.length / 2)]!;
  return { label, median };
}

async function main() {
  const srv = await startMockOdoo({ records: 5000 });
  const json = new OdooClient({ url: srv.url, db: DB, username: LOGIN, password: PASSWORD });
  await json.authenticate();
  const xml = new XmlOdoo({ url: srv.url, db: DB, username: LOGIN, password: PASSWORD });
  await xmlConnect(xml);

  const scenarios: Array<[string, number, () => Promise<unknown>, () => Promise<unknown>]> = [
    [
      'search_read 5000 rows x 8 fields',
      15,
      () => json.searchRead('product.product', [], { fields: FIELDS }),
      () => xmlCall(xml, 'product.product', 'search_read', [[[]], { fields: FIELDS }]),
    ],
    [
      'search_read 500 rows x 8 fields',
      40,
      () => json.searchRead('product.product', [], { fields: FIELDS, limit: 500 }),
      () => xmlCall(xml, 'product.product', 'search_read', [[[]], { fields: FIELDS, limit: 500 }]),
    ],
    [
      '200 small search_count calls fired at once',
      10,
      async () => {
        const jobs = [];
        for (let i = 0; i < 200; i++) jobs.push(json.call('product.product', 'search_count', [[['id', '>', i]]]));
        await Promise.all(jobs);
      },
      async () => {
        const jobs = [];
        for (let i = 0; i < 200; i++) jobs.push(xmlCall(xml, 'product.product', 'search_count', [[[['id', '>', i]]]]));
        await Promise.all(jobs);
      },
    ],
  ];

  console.log(`\nNode ${process.version} — median of N runs (lower is better)\n`);
  console.log('| Scenario | odoo-xmlrpc | odoo-jsonrpc-fast | Speed-up |');
  console.log('|---|---:|---:|---:|');
  for (const [name, runs, j, x] of scenarios) {
    const rx = await time('xml', runs, x);
    const rj = await time('json', runs, j);
    console.log(`| ${name} | ${rx.median.toFixed(1)} ms | ${rj.median.toFixed(1)} ms | ${(rx.median / rj.median).toFixed(1)}x |`);
  }

  // Payload size comparison for the big query
  const body = JSON.stringify(await json.searchRead('product.product', [], { fields: FIELDS }));
  const S = require('xmlrpc/lib/serializer.js');
  const xmlBody = S.serializeMethodResponse(await xmlCall(xml, 'product.product', 'search_read', [[[]], { fields: FIELDS }]));
  console.log(`\nWire size for 5000 rows: JSON ${(body.length / 1024).toFixed(0)} KB vs XML ${(xmlBody.length / 1024).toFixed(0)} KB`);

  // Parse-only (pure client CPU, no network, no server): what Node pays to decode one response.
  const { Readable } = await import('node:stream');
  const D = require('xmlrpc/lib/deserializer.js');
  const jsonText = JSON.stringify({ jsonrpc: '2.0', id: 1, result: JSON.parse(body) });
  const px = await time('xml-parse', 15, () => new Promise((res, rej) =>
    new D().deserializeMethodResponse(Readable.from([xmlBody]), (e: any, v: any) => (e ? rej(e) : res(v)))));
  const pj = await time('json-parse', 15, async () => JSON.parse(jsonText));
  console.log(`Parse-only, 5000 rows: XML ${px.median.toFixed(1)} ms vs JSON ${pj.median.toFixed(1)} ms (${(px.median / pj.median).toFixed(0)}x)`);

  await srv.close();
}

main();
