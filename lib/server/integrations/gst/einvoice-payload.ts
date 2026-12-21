import 'server-only';

// The INV-01 builder lives in lib/tax/einvoice-payload.ts, pure, so the browser
// can build the same document from a CSV (Invoices → Convert CSV to JSON).
// The server's integration code keeps importing it from here.
export * from '../../../tax/einvoice-payload';
