import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {Auth, emailFromIdToken} from '../electron/auth';
import {ConfigStore, SessionStore, type Encryptor} from '../electron/config';

// Reversible stand-in for safeStorage.
const crypto: Encryptor = {
  isEncryptionAvailable: () => true,
  encryptString: s => Buffer.from(s, 'utf8').reverse(),
  decryptString: b => Buffer.from(b).reverse().toString('utf8'),
};

const idToken = (email: string) =>
  `x.${Buffer.from(JSON.stringify({email})).toString('base64url')}.y`;

describe('auth', () => {
  let server: Server;
  let base = '';
  let lastForm: URLSearchParams | null = null;
  let revoked: string | null = null;
  let refreshValid = true;
  let grantedScope = 'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/drive';

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const form = new URLSearchParams(Buffer.concat(chunks).toString());
        if (req.url === '/revoke') {
          revoked = form.get('token');
          res.end();
          return;
        }
        lastForm = form;
        res.setHeader('content-type', 'application/json');
        if (form.get('grant_type') === 'authorization_code') {
          res.end(
            JSON.stringify({
              access_token: 'at-1',
              expires_in: 3600,
              refresh_token: 'rt-1',
              id_token: idToken('ala@example.com'),
              scope: grantedScope,
            }),
          );
        } else if (refreshValid) {
          res.end(JSON.stringify({access_token: 'at-2', expires_in: 3600}));
        } else {
          res.statusCode = 400;
          res.end(JSON.stringify({error: 'invalid_grant'}));
        }
      });
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>(r => server.close(() => r())));

  const config = {clientId: 'id.apps.googleusercontent.com', clientSecret: 'secret', email: null, mounts: [], cloudRoot: null};

  it('reads the e-mail from an ID token', () => {
    expect(emailFromIdToken(idToken('a@b.pl'))).toBe('a@b.pl');
    expect(emailFromIdToken('garbage')).toBeNull();
  });

  it('signs in with PKCE over a loopback redirect, stores the session encrypted, refreshes and signs out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'av-auth-'));
    const session = new SessionStore(dir, crypto);
    const auth = new Auth(session, {auth: `${base}/auth`, token: `${base}/token`, revoke: `${base}/revoke`});

    const email = await auth.signIn(config, async url => {
      const u = new URL(url);
      expect(u.searchParams.get('code_challenge_method')).toBe('S256');
      expect(u.searchParams.get('scope')).toBe('openid email https://www.googleapis.com/auth/drive');
      const redirect = u.searchParams.get('redirect_uri')!;
      expect(redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      // Act as the browser coming back from Google.
      const res = await fetch(`${redirect}/?code=abc&state=${u.searchParams.get('state')}`);
      expect(await res.text()).toContain('Zalogowano');
    });

    expect(email).toBe('ala@example.com');
    expect(lastForm?.get('code')).toBe('abc');
    expect(lastForm?.get('code_verifier')).toBeTruthy();
    expect(session.load()).toBe('rt-1');
    expect(new ConfigStore(dir).get().clientId).toBe(''); // the session lives apart from config
    expect(await auth.accessToken(config)).toBe('at-1');

    auth.invalidate();
    expect(await auth.accessToken(config)).toBe('at-2');
    expect(lastForm?.get('refresh_token')).toBe('rt-1');

    await auth.signOut();
    expect(revoked).toBe('rt-1');
    expect(auth.hasSession()).toBe(false);
  });

  it('rejects a redirect with a wrong state and can be cancelled', async () => {
    const auth = new Auth(new SessionStore(mkdtempSync(join(tmpdir(), 'av-auth-')), crypto), {
      auth: `${base}/auth`,
      token: `${base}/token`,
      revoke: `${base}/revoke`,
    });
    await expect(
      auth.signIn(config, async url => {
        await fetch(`${new URL(url).searchParams.get('redirect_uri')}/?code=abc&state=forged`);
      }),
    ).rejects.toThrow(/Nieprawidłowa odpowiedź/);

    const pending = auth.signIn(config, async () => {
      setTimeout(() => auth.cancel(), 20);
    });
    await expect(pending).rejects.toMatchObject({code: 'sign_in_cancelled'});
  });

  it('refuses a sign-in where Drive access was unticked', async () => {
    const session = new SessionStore(mkdtempSync(join(tmpdir(), 'av-auth-')), crypto);
    const auth = new Auth(session, {auth: `${base}/auth`, token: `${base}/token`, revoke: `${base}/revoke`});
    grantedScope = 'openid https://www.googleapis.com/auth/userinfo.email';
    revoked = null;
    await expect(
      auth.signIn(config, async url => {
        const u = new URL(url);
        await fetch(`${u.searchParams.get('redirect_uri')}/?code=abc&state=${u.searchParams.get('state')}`);
      }),
    ).rejects.toThrow(/dostęp do Dysku/);
    grantedScope = 'openid https://www.googleapis.com/auth/drive';
    expect(session.load()).toBeNull();
    expect(revoked).toBe('rt-1');
  });

  it('forgets a revoked session', async () => {
    const session = new SessionStore(mkdtempSync(join(tmpdir(), 'av-auth-')), crypto);
    session.save('old');
    const auth = new Auth(session, {auth: `${base}/auth`, token: `${base}/token`, revoke: `${base}/revoke`});
    refreshValid = false;
    await expect(auth.accessToken(config)).rejects.toMatchObject({code: 'not_signed_in'});
    refreshValid = true;
    expect(session.load()).toBeNull();
  });
});

describe('built-in OAuth client', () => {
  const builtIn = {clientId: 'x.apps.googleusercontent.com', clientSecret: 'sekret'};

  it('is used until the settings have a client of their own, and is never written to them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'av-client-'));
    const store = new ConfigStore(dir, builtIn);
    expect(store.get()).toMatchObject(builtIn);
    expect(store.usesBuiltInClient()).toBe(true);
    store.update(c => {
      c.email = 'ala@example.com';
    });
    expect(new ConfigStore(dir).get()).toMatchObject({clientId: '', clientSecret: '', email: 'ala@example.com'});

    store.update(c => {
      c.clientId = 'own.apps.googleusercontent.com';
      c.clientSecret = 'mój';
    });
    expect(store.get()).toMatchObject({clientId: 'own.apps.googleusercontent.com', clientSecret: 'mój'});
    expect(store.usesBuiltInClient()).toBe(false);
  });

  it('is not there when none was built in', () => {
    expect(new ConfigStore(mkdtempSync(join(tmpdir(), 'av-client-'))).usesBuiltInClient()).toBe(false);
  });
});
