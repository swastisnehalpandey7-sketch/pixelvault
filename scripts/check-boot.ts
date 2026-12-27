/**
 * Import every server module and confirm the process starts.
 *
 * `tsc --noEmit` is not a sufficient gate on its own: it accepted an
 * `export export` sequence that esbuild rejects at runtime, which means a
 * server with a syntax error could still pass `npm run lint`. This is the check
 * that would have caught it.
 */

const modules = [
  '../server/db.ts',
  '../server/auth.ts',
  '../server/loyalty.ts',
  '../server/downloads.ts',
  '../server/pagination.ts',
  '../server/rate-limit.ts',
  '../server/session-cookie.ts',
  '../server/seed-games.ts',
  '../server/routes-auth.ts',
  '../server/routes-admin.ts',
  '../server/routes-games.ts',
  '../server/routes-gateways.ts',
  '../server/routes-reviews.ts',
  '../server/routes-downloads.ts',
  '../server/payments.ts'
];

let failed = 0;

for (const mod of modules) {
  try {
    await import(mod);
    console.log(`  ok    ${mod}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${mod}`);
    console.error(`        ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
  }
}

if (failed) {
  console.error(`\n${failed} module(s) failed to load.\n`);
  process.exit(1);
}
console.log(`\nAll ${modules.length} server modules load cleanly.\n`);
