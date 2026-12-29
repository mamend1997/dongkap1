import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { translateMysqlSqlToPostgres } from '../../../shared/postgres-sql.js';

process.env.JWT_SECRET ??= randomBytes(48).toString('base64url');
const { createSubscriptionExpiryReminderMessage } = await import(
  '../src/core/subscription-expiry-reminders.js'
);

test('subscription expiry reminder formats the end date in the school timezone', () => {
  const message = createSubscriptionExpiryReminderMessage({
    schoolName: 'SMA Harapan',
    subscriptionStatus: 'aktif',
    expiresAt: '2026-11-24 17:00:00',
    timeZone: 'Asia/Jakarta',
    amount: 50000,
    checkoutUrl: 'https://kasera.id/checkout/test',
    invoiceExpiresAt: '2026-11-22 17:00:00',
  });
  assert.match(message, /Langganan akan berakhir pada 25 November 2026/);
  assert.match(message, /Rp\s?50\.000/);
  assert.match(message, /Batas pembayaran: 23 November 2026/);
  assert.match(message, /https:\/\/kasera\.id\/checkout\/test$/);
});

test('trial reminder identifies the trial period and includes the Kasera checkout', () => {
  const message = createSubscriptionExpiryReminderMessage({
    schoolName: 'SD Contoh',
    subscriptionStatus: 'trial',
    expiresAt: '2026-11-24 17:00:00',
    timeZone: 'Asia/Jakarta',
    amount: 50000,
    checkoutUrl: 'https://kasera.id/checkout/trial',
  });
  assert.match(message, /Masa uji coba akan berakhir pada 25 November 2026/);
  assert.match(message, /https:\/\/kasera\.id\/checkout\/trial$/);
});

test('PostgreSQL translates the 72-to-96-hour reminder window', () => {
  const sql = translateMysqlSqlToPostgres(
    `SELECT UTC_TIMESTAMP() AS now
       WHERE expires_at >= DATE_ADD(UTC_TIMESTAMP(), INTERVAL 72 HOUR)
         AND expires_at < DATE_ADD(UTC_TIMESTAMP(), INTERVAL 96 HOUR)`,
  );

  assert.doesNotMatch(sql, /INTERVAL\s+(?:72|96)\s+HOUR/i);
  assert.match(sql, /\(72 \* INTERVAL '1 hour'\)/i);
  assert.match(sql, /\(96 \* INTERVAL '1 hour'\)/i);
});
