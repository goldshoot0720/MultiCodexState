#!/usr/bin/env node
/**
 * Offline test harness for MultiCodexState.
 *
 * Never touches the real ~/.codex. It creates a throwaway CODEX_HOME, seeds
 * fake accounts, and points the code at a local mock server that reproduces
 * the Codex usage endpoint — including the 401 → refresh → 200 flow.
 *
 * The mock URL is injected through CODEX_USAGE_URL /
 * CODEX_REFRESH_TOKEN_URL_OVERRIDE, so **src/usage.js is never rewritten on
 * disk**. (An earlier generation of this tool patched its source in place and
 * restored it in a `finally` block; a killed run left the real CLI pointing at
 * a dead localhost port. Section 9 guards against that regression.)
 *
 *   node test/run.js            run all checks
 *   node test/run.js --keep     keep the sandbox for manual poking
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const KEEP = process.argv.includes('--keep');

/* ------------------------------------------------------------------ */
/* Tiny test runner                                                    */
/* ------------------------------------------------------------------ */

let passed = 0;
const failures = [];
let currentSection = '';

function section(name) {
  currentSection = name;
  console.log(`\n  ${name}`);
}

function check(label, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`    \u001b[32m✔\u001b[0m ${label}`);
  } else {
    failures.push(`${currentSection} → ${label}${detail ? `\n      ${detail}` : ''}`);
    console.log(`    \u001b[31m✖\u001b[0m ${label}${detail ? `\n      ${detail}` : ''}`);
  }
}

function eq(label, actual, expected) {
  check(label, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

/* ------------------------------------------------------------------ */
/* Sandbox                                                             */
/* ------------------------------------------------------------------ */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'multicodexstate-test-'));
const codexHome = path.join(sandbox, 'codexhome');
const accountsDir = path.join(codexHome, 'accounts');
fs.mkdirSync(accountsDir, { recursive: true });

process.env.CODEX_HOME = codexHome;
process.env.CODEX_NO_UPDATE_CHECK = '1';

/* ------------------------------------------------------------------ */
/* Mock server                                                         */
/* ------------------------------------------------------------------ */

const STALE_ACCESS = 'stale.access.token';
const FRESH_ACCESS = 'fresh.access.token';
const FRESH_REFRESH = 'rt.1.fresh';
const creditExpiry = '2099-12-26T06:34:54.782954Z';
const creditMs = Date.parse(creditExpiry);

const mock = {
  mode: 'ok', // 'ok' | 'refresh' | 'hard401'
  usageStatus: 200,
  usagePayload: null,
  creditStatus: 200,
  creditPayload: { credits: [{ id: 'private-credit-id', status: 'available', expires_at: creditExpiry }] },
  creditRequests: [],
  tokenStatus: 200,
  calls: { usage: 0, token: 0 },
  seenAuth: [],
  seenAccountHeader: [],
};

function defaultUsagePayload() {
  return {
    user_id: 'user-test',
    account_id: 'acct-test',
    email: 'tester@example.com',
    plan_type: 'plus',
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: {
        used_percent: 42.5,
        limit_window_seconds: 18_000,
        reset_after_seconds: 3600,
        reset_at: Math.floor(Date.now() / 1000) + 3600,
      },
      secondary_window: {
        used_percent: 12,
        limit_window_seconds: 604_800,
        reset_after_seconds: 86_400,
        reset_at: Math.floor(Date.now() / 1000) + 86_400,
      },
    },
    credits: { has_credits: false, unlimited: false, balance: null },
    rate_limit_reset_credits: { available_count: 1, applicable_available_count: 1 },
    model_usage: {},
  };
}
mock.usagePayload = defaultUsagePayload();

const server = http.createServer((req, res) => {
  const send = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  if (req.url.startsWith('/usage')) {
    mock.calls.usage += 1;
    const auth = req.headers.authorization || '';
    mock.seenAuth.push(auth);
    mock.seenAccountHeader.push(req.headers['chatgpt-account-id'] || null);

    if (mock.mode === 'hard401') return send(401, { error: 'unauthorized' });
    if (mock.mode === 'refresh' && auth === `Bearer ${STALE_ACCESS}`) {
      return send(401, { error: 'expired' });
    }
    return send(mock.usageStatus, mock.usagePayload);
  }

  if (req.url === '/rate-limit-reset-credits') {
    mock.creditRequests.push({ method: req.method, auth: req.headers.authorization, account: req.headers['chatgpt-account-id'] });
    return send(mock.creditStatus, mock.creditPayload);
  }

  if (req.url.startsWith('/token')) {
    mock.calls.token += 1;
    if (mock.mode === 'hard401' || mock.tokenStatus !== 200) {
      return send(mock.tokenStatus, { error: 'invalid_grant' });
    }
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      send(200, {
        access_token: mock.newAccess ?? FRESH_ACCESS,
        refresh_token: FRESH_REFRESH,
        id_token: 'fresh.id.token',
        expires_in: 3600,
      });
    });
    return undefined;
  }

  return send(404, { error: 'not found' });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;
process.env.CODEX_USAGE_URL = `${base}/usage`;
process.env.CODEX_REFRESH_TOKEN_URL_OVERRIDE = `${base}/token`;

/* ------------------------------------------------------------------ */
/* Imports (after env is set — usage.js reads URLs at module load)     */
/* ------------------------------------------------------------------ */

const usage = await import('../src/usage.js');
const accounts = await import('../src/accounts.js');
const commands = await import('../src/commands.js');
const paths = await import('../src/paths.js');
const version = await import('../src/version.js');
const ui = await import('../src/ui.js');

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function makeJwt(claims) {
  return `${b64url({ alg: 'none' })}.${b64url(claims)}.sig`;
}

function makeAuth({ email, accountId, name, plan, accessToken, refreshToken, expSeconds }) {
  const exp = expSeconds ?? Math.floor(Date.now() / 1000) + 86400 * 7;
  const idToken = makeJwt({
    email,
    name,
    exp,
    'https://api.openai.com/auth': {
      chatgpt_account_id: accountId,
      chatgpt_plan_type: plan,
    },
  });
  return {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: idToken,
      access_token: accessToken || makeJwt({ exp, 'https://api.openai.com/auth': { chatgpt_account_id: accountId } }),
      refresh_token: refreshToken || `rt.1.${accountId}`,
      account_id: accountId,
    },
    last_refresh: new Date().toISOString(),
  };
}

const ALPHA = makeAuth({
  email: 'alpha@example.com',
  accountId: 'acct-alpha',
  name: 'Alpha Person',
  plan: 'plus',
});
const BETA = makeAuth({
  email: 'beta@example.com',
  accountId: 'acct-beta',
  name: 'Beta Person',
  plan: 'pro',
  expSeconds: Math.floor(Date.now() / 1000) - 60, // expired
});

