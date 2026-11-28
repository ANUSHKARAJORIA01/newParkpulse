import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

async function waitForHealth(baseUrl, proc) {
  for (let i = 0; i < 40; i++) {
    if (proc.exitCode !== null) {
      throw new Error(`Node server exited prematurely with code ${proc.exitCode}`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for server at ${baseUrl}`);
}

function futureWindow(hoursAhead = 4, durationHours = 2) {
  const start = new Date(Date.now() + hoursAhead * 3600_000);
  start.setMinutes(0, 0, 0);
  const end = new Date(start.getTime() + durationHours * 3600_000);
  const fmt = (d) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T${String(
      d.getHours(),
    ).padStart(2, '0')}:00:00`;
  return [fmt(start), fmt(end)];
}

function startMockSmtpServer(options = {}) {
  const { authUser = null, authPass = null, rejectAuth = false, rejectRcpt = false } = options;
  const messages = [];
  const server = net.createServer((socket) => {
    let buffer = '';
    let inData = false;
    let authStep = null;
    let current = { from: '', to: [], raw: '', authedUser: null };
    socket.write('220 mock.smtp.local ESMTP ParkPulse\r\n');

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      while (true) {
        if (inData) {
          const endIdx = buffer.indexOf('\r\n.\r\n');
          if (endIdx === -1) break;
          current.raw += buffer.slice(0, endIdx);
          buffer = buffer.slice(endIdx + 5);
          inData = false;
          messages.push({ ...current });
          current = { from: '', to: [], raw: '', authedUser: current.authedUser };
          socket.write('250 2.0.0 OK queued\r\n');
          continue;
        }
        const nlIdx = buffer.indexOf('\r\n');
        if (nlIdx === -1) break;
        const line = buffer.slice(0, nlIdx);
        buffer = buffer.slice(nlIdx + 2);
        const upper = line.toUpperCase();

        if (authStep === 'plain') {
          authStep = null;
          const decoded = Buffer.from(line.trim(), 'base64').toString('utf8');
          const parts = decoded.split('\0');
          const u = parts[1] || '';
          const p = parts[2] || '';
          if (rejectAuth || (authUser && (u !== authUser || p !== authPass))) {
            socket.write('535 5.7.8 Authentication credentials invalid\r\n');
          } else {
            current.authedUser = u;
            socket.write('235 2.7.0 Authentication successful\r\n');
          }
          continue;
        }
        if (authStep === 'login_user') {
          authStep = 'login_pass';
          current.authedUser = Buffer.from(line.trim(), 'base64').toString('utf8');
          socket.write('334 UGFzc3dvcmQ6\r\n');
          continue;
        }
        if (authStep === 'login_pass') {
          authStep = null;
          const p = Buffer.from(line.trim(), 'base64').toString('utf8');
          if (rejectAuth || (authUser && (current.authedUser !== authUser || p !== authPass))) {
            socket.write('535 5.7.8 Authentication credentials invalid\r\n');
          } else {
            socket.write('235 2.7.0 Authentication successful\r\n');
          }
          continue;
        }

        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          const caps = ['250-mock.smtp.local'];
          if (authUser || rejectAuth) {
            caps.push('250-AUTH PLAIN LOGIN');
          }
          caps.push('250 SIZE 10485760');
          socket.write(`${caps.join('\r\n')}\r\n`);
        } else if (upper.startsWith('AUTH PLAIN')) {
          const inline = line.slice(10).trim();
          if (!inline) {
            authStep = 'plain';
            socket.write('334 \r\n');
          } else {
            const decoded = Buffer.from(inline, 'base64').toString('utf8');
            const parts = decoded.split('\0');
            const u = parts[1] || '';
            const p = parts[2] || '';
            if (rejectAuth || (authUser && (u !== authUser || p !== authPass))) {
              socket.write('535 5.7.8 Authentication credentials invalid\r\n');
            } else {
              current.authedUser = u;
              socket.write('235 2.7.0 Authentication successful\r\n');
            }
          }
        } else if (upper === 'AUTH LOGIN') {
          authStep = 'login_user';
          socket.write('334 VXNlcm5hbWU6\r\n');
        } else if (upper.startsWith('MAIL FROM:')) {
          current.from = line.slice(10).trim();
          socket.write('250 2.1.0 Ok\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          if (rejectRcpt) {
            socket.write('550 5.1.1 The email account does not exist\r\n');
          } else {
            current.to.push(line.slice(8).trim());
            socket.write('250 2.1.5 Ok\r\n');
          }
        } else if (upper === 'DATA') {
          inData = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 2.0.0 Bye\r\n');
          socket.end();
          return;
        } else if (upper === 'RSET' || upper === 'NOOP') {
          socket.write('250 2.0.0 Ok\r\n');
        } else {
          socket.write('502 Command not implemented\r\n');
        }
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        messages,
        close: () => new Promise((res) => server.close(() => res())),
      });
    });
  });
}

