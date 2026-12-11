/**
 * Google sign-in for installed apps: OAuth 2.0 authorization code flow with PKCE and a loopback
 * redirect (http://127.0.0.1:<port>). The refresh token is kept encrypted by SessionStore;
 * access tokens stay in memory.
 */
import {createHash, randomBytes} from 'node:crypto';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {isConfigured, type Config, type SessionStore} from './config';
import {AppError, notSignedIn, other} from './errors';

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
export const SCOPES = `openid email ${DRIVE_SCOPE}`;
const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;

export interface AuthEndpoints {
  auth: string;
  token: string;
  revoke: string;
}

export const GOOGLE_ENDPOINTS: AuthEndpoints = {
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  revoke: 'https://oauth2.googleapis.com/revoke',
};

interface TokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  id_token?: string;
  scope?: string;
}

const base64url = (buf: Buffer) => buf.toString('base64url');

/** Reads the e-mail claim of an ID token received directly from Google's token endpoint over TLS. */
export function emailFromIdToken(idToken: string): string | null {
  try {
    const payload = JSON.parse(Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8'));
    return typeof payload.email === 'string' ? payload.email : null;
  } catch {
    return null;
  }
}

const page = (title: string, body: string) =>
  `<!doctype html><meta charset="utf-8"><title>AssetVault</title>` +
  `<body style="font-family:system-ui;margin:4rem"><h1>${title}</h1><p>${body}</p></body>`;

export class Auth {
  private token: {value: string; expiresAt: number} | null = null;
  private refreshing: Promise<string> | null = null;
  private cancelSignIn: (() => void) | null = null;

  constructor(
    private readonly session: SessionStore,
    private readonly endpoints: AuthEndpoints = GOOGLE_ENDPOINTS,
  ) {}

  hasSession(): boolean {
    return this.session.load() !== null;
  }

  cancel(): void {
    this.cancelSignIn?.();
  }

  private async tokenRequest(form: Record<string, string>): Promise<TokenResponse> {
    const res = await fetch(this.endpoints.token, {
      method: 'POST',
      headers: {'content-type': 'application/x-www-form-urlencoded'},
      body: new URLSearchParams(form),
    });
    const text = await res.text();
    if (res.ok) return JSON.parse(text) as TokenResponse;
    let err: {error?: string; error_description?: string} = {};
    try {
      err = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    if (err.error === 'invalid_grant') throw notSignedIn();
    if (err.error === 'invalid_client') {
      throw other('Google odrzucił identyfikator albo tajny klucz klienta OAuth. Sprawdź ustawienia.');
    }
    throw new AppError('api', `Błąd logowania Google (${res.status}): ${err.error_description ?? err.error ?? text}`, res.status);
  }

  /**
   * Runs the browser sign-in. `openBrowser` receives Google's consent URL.
   * Returns the e-mail address of the account.
   */
  async signIn(config: Config, openBrowser: (url: string) => Promise<void>): Promise<string> {
    if (!isConfigured(config)) throw new AppError('not_configured', 'Najpierw wpisz dane klienta OAuth.');
    this.cancel();

    const verifier = base64url(randomBytes(32));
    const challenge = base64url(createHash('sha256').update(verifier).digest());
    const state = base64url(randomBytes(16));

    let server: Server | undefined;
    let redirectUri = '';
    try {
      const query = await new Promise<URLSearchParams>((resolve, reject) => {
        const timer = setTimeout(() => reject(other('Upłynął czas na zalogowanie. Spróbuj ponownie.')), SIGN_IN_TIMEOUT_MS);
        this.cancelSignIn = () => {
          clearTimeout(timer);
          reject(new AppError('sign_in_cancelled', 'Logowanie anulowane.'));
        };
        server = createServer((req, res) => {
          const params = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams;
          if (!params.has('code') && !params.has('error')) {
            // Browsers also ask for /favicon.ico; ignore it.
            res.writeHead(404).end();
            return;
          }
          const ok = params.has('code');
          res.writeHead(200, {'content-type': 'text/html; charset=utf-8', connection: 'close'});
          res.end(
            ok
              ? page('Zalogowano', 'Możesz zamknąć tę kartę i wrócić do AssetVault.')
              : page('Logowanie nie powiodło się', 'Wróć do AssetVault i spróbuj ponownie.'),
          );
          clearTimeout(timer);
          resolve(params);
        });
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const {port} = server!.address() as AddressInfo;
          redirectUri = `http://127.0.0.1:${port}`;
          const url = new URL(this.endpoints.auth);
          url.search = new URLSearchParams({
            client_id: config.clientId.trim(),
            redirect_uri: redirectUri,
            response_type: 'code',
            scope: SCOPES,
            code_challenge: challenge,
            code_challenge_method: 'S256',
            state,
            access_type: 'offline',
            prompt: 'consent select_account',
          }).toString();
          openBrowser(url.toString()).catch(reject);
        });
      });

      const error = query.get('error');
      if (error) {
        throw error === 'access_denied'
          ? new AppError('sign_in_cancelled', 'Logowanie anulowane.')
          : other(`Google zwrócił błąd logowania: ${error}`);
      }
      if (query.get('state') !== state) throw other('Nieprawidłowa odpowiedź logowania. Spróbuj ponownie.');

      const tokens = await this.tokenRequest({
        grant_type: 'authorization_code',
        code: query.get('code') ?? '',
        code_verifier: verifier,
        redirect_uri: redirectUri,
        client_id: config.clientId.trim(),
        client_secret: config.clientSecret.trim(),
      });
      if (!tokens.refresh_token) throw other('Google nie zwrócił tokena odświeżania. Zaloguj się ponownie.');
      // Google lets people untick single permissions on the consent screen.
      if (!(tokens.scope ?? '').split(' ').includes(DRIVE_SCOPE)) {
        await this.revoke(tokens.refresh_token);
        throw other('Na ekranie zgody Google zaznacz dostęp do Dysku Google, inaczej aplikacja nie zobaczy Twoich plików. Zaloguj się ponownie.');
      }
      this.session.save(tokens.refresh_token);
      this.token = {value: tokens.access_token, expiresAt: Date.now() + tokens.expires_in * 1000};
      return (tokens.id_token && emailFromIdToken(tokens.id_token)) || 'konto Google';
    } finally {
      this.cancelSignIn = null;
      server?.close();
    }
  }

  /** A valid access token; refreshed when it expires within a minute. Concurrent callers share one refresh. */
  async accessToken(config: Config): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    this.refreshing ??= this.refresh(config).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async refresh(config: Config): Promise<string> {
    if (!isConfigured(config)) throw new AppError('not_configured', 'Najpierw wpisz dane klienta OAuth.');
    const refreshToken = this.session.load();
    if (!refreshToken) throw notSignedIn();
    try {
      const tokens = await this.tokenRequest({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: config.clientId.trim(),
        client_secret: config.clientSecret.trim(),
      });
      this.token = {value: tokens.access_token, expiresAt: Date.now() + tokens.expires_in * 1000};
      return tokens.access_token;
    } catch (err) {
      if (err instanceof AppError && err.code === 'not_signed_in') {
        // Revoked or expired: forget it so the app shows the sign-in screen.
        this.session.clear();
        this.token = null;
      }
      throw err;
    }
  }

  /** Drops the cached access token (after a 401) so the next call refreshes it. */
  invalidate(): void {
    this.token = null;
  }

  /** Forgets the session without contacting Google (it lacks the access the app needs). */
  forget(): void {
    this.session.clear();
    this.token = null;
  }

  /** Best effort: revoke at Google so the token cannot be reused. */
  private async revoke(token: string): Promise<void> {
    await fetch(this.endpoints.revoke, {method: 'POST', body: new URLSearchParams({token})}).catch(() => {});
  }

  async signOut(): Promise<void> {
    const refreshToken = this.session.load();
    if (refreshToken) await this.revoke(refreshToken);
    this.forget();
  }
}