/* ------------------------------------------------------------------ */
/* 1. paths                                                            */
/* ------------------------------------------------------------------ */

section('1. paths & name sanitising');

eq('sanitizeName strips spaces to underscores', paths.sanitizeName('my acct'), 'my_acct');
eq('sanitizeName drops path separators', paths.sanitizeName('a/b\\c'), 'abc');
eq('sanitizeName keeps dots and dashes', paths.sanitizeName('a.b-c_d'), 'a.b-c_d');
eq('accountNameFromFile round-trips', paths.accountNameFromFile('/x/alpha_auth.json'), 'alpha');
eq('authJsonPath honours CODEX_HOME', paths.authJsonPath(), path.join(codexHome, 'auth.json'));
eq('accountsDir lives under codexHome', paths.accountsDir(), accountsDir);

// A traversal attempt is neutralised by sanitising (the separators are
// stripped), so the resulting path must still land inside the accounts dir.
const traversalFile = paths.accountFilePath('../../etc/passwd');
check(
  'a traversal name is contained inside the accounts dir',
  path.dirname(path.resolve(traversalFile)) === path.resolve(accountsDir),
  traversalFile
);

let emptyNameRejected = false;
try {
  paths.accountFilePath('///');
} catch {
  emptyNameRejected = true;
}
check('accountFilePath rejects a name that sanitises to nothing', emptyNameRejected);

/* ------------------------------------------------------------------ */
/* 2. JWT / identity                                                   */
/* ------------------------------------------------------------------ */

section('2. auth parsing & identity');

eq('jwtClaims reads email', accounts.emailOf(ALPHA), 'alpha@example.com');
eq('planTypeOf reads the OpenAI auth claim', accounts.planTypeOf(ALPHA), 'plus');
eq('accountIdOf reads tokens.account_id', accounts.accountIdOf(ALPHA), 'acct-alpha');
eq('identityOf prefers account_id', accounts.identityOf(ALPHA), 'acct-alpha');
eq('displayName uses the profile name', accounts.displayName(ALPHA), 'Alpha Person');
check('hasCredential true for a token payload', accounts.hasCredential(ALPHA));
check('hasCredential false for an empty object', !accounts.hasCredential({}));
eq('jwtClaims tolerates a malformed token', JSON.stringify(accounts.jwtClaims('not-a-jwt')), '{}');

const alphaStatus = accounts.tokenStatus(ALPHA);
eq('tokenStatus marks a future token valid', alphaStatus.state, 'valid');
const betaStatus = accounts.tokenStatus(BETA);
eq('tokenStatus marks a past token expired', betaStatus.state, 'expired');
check('humanExpiry renders an expired delta', /expired/.test(accounts.humanExpiry(betaStatus.expiresAt)));

/* ------------------------------------------------------------------ */
/* 3. time parsing                                                     */
/* ------------------------------------------------------------------ */

section('3. timestamp parsing');

const epochSec = 1_794_077_437;
eq('parseInstant reads epoch seconds', usage.parseInstant(epochSec), epochSec * 1000);
eq('parseInstant reads epoch milliseconds', usage.parseInstant(epochSec * 1000), epochSec * 1000);
eq(
  'parseInstant reads an RFC 3339 string',
  usage.parseInstant('2026-10-18T13:37:26.239595+00:00'),
  Date.parse('2026-10-18T13:37:26.239595+00:00')
);
eq('parseInstant reads a numeric string as seconds', usage.parseInstant(String(epochSec)), epochSec * 1000);
eq('parseInstant rejects garbage', usage.parseInstant('not a date'), null);
eq('parseInstant rejects null', usage.parseInstant(null), null);

const iso = new Date(Date.now() + 2 * 3600_000).toISOString();
check('formatResetTime renders a readable local time', /^\w+ \d+, \d{2}:\d{2}$/.test(usage.formatResetTime(iso) || ''));
check('formatResetTime withYear appends the year', /\d{4}$/.test(usage.formatResetTime(iso, { withYear: true }) || ''));
eq('formatResetTime returns null on garbage', usage.formatResetTime('nope'), null);
eq('formatCountdown says now for the past', usage.formatCountdown(Date.now() - 1000), 'now');
check('formatCountdown renders hours and minutes', /^\d+h \d+m$/.test(usage.formatCountdown(Date.now() + 4 * 3600_000 + 12 * 60_000) || ''));
eq('daysUntil floors rather than rounds up', usage.daysUntil(Date.now() + 6 * 86_400_000 + 2 * 3600_000), 6);
eq('daysUntil returns 0 once due', usage.daysUntil(Date.now() - 1000), 0);

section('4. window labelling');

eq('windowLabel names a 5h window', usage.windowLabel(18_000), '5h');
eq('windowLabel names a 7d window', usage.windowLabel(604_800), 'weekly');
eq('windowLabel names a 30d window', usage.windowLabel(2_592_000), 'monthly');
eq('windowLabel names a 1d window', usage.windowLabel(86_400), 'daily');
eq('windowLabel falls back for a zero duration', usage.windowLabel(0), 'window');

/* ------------------------------------------------------------------ */
/* 5. payload normalisation                                            */
/* ------------------------------------------------------------------ */

section('5. usage payload normalisation');

const norm = usage.parseUsage(defaultUsagePayload());
eq('plan_type is surfaced', norm.planType, 'plus');
eq('both windows are parsed', norm.windows.length, 2);
eq('primary window keeps used_percent', norm.windows[0].usedPercent, 42.5);
eq('primary window is labelled 5h', norm.windows[0].label, '5h');
eq('secondary window is labelled weekly', norm.windows[1].label, 'weekly');
eq('remaining percent is derived', norm.windows[0].remainingPercent, 57.5);
check('hasUsageData is true when a percent is present', norm.hasUsageData);
check('noCapReported is false for a normal payload', !norm.noCapReported);
check('resetAt is parsed into epoch ms', norm.windows[0].resetAt > Date.now());
eq('reset credits are surfaced', norm.resetCredits, 1);

const freePayload = {
  plan_type: 'free',
  rate_limit: {
    allowed: false,
    limit_reached: true,
    primary_window: { used_percent: 100, limit_window_seconds: 2_592_000, reset_at: epochSec },
    secondary_window: null,
  },
};
const free = usage.parseUsage(freePayload);
eq('a null secondary_window is skipped', free.windows.length, 1);
eq('the free window is labelled monthly', free.windows[0].label, 'monthly');
eq('limit_reached is surfaced', free.limitReached, true);

const empty = usage.parseUsage({ plan_type: 'free', rate_limit: {} });
eq('no windows means noCapReported', empty.noCapReported, true);
eq('noCapReported yields no windows', empty.windows.length, 0);

