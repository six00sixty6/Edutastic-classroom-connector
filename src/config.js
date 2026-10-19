// Settings come from environment variables (Vercel project settings, or .env locally).

let cached;

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

export function config() {
  if (cached) return cached;
  const baseUrl =
    process.env.BASE_URL ??
    (process.env.VERCEL_PROJECT_PRODUCTION_URL && `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`);
  if (!baseUrl) throw new Error('Missing environment variable BASE_URL');

  const tokenSecret = required('TOKEN_SECRET');
  if (tokenSecret.length < 32) throw new Error('TOKEN_SECRET must be at least 32 characters');

  const timeZone = required('TIMEZONE');
  // Throws a RangeError for an unknown IANA zone, so a typo fails at start-up.
  new Intl.DateTimeFormat('en-GB', { timeZone });

  cached = {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    googleClientId: required('GOOGLE_CLIENT_ID'),
    googleClientSecret: required('GOOGLE_CLIENT_SECRET'),
    tokenSecret,
    timeZone,
    allowedEmails: required('ALLOWED_EMAILS')
      .split(',')
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
    // Sites allowed to link to the connector and call /plans/* from the browser.
    plansOrigins: (process.env.PLANS_ORIGINS ?? 'https://plan.edutastic.org')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean)
      .map((origin) => new URL(origin).origin),
  };
  return cached;
}
