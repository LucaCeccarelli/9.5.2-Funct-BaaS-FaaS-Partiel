# Livrable d'architecte : billetterie serverless

Les décisions sont détaillées dans [docs/adr](docs/adr). Cette page en donne la synthèse.

## 1. Composants et flux

```mermaid
flowchart LR
  subgraph Clients
    F[Front web<br/>site de l'association]
    R[Revendeurs A et B<br/>scripts]
  end
  subgraph OpenFaaS sur k3d
    API[reseller-api<br/>clé d'API]
    Q[(file NATS)]
    T[ticket-generator<br/>QR code]
  end
  subgraph Supabase
    AUTH[Auth<br/>JWT]
    PG[(Postgres<br/>RLS + fonctions de stock<br/>pg_cron)]
    RT[Realtime]
    ST[(Storage<br/>bucket privé tickets)]
    V[Vault]
  end
  F -- 1 inscription, connexion --> AUTH
  F -- 2 lectures et rpc reserve_seat, avec JWT --> PG
  R -- 2' HTTP + X-API-Key + Idempotency-Key --> API
  API -- rpc reseller_*, clé secrète --> PG
  PG -- 3 webhook signé HMAC, pg_net --> Q
  V -. secret et URL du webhook .-> PG
  Q -- 4 appel asynchrone --> T
  T -- 5 dépôt du PNG --> ST
  T -- 6 billet prêt --> PG
  PG -- 7 changements filtrés par RLS --> RT
  RT -- websocket : places restantes, état du billet --> F
  F -- 8 URL signée du QR code --> ST
```

- Le stock est un compteur par événement dans Postgres. Les trois canaux passent par la même fonction SQL `app.reserve`.
- Le front parle directement à Supabase (BaaS) : la sécurité est dans la base (RLS), pas dans l'interface.
- Les revendeurs n'ont ni compte ni accès à la base : une fonction OpenFaaS les identifie par clé d'API.
- La génération du billet est hors du chemin de vente : la confirmation répond tout de suite, le QR code arrive ensuite.

## 2. Comment la survente est empêchée, et ce que ça coûte en débit

