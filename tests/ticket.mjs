// Cycle de vie du billet : génération asynchrone, déclenchement reçu deux fois, webhook falsifié,
// puis relance automatique et mise en échec après 3 tentatives.
import { createHmac } from 'node:crypto';
import { env, api, rpc, signUp, createEvent, waitFor, check, finish } from './lib.mjs';

// Envoie le webhook comme le fait la base : corps signé HMAC-SHA256(secret, "<horodatage>.<corps>").
async function webhook(reservationId, { secret = env.TICKET_WEBHOOK_SECRET, age = 0, signed = true } = {}) {
  const body = JSON.stringify({ reservation_id: reservationId });
  const ts = String(Math.floor(Date.now() / 1000) - age);
  const res = await fetch(`${env.OPENFAAS_URL}/function/ticket-generator`, {
    method: 'POST', body,
    headers: { 'Content-Type': 'application/json', ...(signed && { 'X-Timestamp': ts, 'X-Signature': createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex') }) },
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const ticketRow = async (id) => (await api(`/rest/v1/tickets?reservation_id=eq.${id}&select=*`, { secret: true })).data;
const files = async (folder) => (await api('/storage/v1/object/list/tickets', { method: 'POST', secret: true, body: { prefix: folder } })).data;
const patch = (id, body) => api(`/rest/v1/tickets?reservation_id=eq.${id}`, { method: 'PATCH', secret: true, body });
const twoMinutesAgo = () => new Date(Date.now() - 120000).toISOString();

const org = await signUp('organisateur', 'orga-billets');
const ev = await createEvent(org, 'Billets', 5);
const alice = await signUp('participant', 'alice-billets');
const key = () => crypto.randomUUID();

console.log('\n— Génération asynchrone —');
let r = await rpc(alice.token, 'reserve_seat', { p_event_id: ev.id, p_idempotency_key: key() });
const id = r.data.reservation.id;
check('pas de billet tant que la place n\'est qu\'une option', (await ticketRow(id)).length === 0, 'aucune ligne tickets');
r = await webhook(id);
check('un webhook pour une option non confirmée ne produit rien', r.data.status === 'ignored' && (await ticketRow(id)).length === 0, r.data.status);
const t0 = Date.now();
r = await rpc(alice.token, 'confirm_reservation', { p_reservation_id: id });
const first = (await ticketRow(id))[0];
check('la confirmation répond tout de suite, le billet est « en cours de génération » ou déjà prêt', r.data.status === 'confirmed' && !!first, `billet ${first?.status} après ${Date.now() - t0} ms`);
const ready = await waitFor(async () => (await ticketRow(id)).find((t) => t.status === 'ready'), { timeout: 30000, every: 200 });
check('la fonction OpenFaaS rend le billet prêt, sans que le client attende', !!ready, `${Date.now() - t0} ms après la confirmation`);

console.log('\n— Un même déclenchement reçu deux fois —');
const replays = await Promise.all([webhook(id), webhook(id), webhook(id)]);
check('trois déclenchements de plus, signés, en parallèle : acceptés sans effet', replays.every((x) => x.status === 200 && x.data.status === 'already_ready'), replays.map((x) => x.data.status).join(', '));
const rowsAfter = await ticketRow(id);
check('toujours un seul billet', rowsAfter.length === 1 && rowsAfter[0].qr_path === ready.qr_path, `${rowsAfter.length} ligne`);
const stored = await files(alice.id);
check('toujours un seul QR code dans le bucket', stored.length === 1, `${stored.length} fichier`);

console.log('\n— Webhook falsifié —');
r = await webhook(id, { signed: false });
check('sans signature : refusé', r.status === 401, `HTTP ${r.status}`);
r = await webhook(id, { secret: 'mauvais-secret' });
check('signé avec un mauvais secret : refusé', r.status === 401, `HTTP ${r.status}`);
r = await webhook(id, { age: 600 });
check('signature valide mais vieille de 10 minutes (rejeu) : refusée', r.status === 401, `HTTP ${r.status}`);

console.log('\n— Relance et mise en échec (tâche planifiée, chaque minute) —');
// On remet le billet « en cours », comme si l'appel à la fonction s'était perdu il y a 2 minutes.
await patch(id, { status: 'generating', attempts: 1, dispatched_at: twoMinutesAgo() });
let t1 = Date.now();
let again = await waitFor(async () => (await ticketRow(id)).find((t) => t.status === 'ready'), { timeout: 75000, every: 1000 });
check('un billet resté en attente est relancé tout seul', !!again && again.attempts === 2, `prêt en ${Math.round((Date.now() - t1) / 1000)} s, tentative n° ${again?.attempts}`);
// Même situation après 3 tentatives : on arrête de relancer.
await patch(id, { status: 'generating', attempts: 3, dispatched_at: twoMinutesAgo() });
t1 = Date.now();
again = await waitFor(async () => (await ticketRow(id)).find((t) => t.status === 'failed'), { timeout: 75000, every: 1000 });
check('après 3 tentatives, le billet passe en échec au lieu de boucler', !!again && again.attempts === 3, `échec constaté en ${Math.round((Date.now() - t1) / 1000)} s`);
// Reprise manuelle documentée dans le README : remettre le compteur à zéro.
await patch(id, { status: 'generating', attempts: 0, dispatched_at: twoMinutesAgo() });
again = await waitFor(async () => (await ticketRow(id)).find((t) => t.status === 'ready'), { timeout: 75000, every: 1000 });
check('un billet en échec peut être remis dans la file', !!again, `billet ${again?.status}`);

finish();
