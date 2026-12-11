#!/usr/bin/env bash
# Lance tout en local, sans compte cloud : Supabase, k3d + OpenFaaS, secrets, fonctions, config du front.
# Idempotent : peut être relancé. Prérequis : Docker, Node >= 22, python3, curl, jq, openssl.
set -euo pipefail
cd "$(dirname "$0")"
BIN="$PWD/bin"; mkdir -p "$BIN"; export PATH="$BIN:$PATH"
CLUSTER=billetterie
GATEWAY_PORT=8090
REGISTRY=billetterie-registry.localhost   # nom du registre dans le cluster (port 5000)
REGISTRY_PORT=5001                        # le même registre, publié sur l'hôte
DB=supabase_db_billetterie
export OPENFAAS_URL="http://127.0.0.1:$GATEWAY_PORT"
step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

step "1/6 Outils (k3d, kubectl, helm, faas-cli) dans ./bin"
ARCH=$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/')
command -v k3d     >/dev/null || { curl -fsSL -o "$BIN/k3d" "https://github.com/k3d-io/k3d/releases/latest/download/k3d-linux-$ARCH"; chmod +x "$BIN/k3d"; }
command -v kubectl >/dev/null || { curl -fsSL -o "$BIN/kubectl" "https://dl.k8s.io/release/$(curl -fsSL https://dl.k8s.io/release/stable.txt)/bin/linux/$ARCH/kubectl"; chmod +x "$BIN/kubectl"; }
command -v helm    >/dev/null || curl -fsSL https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 | USE_SUDO=false HELM_INSTALL_DIR="$BIN" bash
if [ "$ARCH" = amd64 ]; then FAAS=faas-cli; else FAAS=faas-cli-$ARCH; fi
command -v faas-cli >/dev/null || { curl -fsSL -o "$BIN/faas-cli" "https://github.com/openfaas/faas-cli/releases/latest/download/$FAAS"; chmod +x "$BIN/faas-cli"; }

step "2/6 Supabase local (les migrations de supabase/migrations sont appliquées au premier démarrage)"
[ -d node_modules/supabase ] || npm install --silent
npx supabase start -x vector,logflare,edge-runtime,imgproxy >/dev/null
STATUS=$(npx supabase status -o json 2>/dev/null)
SUPABASE_URL=$(jq -r .API_URL <<<"$STATUS")
SUPABASE_PUBLISHABLE_KEY=$(jq -r .PUBLISHABLE_KEY <<<"$STATUS")
SUPABASE_SECRET_KEY=$(jq -r .SECRET_KEY <<<"$STATUS")

step "3/6 Cluster k3d + registre local + OpenFaaS"
k3d cluster list "$CLUSTER" >/dev/null 2>&1 || k3d cluster create "$CLUSTER" \
  -p "$GATEWAY_PORT:31112@server:0" \
  --registry-create "$REGISTRY:0.0.0.0:$REGISTRY_PORT" --wait
kubectl config use-context "k3d-$CLUSTER" >/dev/null
kubectl get ns openfaas >/dev/null 2>&1 || kubectl apply -f https://raw.githubusercontent.com/openfaas/faas-netes/master/namespaces.yml
helm repo add openfaas https://openfaas.github.io/faas-netes/ >/dev/null 2>&1 || true
helm repo update >/dev/null
helm upgrade --install openfaas openfaas/openfaas -n openfaas \
  --set functionNamespace=openfaas-fn --set generateBasicAuth=true --wait --timeout 6m >/dev/null
kubectl -n openfaas rollout status deploy/gateway --timeout=300s >/dev/null
OPENFAAS_PASSWORD=$(kubectl -n openfaas get secret basic-auth -o jsonpath='{.data.basic-auth-password}' | base64 -d)
until curl -fsS -o /dev/null "$OPENFAAS_URL/healthz"; do sleep 2; done
faas-cli login --username admin --password-stdin <<<"$OPENFAAS_PASSWORD" >/dev/null