- Chaque réservation verrouille la ligne de l'événement (`SELECT ... FOR UPDATE`), vérifie `seats_taken < capacity`, incrémente, insère. Tout dans une transaction.
- Deux filets : la contrainte `CHECK (seats_taken BETWEEN 0 AND capacity)` et l'unicité `(canal, clé d'idempotence)`.
- **Coût** : les demandes d'un même événement sont traitées une par une. Observé de bout en bout en local (client, passerelle, fonction et base compris) : 300 demandes simultanées en 2,0 s, soit environ 150 demandes/s sur un seul événement, avec une latence médiane de 1,2 s pendant la rafale. Deux événements différents ne se bloquent pas.
- C'est acceptable ici (5 000 réservations par mois, soit quelques demandes par minute en moyenne). Pour une mise en vente à 10 000 demandes/s, il faudrait une file d'attente en amont ou des lots de places préalloués par canal, au prix d'une réponse différée.

## 3. Si un revendeur ne reçoit pas la réponse

- Il renvoie la même demande avec le même en-tête `Idempotency-Key`. La base retrouve la réservation déjà créée et la renvoie (`200 replayed`), sans prendre de seconde place.
- S'il ne renvoie jamais rien, la place n'est qu'une option : sans confirmation sous 10 minutes, elle revient en stock (au passage de la demande suivante, ou par la tâche planifiée toutes les 30 s).
- Confirmer et annuler sont aussi rejouables : deux confirmations donnent la même réponse et un seul billet.
- Limite connue : un refus « complet » n'est pas mémorisé. Rejoué plus tard, il peut réussir si une place s'est libérée.

## 4. Coût en production hébergée (50 événements et 5 000 réservations par mois)

Prix publics relevés le 11 décembre 2026 sur [supabase.com/pricing](https://supabase.com/pricing), [openfaas.com/pricing](https://www.openfaas.com/pricing/) et [aws.amazon.com/lambda/pricing](https://aws.amazon.com/lambda/pricing/) (région US East), en dollars hors taxes.

Hypothèses : 5 000 comptes actifs au plus ; 20 000 appels de fonction par mois (API des revendeurs et billets) de 200 ms à 256 Mo ; un QR code de 1 Ko par billet ; 50 spectateurs connectés en moyenne pendant les ventes, 500 au plus ; trois mises à jour temps réel par réservation.

| Poste | Besoin mensuel | Inclus dans l'offre | Coût |
|---|---|---|---|
| Supabase Pro | | forfait à 25 $, dont 10 $ de calcul | 25 $ |
| Comptes actifs (Auth) | 5 000 | 100 000, puis 0,00325 $ l'unité | 0 $ |
| Base Postgres | moins de 100 Mo | 8 Go, puis 0,125 $ le Go | 0 $ |
| Stockage des QR codes | 5 Mo | 100 Go, puis 0,0213 $ le Go | 0 $ |
| Realtime, messages | 750 000 | 5 millions, puis 2,50 $ le million | 0 $ |
| Realtime, connexions simultanées | 500 | 500, puis 10 $ les 1 000 | 0 $ |
| Fonctions à l'appel (tarif AWS Lambda) | 20 000 appels, 1 000 Go-s | 1 million d'appels et 400 000 Go-s gratuits ; sinon 0,20 $ le million et 0,0000166667 $ le Go-s, soit 0,02 $ | 0 $ |
| **Total** | | | **25 $ par mois, soit 0,005 $ par réservation** |

- Le coût est fixe : c'est le forfait Supabase. Le besoin représente au plus 15 % de chaque quota, sauf les connexions temps réel, au plafond lors d'un pic. Une mise en vente suivie par 1 500 personnes ajouterait 10 $ ce mois-là.
- **Garder OpenFaaS en production change le calcul.** L'édition communautaire est limitée à 60 jours d'usage commercial et à 15 fonctions. L'édition Standard coûte 1 250 $ par mois, auxquels s'ajoute le serveur qui l'héberge : le total dépasse 1 275 $, soit 0,26 $ par réservation, cinquante fois plus. À ce volume, les deux fonctions doivent être portées sur un FaaS facturé à l'appel ; ce sont des conteneurs, seul leur déploiement change.
- L'offre gratuite de Supabase ne convient pas : projet mis en pause après une semaine sans activité, pas de sauvegardes automatiques.
- Non chiffré : l'envoi des e-mails de confirmation de compte. Supabase limite son service intégré à 2 messages par heure et demande un serveur SMTP externe en production ; son prix dépend du fournisseur retenu.
- Risque budgétaire : un flot de requêtes sur l'API des revendeurs (denial of wallet). Parade : limitation de débit par clé et alerte de dépense.

## 5. Lock-in

| Brique | Propre à | Couplage | Pour partir, il faut |
|---|---|---|---|
| Schéma, fonctions de stock, contraintes | Postgres standard | faible | `pg_dump`, rien à réécrire |
| RLS avec `auth.uid()` | Supabase | moyen | fournir l'identité à Postgres autrement, ou déplacer les règles dans une API |
| Auth (comptes, JWT) | Supabase | fort | migrer les comptes vers Keycloak ou autre (les mots de passe hachés sont exportables) |
| Lectures et `rpc` depuis le front (`supabase-js`) | Supabase | fort | écrire une petite API et réécrire les appels du front |
| Realtime | Supabase | moyen | websocket maison sur `LISTEN/NOTIFY` |
| Storage et URL signées | Supabase | faible | S3 ou MinIO, URL présignées |
| Webhook `pg_net`, `pg_cron`, Vault | extensions Postgres open source pour les deux premières, Vault propre à Supabase | faible à moyen | les installer ailleurs, ou une table d'envoi lue par un worker ; un autre coffre à secrets |
| `stack.yaml`, signature `handle(event, context)`, file `/async-function` | OpenFaaS | faible | les fonctions sont des conteneurs : les porter sur Knative ou Cloud Run, remplacer la file |

**Ce qu'il faudrait changer pour quitter Supabase** : dans l'ordre d'effort, l'authentification, puis les appels du front, puis le temps réel. La règle métier la plus sensible (le stock) ne bouge pas, elle est en SQL standard.

**Mesure qui réduit le risque** : les règles métier sont dans Postgres, pas dans des services propriétaires, et chaque fonction n'accède à Supabase que par un fichier adaptateur (`backend.py`, 30 à 40 lignes). Changer de fournisseur revient à réécrire ces adaptateurs. S'y ajoutent un export `pg_dump` régulier et le fait que Supabase comme OpenFaaS sont open source et auto-hébergeables, ce que ce dépôt démontre.
