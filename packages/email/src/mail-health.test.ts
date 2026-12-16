import { createServer, type Server } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map<string, string>();
let redisDown = false;
const redis = {
  async get(k: string) {
    if (redisDown) throw new Error('down');
    return store.get(k) ?? null;
  },
  async set(k: string, v: string, ...args: unknown[]) {
    if (redisDown) throw new Error('down');
    if (args.includes('NX') && store.has(k)) return null;
    store.set(k, v);
    return 'OK';
  },
  async del(...keys: string[]) {
    return keys.filter((k) => store.delete(k)).length;
  },
};
const reported = vi.fn(async () => {});
vi.mock('@drobek/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@drobek/core')>()),
  getRedis: () => redis,
  reportError: reported,
}));

const { mailTransportDown, permanentTransportFailure } = await import('./mail-health.server.js');
const { EmailSendError } = await import('./resend.server.js');
const { sendEmail } = await import('./send.server.js');
const { resetSmtpTransportForTests } = await import('./smtp.server.js');

const MAIL = { to: 'ana@corp.example', subject: 's', text: 't', html: '<p>t</p>' };
const ACCOUNT_DISABLED = '554 5.7.1 Sending is disabled for this account';
let server: Server | null = null;
let rcptReply = '250 ok';

/** A small SMTP server that answers RCPT TO with `rcptReply`. */
async function smtp(): Promise<NodeJS.ProcessEnv> {
  server = createServer((socket) => {
    let inData = false;
    socket.on('error', () => {});
    socket.write('220 mx ESMTP\r\n');
    socket.on('data', (d) => {
      for (const line of d.toString().split('\r\n')) {
        if (inData) {
          if (line === '.') {
            inData = false;
            socket.write('250 queued\r\n');
          }
        } else if (/^(EHLO|HELO|MAIL|RSET)/.test(line)) socket.write('250 ok\r\n');
        else if (line.startsWith('RCPT')) socket.write(`${rcptReply}\r\n`);
        else if (line.startsWith('DATA')) {
          inData = true;
          socket.write('354 go\r\n');
        } else if (line.startsWith('QUIT')) socket.end('221 bye\r\n');
      }
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return { SMTP_HOST: '127.0.0.1', SMTP_PORT: String((server.address() as { port: number }).port) };
}

let logged: string[];
beforeEach(() => {
  store.clear();
  redisDown = false;
  reported.mockClear();
  rcptReply = '250 ok';
  resetSmtpTransportForTests();
  logged = [];
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
});

describe('permanentTransportFailure', () => {
  const smtpError = (responseCode: number, response: string, extra: object = {}) => Object.assign(new Error(response), { responseCode, response: `${responseCode} ${response}`, ...extra });
  it.each([
    ['account disabled', smtpError(554, '5.7.1 Sending is disabled for this account'), 'account_refused'],
    ['account suspended', smtpError(550, 'Your account has been suspended'), 'account_refused'],
    ['sender refused', smtpError(553, 'not yours', { command: 'MAIL FROM' }), 'account_refused'],
    ['wrong password', smtpError(535, '5.7.8 authentication failed', { code: 'EAUTH' }), 'auth'],
    ['revoked API key', new EmailSendError('unauthorized', 'x', { status: 401 }), 'auth'],
    ['an unknown recipient', smtpError(550, '5.1.1 user unknown', { command: 'RCPT TO' }), null],
    ['a recipient’s disabled mailbox', smtpError(550, '5.2.1 The email account that you tried to reach is disabled', { command: 'RCPT TO' }), null],
    ['a refused recipient', smtpError(550, '5.7.1 recipient address blocked by policy'), null],
    ['a spam verdict on one message', smtpError(554, '5.7.1 message content rejected'), null],
    ['a busy server', smtpError(451, 'account temporarily blocked'), null],
    ['a busy login', smtpError(454, '4.7.0 temporary authentication failure', { code: 'EAUTH' }), null],
    ['no connection', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ESOCKET' }), null],
    ['Resend rate limit', new EmailSendError('rate_limited', 'x', { status: 429 }), null],
    ['nothing', undefined, null],
  ])('%s', (_name, err, expected) => {
    expect(permanentTransportFailure(err)).toBe(expected);
  });
});

describe('sendEmail through an SMTP server that disabled the account', () => {
  it('one ALERT and one report for many attempts, no address in them; the state shows, and the next delivered mail clears it', async () => {
    const env = await smtp();
    rcptReply = ACCOUNT_DISABLED;
    for (let i = 0; i < 5; i += 1) await expect(sendEmail(MAIL, env)).rejects.toThrow(/disabled/);
    const alerts = logged.filter((l) => l.includes('email_transport_down'));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('ALERT');
    expect(alerts[0]).toContain('Sending is disabled');
    expect(alerts[0]).not.toContain('ana@');
    expect(reported).toHaveBeenCalledTimes(1);
    expect(reported).toHaveBeenCalledWith(expect.objectContaining({ level: 'fatal' }));
    expect(await mailTransportDown(env)).toBe(true);
    // Another server or account starts clean.
    expect(await mailTransportDown({ ...env, SMTP_USER: 'other' })).toBe(false);

    rcptReply = '250 ok';
    await expect(sendEmail(MAIL, env)).resolves.toBe('sent');
    await vi.waitFor(async () => expect(await mailTransportDown(env)).toBe(false));
    // A second outage is a new alert.
    rcptReply = ACCOUNT_DISABLED;
    await expect(sendEmail(MAIL, env)).rejects.toThrow();
    expect(logged.filter((l) => l.includes('email_transport_down'))).toHaveLength(2);
  });

  it('one refused recipient is reported as before and is not an outage', async () => {
    const env = await smtp();
    rcptReply = '550 5.1.1 user unknown';
    await expect(sendEmail(MAIL, env)).rejects.toThrow();
    expect(await mailTransportDown(env)).toBe(false);
    expect(reported).toHaveBeenCalledWith(expect.objectContaining({ message: 'e-mail could not be sent' }));
  });

  it('without Redis it still alerts', async () => {
    const env = await smtp();
    rcptReply = ACCOUNT_DISABLED;
    redisDown = true;
    await expect(sendEmail(MAIL, env)).rejects.toThrow(/disabled/);
    expect(logged.filter((l) => l.includes('email_transport_down'))).toHaveLength(1);
    expect(await mailTransportDown(env)).toBe(false);
  });
});
