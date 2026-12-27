/**
 * Rotates the admin recovery code stored in the database.
 *
 * The first version shipped with a short, guessable code seeded from .env.
 * This mints a fresh one with the server's CSPRNG, stores only its bcrypt
 * hash (exactly like Admin → Settings does), and prints it once.
 *
 * Run from the project root:  npx tsx scripts/rotate-admin-recovery.ts
 *
 * The old code stops working the moment this finishes.
 */

import { generateRecoveryCode, setRecoveryCode } from '../server/auth';

const code = generateRecoveryCode();
await setRecoveryCode(code);

console.log('Admin recovery code rotated.');
console.log('');
console.log(`  ${code}`);
console.log('');
console.log('Store it now — only its bcrypt hash was saved, and it is shown once.');
