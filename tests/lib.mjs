// Outils communs aux scripts de test. Aucune dépendance : Node >= 22.
import { readFileSync } from 'node:fs';

export const env = Object.fromEntries(
  readFileSync(new URL('../.env', import.meta.url), 'utf8').split('\n')
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

const run = Date.now().toString(36);   // suffixe : chaque exécution crée ses propres comptes

// Appel à Supabase. Sans jeton : visiteur anonyme. `secret: true` : clé serveur (prépare les données de test).
export async function api(path, { method = 'GET', token, secret = false, body, headers = {} } = {}) {
  const key = secret ? env.SUPABASE_SECRET_KEY : env.SUPABASE_PUBLISHABLE_KEY;
  const auth = token ?? (secret ? key : null);
  const res = await fetch(env.SUPABASE_URL + path, {
    method,
    headers: { apikey: key, ...(auth && { Authorization: `Bearer ${auth}` }), 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = text;
  try { data = JSON.parse(text); } catch { /* corps non JSON */ }
  return { status: res.status, data };
}

// Inscription comme le fait le front : le rôle voyage dans les métadonnées, la base le fige dans `profiles`.
export async function signUp(role, name) {
  const email = `${name}-${run}@test.local`;
  const { status, data } = await api('/auth/v1/signup', { method: 'POST', body: { email, password: 'motdepasse-test', data: { role } } });
  if (status !== 200) throw new Error(`inscription ${email} : ${status} ${JSON.stringify(data)}`);
  return { email, id: data.user.id, token: data.access_token };
}

export const rpc = (token, fn, args) => api(`/rest/v1/rpc/${fn}`, { method: 'POST', token, body: args });

export async function createEvent(organizer, title, capacity) {
  const { status, data } = await api('/rest/v1/events', {
    method: 'POST', token: organizer.token, headers: { Prefer: 'return=representation' },
    body: { title: `${title} ${run}`, venue: 'Salle de test', capacity, starts_at: new Date(Date.now() + 30 * 864e5).toISOString() },
  });
  if (status !== 201) throw new Error(`création événement : ${status} ${JSON.stringify(data)}`);
  return data[0];
}

// Appel à l'API des revendeurs (fonction OpenFaaS).
export async function reseller(apiKey, method, path, { body, idempotencyKey } = {}) {
  const res = await fetch(`${env.OPENFAAS_URL}/function/reseller-api${path}`, {
    method,
    headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json', ...(idempotencyKey && { 'Idempotency-Key': idempotencyKey }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = text;
  try { data = JSON.parse(text); } catch { /* corps non JSON */ }
  return { status: res.status, data };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, { timeout = 60000, every = 500 } = {}) {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(every)) {
    const value = await fn();
    if (value) return value;
  }
  return null;
}

let failures = 0;
export function check(label, ok, detail = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'OK   ' : 'ECHEC'} ${label}${detail ? `  (${detail})` : ''}`);
}
export function finish() {
  console.log(failures ? `\n${failures} vérification(s) en échec` : '\nToutes les vérifications passent');
  process.exit(failures ? 1 : 0);
}
