# ADR-0001 · Stock partagé : verrou de ligne dans Postgres

**Contexte.** Trois canaux vendent les mêmes places en même temps. Aucune place ne doit être vendue deux fois. Le volume est faible (5 000 réservations par mois), mais les ventes arrivent en rafale à l'ouverture.

**Décision.** Un compteur `seats_taken` par événement. Toute opération sur le stock commence par `SELECT ... FOR UPDATE` sur la ligne de l'événement, dans une fonction SQL unique (`app.reserve`) appelée par les trois canaux. Une contrainte `CHECK (seats_taken BETWEEN 0 AND capacity)` sert de dernier rempart.

**Alternatives écartées.**
- Compter les réservations puis insérer, sans verrou : deux transactions lisent le même total et survendent.
- Verrou optimiste (numéro de version et nouvelle tentative) : même garantie, mais des échecs à rejouer côté client sous forte concurrence.
- Compteur dans Redis ou file d'attente devant la base : meilleur débit, mais une brique de plus à opérer et deux sources de vérité à réconcilier.
- Isolation `SERIALIZABLE` : correcte, mais impose de gérer les erreurs de sérialisation partout.

**Conséquences.**
- Zéro survente, prouvé par `tests/load.mjs` : 300 demandes simultanées, exactement 100 places vendues.
- Les demandes d'un même événement sont sérialisées. Observé de bout en bout en local : environ 150 demandes/s sur un seul événement. Le débit du verrou seul n'a pas été isolé ; ce niveau suffit largement au besoin.
- Toutes les fonctions prennent les verrous dans le même ordre (événement, puis réservation), ce qui évite les interblocages.
- La règle est en SQL standard : elle survit à un changement de fournisseur.
