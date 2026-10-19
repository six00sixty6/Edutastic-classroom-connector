// OAuth for Claude's custom connector. Claude signs in to this server, which
// hands the sign-in to Google and only lets the work accounts in ALLOWED_EMAILS through.
import { InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { config } from './config.js';
import { GOOGLE_SCOPES, googleOAuth, googleSignInUrl } from './google.js';
import { plansLinked, redirectToPlans } from './plans.js';
import { fingerprint, seal, unseal } from './seal.js';

const PENDING_TTL = 10 * 60;
const CODE_TTL = 5 * 60;
const ACCESS_TTL = 60 * 60;
const REFRESH_TTL = 180 * 24 * 60 * 60;

const clientsStore = {
  async getClient(clientId) {
    const payload = await unseal('client', clientId);
    if (!payload) return undefined;
    const { kind, iat, exp, ...client } = payload;
    return { ...client, client_id: clientId };
  },
  async registerClient(client) {
    const client_id = await seal('client', client);
    return { ...client, client_id, client_id_issued_at: Math.floor(Date.now() / 1000) };
  },
};

async function issueTokens(grant) {
  const claims = { cid: grant.cid, email: grant.email, grt: grant.grt };
  return {
    access_token: await seal('access', claims, ACCESS_TTL),
    token_type: 'bearer',
    expires_in: ACCESS_TTL,
    refresh_token: await seal('refresh', claims, REFRESH_TTL),
  };
}

async function openCode(client, code) {
  const grant = await unseal('code', code);
  if (!grant || grant.cid !== fingerprint(client.client_id)) {
    throw new InvalidGrantError('Invalid or expired authorization code');
  }
  return grant;
}

export const provider = {
  clientsStore,

  async authorize(client, params, res) {
    const state = await seal(
      'pending',
      {
        cid: fingerprint(client.client_id),
        redirectUri: params.redirectUri,
        state: params.state ?? null,
        codeChallenge: params.codeChallenge,
      },
      PENDING_TTL,
    );
    res.redirect(googleSignInUrl(state));
  },

  async challengeForAuthorizationCode(client, code) {
    return (await openCode(client, code)).codeChallenge;
  },

  async exchangeAuthorizationCode(client, code, _codeVerifier, redirectUri) {
    const grant = await openCode(client, code);
    if (redirectUri && redirectUri !== grant.redirectUri) {
      throw new InvalidGrantError('redirect_uri does not match the authorization request');
    }
    return issueTokens(grant);
  },

  async exchangeRefreshToken(client, refreshToken) {
    const grant = await unseal('refresh', refreshToken);
    if (!grant || grant.cid !== fingerprint(client.client_id)) {
      throw new InvalidGrantError('Invalid or expired refresh token');
    }
    return issueTokens(grant);
  },

  async verifyAccessToken(token) {
    const grant = await unseal('access', token);
    if (!grant) throw new InvalidTokenError('Invalid or expired access token');
    return {
      token,
      clientId: grant.cid,
      scopes: [],
      expiresAt: grant.exp,
      extra: { email: grant.email, googleRefreshToken: grant.grt },
    };
  },
};

function redirectToClaude(res, pending, params) {
  const url = new URL(pending.redirectUri);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  if (pending.state) url.searchParams.set('state', pending.state);
  res.redirect(url.href);
}

// Google sends the teacher back here after they approve access, either while
// connecting Claude or while linking Edutastic Plans (see plans.js).
export async function googleCallback(req, res) {
  const pending = (await unseal('pending', req.query.state)) ?? (await unseal('plans-pending', req.query.state));
  if (!pending) {
    res.status(400).type('text').send('This sign-in link has expired. Start connecting again.');
    return;
  }
  const redirectBack = (res, pending, params) =>
    (pending.kind === 'plans-pending' ? redirectToPlans : redirectToClaude)(res, pending, params);
  if (req.query.error || typeof req.query.code !== 'string') {
    redirectBack(res, pending, { error: 'access_denied', error_description: String(req.query.error ?? 'No code') });
    return;
  }

  try {
    const google = googleOAuth();
    const { tokens } = await google.getToken(req.query.code);
    const ticket = await google.verifyIdToken({ idToken: tokens.id_token, audience: config().googleClientId });
    const { email, email_verified } = ticket.getPayload();

    if (!email_verified || !config().allowedEmails.includes(email.toLowerCase())) {
      redirectBack(res, pending, {
        error: 'access_denied',
        error_description: `${email} is not allowed to use this connector.`,
      });
      return;
    }
    const granted = new Set((tokens.scope ?? '').split(' '));
    const missing = GOOGLE_SCOPES.filter((scope) => scope.startsWith('https://') && !granted.has(scope));
    if (missing.length) {
      redirectBack(res, pending, {
        error: 'access_denied',
        error_description: `Tick every permission on Google's screen. Missing: ${missing.join(', ')}`,
      });
      return;
    }
    if (!tokens.refresh_token) {
      redirectBack(res, pending, { error: 'server_error', error_description: 'Google did not return a refresh token.' });
      return;
    }

    if (pending.kind === 'plans-pending') {
      await plansLinked(res, pending, { email: email.toLowerCase(), grt: tokens.refresh_token });
      return;
    }
    const code = await seal(
      'code',
      {
        cid: pending.cid,
        redirectUri: pending.redirectUri,
        codeChallenge: pending.codeChallenge,
        email: email.toLowerCase(),
        grt: tokens.refresh_token,
      },
      CODE_TTL,
    );
    redirectBack(res, pending, { code });
  } catch (error) {
    console.error('Google sign-in failed', error);
    redirectBack(res, pending, { error: 'server_error', error_description: 'Google sign-in failed.' });
  }
}
