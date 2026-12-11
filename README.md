# Billetterie d'événements : Supabase + OpenFaaS

> Luca CECCARELLI INFRES 17

TP du cours FaaS et BaaS (IMT). Une billetterie serverless qui tourne entièrement en local, sans compte cloud :
Supabase comme BaaS (Auth, Postgres, Storage, Realtime) et OpenFaaS sur k3d pour l'API des revendeurs et la génération asynchrone des billets.

- Livrable d'architecte : [ARCHITECTURE.md](ARCHITECTURE.md)
- Décisions d'architecture : [docs/adr](docs/adr)
- Preuves : [tests/results](tests/results) (cloisonnement, remise en vente, billets, test de charge)

## Lancer

Prérequis : Linux, Docker, Node 22 ou plus, `python3`, `curl`, `jq`, `openssl`. Ports libres : 54321 à 54324, 8090, 5001, 8081.

```bash
./setup.sh        # 3 à 5 minutes la première fois
npm run web       # front sur http://127.0.0.1:8081
npm test          # cloisonnement, remise en vente, billets, test de charge (environ 4 minutes)
```

`setup.sh` est idempotent. Il fait, dans l'ordre :

1. installe `k3d`, `kubectl`, `helm` et `faas-cli` dans `./bin` (sans sudo) ;
2. démarre Supabase et applique la migration `supabase/migrations/` ;
3. crée le cluster k3d `billetterie`, son registre d'images local, et installe OpenFaaS ;
4. génère les secrets et les dépose dans `.env`, Supabase Vault et les secrets OpenFaaS ;
5. construit et déploie les deux fonctions ;
6. écrit `web/config.js` pour le front.

Recréer la base : `npx supabase db reset`, puis `./setup.sh` (la remise à zéro efface aussi les secrets du Vault et les revendeurs).
Tout arrêter : `npx supabase stop && k3d cluster delete billetterie`.

Si le cluster ne démarre pas avec `too many open files`, un autre cluster k3d tourne déjà sur la machine : l'arrêter, ou augmenter `fs.inotify.max_user_instances`.

## Parcours à essayer

