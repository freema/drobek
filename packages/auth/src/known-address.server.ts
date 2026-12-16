/**
 * Does this server already know an address: it has an account, it is a
 * super-admin's, or somebody invited it? Everything else is a new address,
 * which gets far fewer sign-in codes (otp-guard.server.ts). The answer never
 * leaves the server.
 *
 * Invites are Redis tokens without an index by address (@drobek/tenancy), so
 * creating one leaves a note here for the lifetime of the invite. The note
 * survives a withdrawn invite; all it grants is the caps of a known address.
 */
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { getRedis } from '@drobek/core';
import { getDb, users } from '@drobek/db';
import { normalizeAuthEmail } from './email-code.server.js';
import { isSuperAdmin } from './super-admin.server.js';

function invitedKey(email: string): string {
  return `drobek:invited:${createHash('sha256').update(normalizeAuthEmail(email)).digest('hex')}`;
}

/** Note that `email` was invited, for `ttlSec`. */
export async function rememberInvitedAddress(email: string, ttlSec: number): Promise<void> {
  await getRedis().set(invitedKey(email), '1', 'EX', ttlSec);
}

/** Every source is asked each time, so the answer takes equally long either way. */
export async function isKnownAddress(email: string): Promise<boolean> {
  const address = normalizeAuthEmail(email);
  const [account, invited] = await Promise.all([
    getDb().select({ id: users.id }).from(users).where(eq(users.email, address)).limit(1),
    getRedis().exists(invitedKey(address)),
  ]);
  return account.length > 0 || invited > 0 || isSuperAdmin(address);
}