function extractTokenFromSmtpRaw(rawBody) {
  const unfolded = String(rawBody || '')
    .replace(/=\r?\n/g, '')
    .replace(/=3D/gi, '=');
  const match = unfolded.match(/\/verify-email\?token=([A-Za-z0-9_-]+)/);
  assert.ok(match && match[1], `Verification token not found in SMTP payload:\n${unfolded}`);
  return match[1];
}

test('Phase 13 Node: unconfigured SMTP uses 15-min Demo Mode in dev/ais-dev, blocks unverified actions, and hides tokens in prod', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parkpulse-p13-unconf-'));
  const dbPath = path.join(tmpDir, 'p13_unconf.db');
  const port = 3463;
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn('node', ['scripts/cloudrun_server.mjs'], {
    env: {
      ...process.env,
      PORT: String(port),
      PARK_DB_PATH: dbPath,
      PARK_AUTH_SECRET: 'node-p13-unconf-secret',
      ENVIRONMENT: '',
      NODE_ENV: 'development',
      PARK_ENV: '',
      K_SERVICE: 'ais-dev-testpreview123',
      SMTP_HOST: '',
      SMTP_USER: '',
      SMTP_PASSWORD: '',
      PARK_EMAIL_OUTBOX_DIR: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForHealth(baseUrl, proc);

    const rDrv = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Demo Driver',
        email: 'p13_demo_drv@example.com',
        password: 'Password123!',
        role: 'driver',
      }),
    });
    assert.equal(rDrv.status, 201);
    const drvAuth = await rDrv.json();
    assert.equal(drvAuth.user.email_verified, false);
    assert.equal(drvAuth.user.email_verified_at, null);
    assert.equal(drvAuth.verification_email_sent, false);
    assert.equal(drvAuth.verification_delivery_error, null);
    assert.equal(drvAuth.demo_mode, true);
    assert.equal(drvAuth.demo_notice, 'DEMO MODE – Email ownership is not verified.');
    assert.equal(drvAuth.dev_token_expires_in_minutes, 15);
    assert.ok(drvAuth.dev_verification_token && drvAuth.dev_verification_token.length >= 32);

    const rOwn = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Demo Owner',
        email: 'p13_demo_own@example.com',
        password: 'Password123!',
        role: 'owner',
      }),
    });
    assert.equal(rOwn.status, 201);
    const ownAuth = await rOwn.json();
    assert.equal(ownAuth.user.email_verified, false);
    assert.equal(ownAuth.demo_mode, true);
    assert.ok(ownAuth.dev_verification_token);

    // Check DB stores SHA-256 hash only (64 hex chars), ~15-min expiry, no raw token
    const rawDb = new DatabaseSync(dbPath);
    const tokenRows = rawDb.prepare('SELECT * FROM email_verification_tokens ORDER BY id ASC').all();
    assert.equal(tokenRows.length, 2);
    for (const row of tokenRows) {
      assert.match(row.token_hash, /^[0-9a-f]{64}$/);
      assert.equal(row.used_at, null);
      const diffMs = new Date(`${row.expires_at}Z`).getTime() - new Date(`${row.created_at}Z`).getTime();
      assert.equal(diffMs, 15 * 60 * 1000);
    }

    const drvHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${drvAuth.access_token}`,
    };
    const ownHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ownAuth.access_token}`,
    };

    // Unverified driver can still view My Bookings (navigation allowed)
    const myRes = await fetch(`${baseUrl}/api/bookings/my`, { headers: drvHeaders });
    assert.equal(myRes.status, 200);

    // Unverified driver blocked from creating booking holds & Razorpay orders
    const [st, en] = futureWindow(5, 2);
    const holdBlocked = await fetch(`${baseUrl}/api/bookings/hold`, {
      method: 'POST',
      headers: drvHeaders,
      body: JSON.stringify({
        lot_id: 1,
        start_time: st,
        end_time: en,
        vehicle_type: 'car',
        spaces_reserved: 1,
      }),
    });
    assert.equal(holdBlocked.status, 403);
    assert.match((await holdBlocked.json()).detail, /verify your email/i);

    const orderBlocked = await fetch(`${baseUrl}/api/payments/razorpay/order`, {
      method: 'POST',
      headers: drvHeaders,
      body: JSON.stringify({ booking_id: 1 }),
    });
    assert.equal(orderBlocked.status, 403);

    // Unverified owner blocked from creating facilities (403)
    const facBlocked = await fetch(`${baseUrl}/api/owner/facilities`, {
      method: 'POST',
      headers: ownHeaders,
      body: JSON.stringify({
        name: 'Blocked Plaza',
        address: 'Alpha 1, Greater Noida',
        area: 'Alpha 1',
        lot_type: 'office',
        latitude: 28.4744,
        longitude: 77.5039,
        capacity: 20,
        bookable_capacity: 10,
        price_per_hour: 40,
        supported_vehicles: 'both',
        opening_time: '00:00',
        closing_time: '24:00',
        is_24_hours: true,
        is_active: true,
      }),
    });
    assert.equal(facBlocked.status, 403);

    // Resend generates a fresh 15-minute token and invalidates the old one
    const resendRes = await fetch(`${baseUrl}/api/auth/resend-verification`, {
      method: 'POST',
      headers: drvHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(resendRes.status, 200);
    const resendJson = await resendRes.json();
    assert.equal(resendJson.demo_mode, true);
    assert.equal(resendJson.demo_notice, 'DEMO MODE – Email ownership is not verified.');
    assert.equal(resendJson.dev_token_expires_in_minutes, 15);
    assert.ok(resendJson.dev_verification_token);
    assert.notEqual(resendJson.dev_verification_token, drvAuth.dev_verification_token);

    // Old invalidated token fails with 409
    const oldTokenRes = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: drvAuth.dev_verification_token }),
    });
    assert.equal(oldTokenRes.status, 409);

    // Fresh token verifies driver cleanly and updates SQLite
    const verDrv = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: resendJson.dev_verification_token }),
    });
    assert.equal(verDrv.status, 200);
    const verDrvJson = await verDrv.json();
    assert.equal(verDrvJson.verified, true);
    assert.equal(verDrvJson.user.email_verified, true);

    const dbUser = rawDb.prepare('SELECT email_verified, email_verified_at FROM users WHERE id = ?').get(drvAuth.user.id);
    assert.equal(dbUser.email_verified, 1);
    assert.ok(dbUser.email_verified_at);

    // Reusing verified token rejected with 409
    const reuseRes = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: resendJson.dev_verification_token }),
    });
    assert.equal(reuseRes.status, 409);

    // Login reflects verified status and unlocks booking hold
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'p13_demo_drv@example.com', password: 'Password123!' }),
    });
    assert.equal(loginRes.status, 200);
    const loginJson = await loginRes.json();
    assert.equal(loginJson.user.email_verified, true);
    assert.equal(loginJson.demo_mode, false);

    // Expire owner token and confirm 400
    const ownHash = crypto.createHash('sha256').update(ownAuth.dev_verification_token).digest('hex');
    rawDb.prepare("UPDATE email_verification_tokens SET expires_at = '2020-01-01 00:00:00' WHERE token_hash = ?").run(ownHash);
    rawDb.close();
    const expRes = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: ownAuth.dev_verification_token }),
    });
    assert.equal(expRes.status, 400);
  } finally {
    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 250));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Production mode must NEVER expose development verification tokens
  const tmpProd = fs.mkdtempSync(path.join(os.tmpdir(), 'parkpulse-p13-prod-unconf-'));
  const prodProc = spawn('node', ['scripts/cloudrun_server.mjs'], {
    env: {
      ...process.env,
      PORT: '3473',
      PARK_DB_PATH: path.join(tmpProd, 'p13_prod.db'),
      PARK_AUTH_SECRET: 'node-p13-prod-secret',
      ENVIRONMENT: 'production',
      NODE_ENV: 'production',
      PARK_ENV: 'production',
      K_SERVICE: 'parkpulse-prod',
      SMTP_HOST: '',
      SMTP_USER: '',
      SMTP_PASSWORD: '',
      PARK_EMAIL_OUTBOX_DIR: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    await waitForHealth('http://127.0.0.1:3473', prodProc);
    const rProd = await fetch('http://127.0.0.1:3473/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Prod Unconf',
        email: 'p13_prod_unconf@example.com',
        password: 'Password123!',
        role: 'driver',
      }),
    });
    assert.equal(rProd.status, 201);
    const prodJson = await rProd.json();
    assert.equal(prodJson.user.email_verified, false);
    assert.equal(prodJson.verification_email_sent, false);
    assert.equal(prodJson.demo_mode, false);
    assert.equal(prodJson.dev_verification_token, null);
    assert.ok(prodJson.verification_delivery_error && prodJson.verification_delivery_error.includes('SMTP_HOST'));
  } finally {
    prodProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 250));
    fs.rmSync(tmpProd, { recursive: true, force: true });
  }
});

