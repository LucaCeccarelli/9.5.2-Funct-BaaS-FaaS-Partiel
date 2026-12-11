# ADR-0004 · Revendeurs : une API en fonction OpenFaaS, identifiée par clé

**Contexte.** Les revendeurs sont des systèmes, pas des personnes. Ils doivent vendre dans le même stock sans jamais accéder à la base, et chacun ne doit voir que ses ventes.

**Décision.** Une fonction OpenFaaS `reseller-api` expose six routes REST. Le revendeur s'identifie par l'en-tête `X-API-Key`. La fonction ne transmet à la base que l'empreinte SHA-256 de la clé ; la table `resellers` ne stocke que cette empreinte. Les fonctions SQL `reseller_*` retrouvent le revendeur à partir de l'empreinte et filtrent sur son identifiant. Elles ne sont exécutables que par le rôle serveur.

**Alternatives écartées.**
- Donner un compte Supabase Auth à chaque revendeur : c'est un accès direct à la base, interdit par le sujet.
- Mettre la logique de stock dans la fonction : deux implémentations de la même règle, donc un risque de survente entre canaux.
- JWT signé par revendeur : plus robuste (expiration, rotation), mais disproportionné pour deux partenaires.

**Conséquences.**
- Le cloisonnement entre revendeurs est décidé par la base, pas par le code de la fonction : une erreur de routage ne peut pas exposer les ventes d'un autre.
- Une fuite de la table `resellers` ne livre aucune clé utilisable.
- Pas encore de limitation de débit par clé : à ajouter avant une mise en production.
- Les codes HTTP portent le résultat métier : 201 créée, 200 rejouée, 409 complet ou option échue, 401 clé invalide.
