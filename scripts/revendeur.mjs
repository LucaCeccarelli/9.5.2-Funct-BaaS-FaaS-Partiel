// Simule un site revendeur partenaire : il ne connaît que l'API et sa clé, jamais la base.
//   npm run reseller -- a events
//   npm run reseller -- a reserve <id-événement> <client> [clé-idempotence]   (même clé = même réservation)
//   npm run reseller -- a confirm|cancel|ticket <id-réservation>
//   npm run reseller -- b sales
import { env, reseller } from '../tests/lib.mjs';

const [who, action, id, buyer, idempotencyKey = crypto.randomUUID()] = process.argv.slice(2);
const apiKey = { a: env.RESELLER_A_KEY, b: env.RESELLER_B_KEY }[who];
const calls = {
  events: () => reseller(apiKey, 'GET', '/events'),
  sales: () => reseller(apiKey, 'GET', '/sales'),
  reserve: () => reseller(apiKey, 'POST', '/reservations', { body: { event_id: id, buyer: buyer ?? 'client' }, idempotencyKey }),
  confirm: () => reseller(apiKey, 'POST', `/reservations/${id}/confirm`),
  cancel: () => reseller(apiKey, 'DELETE', `/reservations/${id}`),
  ticket: () => reseller(apiKey, 'GET', `/reservations/${id}/ticket`),
};
if (!apiKey || !calls[action]) {
  console.error('usage : npm run reseller -- <a|b> <events|sales|reserve|confirm|cancel|ticket> [id] [client] [clé]');
  process.exit(2);
}
const { status, data } = await calls[action]();
console.log(`HTTP ${status}`, action === 'reserve' ? `(Idempotency-Key: ${idempotencyKey})` : '');
console.log(JSON.stringify(data, null, 2));
