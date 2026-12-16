import { expect, test } from '@playwright/test';
import { answerChallenge, challengeOf } from '../sign-in-proof.mjs';
import { loginForm, mailpitMessagesFor, pollLoginCode, skipUnlessLocal, uniqueEmail } from './helpers/auth';

/**
 * The automatic check of /login against the running stack: scripted posts send
 * no mail while a person signs in with the keyboard in a real browser; a check
 * somebody already used is repeated without a word; without JavaScript the
 * form says what to do.
 */

test('a scripted run from many networks sends no mail while a person signs in with the keyboard @local', async ({ page, request }) => {
  skipUnlessLocal();
  const person = uniqueEmail('person');
  const victims = Array.from({ length: 12 }, () => uniqueEmail('victim'));
  const used = await answerChallenge(challengeOf(await (await request.get('/login')).text()));

  const bot = (async () => {
    for (const [i, email] of victims.entries()) {
      const proof = [undefined, '', 'x.y.z', `${used}0`][i % 4];
      const res = await request.post('/login', {
        form: { email, ...(proof === undefined ? {} : { proof }) },
        headers: { 'X-Real-IP': `198.18.${i}.9` },
        maxRedirects: 0,
      });
      expect(res.status()).toBe(403);
    }
  })();

  await page.goto('/login');
  await expect(page.getByLabel('Email')).toBeFocused();
  await page.keyboard.type(person);
  await page.keyboard.press('Enter');
  await page.waitForURL(/\/login\/verify/);
  const code = await pollLoginCode(request, person);
  await page.getByLabel('Code').focus();
  await page.keyboard.type(code);
  await page.keyboard.press('Enter');
  await page.waitForURL(/\/me$/);
  await expect(page.getByTestId('me-account-email')).toHaveText(person);

  await bot;
  for (const email of victims) expect(await mailpitMessagesFor(request, email), email).toEqual([]);
});

test('one solved check sends one code; the page whose check was used gets a new one by itself @local', async ({ page, request }) => {
  skipUnlessLocal();
  const first = uniqueEmail('first');
  const second = uniqueEmail('second');
  const form = await loginForm(request, first);
  expect((await request.post('/login', { form, maxRedirects: 0 })).status()).toBe(302);
  const replay = await request.post('/login', { form: { ...form, email: second }, maxRedirects: 0 });
  expect(replay.status()).toBe(409);

  await page.goto('/login');
  const challenge = (await page.locator('form[data-proof]').getAttribute('data-proof'))!;
  const taken = await request.post('/login', { form: { email: uniqueEmail('taken'), proof: await answerChallenge(challenge) }, maxRedirects: 0 });
  expect(taken.status()).toBe(302);
  await page.getByLabel('Email').fill(second);
  const posts: number[] = [];
  page.on('response', (r) => {
    if (r.request().method() === 'POST' && new URL(r.url()).pathname.startsWith('/login')) posts.push(r.status());
  });
  await page.getByRole('button', { name: 'Send code' }).click();
  await page.waitForURL(/\/login\/verify/);
  expect(posts).toHaveLength(2);
  expect(await pollLoginCode(request, second)).toMatch(/^\d{6}$/);
  expect(await mailpitMessagesFor(request, second)).toHaveLength(1);
});

test('without JavaScript the form cannot be sent and says why @local', async ({ browser }) => {
  skipUnlessLocal();
  const context = await browser.newContext({ javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    await page.goto('/login');
    await expect(page.locator('noscript p')).toContainText('needs JavaScript');
    await expect(page.locator('noscript p')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send code' })).toBeDisabled();
  } finally {
    await context.close();
  }
});
