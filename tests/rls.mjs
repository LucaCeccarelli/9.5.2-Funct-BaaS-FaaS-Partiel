// Vérifie le cloisonnement des données : rôles, RLS, stockage, API des revendeurs.
// Chaque ligne tente une action interdite (ou permise) avec un vrai compte et affiche ce que la base répond.
import { env, api, rpc, signUp, createEvent, reseller, waitFor, check, finish } from './lib.mjs';

const denied = (r) => [401, 403, 404].includes(r.status);
const rows = (r) => (Array.isArray(r.data) ? r.data.length : -1);
const key = () => crypto.randomUUID();

const [orgA, orgB, alice, bob] = await Promise.all([
  signUp('organisateur', 'orga-a'), signUp('organisateur', 'orga-b'),
  signUp('participant', 'alice'), signUp('participant', 'bob')]);
const evA = await createEvent(orgA, 'Concert A', 5);
const evB = await createEvent(orgB, 'Atelier B', 5);

console.log('\n— Rôles —');
let r = await api('/rest/v1/profiles?select=id,role', { token: alice.token });
check('un participant ne lit que son propre profil', rows(r) === 1 && r.data[0].role === 'participant', `${rows(r)} ligne`);
r = await api(`/rest/v1/profiles?id=eq.${alice.id}`, { method: 'PATCH', token: alice.token, body: { role: 'organisateur' } });
check('il ne peut pas changer son rôle dans profiles', denied(r), `HTTP ${r.status}`);
await api('/auth/v1/user', { method: 'PUT', token: alice.token, body: { data: { role: 'organisateur' } } });
r = await api('/rest/v1/events', { method: 'POST', token: alice.token, body: { title: 'pirate', venue: 'x', capacity: 10, starts_at: '2030-01-01' } });
check('modifier ses métadonnées Auth ne donne aucun droit (création d\'événement refusée)', denied(r), `HTTP ${r.status}`);
const mallory = await signUp('admin', 'mallory');
r = await api('/rest/v1/profiles?select=role', { token: mallory.token });
check('un rôle inconnu à l\'inscription devient participant', r.data[0]?.role === 'participant', r.data[0]?.role);
r = await api('/rest/v1/events?select=id');
check('un visiteur non connecté ne lit rien', denied(r) || rows(r) === 0, `HTTP ${r.status}`);

console.log('\n— Événements —');
r = await api(`/rest/v1/events?id=eq.${evA.id}`, { method: 'PATCH', token: orgA.token, body: { title: 'Concert A (modifié)' }, headers: { Prefer: 'return=representation' } });
check('l\'organisateur modifie son événement', rows(r) === 1, `${rows(r)} ligne modifiée`);
r = await api(`/rest/v1/events?id=eq.${evA.id}`, { method: 'PATCH', token: orgB.token, body: { title: 'volé' }, headers: { Prefer: 'return=representation' } });
check('un autre organisateur ne peut pas le modifier', rows(r) === 0, `${rows(r)} ligne modifiée`);
r = await api(`/rest/v1/events?id=eq.${evA.id}`, { method: 'PATCH', token: orgA.token, body: { seats_taken: 0 } });
check('l\'organisateur ne peut pas toucher au compteur de places', denied(r), `HTTP ${r.status}`);
r = await api('/rest/v1/events', { method: 'POST', token: orgA.token, body: { title: 'x', venue: 'x', capacity: 1, starts_at: '2030-01-01', organizer_id: orgB.id } });
check('il ne peut pas créer un événement au nom d\'un autre', denied(r), `HTTP ${r.status}`);
r = await api('/rest/v1/events', { method: 'POST', token: orgA.token, body: { title: 'x', venue: 'x', capacity: 1, starts_at: '2020-01-01' } });
check('il ne peut pas créer un événement dans le passé', denied(r), `HTTP ${r.status}`);
r = await api(`/rest/v1/events?id=eq.${evA.id}`, { method: 'PATCH', token: orgA.token, body: { starts_at: '2020-01-01' } });
check('ni déplacer un événement dans le passé', denied(r), `HTTP ${r.status}`);

