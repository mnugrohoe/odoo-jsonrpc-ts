// Copy to: lib/odoo.ts in your Next.js app
import 'server-only';
import { OdooClient } from 'odoo-jsonrpc-fast';

const g = globalThis as unknown as { __odoo?: OdooClient };

export const odoo =
  g.__odoo ??
  new OdooClient({
    url: process.env.ODOO_URL!,
    db: process.env.ODOO_DB!,
    username: process.env.ODOO_USER!,
    password: process.env.ODOO_API_KEY!,
    maxConcurrency: 6,
    context: { lang: 'id_ID', tz: 'Asia/Jakarta' },
  });

if (process.env.NODE_ENV !== 'production') g.__odoo = odoo;
