# ADR-0006 · Secrets générés à l'installation, images sur un registre local

**Contexte.** Aucun secret ne doit se trouver dans le front ni dans Git. Tout doit tourner en local, sans compte cloud. L'édition communautaire d'OpenFaaS refuse les images qu'elle ne peut pas lire sans authentification.

**Décision.**
- `setup.sh` génère les secrets (webhook, signature des QR codes, clés des revendeurs) et les range à trois endroits : `.env` (ignoré par Git, pour les scripts de test), Supabase Vault (pour le trigger), secrets OpenFaaS (pour les fonctions).
- Le front ne reçoit que la clé « publishable », publique par conception, dans un `web/config.js` généré.
- Les images sont construites par `faas-cli` et poussées sur un registre local créé par k3d, lisible sans authentification.

**Alternatives écartées.**
- Secret du webhook en clair dans la migration SQL : il finirait dans Git.
- Variables d'environnement dans `stack.yaml` : visibles dans le dépôt et dans la description des pods.
- Registre public (Docker Hub, ttl.sh) : demande un compte ou publie le code à l'extérieur.

**Conséquences.**
- Après `npx supabase db reset`, il faut relancer `./setup.sh` pour redéposer les secrets dans Vault et recréer les revendeurs.
- Relancer `setup.sh` conserve les secrets existants ; supprimer `.env` avant de le lancer les fait tourner.
- Le registre porte deux noms : `billetterie-registry.localhost:5000` dans le cluster, `localhost:5001` sur l'hôte. `setup.sh` fait le lien.