console.log('\n— Réservations —');
const aliceKey = key();
r = await rpc(alice.token, 'reserve_seat', { p_event_id: evA.id, p_idempotency_key: aliceKey });
check('alice réserve une place', r.data.status === 'reserved', r.data.status);
const resa = r.data.reservation;
r = await rpc(bob.token, 'reserve_seat', { p_event_id: evA.id, p_idempotency_key: aliceKey });
check('bob réutilise la clé d\'idempotence d\'alice : il obtient sa propre réservation, pas celle d\'alice',
  r.data.status === 'reserved' && r.data.reservation.user_id === bob.id && r.data.reservation.id !== resa.id, r.data.status);
await rpc(bob.token, 'cancel_reservation', { p_reservation_id: r.data.reservation.id });
r = await rpc(alice.token, 'reserve_seat', { p_event_id: evA.id, p_idempotency_key: key() });
check('une seule place par participant et par événement', r.data.status === 'already_reserved', r.data.status);
r = await rpc(orgA.token, 'reserve_seat', { p_event_id: evA.id, p_idempotency_key: key() });
check('un organisateur ne peut pas réserver', denied(r), `HTTP ${r.status}`);
r = await api('/rest/v1/reservations', { method: 'POST', token: bob.token, body: { event_id: evA.id, channel: 'site', user_id: bob.id, buyer: 'bob', idempotency_key: key(), status: 'confirmed' } });
check('insertion directe dans reservations refusée (il faut passer par reserve_seat)', denied(r), `HTTP ${r.status}`);
r = await api(`/rest/v1/reservations?id=eq.${resa.id}`, { method: 'PATCH', token: alice.token, body: { status: 'confirmed' } });
check('modification directe d\'une réservation refusée', denied(r), `HTTP ${r.status}`);
r = await api('/rest/v1/reservations?select=id,user_id', { token: bob.token });
check('bob ne voit pas la réservation d\'alice', r.data.every((x) => x.user_id === bob.id), `${rows(r)} ligne, la sienne`);
r = await rpc(bob.token, 'cancel_reservation', { p_reservation_id: resa.id });
check('bob ne peut pas annuler la réservation d\'alice', r.data.status === 'not_found', r.data.status);
r = await api('/rest/v1/reservations?select=id,buyer', { token: orgA.token });
check('l\'organisateur A voit les réservations de son événement', r.data.some((x) => x.buyer === alice.email), `${rows(r)} lignes`);
r = await api('/rest/v1/reservations?select=id', { token: orgB.token });
check('l\'organisateur B ne les voit pas', rows(r) === 0, `${rows(r)} ligne`);

console.log('\n— Billets et QR codes —');
await rpc(alice.token, 'confirm_reservation', { p_reservation_id: resa.id });
const ticket = await waitFor(async () => (await api('/rest/v1/tickets?select=*&status=eq.ready', { token: alice.token })).data[0]);
check('alice voit son billet prêt', !!ticket, ticket?.qr_path ?? 'pas de billet');
r = await api('/rest/v1/tickets?select=reservation_id', { token: bob.token });
check('bob ne voit pas le billet d\'alice', rows(r) === 0, `${rows(r)} ligne`);
r = await api('/rest/v1/tickets?select=reservation_id', { token: orgA.token });
check('même l\'organisateur ne voit pas le billet (titulaire seulement)', rows(r) === 0, `${rows(r)} ligne`);
const qr = `/storage/v1/object/authenticated/tickets/${ticket.qr_path}`;
r = await api(qr, { token: alice.token });
check('alice télécharge son QR code', r.status === 200, `HTTP ${r.status}`);
r = await api(qr, { token: bob.token });
check('bob ne peut pas le télécharger', r.status !== 200, `HTTP ${r.status}`);
r = await api(`/storage/v1/object/public/tickets/${ticket.qr_path}`);
check('pas d\'accès public au QR code', r.status !== 200, `HTTP ${r.status}`);
r = await api(`/storage/v1/object/tickets/${alice.id}/faux.png`, { method: 'POST', token: alice.token, body: {} });
check('un utilisateur ne peut pas déposer de fichier dans le bucket', r.status !== 200, `HTTP ${r.status}`);
await rpc(alice.token, 'cancel_reservation', { p_reservation_id: resa.id });
r = await api(qr, { token: alice.token });
check('après annulation, le QR code n\'est plus accessible', r.status !== 200, `HTTP ${r.status}`);

