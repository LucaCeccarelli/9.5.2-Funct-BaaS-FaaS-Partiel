// Remise en vente : une place réservée mais non confirmée dans les 10 minutes revient dans le stock.
// On n'attend pas 10 minutes : le test recule `expires_at` avec la clé serveur, puis observe la base.
import { env, api, signUp, createEvent, reseller, waitFor, check, finish } from './lib.mjs';

const A = env.RESELLER_A_KEY, B = env.RESELLER_B_KEY;
const key = () => crypto.randomUUID();
const seats = async (id) => (await api(`/rest/v1/events?id=eq.${id}&select=seats_taken`, { secret: true })).data[0].seats_taken;
const backdate = (id) => api(`/rest/v1/reservations?id=eq.${id}`, { method: 'PATCH', secret: true, body: { expires_at: new Date(Date.now() - 60000).toISOString() } });
const reserve = (k, ev) => reseller(k, 'POST', '/reservations', { body: { event_id: ev.id, buyer: 'client' }, idempotencyKey: key() });

const org = await signUp('organisateur', 'orga-expiry');

console.log('\n— Remise en vente au moment d\'une nouvelle demande —');
const ev1 = await createEvent(org, 'Une seule place', 1);
let r = await reserve(A, ev1);
const hold = r.data.reservation;
const minutes = (new Date(hold.expires_at) - new Date(hold.created_at)) / 60000;
check('A prend la dernière place : option de 10 minutes', r.status === 201 && Math.abs(minutes - 10) < 0.01, `${minutes} min`);
r = await reserve(B, ev1);
check('B est refusé : complet', r.status === 409 && r.data.status === 'sold_out', `HTTP ${r.status} ${r.data.status}`);
await backdate(hold.id);
r = await reserve(B, ev1);
check('option de A échue : B obtient la place', r.status === 201, `HTTP ${r.status} ${r.data.status}`);
const saleB = r.data.reservation;
r = await reseller(A, 'POST', `/reservations/${hold.id}/confirm`);
check('A ne peut plus confirmer son option échue', r.status === 409 && r.data.status === 'expired', `HTTP ${r.status} ${r.data.status}`);
check('toujours une seule place prise', await seats(ev1.id) === 1, `seats_taken = ${await seats(ev1.id)}`);

console.log('\n— Une place confirmée n\'expire pas, une annulation la libère —');
r = await reseller(B, 'POST', `/reservations/${saleB.id}/confirm`);
check('B confirme dans les temps', r.data.status === 'confirmed', r.data.status);
r = await reseller(B, 'POST', `/reservations/${saleB.id}/confirm`);
check('confirmer deux fois donne la même réponse', r.data.status === 'confirmed', r.data.status);
r = await reseller(B, 'DELETE', `/reservations/${saleB.id}`);
check('B annule : la place revient en stock', r.data.status === 'cancelled' && await seats(ev1.id) === 0, `seats_taken = ${await seats(ev1.id)}`);

console.log('\n— Remise en vente sans aucune demande (tâche planifiée pg_cron, toutes les 30 s) —');
const ev2 = await createEvent(org, 'Balayage', 1);
r = await reserve(A, ev2);
await backdate(r.data.reservation.id);
const t0 = Date.now();
const freed = await waitFor(async () => (await seats(ev2.id)) === 0, { timeout: 45000, every: 1000 });
check('la place est libérée toute seule', !!freed, `${Math.round((Date.now() - t0) / 1000)} s`);

finish();