step "4/6 Secrets : générés ici, stockés dans .env (ignoré par Git), Vault et les secrets OpenFaaS"
[ -f .env ] && { set -a; . ./.env; set +a; }
: "${TICKET_WEBHOOK_SECRET:=$(openssl rand -hex 32)}"
: "${TICKET_SIGNING_SECRET:=$(openssl rand -hex 32)}"
: "${RESELLER_A_KEY:=rk_a_$(openssl rand -hex 24)}"
: "${RESELLER_B_KEY:=rk_b_$(openssl rand -hex 24)}"
umask 077
cat > .env <<ENV
# Généré par setup.sh. Ne pas committer.
SUPABASE_URL=$SUPABASE_URL
SUPABASE_PUBLISHABLE_KEY=$SUPABASE_PUBLISHABLE_KEY
SUPABASE_SECRET_KEY=$SUPABASE_SECRET_KEY
OPENFAAS_URL=$OPENFAAS_URL
TICKET_WEBHOOK_SECRET=$TICKET_WEBHOOK_SECRET
TICKET_SIGNING_SECRET=$TICKET_SIGNING_SECRET
RESELLER_A_KEY=$RESELLER_A_KEY
RESELLER_B_KEY=$RESELLER_B_KEY
ENV

# Côté base : secret et URL du webhook dans Vault ; revendeurs enregistrés par l'empreinte de leur clé.
docker exec -i "$DB" psql -U postgres -q -v ON_ERROR_STOP=1 \
  -v url="http://host.docker.internal:$GATEWAY_PORT/async-function/ticket-generator" \
  -v secret="$TICKET_WEBHOOK_SECRET" -v key_a="$RESELLER_A_KEY" -v key_b="$RESELLER_B_KEY" >/dev/null <<'SQL'
delete from vault.secrets where name in ('ticket_webhook_url', 'ticket_webhook_secret');
select vault.create_secret(:'url', 'ticket_webhook_url');
select vault.create_secret(:'secret', 'ticket_webhook_secret');
insert into public.resellers (code, name, api_key_hash) values
  ('revendeur-a', 'Revendeur A', encode(extensions.digest(:'key_a', 'sha256'), 'hex')),
  ('revendeur-b', 'Revendeur B', encode(extensions.digest(:'key_b', 'sha256'), 'hex'))
on conflict (code) do update set api_key_hash = excluded.api_key_hash;
SQL

# Côté fonctions : secrets OpenFaaS (montés dans /var/openfaas/secrets).
put_secret() { kubectl -n openfaas-fn create secret generic "$1" --from-literal="$1=$2" --dry-run=client -o yaml | kubectl apply -f - >/dev/null; }
put_secret supabase-secret-key   "$SUPABASE_SECRET_KEY"
put_secret ticket-webhook-secret "$TICKET_WEBHOOK_SECRET"
put_secret ticket-signing-secret "$TICKET_SIGNING_SECRET"

step "5/6 Fonctions OpenFaaS (build, push sur le registre local, déploiement)"
# OpenFaaS CE n'accepte que des images lisibles sans authentification : le registre local l'est.
# L'image porte le nom vu depuis le cluster ; depuis l'hôte, le même registre s'appelle localhost:$REGISTRY_PORT.
(
  cd functions
  faas-cli template store pull python3-http --overwrite >/dev/null
  faas-cli build -f stack.yaml --quiet
  for fn in reseller-api ticket-generator; do
    docker tag "$REGISTRY:5000/$fn:latest" "localhost:$REGISTRY_PORT/$fn:latest"
    docker push -q "localhost:$REGISTRY_PORT/$fn:latest"
  done
  faas-cli deploy -f stack.yaml
)
kubectl -n openfaas-fn rollout restart deploy/reseller-api deploy/ticket-generator >/dev/null   # prend la nouvelle image et les secrets
kubectl -n openfaas-fn rollout status deploy/reseller-api deploy/ticket-generator --timeout=180s >/dev/null

step "6/6 Configuration du front (clé publishable uniquement : publique par conception)"
cat > web/config.js <<JS
// Généré par setup.sh.
window.BILLETTERIE_CONFIG = { supabaseUrl: "$SUPABASE_URL", supabaseKey: "$SUPABASE_PUBLISHABLE_KEY" };
JS

cat <<MSG

Prêt.
  Front        : npm run web          -> http://127.0.0.1:8081
  Studio       : http://127.0.0.1:54323
  OpenFaaS     : $OPENFAAS_URL (admin / mot de passe : kubectl -n openfaas get secret basic-auth -o jsonpath='{.data.basic-auth-password}' | base64 -d)
  Tests        : npm test             (cloisonnement, remise en vente, test de charge)
  Tout arrêter : npx supabase stop && k3d cluster delete $CLUSTER
MSG