console.log('\n— Revendeurs —');
r = await reseller('', 'GET', '/sales');
check('API sans clé : refusée', r.status === 401, `HTTP ${r.status}`);
r = await reseller('rk_fausse_cle', 'GET', '/sales');
check('API avec une mauvaise clé : refusée', r.status === 401, `HTTP ${r.status}`);
r = await reseller(env.RESELLER_A_KEY, 'POST', '/reservations', { body: { event_id: evA.id, buyer: 'client-42' }, idempotencyKey: key() });
check('le revendeur A vend une place', r.status === 201, `HTTP ${r.status}`);
const sale = r.data.reservation;
r = await reseller(env.RESELLER_A_KEY, 'GET', '/sales');
check('A retrouve sa vente', r.data.sales.some((s) => s.id === sale.id), `${r.data.sales.length} vente(s)`);
r = await reseller(env.RESELLER_B_KEY, 'GET', '/sales');
check('B ne voit pas la vente de A', !r.data.sales.some((s) => s.id === sale.id) && r.data.sales.every((s) => s.id !== sale.id), `canal ${r.data.channel}`);
r = await reseller(env.RESELLER_B_KEY, 'DELETE', `/reservations/${sale.id}`);
check('B ne peut pas annuler la vente de A', r.status === 404, `HTTP ${r.status}`);
const saleKey = key();
const other = await reseller(env.RESELLER_A_KEY, 'POST', '/reservations', { body: { event_id: evA.id, buyer: 'client-43' }, idempotencyKey: saleKey });
r = await reseller(env.RESELLER_A_KEY, 'POST', '/reservations', { body: { event_id: evB.id, buyer: 'client-43' }, idempotencyKey: saleKey });
check('la même clé pour un autre événement est refusée', r.status === 422, `HTTP ${r.status} ${r.data.status}`);
await reseller(env.RESELLER_A_KEY, 'DELETE', `/reservations/${other.data.reservation.id}`);
r = await reseller(env.RESELLER_A_KEY, 'POST', '/reservations', { body: { event_id: evA.id, buyer: 'client-43' }, idempotencyKey: saleKey });
check('rejouer une demande dont la vente a été annulée ne fait pas croire à une place', r.status === 409, `HTTP ${r.status} ${r.data.status}`);
await reseller(env.RESELLER_A_KEY, 'DELETE', `/reservations/${sale.id}`);
r = await reseller(env.RESELLER_A_KEY, 'POST', `/reservations/${sale.id}/confirm`);
check('confirmer une vente annulée est refusé', r.status === 409, `HTTP ${r.status}`);
r = await rpc(alice.token, 'reseller_sales', { p_api_key_hash: 'x' });
check('les fonctions revendeur ne sont pas appelables par un utilisateur', denied(r), `HTTP ${r.status}`);
r = await api('/rest/v1/resellers?select=*', { token: orgA.token });
check('la table des revendeurs n\'est lisible par aucun utilisateur', denied(r), `HTTP ${r.status}`);
r = await api(`/rest/v1/event_sales_by_channel?event_id=eq.${evA.id}&select=channel,pending,confirmed,cancelled`, { token: orgA.token });
check('l\'organisateur A voit toutes les ventes, par canal', r.data.map((c) => c.channel).sort().join() === 'revendeur-a,site', JSON.stringify(r.data));
r = await api(`/rest/v1/event_sales_by_channel?event_id=eq.${evA.id}`, { token: orgB.token });
check('l\'organisateur B ne voit rien de cet événement', rows(r) === 0, `${rows(r)} ligne`);

finish();
