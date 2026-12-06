// Copy to: app/api/stock/route.ts
import { NextResponse } from 'next/server';
import { OdooRpcError } from 'odoo-jsonrpc-fast';
import { odoo } from '@/lib/odoo';

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams.get('q') ?? '';
  try {
    const rows = await odoo.searchRead(
      'product.product',
      q ? ['|', ['default_code', 'ilike', q], ['name', 'ilike', q]] : [],
      { fields: ['default_code', 'name', 'qty_available', 'uom_id'], limit: 50, order: 'default_code' },
    );
    return NextResponse.json(rows);
  } catch (e) {
    if (e instanceof OdooRpcError) return NextResponse.json({ error: e.message, kind: e.kind }, { status: 400 });
    throw e;
  }
}
