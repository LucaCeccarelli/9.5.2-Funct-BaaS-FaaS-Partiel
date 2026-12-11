// Test de charge : 300 demandes simultanées sur 3 canaux (dont 60 demandes rejouées) pour 100 places.
// Attendu : exactement 100 places vendues, aucun doublon, et le décompte par canal.
import { env, api, rpc, signUp, createEvent, reseller, waitFor, check, finish } from './lib.mjs';

const CAPACITY = 100, UNIQUE = 80, REPLAYED = 20;       // par canal : 80 demandes + 20 rejeux = 100 requêtes
const CHANNELS = ['site', 'revendeur-a', 'revendeur-b'];
const resellerKey = { 'revendeur-a': env.RESELLER_A_KEY, 'revendeur-b': env.RESELLER_B_KEY };

console.log('Préparation : 1 organisateur, 1 événement de 100 places, 80 participants...');
const org = await signUp('organisateur', 'orga-charge');
const ev = await createEvent(org, 'Concert test de charge', CAPACITY);
const participants = [];
for (let i = 0; i < UNIQUE; i += 20) {
  participants.push(...await Promise.all(Array.from({ length: 20 }, (_, j) => signUp('participant', `p${i + j}`))));
}

// Une demande = un canal + un acheteur + une clé d'idempotence. Un rejeu = la même demande renvoyée.
const demands = CHANNELS.flatMap((channel) => Array.from({ length: UNIQUE }, (_, i) => ({ channel, i, key: crypto.randomUUID() })));
const requests = [...demands, ...demands.filter((d) => d.i < REPLAYED)]
  .map((d) => ({ ...d, order: Math.random() })).sort((a, b) => a.order - b.order);

async function send(d) {
  const t = performance.now();
  const r = d.channel === 'site'
    ? await rpc(participants[d.i].token, 'reserve_seat', { p_event_id: ev.id, p_idempotency_key: d.key })
    : await reseller(resellerKey[d.channel], 'POST', '/reservations', { body: { event_id: ev.id, buyer: `client-${d.i}` }, idempotencyKey: d.key });
  return { ...d, http: r.status, status: r.data?.status ?? 'erreur', id: r.data?.reservation?.id, ms: performance.now() - t };
}

console.log(`Envoi de ${requests.length} demandes simultanées...\n`);
const t0 = performance.now();
const results = await Promise.all(requests.map(send));
const elapsed = (performance.now() - t0) / 1000;

console.log('Réponses reçues par canal :');
console.table(Object.fromEntries(CHANNELS.map((c) => {
  const rs = results.filter((r) => r.channel === c);
  const n = (s) => rs.filter((r) => r.status === s).length;
  return [c, { 'demandes': rs.length, 'réservée (201/200)': n('reserved'), 'rejeu reconnu': n('replayed'), 'complet (409)': n('sold_out'), 'autre': rs.length - n('reserved') - n('replayed') - n('sold_out') }];
})));
const ms = results.map((r) => r.ms).sort((a, b) => a - b);
console.log(`Durée totale ${elapsed.toFixed(2)} s, soit ${Math.round(requests.length / elapsed)} demandes/s ; latence médiane ${Math.round(ms[150])} ms, p95 ${Math.round(ms[285])} ms\n`);

// La vérité est dans la base, pas dans les réponses.
const rows = (await api(`/rest/v1/reservations?event_id=eq.${ev.id}&select=id,channel,idempotency_key,status`, { secret: true })).data;
const event = (await api(`/rest/v1/events?id=eq.${ev.id}&select=capacity,seats_taken`, { secret: true })).data[0];
const byChannel = Object.fromEntries(CHANNELS.map((c) => [c, rows.filter((r) => r.channel === c).length]));
console.log('État de la base : places vendues par canal');
console.table({ ...byChannel, TOTAL: rows.length });

check('toutes les demandes ont reçu une réponse métier (aucune erreur)', results.every((r) => ['reserved', 'replayed', 'sold_out'].includes(r.status)),
  [...new Set(results.map((r) => `${r.http} ${r.status}`))].join(', '));
check('exactement 100 places vendues', rows.length === CAPACITY && rows.every((r) => r.status === 'pending'), `${rows.length} réservations`);
check('le compteur de l\'événement vaut 100 (zéro survente)', event.seats_taken === CAPACITY, `seats_taken = ${event.seats_taken} / ${event.capacity}`);
check('aucun doublon : une seule réservation par demande', new Set(rows.map((r) => r.channel + r.idempotency_key)).size === rows.length, `${rows.length} clés distinctes`);
const idsByDemand = Map.groupBy(results.filter((r) => r.id), (r) => r.channel + r.key);
const replayedOk = [...idsByDemand.values()].filter((g) => g.length === 2);
check('une demande rejouée reçoit la même réservation que l\'originale', replayedOk.every((g) => g[0].id === g[1].id && g.filter((x) => x.status === 'reserved').length === 1),
  `${replayedOk.length} paires original + rejeu servies`);
check('les réponses « réservée » correspondent aux lignes en base', results.filter((r) => r.status === 'reserved').length === CAPACITY
  && results.filter((r) => r.status === 'reserved').every((r) => rows.some((row) => row.id === r.id)), `${results.filter((r) => r.status === 'reserved').length} réponses`);
check('le décompte par canal totalise 100', Object.values(byChannel).reduce((a, b) => a + b, 0) === CAPACITY, JSON.stringify(byChannel));

console.log('\nSuite : confirmation des 100 ventes et génération asynchrone des billets...');
const sold = results.filter((r) => r.status === 'reserved');
const t1 = performance.now();
const confirmations = await Promise.all(sold.map((r) => (r.channel === 'site'
  ? rpc(participants[r.i].token, 'confirm_reservation', { p_reservation_id: r.id })
  : reseller(resellerKey[r.channel], 'POST', `/reservations/${r.id}/confirm`))));
check('les 100 ventes sont confirmées', confirmations.every((c) => c.data.status === 'confirmed'), `${confirmations.filter((c) => c.data.status === 'confirmed').length} confirmées`);
const ticketFilter = `/rest/v1/tickets?select=qr_path,reservations!inner(event_id)&reservations.event_id=eq.${ev.id}`;
const ready = await waitFor(async () => {
  const t = (await api(`${ticketFilter}&status=eq.ready`, { secret: true })).data;
  return t.length === CAPACITY ? t : null;
}, { timeout: 120000, every: 1000 });
const all = (await api(ticketFilter, { secret: true })).data;
check('100 billets générés, un par réservation', !!ready && all.length === CAPACITY && new Set(all.map((t) => t.qr_path)).size === CAPACITY,
  `${all.length} billets, prêts en ${((performance.now() - t1) / 1000).toFixed(1)} s`);
const late = await Promise.all([
  rpc((await signUp('participant', 'retardataire')).token, 'reserve_seat', { p_event_id: ev.id, p_idempotency_key: crypto.randomUUID() }),
  ...Object.values(resellerKey).map((k) => reseller(k, 'POST', '/reservations', { body: { event_id: ev.id, buyer: 'retardataire' }, idempotencyKey: crypto.randomUUID() }))]);
check('une demande de plus sur chaque canal est refusée : complet', late.every((r) => r.data.status === 'sold_out'), late.map((r) => r.data.status).join(', '));

finish();