test('Phase 13 Node: SMTP email verification lifecycle, expiry, resend invalidation, and unlocked flows', async () => {
  const smtp = await startMockSmtpServer();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parkpulse-p13-smtp-'));
  const dbPath = path.join(tmpDir, 'p13_smtp.db');
  const port = 3464;
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn('node', ['scripts/cloudrun_server.mjs'], {
    env: {
      ...process.env,
      PORT: String(port),
      PARK_DB_PATH: dbPath,
      PARK_AUTH_SECRET: 'node-p13-smtp-secret',
      ENVIRONMENT: 'development',
      NODE_ENV: 'development',
      PARK_ENV: 'development',
      K_SERVICE: '',
      APP_URL: 'https://parkpulse.example.com',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(smtp.port),
      SMTP_USE_TLS: 'false',
      SMTP_FROM_EMAIL: 'verify@parkpulse.test',
      PARK_ADMIN_EMAIL: 'p13_admin@parkpulse.test',
      PARK_ADMIN_PASSWORD: 'AdminStrongPass99!',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForHealth(baseUrl, proc);

    // 1. Register driver & owner -> SMTP sends verification emails
    const rDrv = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'SMTP Driver',
        email: 'p13_smtp_drv@example.com',
        password: 'Password123!',
        role: 'driver',
      }),
    });
    assert.equal(rDrv.status, 201);
    const drvAuth = await rDrv.json();
    assert.equal(drvAuth.verification_email_sent, true);
    assert.equal(drvAuth.verification_delivery_error, null);
    assert.equal(drvAuth.user.email_verified, false);

    const rOwn = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'SMTP Owner',
        email: 'p13_smtp_own@example.com',
        password: 'Password123!',
        role: 'owner',
      }),
    });
    assert.equal(rOwn.status, 201);
    const ownAuth = await rOwn.json();
    assert.equal(ownAuth.verification_email_sent, true);
    assert.equal(ownAuth.user.email_verified, false);

    assert.equal(smtp.messages.length, 2);
    const unfoldedFirst = smtp.messages[0].raw.replace(/=\r?\n/g, '').replace(/=3D/gi, '=');
    assert.match(unfoldedFirst, /https:\/\/parkpulse\.example\.com\/verify-email\?token=/);
    const initialDrvToken = extractTokenFromSmtpRaw(smtp.messages[0].raw);
    const initialOwnToken = extractTokenFromSmtpRaw(smtp.messages[1].raw);

    const drvHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${drvAuth.access_token}`,
    };
    const ownHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ownAuth.access_token}`,
    };

    // 2. Invalid token fails (400)
    const badVer = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'invalid-token-value-0000' }),
    });
    assert.equal(badVer.status, 400);

    // 3. Authenticated resend issues new token and invalidates old unused token
    const resendDrv = await fetch(`${baseUrl}/api/auth/resend-verification`, {
      method: 'POST',
      headers: drvHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(resendDrv.status, 200);
    const resendJson = await resendDrv.json();
    assert.equal(resendJson.sent, true);
    assert.equal(resendJson.provider, 'smtp');
    assert.equal(smtp.messages.length, 3);
    const newDrvToken = extractTokenFromSmtpRaw(smtp.messages[2].raw);
    assert.notEqual(newDrvToken, initialDrvToken);

    // Old superseded token rejected with 409
    const oldTokenUse = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: initialDrvToken }),
    });
    assert.equal(oldTokenUse.status, 409);

    // New token verifies driver cleanly
    const verDrv = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: newDrvToken }),
    });
    assert.equal(verDrv.status, 200);
    const verDrvJson = await verDrv.json();
    assert.equal(verDrvJson.verified, true);
    assert.equal(verDrvJson.user.email_verified, true);
    assert.ok(verDrvJson.user.email_verified_at);

    // Reusing verified token rejected with 409; resend while verified rejected with 409
    const reuseDrv = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: newDrvToken }),
    });
    assert.equal(reuseDrv.status, 409);

    const resendVerified = await fetch(`${baseUrl}/api/auth/resend-verification`, {
      method: 'POST',
      headers: drvHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(resendVerified.status, 409);

    // 4. Expired token returns 400; unauthenticated resend issues fresh token & verifies owner
    const rawDb = new DatabaseSync(dbPath);
    const ownHash = crypto.createHash('sha256').update(initialOwnToken).digest('hex');
    rawDb.prepare("UPDATE email_verification_tokens SET expires_at = '2020-01-01 00:00:00' WHERE token_hash = ?").run(
      ownHash,
    );
    rawDb.close();

    const expRes = await fetch(`${baseUrl}/api/auth/verify-email?token=${encodeURIComponent(initialOwnToken)}`);
    assert.equal(expRes.status, 400);
    assert.match((await expRes.json()).detail, /expired/i);

    // Unknown email resend does not enumerate account existence
    const anonUnknown = await fetch(`${baseUrl}/api/auth/resend-verification`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'does-not-exist@example.com' }),
    });
    assert.equal(anonUnknown.status, 200);
    assert.equal((await anonUnknown.json()).sent, false);

    // Unauthenticated resend for unverified owner sends email
    const anonOwn = await fetch(`${baseUrl}/api/auth/resend-verification`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'p13_smtp_own@example.com' }),
    });
    assert.equal(anonOwn.status, 200);
    assert.equal((await anonOwn.json()).sent, true);
    assert.equal(smtp.messages.length, 4);
    const freshOwnToken = extractTokenFromSmtpRaw(smtp.messages[3].raw);

    const verOwn = await fetch(`${baseUrl}/api/auth/verify-email?token=${encodeURIComponent(freshOwnToken)}`);
    assert.equal(verOwn.status, 200);
    assert.equal((await verOwn.json()).user.email_verified, true);

    // 5. Verified owner creates facility & verified driver completes booking + payment
    const facRes = await fetch(`${baseUrl}/api/owner/facilities`, {
      method: 'POST',
      headers: ownHeaders,
      body: JSON.stringify({
        name: 'Verified Owner Hub',
        address: 'Alpha 1, Greater Noida',
        area: 'Alpha 1',
        lot_type: 'office',
        latitude: 28.4744,
        longitude: 77.5039,
        capacity: 20,
        bookable_capacity: 10,
        price_per_hour: 50,
        supported_vehicles: 'both',
        opening_time: '00:00',
        closing_time: '24:00',
        is_24_hours: true,
        is_active: true,
      }),
    });
    assert.equal(facRes.status, 201);
    const lot = await facRes.json();

    const [st, en] = futureWindow(4, 2);
    const holdRes = await fetch(`${baseUrl}/api/bookings/hold`, {
      method: 'POST',
      headers: drvHeaders,
      body: JSON.stringify({
        lot_id: lot.id,
        start_time: st,
        end_time: en,
        vehicle_type: 'car',
        spaces_reserved: 1,
      }),
    });
    assert.equal(holdRes.status, 201);
    const held = await holdRes.json();

    const payRes = await fetch(`${baseUrl}/api/bookings/${held.id}/pay`, {
      method: 'POST',
      headers: drvHeaders,
      body: JSON.stringify({ payment_method: 'test_upi', simulate_outcome: 'success' }),
    });
    assert.equal(payRes.status, 200);
    assert.equal((await payRes.json()).status, 'confirmed');

    // 6. Admin governance user list reflects email verification state cleanly
    const admLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'p13_admin@parkpulse.test',
        password: 'AdminStrongPass99!',
      }),
    });
    assert.equal(admLogin.status, 200);
    const admAuth = await admLogin.json();
    assert.equal(admAuth.user.email_verified, true);

    const admUsers = await fetch(`${baseUrl}/api/admin/users`, {
      headers: { Authorization: `Bearer ${admAuth.access_token}` },
    });
    assert.equal(admUsers.status, 200);
    const userRows = await admUsers.json();
    const drvRow = userRows.find((u) => u.email === 'p13_smtp_drv@example.com');
    const ownRow = userRows.find((u) => u.email === 'p13_smtp_own@example.com');
    assert.equal(drvRow.email_verified, true);
    assert.ok(drvRow.email_verified_at);
    assert.equal(ownRow.email_verified, true);
    assert.ok(ownRow.email_verified_at);
  } finally {
    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 250));
    await smtp.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 13 Node: legacy migration backfills pre-existing users while new users start unverified', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parkpulse-p13-mig-'));
  const dbPath = path.join(tmpDir, 'p13_mig.db');
  const outboxDir = path.join(tmpDir, 'outbox');
  const port = 3465;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Seed legacy users table without email_verified columns
  const initDb = new DatabaseSync(dbPath);
  initDb.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name VARCHAR(120) NOT NULL,
      email VARCHAR(255) NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL,
      role VARCHAR(20) NOT NULL DEFAULT 'driver',
      is_active BOOLEAN NOT NULL DEFAULT 1,
      membership_tier VARCHAR(24) NOT NULL DEFAULT 'bronze',
      reward_points_balance INTEGER NOT NULL DEFAULT 0,
      lifetime_points_earned INTEGER NOT NULL DEFAULT 0,
      lifetime_points_redeemed INTEGER NOT NULL DEFAULT 0,
      membership_upgraded_at DATETIME,
      created_at DATETIME NOT NULL
    );
  `);
  initDb
    .prepare("INSERT INTO users (name, email, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)")
    .run('Legacy Driver', 'legacy_p13@example.com', 'pbkdf2$sha256$1$00$00', 'driver', '2025-01-01 00:00:00');
  initDb.close();

  const proc = spawn('node', ['scripts/cloudrun_server.mjs'], {
    env: {
      ...process.env,
      PORT: String(port),
      PARK_DB_PATH: dbPath,
      PARK_AUTH_SECRET: 'node-p13-mig-secret',
      ENVIRONMENT: 'development',
      NODE_ENV: 'development',
      PARK_ENV: 'development',
      K_SERVICE: '',
      PARK_EMAIL_OUTBOX_DIR: outboxDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForHealth(baseUrl, proc);

    const checkDb = new DatabaseSync(dbPath);
    const legacy = checkDb.prepare('SELECT email_verified, email_verified_at FROM users WHERE email = ?').get(
      'legacy_p13@example.com',
    );
    checkDb.close();
    assert.equal(Boolean(legacy.email_verified), true);
    assert.ok(legacy.email_verified_at);

    const rNew = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Outbox Driver',
        email: 'outbox_p13@example.com',
        password: 'Password123!',
        role: 'driver',
      }),
    });
    assert.equal(rNew.status, 201);
    const newAuth = await rNew.json();
    assert.equal(newAuth.user.email_verified, false);
    assert.equal(newAuth.verification_email_sent, true);

    const files = fs.readdirSync(outboxDir).filter((f) => f.endsWith('.json'));
    assert.equal(files.length, 1);
    const record = JSON.parse(fs.readFileSync(path.join(outboxDir, files[0]), 'utf8'));
    assert.equal(record.to, 'outbox_p13@example.com');
    assert.ok(record.token);

    const verRes = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: record.token }),
    });
    assert.equal(verRes.status, 200);
    assert.equal((await verRes.json()).user.email_verified, true);
  } finally {
    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 250));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 13 Node: SMTP_USERNAME and SMTP_FROM_NAME deliver with authentication and format sender header', async () => {
  const smtp = await startMockSmtpServer({ authUser: 'smtp-mailer', authPass: 'super-secret-pass' });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parkpulse-p13-auth-ok-'));
  const dbPath = path.join(tmpDir, 'p13_auth_ok.db');
  const port = 3466;
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn('node', ['scripts/cloudrun_server.mjs'], {
    env: {
      ...process.env,
      PORT: String(port),
      PARK_DB_PATH: dbPath,
      PARK_AUTH_SECRET: 'node-p13-auth-ok-secret',
      ENVIRONMENT: 'development',
      NODE_ENV: 'development',
      PARK_ENV: 'development',
      K_SERVICE: '',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(smtp.port),
      SMTP_USE_TLS: 'false',
      SMTP_USERNAME: 'smtp-mailer',
      SMTP_PASSWORD: 'super-secret-pass',
      SMTP_FROM_EMAIL: 'noreply@parkpulse.test',
      SMTP_FROM_NAME: 'ParkPulse Security',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForHealth(baseUrl, proc);
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Auth SMTP User',
        email: 'auth_ok_p13@example.com',
        password: 'Password123!',
        role: 'driver',
      }),
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.verification_email_sent, true);
    assert.equal(body.verification_delivery_error, null);
    assert.equal(body.user.email_verified, false);
    assert.equal(smtp.messages.length, 1);
    assert.equal(smtp.messages[0].authedUser, 'smtp-mailer');
    assert.match(smtp.messages[0].raw, /From:\s*ParkPulse Security\s*<noreply@parkpulse\.test>/i);

    const token = extractTokenFromSmtpRaw(smtp.messages[0].raw);
    const ver = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    assert.equal(ver.status, 200);
    assert.equal((await ver.json()).user.email_verified, true);
  } finally {
    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 250));
    await smtp.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 13 Node: SMTP auth failure and recipient rejection surface actionable errors without marking verified', async () => {
  const badAuthSmtp = await startMockSmtpServer({
    authUser: 'smtp-mailer',
    authPass: 'expected-password',
    rejectAuth: true,
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parkpulse-p13-smtp-fail-'));
  const dbPath = path.join(tmpDir, 'p13_smtp_fail.db');
  const port = 3467;
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn('node', ['scripts/cloudrun_server.mjs'], {
    env: {
      ...process.env,
      PORT: String(port),
      PARK_DB_PATH: dbPath,
      PARK_AUTH_SECRET: 'node-p13-fail-secret',
      ENVIRONMENT: 'development',
      NODE_ENV: 'development',
      PARK_ENV: 'development',
      K_SERVICE: '',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(badAuthSmtp.port),
      SMTP_USE_TLS: 'false',
      SMTP_USERNAME: 'smtp-mailer',
      SMTP_PASSWORD: 'wrong-password',
      SMTP_FROM_EMAIL: 'noreply@parkpulse.test',
      SMTP_FROM_NAME: 'ParkPulse',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForHealth(baseUrl, proc);
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Auth Fail User',
        email: 'auth_fail_p13@example.com',
        password: 'Password123!',
        role: 'driver',
      }),
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.user.email_verified, false);
    assert.equal(body.verification_email_sent, false);
    assert.match(body.verification_delivery_error || '', /SMTP authentication failed/i);
    assert.ok(!String(body.verification_delivery_error || '').includes('wrong-password'));

    const resend = await fetch(`${baseUrl}/api/auth/resend-verification`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${body.access_token}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(resend.status, 200);
    const resendBody = await resend.json();
    assert.equal(resendBody.sent, false);
    assert.equal(resendBody.provider, 'smtp');
    assert.match(resendBody.error || '', /SMTP authentication failed/i);
  } finally {
    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 250));
    await badAuthSmtp.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 13 Node: incomplete SMTP config and connection failure return clear errors', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parkpulse-p13-badconf-'));
  const dbPath = path.join(tmpDir, 'p13_badconf.db');
  const port = 3468;
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn('node', ['scripts/cloudrun_server.mjs'], {
    env: {
      ...process.env,
      PORT: String(port),
      PARK_DB_PATH: dbPath,
      PARK_AUTH_SECRET: 'node-p13-badconf-secret',
      ENVIRONMENT: 'development',
      NODE_ENV: 'development',
      PARK_ENV: 'development',
      K_SERVICE: '',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: '587',
      SMTP_USE_TLS: 'false',
      SMTP_USERNAME: 'only-user@example.com',
      SMTP_PASSWORD: '',
      SMTP_FROM_EMAIL: 'noreply@parkpulse.test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForHealth(baseUrl, proc);
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Bad Config User',
        email: 'bad_conf_p13@example.com',
        password: 'Password123!',
        role: 'driver',
      }),
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.user.email_verified, false);
    assert.equal(body.verification_email_sent, false);
    assert.match(body.verification_delivery_error || '', /Incomplete SMTP authentication configuration/i);
  } finally {
    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 250));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 13 Node: recipient rejection, connection failure, and multi-domain delivery work truthfully', async () => {
  const rejectRcptSmtp = await startMockSmtpServer({
    authUser: 'sender@gmail.com',
    authPass: 'app-pass-1234',
    rejectRcpt: true,
  });
  const tmpDir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'parkpulse-p13-rcpt-'));
  const proc1 = spawn('node', ['scripts/cloudrun_server.mjs'], {
    env: {
      ...process.env,
      PORT: '3469',
      PARK_DB_PATH: path.join(tmpDir1, 'p13_rcpt.db'),
      PARK_AUTH_SECRET: 'node-p13-rcpt-secret',
      ENVIRONMENT: 'development',
      NODE_ENV: 'development',
      PARK_ENV: 'development',
      K_SERVICE: '',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(rejectRcptSmtp.port),
      SMTP_USE_TLS: 'false',
      SMTP_USERNAME: 'sender@gmail.com',
      SMTP_PASSWORD: 'app-pass-1234',
      SMTP_FROM_EMAIL: 'sender@gmail.com',
      SMTP_FROM_NAME: 'ParkPulse',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForHealth('http://127.0.0.1:3469', proc1);
    const r = await fetch('http://127.0.0.1:3469/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Rejected Recipient',
        email: 'bounced@outlook.com',
        password: 'Password123!',
        role: 'driver',
      }),
    });
    assert.equal(r.status, 201);
    const body = await r.json();
    assert.equal(body.user.email_verified, false);
    assert.equal(body.verification_email_sent, false);
    assert.match(body.verification_delivery_error || '', /rejected/i);
  } finally {
    proc1.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 250));
    await rejectRcptSmtp.close();
    fs.rmSync(tmpDir1, { recursive: true, force: true });
  }

  // Closed port connection failure
  const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'parkpulse-p13-conn-'));
  const proc2 = spawn('node', ['scripts/cloudrun_server.mjs'], {
    env: {
      ...process.env,
      PORT: '3470',
      PARK_DB_PATH: path.join(tmpDir2, 'p13_conn.db'),
      PARK_AUTH_SECRET: 'node-p13-conn-secret',
      ENVIRONMENT: 'development',
      NODE_ENV: 'development',
      PARK_ENV: 'development',
      K_SERVICE: '',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: '1',
      SMTP_USE_TLS: 'false',
      SMTP_USERNAME: 'sender@gmail.com',
      SMTP_PASSWORD: 'app-pass-1234',
      SMTP_FROM_EMAIL: 'sender@gmail.com',
      SMTP_FROM_NAME: 'ParkPulse',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForHealth('http://127.0.0.1:3470', proc2);
    const r = await fetch('http://127.0.0.1:3470/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Conn Fail',
        email: 'connfail@yahoo.com',
        password: 'Password123!',
        role: 'driver',
      }),
    });
    assert.equal(r.status, 201);
    const body = await r.json();
    assert.equal(body.verification_email_sent, false);
    assert.match(body.verification_delivery_error || '', /Could not connect to SMTP server/i);
  } finally {
    proc2.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 250));
    fs.rmSync(tmpDir2, { recursive: true, force: true });
  }

  // Multi-domain delivery to Gmail, Outlook, Yahoo, and business domain
  const multiSmtp = await startMockSmtpServer({
    authUser: 'sender@gmail.com',
    authPass: 'app-pass-1234',
  });
  const tmpDir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'parkpulse-p13-multi-'));
  const proc3 = spawn('node', ['scripts/cloudrun_server.mjs'], {
    env: {
      ...process.env,
      PORT: '3471',
      PARK_DB_PATH: path.join(tmpDir3, 'p13_multi.db'),
      PARK_AUTH_SECRET: 'node-p13-multi-secret',
      ENVIRONMENT: 'development',
      NODE_ENV: 'development',
      PARK_ENV: 'development',
      K_SERVICE: '',
      APP_URL: 'https://parkpulse.example.com',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(multiSmtp.port),
      SMTP_USE_TLS: 'false',
      SMTP_USERNAME: 'sender@gmail.com',
      SMTP_PASSWORD: 'app-pass-1234',
      SMTP_FROM_EMAIL: 'sender@gmail.com',
      SMTP_FROM_NAME: 'ParkPulse',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForHealth('http://127.0.0.1:3471', proc3);
    const users = [
      { name: 'Gmail Driver', email: 'driver.test@gmail.com', role: 'driver' },
      { name: 'Outlook Driver', email: 'driver.test@outlook.com', role: 'driver' },
      { name: 'Yahoo Driver', email: 'driver.test@yahoo.com', role: 'driver' },
      { name: 'Business Owner', email: 'facilities@metro-parking.co.in', role: 'owner' },
    ];
    for (const u of users) {
      const r = await fetch('http://127.0.0.1:3471/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...u, password: 'Password123!' }),
      });
      assert.equal(r.status, 201);
      const b = await r.json();
      assert.equal(b.verification_email_sent, true);
      assert.equal(b.user.email, u.email);
      assert.equal(b.user.email_verified, false);
    }
    assert.equal(multiSmtp.messages.length, 4);
    assert.deepEqual(
      multiSmtp.messages.map((m) => m.to[0]),
      users.map((u) => `<${u.email}>`),
    );
    const tokens = multiSmtp.messages.map((m) => extractTokenFromSmtpRaw(m.raw));
    assert.equal(new Set(tokens).size, 4);
    for (const tok of tokens) {
      const ver = await fetch('http://127.0.0.1:3471/api/auth/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: tok }),
      });
      assert.equal(ver.status, 200);
      assert.equal((await ver.json()).verified, true);
    }
  } finally {
    proc3.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 250));
    await multiSmtp.close();
    fs.rmSync(tmpDir3, { recursive: true, force: true });
  }
});