const relative = usage.parseUsage({
  rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18_000, reset_after_seconds: 7200 } },
});
check(
  'reset_after_seconds is used when reset_at is absent',
  relative.windows[0].resetAt > Date.now() + 7000 * 1000
);

const objectModels = usage.parseUsage({
  plan_type: 'team',
  rate_limit: {
    primary_window: { used_percent: 100, limit_window_seconds: 18_000, reset_at: epochSec },
    secondary_window: { used_percent: 77, limit_window_seconds: 604_800, reset_at: epochSec },
  },
  model_usage: { 'gpt-6-astra': { available: false, credits_would_enable: true } },
});
eq('a nested model_usage still keeps the 5h window', objectModels.windows[0].label, '5h');
eq('a nested model_usage still keeps the weekly window', objectModels.windows[1].label, 'weekly');
check(
  'a nested model_usage is not copied through as an object',
  Object.values(objectModels.modelUsage).every((v) => typeof v === 'number')
);

eq('bar renders a full bar at 100%', usage.bar(100, 10), '█'.repeat(10));
eq('bar renders an empty bar at 0%', usage.bar(0, 10), '░'.repeat(10));
eq('bar clamps above 100%', usage.bar(500, 10), '█'.repeat(10));
eq('money unwraps a { val } wrapper', usage.money({ val: 18 }), 18);
eq('money passes a bare number through', usage.money(18), 18);
eq('money returns null for junk', usage.money('x'), null);

/* ------------------------------------------------------------------ */
/* 6. fetchUsage over the mock                                         */
/* ------------------------------------------------------------------ */

section('6. live usage fetch (mock server)');

mock.mode = 'ok';
mock.calls = { usage: 0, token: 0 };
const okUsage = await usage.fetchUsage(ALPHA);
check('fetchUsage succeeds', okUsage.ok === true, JSON.stringify(okUsage).slice(0, 200));
eq('fetchUsage returns the plan', okUsage.planType, 'plus');
eq('fetchUsage sends the account id header', mock.seenAccountHeader[0], 'acct-alpha');
eq('fetchUsage does not call the token endpoint when fresh', mock.calls.token, 0);
eq('credit details use a read-only GET', mock.creditRequests[0]?.method, 'GET');
eq('credit details use the same workspace', mock.creditRequests[0]?.account, 'acct-alpha');
eq('credit expiry is in milliseconds', okUsage.resetCreditExpiries?.[0], creditMs);

const originalCredits = mock.creditPayload;
mock.usagePayload.rate_limit_reset_credits = { available_count: 3, applicable_available_count: 0 };
mock.creditPayload = { credits: [
  { status: 'redeemed', expires_at: creditMs - 5000 },
  { status: 'expired', expires_at: creditMs - 4000 },
  { status: 'available', expires_at: creditExpiry },
  { status: 'available', expires_at: 4070908800 },
  { status: 'available', expires_at: 4070908800000 },
  { status: 'available', expires_at: 'bad' },
  { status: 'available', expires_at: 123 },
  { status: 'available', expires_at: 1e20 },
  null,
] };
const multi = await usage.fetchUsage(ALPHA);
eq('keep available dates in order, including simultaneous expiries, even when resets cannot be applied yet',
  JSON.stringify(multi.resetCreditExpiries), JSON.stringify([4070908800000, 4070908800000, creditMs]));
mock.creditPayload = { credits: {} };
const malformedCredits = await usage.fetchUsage(ALPHA);
check('invalid detail data keeps the count and windows', malformedCredits.ok && malformedCredits.resetCredits === 3 &&
  malformedCredits.windows.length === 2 && malformedCredits.resetCreditExpiries?.length === 0);
mock.creditPayload = originalCredits;
mock.creditStatus = 401;
const noDetails = await usage.fetchUsage(ALPHA);
check('denied credit details do not refresh tokens or discard usage', noDetails.ok && noDetails.resetCredits === 3 &&
  noDetails.resetCreditExpiries?.length === 0 && mock.calls.token === 0);
mock.creditStatus = 200;
const beforeCredits = mock.creditRequests.length;
mock.usagePayload.rate_limit_reset_credits.available_count = 0;
await usage.fetchUsage(ALPHA);
delete mock.usagePayload.rate_limit_reset_credits;
await usage.fetchUsage(ALPHA);
eq('zero and missing counts skip credit details', mock.creditRequests.length, beforeCredits);
mock.usagePayload = defaultUsagePayload();

mock.mode = 'refresh';
mock.calls = { usage: 0, token: 0 };
mock.seenAuth = [];
const staleAuth = {
  ...ALPHA,
  tokens: { ...ALPHA.tokens, access_token: STALE_ACCESS },
};
let refreshedTokens = null;
const refreshed = await usage.fetchUsage(staleAuth, {
  onTokenRefreshed: (t) => (refreshedTokens = t),
});
check('fetchUsage recovers from 401', refreshed.ok === true, JSON.stringify(refreshed).slice(0, 200));
eq('the token endpoint was called exactly once', mock.calls.token, 1);
eq('the usage endpoint was retried', mock.calls.usage, 2);
check('onTokenRefreshed received the new access token', refreshedTokens?.access_token === FRESH_ACCESS);
eq('onTokenRefreshed carried the rotated refresh token', refreshedTokens?.refresh_token, FRESH_REFRESH);
eq('the retry used the fresh token', mock.seenAuth[1], `Bearer ${FRESH_ACCESS}`);
eq('credit details use the refreshed token', mock.creditRequests.at(-1)?.auth, `Bearer ${FRESH_ACCESS}`);

mock.mode = 'hard401';
mock.calls = { usage: 0, token: 0 };
const hardFail = await usage.fetchUsage(staleAuth);
check('fetchUsage reports failure when refresh is impossible', hardFail.ok === false);
check('the failure carries an error message', typeof hardFail.error === 'string' && hardFail.error.length > 0);

mock.mode = 'ok';
const noToken = await usage.fetchUsage({ tokens: {} });
check('fetchUsage reports failure with no access token', noToken.ok === false);

/* ------------------------------------------------------------------ */
/* 7. archive read/write                                               */
/* ------------------------------------------------------------------ */

section('7. account archive');

const alphaFile = accounts.writeAccount('alpha', ALPHA);
check('writeAccount writes <name>_auth.json', alphaFile === path.join(accountsDir, 'alpha_auth.json'));
accounts.writeAccount('beta', BETA);

const listed = accounts.listAccounts();
eq('listAccounts finds both archives', listed.length, 2);
eq('listAccounts sorts by name', listed.map((a) => a.name).join(','), 'alpha,beta');
eq('listAccounts reads the email', listed[0].email, 'alpha@example.com');
eq('listAccounts reads the plan', listed[1].plan, 'pro');
eq('listAccounts marks the expired account', listed[1].status, 'expired');

const loaded = accounts.readAccount('alpha');
eq('readAccount returns the payload', accounts.emailOf(loaded.auth), 'alpha@example.com');

