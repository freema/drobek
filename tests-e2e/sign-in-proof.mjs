/**
 * The automatic check of the sign-in forms, for tests that post to them
 * without a browser: the answer to a challenge
 * (`<issued>.<nonce>.<bits>.<wait>.<mac>`, packages/auth form-proof.server.ts).
 * Written with node:crypto on purpose, apart from the browser's solver in
 * @drobek/sdk/proof: both have to agree with the server.
 *
 *   node tests-e2e/sign-in-proof.mjs < login.html    prints the answer to the
 *        challenge in the page's `data-proof` (scripts/selfhost-rehearsal.sh)
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export async function answerChallenge(challenge) {
  const [, nonce, bits, wait] = challenge.split('.');
  let n = 0;
  while (Math.clz32(createHash('sha256').update(`${nonce}.${n}`).digest().readUInt32BE(0)) < Number(bits)) n += 1;
  await new Promise((resolve) => setTimeout(resolve, Number(wait)));
  return `${challenge}.${n}`;
}

/** The challenge of the dashboard's /login page. */
export function challengeOf(html) {
  const m = /data-proof="([^"]+)"/.exec(html);
  if (!m) throw new Error('no data-proof in the /login page');
  return m[1];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(await answerChallenge(challengeOf(readFileSync(0, 'utf8'))));
}
