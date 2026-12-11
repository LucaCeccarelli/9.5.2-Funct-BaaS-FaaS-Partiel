# ADR-0003 · Billets : webhook signé vers une fonction OpenFaaS asynchrone

**Contexte.** Chaque réservation confirmée doit produire un billet avec QR code, sans ralentir la vente. Un même déclenchement peut arriver deux fois. Le billet n'appartient qu'à son titulaire.

**Décision.**
- Un trigger Postgres, à la confirmation, crée la ligne `tickets` (état `generating`) et appelle `/async-function/ticket-generator` via `pg_net`. OpenFaaS met l'appel en file (NATS) et répond tout de suite.
- La requête est signée : `HMAC-SHA256(secret, horodatage + corps)`, vérifiée en temps constant, refusée au-delà de 5 minutes. Le secret est dans Supabase Vault et dans un secret OpenFaaS.
- Idempotence : `tickets.reservation_id` est la clé primaire, le fichier a un chemin déterministe déposé en mode `upsert`, et la mise à jour ne s'applique qu'à un billet encore `generating`.
- Le billet est généré à la confirmation et non à la prise d'option : on n'émet pas de QR code pour une place qui peut encore repartir en stock.
- Le QR code est dans un bucket privé. La politique de stockage n'autorise la lecture qu'au titulaire d'un billet à l'état `ready` ; une annulation passe le billet à `revoked`, ce qui ferme l'accès. Les URL signées durent 60 secondes.

**Alternatives écartées.**
- Générer le QR code dans la transaction de vente : la vente dépendrait de la disponibilité du stockage.
- Générer le QR code dans le navigateur : rien de vérifiable, pas de fichier protégé.
- Fonction Edge de Supabase : le sujet demande OpenFaaS, et cela ajouterait du lock-in.

**Conséquences.**
- `pg_net` et l'édition communautaire d'OpenFaaS ne réessaient pas. La table `tickets` sert de boîte d'envoi : une tâche `pg_cron` relance chaque minute les billets restés `generating`. Ce rejeu est sans danger puisque la fonction est idempotente. Après 3 tentatives, le billet passe à `failed` : la relance ne boucle pas sans fin, et ces lignes forment la file des cas à traiter à la main. `tests/ticket.mjs` rejoue le déclenchement, la falsification, la relance et la mise en échec.
- Mesuré : 100 billets prêts en 7,6 s après 100 confirmations simultanées.
- Le QR code contient l'identifiant de la réservation et une signature : elle prouve que le billet a été émis par la billetterie, pas qu'il est encore valable. Le contrôle d'accès doit vérifier en base que la réservation est toujours confirmée.
- Après une annulation, le fichier reste dans le bucket, sans nouvel accès possible (une URL déjà signée reste valable jusqu'à 60 secondes). Une purge périodique est à ajouter.
- La fonction utilise la clé secrète de Supabase, plus large que nécessaire. En production : un rôle Postgres dédié limité à `tickets` et au bucket.
