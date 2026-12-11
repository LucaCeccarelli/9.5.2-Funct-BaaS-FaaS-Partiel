# ADR-0005 · Rôles et cloisonnement dans la base

**Contexte.** Le front parle directement à la base. Tout ce que l'interface cache peut être tenté avec un simple appel HTTP. Le rôle (organisateur ou participant) est choisi à l'inscription et ne doit plus changer.

**Décision.**
- Le rôle est copié une fois, à l'inscription, dans la table `profiles` par un trigger. Les règles le lisent dans `profiles`, jamais dans les métadonnées du JWT, que l'utilisateur peut modifier lui-même.
- Deux niveaux de contrôle : des `GRANT` minimaux (lecture seule partout, écriture sur quatre colonnes de `events`, colonnes internes de `reservations` illisibles) et des politiques RLS par ligne.
- Aucune écriture directe sur `reservations` ni `tickets` : tout passe par trois fonctions SQL (`reserve_seat`, `confirm_reservation`, `cancel_reservation`).
- La logique interne vit dans un schéma `app` que l'API REST n'expose pas. L'exécution des fonctions est fermée par défaut, puis ouverte une par une.

**Alternatives écartées.**
- Rôle dans `user_metadata` du JWT : modifiable par l'utilisateur via `auth.updateUser`.
- Rôle dans `app_metadata` : sûr, mais demande un hook d'authentification propre à Supabase, donc plus de lock-in.
- Contrôles dans le front : contournables, et interdits par le sujet.

**Conséquences.**
- `tests/rls.mjs` rejoue 42 tentatives avec de vrais comptes : chacune est refusée ou autorisée par la base.
- Realtime et Storage appliquent les mêmes règles : personne ne reçoit par websocket le contenu d'une ligne qu'il ne peut pas lire. Un client non connecté peut seulement constater qu'un changement a eu lieu, sans aucune donnée. Realtime ne filtre pas les suppressions : l'application ne supprime donc jamais de ligne (un billet annulé est marqué `revoked`).
- Les politiques dépendent de `auth.uid()`, fonction propre à Supabase : c'est le principal point à reprendre en cas de migration.