1. Ouvrir http://127.0.0.1:8081, créer un compte **organisateur**, créer un événement de 3 places.
2. Dans une fenêtre de navigation privée, créer un compte **participant**. Cliquer sur « Réserver » : la place est en option pendant 10 minutes (c'est la règle de remise en vente du sujet ; « Confirmer » tient lieu de paiement et déclenche le billet).
3. Regarder la première fenêtre : le nombre de places restantes a changé sans recharger la page.
4. Cliquer sur « Confirmer » : le billet passe de « en cours de génération » à « prêt », avec son QR code.
5. Vendre une place comme revendeur (ci-dessous) : les deux fenêtres se mettent à jour, et l'organisateur voit la vente dans le canal `revendeur-a`.
6. « Annuler » remet la place en vente et révoque le billet : son QR code n'est plus délivré.

### API des revendeurs

Les deux revendeurs sont simulés par un script, qui ne connaît que l'API et sa clé :

```bash
npm run reseller -- a events
npm run reseller -- a reserve <id-événement> client-42 commande-0001   # relancer la même ligne : "replayed", aucune place en plus
npm run reseller -- a confirm <id-réservation>
npm run reseller -- b sales                                             # B ne voit pas les ventes de A
```

Les mêmes appels avec `curl` :

```bash
set -a; . ./.env; set +a
API=$OPENFAAS_URL/function/reseller-api

curl -s -H "X-API-Key: $RESELLER_A_KEY" $API/events | jq
curl -s -X POST $API/reservations -H "X-API-Key: $RESELLER_A_KEY" -H "Idempotency-Key: commande-0001" \
     -H 'Content-Type: application/json' -d '{"event_id":"<id>","buyer":"client-42"}' | jq
# Renvoyer exactement la même commande : même réservation, "status": "replayed", aucune place en plus.
curl -s -X POST   $API/reservations/<id-reservation>/confirm -H "X-API-Key: $RESELLER_A_KEY" | jq
curl -s           $API/reservations/<id-reservation>/ticket  -H "X-API-Key: $RESELLER_A_KEY" | jq   # URL signée du QR code
curl -s           $API/sales                                 -H "X-API-Key: $RESELLER_A_KEY" | jq   # ses ventes, pas celles de B
curl -s -X DELETE $API/reservations/<id-reservation>         -H "X-API-Key: $RESELLER_A_KEY" | jq
```

## Vérifier le cloisonnement des données

Le contrôle est fait par la base : droits `GRANT` par colonne, politiques RLS par ligne, et aucune écriture directe sur les réservations ou les billets. Le front n'ajoute aucune règle.

**Automatiquement** : `npm run test:rls` crée deux organisateurs et deux participants, puis tente 42 actions avec leurs vrais jetons. Extrait du résultat réel ([tests/results/rls.txt](tests/results/rls.txt)) :

```
OK    il ne peut pas changer son rôle dans profiles  (HTTP 403)
OK    modifier ses métadonnées Auth ne donne aucun droit (création d'événement refusée)  (HTTP 403)
OK    un autre organisateur ne peut pas le modifier  (0 ligne modifiée)
OK    l'organisateur ne peut pas toucher au compteur de places  (HTTP 403)
OK    insertion directe dans reservations refusée (il faut passer par reserve_seat)  (HTTP 403)
OK    bob réutilise la clé d'idempotence d'alice : il obtient sa propre réservation, pas celle d'alice  (reserved)
OK    bob ne voit pas la réservation d'alice  (1 ligne, la sienne)
OK    l'organisateur B ne les voit pas  (0 ligne)
OK    même l'organisateur ne voit pas le billet (titulaire seulement)  (0 ligne)
OK    bob ne peut pas le télécharger  (HTTP 400)
OK    après annulation, le QR code n'est plus accessible  (HTTP 400)
OK    B ne voit pas la vente de A  (canal revendeur-b)
OK    les fonctions revendeur ne sont pas appelables par un utilisateur  (HTTP 403)
```

**À la main**, avec deux comptes dans deux fenêtres : dans la console du navigateur de la seconde, `await sb.from('reservations').select()` ne renvoie que ses propres lignes, et `await sb.from('profiles').update({ role: 'organisateur' }).eq('id', me.id)` est refusé.

**Dans Studio** (http://127.0.0.1:54323, Authentication > Policies) : les politiques de chaque table sont lisibles, avec un nom en français qui dit ce qu'elles autorisent.

## Stock partagé : la preuve

`npm run test:load` envoie 300 demandes simultanées sur les trois canaux (80 demandes et 20 rejeux par canal) pour un événement de 100 places. Résultat réel ([tests/results/load-test.txt](tests/results/load-test.txt)) :

```
│ (index)     │ demandes │ réservée (201/200) │ rejeu reconnu │ complet (409) │ autre │
│ site        │ 100      │ 77                 │ 20            │ 3             │ 0     │
│ revendeur-a │ 100      │ 12                 │ 3             │ 85            │ 0     │
│ revendeur-b │ 100      │ 11                 │ 4             │ 85            │ 0     │
Durée totale 1.93 s, soit 156 demandes/s ; latence médiane 1195 ms, p95 1803 ms

OK    exactement 100 places vendues  (100 réservations)
OK    le compteur de l'événement vaut 100 (zéro survente)  (seats_taken = 100 / 100)
OK    aucun doublon : une seule réservation par demande  (100 clés distinctes)
OK    une demande rejouée reçoit la même réservation que l'originale  (27 paires original + rejeu servies)
OK    le décompte par canal totalise 100  ({"site":77,"revendeur-a":12,"revendeur-b":11})
OK    100 billets générés, un par réservation  (100 billets, prêts en 7.7 s)
```

Le site obtient plus de places que les revendeurs parce que ses demandes arrivent en général les premières : il appelle la base directement, les revendeurs traversent d'abord la passerelle OpenFaaS. La règle est « premier arrivé, premier servi », sans quota par canal.

`npm run test:expiry` vérifie la remise en vente : une option échue libère sa place à la demande suivante, ou toute seule en 30 s au plus ([tests/results/expiry.txt](tests/results/expiry.txt)).

## Billets : la preuve

`npm run test:ticket` suit un billet de bout en bout ([tests/results/ticket.txt](tests/results/ticket.txt)) :

```
OK    la confirmation répond tout de suite, le billet est « en cours de génération » ou déjà prêt  (billet generating après 23 ms)
OK    la fonction OpenFaaS rend le billet prêt, sans que le client attende  (238 ms après la confirmation)
OK    trois déclenchements de plus, signés, en parallèle : acceptés sans effet  (already_ready, already_ready, already_ready)
OK    toujours un seul billet  (1 ligne)
OK    toujours un seul QR code dans le bucket  (1 fichier)
OK    signé avec un mauvais secret : refusé  (HTTP 401)
OK    signature valide mais vieille de 10 minutes (rejeu) : refusée  (HTTP 401)
OK    un billet resté en attente est relancé tout seul  (prêt en 28 s, tentative n° 2)
OK    après 3 tentatives, le billet passe en échec au lieu de boucler  (échec constaté en 60 s)
```

Un billet en échec se remet dans la file avec `update tickets set status = 'generating', attempts = 0 where status = 'failed';` : la tâche planifiée le relance dans la minute.

## Exigences et réalisation

| Exigence | Réalisation |
|---|---|
| Rôle choisi à l'inscription, non modifiable | Trigger sur `auth.users` qui remplit `profiles` ; aucun droit d'écriture sur `profiles` ; règles lues dans `profiles`, pas dans le JWT |
| Cloisonnement fait par la base | RLS sur les cinq tables, `GRANT` par colonne, écritures uniquement par fonctions SQL, schéma `app` non exposé |
| Zéro survente | Verrou de ligne sur l'événement dans `app.reserve`, plus `CHECK (seats_taken BETWEEN 0 AND capacity)` |
| Pas de double vente | `UNIQUE (channel, idempotency_key)` : une demande rejouée renvoie la réservation d'origine |
| Remise en vente après 10 minutes | État `pending` avec `expires_at` ; libération à la demande suivante et par `pg_cron` toutes les 30 s |
| Revendeurs par API, jamais par la base | Fonction OpenFaaS `reseller-api`, clé d'API dont seule l'empreinte est stockée |
| Chacun ses ventes, l'organisateur voit tout par canal | Fonctions `reseller_*` filtrées par revendeur ; vue `event_sales_by_channel` soumise aux RLS |
| Billet avec QR code, asynchrone | Trigger, webhook `pg_net` signé HMAC, `/async-function/ticket-generator`, PNG dans un bucket privé |
| Billet accessible au seul titulaire | RLS sur `tickets` et politique de stockage liée au billet ; URL signée de 60 s |
| Un déclenchement reçu deux fois, un seul billet | Clé primaire `tickets.reservation_id`, chemin de fichier déterministe, dépôt en `upsert` ; relance automatique, puis état `failed` après 3 tentatives |
| Places restantes en temps réel | Publication Realtime sur `events`, `reservations` et `tickets` ; le front s'abonne par websocket |
| Aucun secret dans le front ni dans Git | Secrets générés par `setup.sh` vers `.env` (ignoré), Vault et secrets OpenFaaS ; le front n'a que la clé publique |

## Organisation du dépôt

```
setup.sh                   installation et déploiement en une commande
supabase/migrations/       toute la base : tables, RLS, fonctions de stock, webhook, tâches planifiées
supabase/config.jsonc      configuration du Supabase local
functions/stack.yaml       les deux fonctions OpenFaaS
functions/reseller-api/    API des revendeurs (handler.py) et son adaptateur Supabase (backend.py)
functions/ticket-generator/ génération du QR code (handler.py) et son adaptateur Supabase (backend.py)
web/index.html             front en une page, sans étape de build
tests/                     rls.mjs, expiry.mjs, ticket.mjs, load.mjs, et leurs résultats dans results/
scripts/revendeur.mjs      un revendeur partenaire en ligne de commande
ARCHITECTURE.md, docs/adr/ livrable d'architecte et décisions
```

## Choix à connaître et limites

- **Réserver puis confirmer.** Dans l'exigence « à chaque réservation, une fonction génère un billet », « réservation » est lu comme « réservation confirmée ». Le sujet demande un billet « à chaque réservation » et aussi qu'une place « réservée mais non confirmée dans les 10 minutes » revienne en stock. Les deux règles sont conciliées ainsi : « Réserver » pose une option de 10 minutes, « Confirmer » (qui tient lieu de paiement) en fait une réservation ferme, et c'est elle qui déclenche le billet. Aucun QR code n'est émis pour une place qui peut encore repartir en stock. Les trois canaux suivent la même règle.
- **Clé serveur dans les fonctions.** Les deux fonctions utilisent la clé secrète de Supabase. En production, il faudrait un rôle Postgres dédié à chacune, limité à ce qu'elle fait.
- **Pas de limitation de débit** sur l'API des revendeurs : un revendeur peut poser des options sur tout le stock pendant 10 minutes.
- **QR code après annulation.** Le billet est révoqué et plus aucune URL n'est délivrée (une URL déjà signée reste valable jusqu'à 60 secondes). Le fichier reste dans le bucket ; une purge périodique est à ajouter. Au contrôle d'accès, la signature du QR code prouve son origine ; la validité se vérifie en base.
- **Limite de connexion relevée en local** (`sign_in_sign_ups` dans `supabase/config.jsonc`) pour que le test de charge puisse connecter 80 participants d'un coup. À remettre à 30 en production.
- **Front** testé dans Chrome sur le parcours ci-dessus, depuis une session vierge, pas sur d'autres navigateurs. Il charge `supabase-js` depuis un CDN.
- **Un refus « complet » n'est pas mémorisé** : rejoué plus tard, il peut réussir si une place s'est libérée.