accounts.updateAccountTokens('alpha', { access_token: FRESH_ACCESS, refresh_token: FRESH_REFRESH });
const afterUpdate = accounts.readAccount('alpha');
eq('updateAccountTokens replaces the access token', afterUpdate.auth.tokens.access_token, FRESH_ACCESS);
eq('updateAccountTokens rotates the refresh token', afterUpdate.auth.tokens.refresh_token, FRESH_REFRESH);
eq('updateAccountTokens preserves account_id', afterUpdate.auth.tokens.account_id, 'acct-alpha');
eq('updateAccountTokens preserves sibling fields', afterUpdate.auth.auth_mode, 'chatgpt');

/* ------------------------------------------------------------------ */
/* 8. commands: logout / switch                                        */
/* ------------------------------------------------------------------ */

section('8. logout & switch');

const liveFile = paths.authJsonPath();
fs.writeFileSync(liveFile, JSON.stringify(ALPHA, null, 2));
fs.writeFileSync(`${liveFile}.lock`, '');

const logoutRes = commands.logout({});
check('logout removed auth.json', !fs.existsSync(liveFile));
check('logout removed auth.json.lock', !fs.existsSync(`${liveFile}.lock`));
eq('logout archived under the email local part', logoutRes.name, 'alpha');
check('logout reported the email', logoutRes.email === 'alpha@example.com');

// Re-create a live session, then log out again — the existing archive must be kept.
fs.writeFileSync(liveFile, JSON.stringify(BETA, null, 2));
const keptRes = commands.logout({});
eq('logout keeps an existing archive by default', keptRes.kept, true);
eq('the kept archive was not overwritten', accounts.readAccount('beta').auth.tokens.account_id, 'acct-beta');

// logout() deletes auth.json, so re-create the live session before retrying.
fs.writeFileSync(liveFile, JSON.stringify(BETA, null, 2));
const forcedRes = commands.logout({ force: true });
eq('logout -f overwrites the archive', forcedRes.kept, false);
check('logout -f wrote the archive', Boolean(forcedRes.backedUp));

fs.writeFileSync(liveFile, JSON.stringify(ALPHA, null, 2));
const namedRes = commands.logout({ name: 'custom name' });
eq('an explicit name wins over the email', namedRes.name, 'custom_name');
check('the named archive exists', fs.existsSync(path.join(accountsDir, 'custom_name_auth.json')));

const switchRes = commands.switchTo('alpha');
eq('switch writes the live auth.json', accounts.identityOf(accounts.readLiveAuth()), 'acct-alpha');
eq('switch reports the account name', switchRes.name, 'alpha');

let unknownThrew = false;
try {
  commands.switchTo('does-not-exist');
} catch (err) {
  unknownThrew = /unknown account/.test(err.message);
}
check('switch rejects an unknown account', unknownThrew);

eq('resolveAccountName derives from the email', commands.resolveAccountName(BETA), 'beta');
check('isActive is true for the switched account', accounts.isActive('alpha'));

const twin = makeAuth({
  email: 'twin@example.com',
  accountId: 'acct-alpha',
  name: 'Twin Person',
  plan: 'team',
});
accounts.writeAccount('twin', twin);
check('shared account id does not mark a different email active', !accounts.isActive('twin'));
check('sameAccount matches the live email', accounts.sameAccount(accounts.readLiveAuth(), ALPHA));
check('sameAccount rejects a different email on the same account id', !accounts.sameAccount(ALPHA, twin));
accounts.deleteAccount('twin');

accounts.deleteAccount('custom_name');
check('deleteAccount removes the file', !fs.existsSync(path.join(accountsDir, 'custom_name_auth.json')));

/* ------------------------------------------------------------------ */
/* 9. source integrity (the harness must not pollute src/)             */
/* ------------------------------------------------------------------ */

section('9. source integrity');

const usageSrc = fs.readFileSync(path.join(ROOT, 'src', 'usage.js'), 'utf8');
check('src/usage.js contains no localhost URL', !/127\.0\.0\.1|localhost/.test(usageSrc));
check('src/usage.js still points at the real usage host', usageSrc.includes('chatgpt.com/backend-api/wham/usage'));
check('src/usage.js still points at the real token host', usageSrc.includes('auth.openai.com/oauth/token'));
check('the usage URL is env-overridable', /process\.env\.CODEX_USAGE_URL/.test(usageSrc));
check('the token URL is env-overridable', /process\.env\.CODEX_REFRESH_TOKEN_URL_OVERRIDE/.test(usageSrc));

/* ------------------------------------------------------------------ */
/* 10. version helpers (isolated repos, never the ambient checkout)    */
/* ------------------------------------------------------------------ */

section('10. version helpers');

