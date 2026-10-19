import { auth, classroom } from '@googleapis/classroom';
import { drive } from '@googleapis/drive';
import { config } from './config.js';
import { fingerprint } from './seal.js';

export const GOOGLE_SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/classroom.courses',
  'https://www.googleapis.com/auth/classroom.topics',
  'https://www.googleapis.com/auth/classroom.coursework.students',
  'https://www.googleapis.com/auth/classroom.courseworkmaterials',
  'https://www.googleapis.com/auth/classroom.announcements',
  'https://www.googleapis.com/auth/classroom.rosters',
  'https://www.googleapis.com/auth/classroom.profile.emails',
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/drive.file',
];

export const googleCallbackPath = '/oauth/google/callback';

export function googleOAuth() {
  const cfg = config();
  return new auth.OAuth2({
    clientId: cfg.googleClientId,
    clientSecret: cfg.googleClientSecret,
    redirectUri: cfg.baseUrl + googleCallbackPath,
  });
}

// Google's consent screen; it sends the teacher back to googleCallbackPath with this state.
export function googleSignInUrl(state) {
  return googleOAuth().generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent select_account',
    scope: GOOGLE_SCOPES,
    state,
  });
}

// A warm function instance reuses the client, and with it Google's access token.
const clients = new Map();

export function googleApis(authInfo) {
  const refreshToken = authInfo?.extra?.googleRefreshToken;
  if (!refreshToken) throw new Error('Not signed in to Google.');
  const id = fingerprint(refreshToken);
  let client = clients.get(id);
  if (!client) {
    client = googleOAuth();
    client.setCredentials({ refresh_token: refreshToken });
    clients.set(id, client);
  }
  return {
    classroom: classroom({ version: 'v1', auth: client }),
    drive: drive({ version: 'v3', auth: client }),
  };
}

export function googleErrorMessage(error) {
  const data = error?.response?.data;
  if (data?.error === 'invalid_grant') {
    return 'Google sign-in has expired. In Claude, open Settings → Connectors, disconnect Google Classroom and connect it again.';
  }
  const message = data?.error?.message ?? '';
  if (/insufficient (authentication )?scopes|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(message + JSON.stringify(data?.error?.details ?? ''))) {
    return 'The connector needs a permission you have not given yet. In Claude, open Settings → Connectors, disconnect Google Classroom, connect it again and tick every box.';
  }
  return data?.error?.message ?? data?.error_description ?? error?.message ?? String(error);
}
