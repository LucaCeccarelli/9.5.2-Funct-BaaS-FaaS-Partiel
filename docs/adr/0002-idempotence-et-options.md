# ADR-0002 · Clé d'idempotence et option de 10 minutes

**Contexte.** Un revendeur qui ne reçoit pas de réponse renvoie sa demande. Une place réservée mais jamais confirmée ne doit pas rester bloquée.

**Décision.**
- Chaque demande porte une clé d'idempotence (en-tête `Idempotency-Key` pour les revendeurs, UUID généré par le front). La contrainte `UNIQUE (channel, idempotency_key)` garantit une seule réservation par demande. Une demande rejouée reçoit la réservation d'origine.
- Une réservation naît à l'état `pending` avec `expires_at = now() + 10 minutes`. Elle devient `confirmed` par un appel explicite, qui joue le rôle du paiement absent de ce TP.
- Les options échues sont libérées à deux moments : au début de chaque nouvelle demande sur l'événement, et toutes les 30 s par `pg_cron`.

**Alternatives écartées.**
- Dédoublonner sur l'acheteur et l'événement : un revendeur peut légitimement vendre plusieurs places au même client.
- Libérer les options seulement par tâche planifiée : une place resterait indisponible jusqu'à 30 s après son échéance.
- Calculer les places restantes à la volée sans compteur : pas de mise à jour à diffuser en temps réel quand une option expire.

**Conséquences.**
- Pas de double vente, y compris quand l'original et son rejeu arrivent en même temps (ils attendent le même verrou).
- La clé est propre à chaque revendeur et, sur le site, à chaque participant (elle est préfixée par son identifiant) : personne ne peut retomber sur la réservation d'un autre en réutilisant sa clé.
- Un refus « complet » n'est pas mémorisé : le rejouer peut réussir si une place s'est libérée entre-temps.
- Rejouer une demande dont la réservation a été annulée ou a expiré ne fait pas croire au client qu'il tient une place : l'API des revendeurs renvoie 409, le front affiche un message explicite. Réutiliser une clé pour un autre événement renvoie 422.
- Le front demande un clic « Confirmer » après « Réserver ». C'est voulu : les trois canaux suivent la même règle.