function gitIn(dir, args) {
  return new Promise((resolve) => {
    const child = spawn('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 ? out : null));
  });
}

const repoDir = path.join(sandbox, 'probe-repo');
fs.mkdirSync(repoDir, { recursive: true });
await gitIn(repoDir, ['init']);
await gitIn(repoDir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
await gitIn(repoDir, [
  '-c',
  'user.email=test@example.com',
  '-c',
  'user.name=Test',
  'commit',
  '--allow-empty',
  '-m',
  'init',
]);

const branchStatus = await version.localStatus(repoDir);
eq('localStatus detects a branch', branchStatus.branch, 'main');
eq('localStatus reports not detached', branchStatus.detached, false);
check('localStatus returns a 40-char sha', /^[0-9a-f]{40}$/.test(branchStatus.sha || ''));

await gitIn(repoDir, ['checkout', '--detach', 'HEAD']);
const detachedStatus = await version.localStatus(repoDir);
eq('localStatus reports a detached HEAD', detachedStatus.detached, true);
eq('a detached HEAD has no branch name', detachedStatus.branch, null);

const notARepo = await version.localStatus(sandbox);
check('localStatus tolerates a non-repo directory', notARepo.sha === null);

eq('shortSha truncates to 7 chars', version.shortSha('abcdef1234567890'), 'abcdef1');
eq('shortSha handles null', version.shortSha(null), 'unknown');
eq('REPO points at MultiCodexState', version.REPO, 'goldshoot0720/MultiCodexState');

/* ------------------------------------------------------------------ */
/* 11. --json output (the desktop GUI's contract)                      */
/* ------------------------------------------------------------------ */

section('11. --json output');

/**
 * Run the real CLI in a child process, exactly the way the GUI does, and
 * capture stdout. Going through the entry point (rather than importing
 * runCli) is deliberate: it is the only way to catch a stray banner or
 * update notice corrupting the document.
 */
function runTestCli(args, extraEnv = {}, input = null) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'multicodexstate.js'), ...args], {
      cwd: ROOT,
      env: { ...process.env, CODEX_HOME: codexHome, CODEX_NO_UPDATE_CHECK: '1', ...extraEnv },
      stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    if (input !== null) child.stdin.end(input);
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('error', () => resolve({ code: -1, out: '', err: 'spawn failed' }));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

if (process.platform === 'win32') {
  const binDir = path.join(sandbox, 'mock npm & cli');
  fs.mkdirSync(binDir);
  // runTestCli inherits the user's environment. Use the existing spelling of Path
  // so Node won't forward a second, case-insensitive Windows PATH key.
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'PATH';
  const env = { [pathKey]: binDir, CODEX_BIN: '', LOCALAPPDATA: sandbox, HOME: sandbox };
  const npm = path.join(binDir, 'npm.cmd');
  fs.writeFileSync(npm, [
    '@echo off',
    'if not "%1"=="install" exit /b 2',
    'for %%a in (%*) do set "last=%%a"',
    'if not "%last%"=="@openai/codex" exit /b 3',
    'mkdir node_modules\\@openai\\codex\\bin',
    'echo process.exit(process.argv[2] === "login" ? 37 : 99) > node_modules\\@openai\\codex\\bin\\codex.js',
  ].join('\r\n'));
  const first = await runTestCli(['login'], env);
  check('missing Codex installs the official package and resumes login', first.err.includes('codex login exited with code 37'), first.err);
  fs.writeFileSync(npm, '@exit /b 63\r\n');
  const repeat = await runTestCli(['login'], env);
  check('later logins reuse the installed CLI', repeat.err.includes('codex login exited with code 37') && !repeat.err.includes('Installing'), repeat.err);
  fs.writeFileSync(path.join(binDir, 'codex.cmd'), '@if "%1"=="login" exit /b 41\r\n@exit /b 42\r\n');
  const shim = await runTestCli(['login'], env);
  check('Windows npm shim runs from a path containing spaces and &', shim.err.includes('codex login exited with code 41') && !shim.err.includes('Installing'), shim.err);
  const override = await runTestCli(['login'], { ...env, CODEX_BIN: path.join(sandbox, 'missing.exe') });
  check('an invalid explicit CODEX_BIN reports the launch failure', override.err.includes('ENOENT') && !override.err.includes('Installing'), override.err);
}

mock.mode = 'ok';
mock.calls = { usage: 0, token: 0 };

const listJsonRes = await runTestCli(['list', '--json']);
eq('list --json exits 0', listJsonRes.code, 0);
check('list --json emits no ANSI escapes', !/\u001b\[/.test(listJsonRes.out), JSON.stringify(listJsonRes.out.slice(0, 120)));
check(
  'list --json stdout is the bare document',
  listJsonRes.out.trim().startsWith('[') && listJsonRes.out.trim().endsWith(']'),
  JSON.stringify(listJsonRes.out.slice(0, 120))
);
eq('list --json stays offline', mock.calls.usage, 0);

const listJson = parseJson(listJsonRes.out) || [];
check('list --json parses as a JSON array', Array.isArray(parseJson(listJsonRes.out)), listJsonRes.out.slice(0, 200));
eq('list --json has one row per archive', listJson.length, 2);

const jsonAlpha = listJson.find((a) => a.name === 'alpha');
check('list --json includes the alpha row', Boolean(jsonAlpha));
eq('list --json carries the email', jsonAlpha?.email, 'alpha@example.com');
eq('list --json carries the plan', jsonAlpha?.plan, 'plus');
eq('list --json carries the display name', jsonAlpha?.displayName, 'Alpha Person');
eq('list --json marks the switched account active', jsonAlpha?.isActive, true);
check(
  'list --json gives expiresAt as epoch ms',
  typeof jsonAlpha?.expiresAt === 'number' && jsonAlpha.expiresAt > 1e12,
  String(jsonAlpha?.expiresAt)
);
check('list --json leaves error null on a healthy archive', jsonAlpha?.error === null);

const jsonBeta = listJson.find((a) => a.name === 'beta');
eq('list --json marks the expired archive', jsonBeta?.status, 'expired');
eq('list --json marks the inactive archive', jsonBeta?.isActive, false);

const usageJsonRes = await runTestCli(['usage', '--json']);
eq('usage --json exits 0', usageJsonRes.code, 0);
check('usage --json emits no ANSI escapes', !/\u001b\[/.test(usageJsonRes.out), JSON.stringify(usageJsonRes.out.slice(0, 120)));
eq('usage --json does hit the network', mock.calls.usage > 0, true);

const usageJson = parseJson(usageJsonRes.out) || [];
check('usage --json parses as a JSON array', Array.isArray(parseJson(usageJsonRes.out)), usageJsonRes.out.slice(0, 200));
eq('usage --json has one row per account', usageJson.length, 2);

const usageAlpha = usageJson.find((u) => u.name === 'alpha');
check('usage --json reports ok for alpha', usageAlpha?.ok === true, JSON.stringify(usageAlpha).slice(0, 200));
eq('usage --json carries the plan', usageAlpha?.planType, 'plus');
eq('usage --json keeps both windows', usageAlpha?.windows?.length, 2);
eq('usage --json labels the 5h window', usageAlpha?.windows?.[0]?.label, '5h');
eq('usage --json labels the weekly window', usageAlpha?.windows?.[1]?.label, 'weekly');
eq('usage --json carries usedPercent', usageAlpha?.windows?.[0]?.usedPercent, 42.5);
eq('usage --json derives remainingPercent', usageAlpha?.windows?.[0]?.remainingPercent, 57.5);
check(
  'usage --json gives resetAt as epoch ms',
  usageAlpha?.windows?.[0]?.resetAt > 1e12,
  String(usageAlpha?.windows?.[0]?.resetAt)
);
eq('usage --json carries reset credits', usageAlpha?.resetCredits, 1);
eq('usage --json carries the separate expiry', usageAlpha?.resetCreditExpiries?.[0], creditMs);
check('usage --json omits private credit identifiers', !usageJsonRes.out.includes('private-credit-id'));
check('usage --json exposes a credits object', typeof usageAlpha?.credits === 'object');

// The desktop reads the archive list before usage. If usage renews an
// expired login it needs the new public status in the same response.
const renewHome = path.join(sandbox, 'renew');
const renewEnv = { CODEX_HOME: renewHome };
const renewedExp = Math.floor(Date.now() / 1000) + 7200;
fs.mkdirSync(path.join(renewHome, 'accounts'), { recursive: true });
fs.writeFileSync(path.join(renewHome, 'accounts', 'renew_auth.json'),
  JSON.stringify({ ...BETA, tokens: { ...BETA.tokens, access_token: STALE_ACCESS } }));
mock.mode = 'refresh';
mock.newAccess = makeJwt({ exp: renewedExp });
const renewedUsage = await runTestCli(['usage', '--json'], renewEnv);
mock.mode = 'ok';
delete mock.newAccess;
const renewedRow = parseJson(renewedUsage.out)?.[0];
const savedRow = parseJson((await runTestCli(['list', '--json'], renewEnv)).out)?.[0];
eq('usage reports the renewed archive status', renewedRow?.status, 'valid');
eq('usage reports the renewed expiry in milliseconds', renewedRow?.expiresAt, renewedExp * 1000);
check('renewed status matches the saved archive', savedRow?.status === renewedRow?.status &&
  savedRow?.expiresAt === renewedRow?.expiresAt);
check('usage keeps credentials out of the document after renewal',
  !/access_token|refresh_token|id_token|OPENAI_API_KEY/.test(renewedUsage.out) &&
  !renewedUsage.out.includes(FRESH_REFRESH) && !renewedUsage.out.includes(makeJwt({ exp: renewedExp })));

// Paid plan (plus/pro): the 5h + 7d pair, asserted above as two windows.
// Free plan: a single 30-day window and a null secondary_window. The GUI
// must render both without a fixed column count, so pin the free shape too.
mock.usagePayload = {
  plan_type: 'free',
  rate_limit: {
    allowed: true,
    limit_reached: false,
    primary_window: {
      used_percent: 100,
      limit_window_seconds: 2_592_000,
      reset_at: Math.floor(Date.now() / 1000) + 86_400,
    },
    secondary_window: null,
  },
  credits: { has_credits: false, unlimited: false, balance: null },
};

const freeJsonRes = await runTestCli(['usage', '--json']);
const freeRow = (parseJson(freeJsonRes.out) || []).find((u) => u.name === 'alpha');
eq('usage --json handles the free plan', freeRow?.ok, true);
eq('the free plan reports exactly one window', freeRow?.windows?.length, 1);
eq('the free window is labelled monthly', freeRow?.windows?.[0]?.label, 'monthly');
eq('the free plan surfaces its planType', freeRow?.planType, 'free');
eq('the free window keeps its 100% reading', freeRow?.windows?.[0]?.usedPercent, 100);

// A plan that reports no windows at all is NOT the same as a genuine 0%.
mock.usagePayload = {
  plan_type: 'free',
  rate_limit: { allowed: true, limit_reached: false, primary_window: null, secondary_window: null },
};

const noCapRes = await runTestCli(['usage', '--json']);
const noCapRow = (parseJson(noCapRes.out) || []).find((u) => u.name === 'alpha');
eq('a windowless payload reports noCapReported', noCapRow?.noCapReported, true);
eq('a windowless payload carries no windows', noCapRow?.windows?.length, 0);

// Restore the shared payload so nothing downstream inherits the free plan.
mock.usagePayload = defaultUsagePayload();

const whereJsonRes = await runTestCli(['where', '--json']);
eq('where --json exits 0', whereJsonRes.code, 0);
const whereJson = parseJson(whereJsonRes.out);
check('where --json parses as an object', Boolean(whereJson) && !Array.isArray(whereJson), whereJsonRes.out.slice(0, 200));
eq('where --json reports the auth path', whereJson?.authJson, path.join(codexHome, 'auth.json'));
eq('where --json reports the accounts dir', whereJson?.accountsDir, accountsDir);
check(
  'where --json reports a codex binary path',
  typeof whereJson?.codexBinary === 'string' && whereJson.codexBinary.length > 0
);

section('12. list --usage terminal output');

// Return the weekly window first to exercise duration-based ordering.
const limits = mock.usagePayload.rate_limit;
[limits.primary_window, limits.secondary_window] = [limits.secondary_window, limits.primary_window];
const compact = await runTestCli(['list', '--usage']);
eq('list --usage exits 0', compact.code, 0);
const lines = compact.out.replace(/\u001b\[[0-9;]*m/g, '').split('\n').map((line) => line.trim());
const inner = lines.map((line) => line.replace(/^│\s*/, '').replace(/\s*│$/, '').trim());
const shortReset = usage.formatResetTime(limits.secondary_window.reset_at, { withYear: true });
const weekReset = usage.formatResetTime(limits.primary_window.reset_at, { withYear: true });
const headers = {};
for (const name of ['alpha', 'beta']) {
  const header = lines.findIndex((line) => line.startsWith('╭─') && line.includes(`${name}@example.com`));
  headers[name] = header;
  const card = inner.slice(header, header + 7);
  const idx5h = card.findIndex((line) => line.startsWith('[5h]') && line.includes('42.5%'));
  const idxWeek = card.findIndex((line) => line.startsWith('[weekly]') && line.includes('12.0%'));
  const idxCred = card.findIndex((line) => line.includes('1 reset credit(s)'));
  check(`${name} shows 5h usage and its reset first`,
    header >= 0 && idx5h > 0
    && card[idx5h + 1]?.startsWith(`Resets: ${shortReset}`));
  check(`${name} shows weekly usage and its reset next`,
    header >= 0 && idxWeek > idx5h + 1
    && card[idxWeek + 1]?.startsWith(`Resets: ${weekReset}`));
  check(`${name} shows credits below both windows`,
    idxCred > idxWeek + 1,
    card.join(' | '));
  check(`${name} shows local reset credit expiry`,
    card[idxCred + 1]?.includes(usage.formatResetTime(creditMs, { withYear: true })));
}

// alpha is the live archive (switchTo('alpha') above), so it — and only it —
// must be marked in both the vault table and the live usage card.
const alphaTableRow = lines.find((line) => line.startsWith('│') && line.includes('alpha@example.com'));
const betaTableRow = lines.find((line) => line.startsWith('│') && line.includes('beta@example.com'));
check(
  'the live account is marked in the vault table',
  Boolean(alphaTableRow && /^│\s*▶/.test(alphaTableRow)) && Boolean(betaTableRow && !/^│\s*▶/.test(betaTableRow)),
  `${alphaTableRow} | ${betaTableRow}`
);
check(
  'the live account is marked in the usage section',
  headers.alpha >= 0 && lines[headers.alpha]?.startsWith('╭─ ▶ alpha') && lines[headers.alpha]?.includes('[ACTIVE]')
    && headers.beta >= 0 && !lines[headers.beta]?.startsWith('╭─ ▶') && !lines[headers.beta]?.includes('[ACTIVE]'),
  `${lines[headers.alpha]} | ${lines[headers.beta]}`
);

// The reset line is the one place a user can read an absolute rollover time,
// so it must carry the full date *and* the year — "November 30" alone is
// ambiguous once a weekly window crosses into the next month. The GUI builds
// the same string in WindowViewModel.ResetText; this pins the CLI half.
const resetLines = inner.filter((line) => line.startsWith('Resets: '));
check(
  'every reset line carries the date, time and year',
  resetLines.length === 4
    && resetLines.every((line) => /^Resets: [A-Z][a-z]+ \d{1,2}, \d{2}:\d{2}, \d{4} \(in .+\)$/.test(line)),
  resetLines.join(' | ')
);

limits.primary_window = limits.secondary_window;
limits.secondary_window = null;
const shortOnly = await runTestCli(['list', '-u']);
check('list -u only shows reported windows', shortOnly.out.includes('[5h]') && !shortOnly.out.includes('[weekly]'));

section('13. UI primitives & styled CLI commands');

eq('displayWidth counts CJK glyphs as 2 cells', ui.displayWidth('鋒兄'), 4);
eq('displayWidth ignores SGR and truecolor escapes', ui.displayWidth('\u001b[38;2;0;245;212mhi\u001b[0m'), 2);
check('truncateVisible preserves exact width on CJK text', ui.displayWidth(ui.truncateVisible('鋒兄test帳號', 6)) <= 6);
eq('suggestCommand matches a close typo', ui.suggestCommand('lsit', ['list', 'usage', 'switch']), 'list');
eq('suggestCommand ignores an unrelated word', ui.suggestCommand('zzzzzz', ['list', 'usage']), null);

const sampleCard = ui.renderCard({
  title: '鋒兄',
  titleRight: 'plus',
  lines: ['hello world', '---', '中文寬度對齊測試'],
  width: 60,
}).split('\n');
check(
  'renderCard maintains uniform row display width even with CJK',
  sampleCard.every((line) => ui.displayWidth(line) === 62),
  sampleCard.map((l) => `${ui.displayWidth(l)}: ${l}`).join('\n')
);

const forcedJson = await runTestCli(['list', '--json'], { FORCE_COLOR: '3' });
check('list --json stays free of ANSI even under FORCE_COLOR=3', !/\u001b\[/.test(forcedJson.out));

const colorUsage = await runTestCli(['usage'], { FORCE_COLOR: '3' });
eq('usage with FORCE_COLOR=3 exits 0', colorUsage.code, 0);
check('usage with FORCE_COLOR=3 emits truecolor ANSI', /\u001b\[38;2;/.test(colorUsage.out));
check('usage labels the quota section', ui.stripAnsi(colorUsage.out).includes('Quota usage'));

const helpRes = await runTestCli(['help'], { FORCE_COLOR: '3' });
eq('help exits 0', helpRes.code, 0);
check('help lists the commands under the application name', ui.stripAnsi(helpRes.out).includes('MultiCodexState') && ui.stripAnsi(helpRes.out).includes('login [name]'));
check('help uses a single accent without background fills', new Set(helpRes.out.match(/38;2;[0-9;]+m/g)).size === 1 && !helpRes.out.includes('48;2;'));
for (const pct of [0, 50, 100]) {
  const bar = ui.stripAnsi(ui.paintBar(pct, 10));
  eq(`a ${pct}% usage bar has the correct fill`, bar, '━'.repeat(pct / 10) + '─'.repeat(10 - pct / 10));
}
const synthHelp = await runTestCli(['help'], { MULTICODEXSTATE_THEME: 'synth', FORCE_COLOR: '3' });
check('the synth option changes the single accent to rose', synthHelp.out.includes('38;2;213;166;175m'));
const fallbackHelp = await runTestCli(['help'], { MULTICODEXSTATE_THEME: 'missing', FORCE_COLOR: '3' });
check('an unrecognised accent falls back to blue', fallbackHelp.out.includes('38;2;128;189;207m'));

/* ------------------------------------------------------------------ */
/* 14. installers report the version                                   */
/* ------------------------------------------------------------------ */

section('14. installers report the version');

// All three installers must print "1.1.1 (2026-11-27), 4a215c3"-style version
// lines: the semver from package.json plus the commit date and short SHA.
// `main` moves without bumping package.json, so the date is what tells two
// installs of the same version apart in a bug report. Keep the three in step.
const installerExpectations = [
  ['install.sh', 'ok "version $VERSION_LINE"', 'dim "  Version     : $VERSION_LINE"'],
  ['install.ps1', 'Write-Ok "version $versionLine"', 'Write-Host "  Version     : $versionLine"'],
  ['install.cmd', 'echo   [ok] version !VERSION_LINE!', 'echo   Version     : !VERSION_LINE!'],
];
for (const [file, progressLine, summaryLine] of installerExpectations) {
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
  check(`${file} prints the version while installing`, text.includes(progressLine));
  check(`${file} repeats the version in the summary`, text.includes(summaryLine));
  check(`${file} derives the date from the commit`, text.includes('%cs'));
}

/* ------------------------------------------------------------------ */
/* ZIP account backup and restore                                      */
/* ------------------------------------------------------------------ */

section('15. ZIP account backup and restore');
const sourceHome = path.join(sandbox, 'zip-source');
const targetHome = path.join(sandbox, 'zip-target');
const zipSource = path.join(sourceHome, 'accounts');
const zipTarget = path.join(targetHome, 'accounts');
fs.mkdirSync(zipSource, { recursive: true });
fs.mkdirSync(zipTarget, { recursive: true });
fs.writeFileSync(path.join(zipSource, 'alpha_auth.json'), JSON.stringify(ALPHA));
fs.writeFileSync(path.join(zipSource, 'beta_auth.json'), JSON.stringify(BETA));
fs.writeFileSync(path.join(zipSource, 'note.txt'), 'ignore');
fs.writeFileSync(path.join(zipTarget, 'beta_auth.json'), 'original');
const archiveFile = path.join(sandbox, '帳號 backup.zip');
const exported = await runTestCli(['export', archiveFile], { CODEX_STATE_HOME: sourceHome });
eq('export succeeds for account archives', exported.code, 0);
const destinationEnv = { CODEX_HOME: targetHome, CODEX_STATE_HOME: targetHome };
const restored = await runTestCli(['import', archiveFile], destinationEnv);
eq('import succeeds for a ZIP with spaces and Unicode in the path', restored.code, 0);
check('restore reports new and existing accounts', restored.out.includes('Imported 1') && restored.out.includes('Skipped 1'));
check('restored bytes match the exported account', fs.readFileSync(path.join(zipTarget, 'alpha_auth.json')).equals(fs.readFileSync(path.join(zipSource, 'alpha_auth.json'))));
eq('existing account is preserved', fs.readFileSync(path.join(zipTarget, 'beta_auth.json'), 'utf8'), 'original');
check('restore excludes other files and the live session', !fs.existsSync(path.join(zipTarget, 'note.txt')) && !fs.existsSync(path.join(targetHome, 'auth.json')));
const repeated = await runTestCli(['import'], { ...destinationEnv, MULTICODEXSTATE_ZIP_PATH: archiveFile });
check('GUI path and repeat imports are supported', repeated.code === 0 && repeated.out.includes('Skipped 2'));

const { ZipFile } = (await import('yazl')).default;
const { pipeline } = await import('node:stream/promises');
const invalidZip = new ZipFile();
invalidZip.addBuffer(Buffer.from(JSON.stringify(ALPHA)), 'new_auth.json');
invalidZip.addBuffer(Buffer.from('invalid-json'), 'broken_auth.json');
const invalidFile = path.join(sandbox, 'invalid.zip');
const written = pipeline(invalidZip.outputStream, fs.createWriteStream(invalidFile));
invalidZip.end();
await written;
const rejected = await runTestCli(['import', invalidFile], destinationEnv);
check('bad account rejects the entire import before publishing new accounts', rejected.code !== 0 && !fs.existsSync(path.join(zipTarget, 'new_auth.json')));

const grok = { 'https://auth.x.ai::test-client': { key: 'test-only-grok-key', refresh_token: 'test-only-refresh' } };
const fileName = 'personal_auth.json';
const singleFile = path.join(zipSource, fileName);
const savedFile = path.join(zipTarget, fileName);
fs.writeFileSync(singleFile, JSON.stringify(ALPHA));
const single = await runTestCli(['import'], { ...destinationEnv, MULTICODEXSTATE_ZIP_PATH: singleFile });
check('the desktop picker can import one Codex JSON', single.code === 0 && single.out.includes('Imported 1') &&
  fs.readFileSync(savedFile).equals(fs.readFileSync(singleFile)));
const fromOtherFolder = path.join(sandbox, fileName);
fs.writeFileSync(fromOtherFolder, JSON.stringify(grok));
const wrongProvider = await runTestCli(['import', fromOtherFolder], destinationEnv);
check('Grok JSON with the same filename is diagnosed before duplicate handling', wrongProvider.code !== 0 &&
  wrongProvider.err.includes('MultiGrokState') && !wrongProvider.err.includes('test-only-grok-key') &&
  fs.readFileSync(savedFile).equals(fs.readFileSync(singleFile)));
fs.writeFileSync(fromOtherFolder, JSON.stringify(BETA));
const duplicate = await runTestCli(['import', fromOtherFolder], destinationEnv);
check('different Codex credentials with the same filename preserve the original', duplicate.code === 0 &&
  duplicate.out.includes('Skipped 1') && fs.readFileSync(savedFile).equals(fs.readFileSync(singleFile)));

const mixedZip = new ZipFile();
mixedZip.addBuffer(Buffer.from(JSON.stringify(BETA)), 'accounts/pending_auth.json');
mixedZip.addBuffer(Buffer.from(JSON.stringify(grok)), 'accounts/' + fileName);
const mixedFile = path.join(sandbox, 'codex-backup.zip');
const mixedWritten = pipeline(mixedZip.outputStream, fs.createWriteStream(mixedFile));
mixedZip.end();
await mixedWritten;
const mixed = await runTestCli(['import', mixedFile], destinationEnv);
check('a mixed ZIP identifies the Grok file and writes no accounts', mixed.code !== 0 &&
  mixed.err.includes(fileName) && mixed.err.includes('MultiGrokState') &&
  !fs.existsSync(path.join(zipTarget, 'pending_auth.json')));
check('Codex API keys and refresh-only archives are supported', accounts.hasCredential({ OPENAI_API_KEY: 'fixture' }) &&
  accounts.hasCredential({ tokens: { refresh_token: 'fixture' } }));
check('wrong credential types and ambiguous provider files are rejected',
  !accounts.hasCredential({ tokens: { access_token: {} }, OPENAI_API_KEY: ' ' }) &&
  !accounts.hasCredential({ ...ALPHA, ...grok }));
fs.writeFileSync(fromOtherFolder, '{"private-test-text":');
const malformed = await runTestCli(['import', fromOtherFolder], destinationEnv);
check('invalid JSON reports the filename without leaking file contents', malformed.code !== 0 &&
  malformed.err.includes(fileName) && !malformed.err.includes('private-test-text'));
check('a bare live auth.json cannot be imported as an archive',
  (await runTestCli(['import', path.join(targetHome, 'auth.json')], destinationEnv)).code !== 0);

section('16. delete selected archives');
const liveSession = path.join(targetHome, 'auth.json');
fs.writeFileSync(liveSession, JSON.stringify(ALPHA));
const unicodeArchive = '工作 & home_auth.json';
fs.writeFileSync(path.join(zipTarget, unicodeArchive), JSON.stringify(BETA));
const deleteSelection = ['alpha_auth.json', unicodeArchive];
const rowsBeforeDelete = JSON.parse((await runTestCli(['list', '--json'], destinationEnv)).out);
check('list supplies exact archive filenames for selection',
  deleteSelection.every(name => rowsBeforeDelete.some(row => row.archiveFileName === name)));
const unconfirmed = await runTestCli(['delete', ...deleteSelection], destinationEnv);
check('deleting requires explicit confirmation', unconfirmed.code !== 0 && fs.existsSync(path.join(zipTarget, unicodeArchive)));
for (const invalid of ['../outside_auth.json', 'auth.json', '*_auth.json']) {
  const unsafe = await runTestCli(['delete', '--yes', deleteSelection[0], invalid], destinationEnv);
  check(`invalid archive selection ${invalid} blocks the whole batch`, unsafe.code !== 0 &&
    fs.existsSync(path.join(zipTarget, deleteSelection[0])));
}
const removeSelected = await runTestCli(['delete', '--yes', '--stdin'], destinationEnv, JSON.stringify(deleteSelection));
check('GUI batch deletion removes the selected archives', removeSelected.code === 0 &&
  removeSelected.out.includes('Deleted 2') && deleteSelection.every(name => !fs.existsSync(path.join(zipTarget, name))));
check('deleting an active archive keeps the current session and other archives',
  fs.readFileSync(liveSession, 'utf8') === JSON.stringify(ALPHA) && fs.existsSync(savedFile));
const retryDelete = await runTestCli(['delete', '--yes', ...deleteSelection], destinationEnv);
check('a repeated deletion reports missing archives', retryDelete.code === 0 && retryDelete.out.includes('Already absent: 2'));

/* ------------------------------------------------------------------ */
/* Summary                                                             */
/* ------------------------------------------------------------------ */

server.close();

console.log('\n' + '─'.repeat(64));
if (failures.length === 0) {
  console.log(`  \u001b[32m✔ all ${passed} checks passed\u001b[0m`);
} else {
  console.log(`  \u001b[31m✖ ${failures.length} of ${passed + failures.length} checks failed\u001b[0m`);
  for (const f of failures) console.log(`\n    ${f}`);
  process.exitCode = 1;
}
console.log('─'.repeat(64) + '\n');

if (KEEP) {
  console.log(`  sandbox kept at ${sandbox}\n`);
} else {
  fs.rmSync(sandbox, { recursive: true, force: true });
}
