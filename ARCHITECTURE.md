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
  R -- 2' HTTPS + X-API-Key + Idempotency-Key --> API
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
- **Coût** : les demandes d'un même événement sont traitées une par une. Mesuré en local : 300 demandes simultanées en 2,0 s, soit environ 150 demandes/s sur un seul événement, avec une latence médiane de 1,2 s pendant la rafale (attente du verrou et de la fonction). Deux événements différents ne se bloquent pas.
- C'est acceptable ici (5 000 réservations par mois, soit quelques demandes par minute en moyenne). Pour une mise en vente à 10 000 demandes/s, il faudrait une file d'attente en amont ou des lots de places préalloués par canal, au prix d'une réponse différée.

## 3. Si un revendeur ne reçoit pas la réponse

- Il renvoie la même demande avec le même en-tête `Idempotency-Key`. La base retrouve la réservation déjà créée et la renvoie (`200 replayed`), sans prendre de seconde place.
- S'il ne renvoie jamais rien, la place n'est qu'une option : sans confirmation sous 10 minutes, elle revient en stock (au passage de la demande suivante, ou par la tâche planifiée toutes les 30 s).
- Confirmer et annuler sont aussi rejouables : deux confirmations donnent la même réponse et un seul billet.
- Limite connue : un refus « complet » n'est pas mémorisé. Rejoué plus tard, il peut réussir si une place s'est libérée.

## 4. Coût en production hébergée (50 événements et 5 000 réservations par mois)

Hypothèses : 5 000 comptes actifs au plus, 3 appels de fonction par réservation revendeur, un QR code de 1 Ko par billet, 50 spectateurs connectés en moyenne pendant les ventes, pics à 500. Tarifs publics à revérifier avant engagement.

| Poste | Volume mensuel | Coût estimé |
|---|---|---|
| Supabase Pro (Auth, Postgres, Storage, Realtime) | 5 000 MAU sur 100 000 inclus, base de quelques Mo, 5 Mo de QR codes, moins d'1 M de messages temps réel sur 5 M inclus | environ 25 $ |
| Fonctions (facturation à l'appel, type Lambda ou Scaleway) | 20 000 appels de 200 ms à 256 Mo, soit 1 000 Go-s | moins de 0,10 $ |
| Ou OpenFaaS auto-hébergé | une petite VM | 5 à 10 € |
| E-mails transactionnels (SMTP externe) | 5 000 à 10 000 | 0 à 20 $ |
| **Total** | | **30 à 55 $ par mois, soit environ 0,01 $ par réservation** |

- Le coût est presque entièrement fixe (le forfait Supabase). Le volume demandé est loin des quotas inclus.
- L'offre gratuite ne convient pas en production : mise en pause après une semaine sans activité, pas de sauvegardes.
- Coûts cachés à surveiller : la licence OpenFaaS (l'édition communautaire n'est pas faite pour un usage commercial, l'édition payante change complètement le calcul), les connexions Realtime au-delà de 500 simultanées lors d'une grosse mise en vente, et un flot de requêtes malveillantes sur l'API des revendeurs (prévoir une limitation de débit par clé).

## 5. Lock-in

| Brique | Propre à | Couplage | Pour partir, il faut |
|---|---|---|---|
| Schéma, fonctions de stock, contraintes | Postgres standard | faible | `pg_dump`, rien à réécrire |
| RLS avec `auth.uid()` | Supabase | moyen | fournir l'identité à Postgres autrement, ou déplacer les règles dans une API |
| Auth (comptes, JWT) | Supabase | fort | migrer les comptes vers Keycloak ou autre (les mots de passe hachés sont exportables) |
| Lectures et `rpc` depuis le front (`supabase-js`) | Supabase | fort | écrire une petite API et réécrire les appels du front |
| Realtime | Supabase | moyen | websocket maison sur `LISTEN/NOTIFY` |
| Storage et URL signées | Supabase | faible | S3 ou MinIO, URL présignées |
| Webhook `pg_net`, Vault, `pg_cron` | Supabase | moyen | table d'envoi lue par un worker, planificateur externe |
| `stack.yaml`, signature `handle(event, context)`, file `/async-function` | OpenFaaS | faible | les fonctions sont des conteneurs : les porter sur Knative ou Cloud Run, remplacer la file |

**Ce qu'il faudrait changer pour quitter Supabase** : dans l'ordre d'effort, l'authentification, puis les appels du front, puis le temps réel. La règle métier la plus sensible (le stock) ne bouge pas, elle est en SQL standard.

**Mesure qui réduit le risque** : les règles métier sont dans Postgres, pas dans des services propriétaires, et chaque fonction n'accède à Supabase que par un fichier adaptateur (`backend.py`, 30 à 40 lignes). Changer de fournisseur revient à réécrire ces adaptateurs. S'y ajoutent un export `pg_dump` régulier et le fait que Supabase comme OpenFaaS sont open source et auto-hébergeables, ce que ce dépôt démontre.
