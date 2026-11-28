#!/usr/bin/env bash
# Prova reale dell'immagine Docker su questa macchina (usato in CI per amd64 e arm64).
#
#   scripts/container-test.sh <immagine> <arch attesa: x64|arm64>
#
# Verifica: architettura, utente non root, assenza di moduli nativi e di segreti nell'immagine,
# health check, smoke test end-to-end, persistenza e recupero eventi dopo `docker restart` e
# dopo un arresto brutale (SIGKILL), arresto pulito entro il periodo di grazia, RAM/CPU a riposo.
set -euo pipefail

IMAGE="$1"
EXPECTED_ARCH="$2"
NAME="sf-test"
VOLUME="sf-test-data"
PASSWORD="ci-password-$(date +%s)"
PORT=3990
STATE="$(mktemp)"
export SF_BASE="http://127.0.0.1:${PORT}" SF_PASSWORD="$PASSWORD"

step() { echo; echo "=== $* ==="; }
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; docker volume rm "$VOLUME" >/dev/null 2>&1 || true; rm -f "$STATE"; }
trap cleanup EXIT
cleanup

wait_healthy() {
  for _ in $(seq 1 60); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$NAME" 2>/dev/null)" = healthy ] && return 0
    sleep 1
  done
  docker logs "$NAME" || true
  echo "container non healthy" >&2
  return 1
}

step "Immagine"
docker image inspect "$IMAGE" --format 'os/arch: {{.Os}}/{{.Architecture}}  dimensione: {{.Size}} byte'
echo "dimensione: $(( $(docker image inspect "$IMAGE" --format '{{.Size}}') / 1024 / 1024 )) MiB"

step "Nessun segreto, database o modulo nativo dentro l'immagine"
FOUND="$(docker run --rm --entrypoint sh "$IMAGE" -c "find / -xdev \( -name '*.key' -o -name '.env' -o -name '.env.*' -o -name '*.db' -o -name '*.sfbak' -o -name '*.pem' \) -not -path '/proc/*' -not -path '/etc/ssl*/cert.pem' -not -path '/etc/ssl*/certs/*' -not -path '/usr/local/lib/node_modules/npm/*' 2>/dev/null; find /app -name '*.node' 2>/dev/null" || true)"
if [ -n "$FOUND" ]; then echo "$FOUND"; echo "file non ammessi nell'immagine" >&2; exit 1; fi
echo "nessuno"
docker run --rm --entrypoint sh "$IMAGE" -c 'env' | grep -iE 'password|secret|token|key=' && { echo "variabili sensibili nell'immagine" >&2; exit 1; } || echo "nessuna variabile sensibile"

step "Avvio (volume persistente, restart policy, utente non root)"
docker volume create "$VOLUME" >/dev/null
docker run -d --name "$NAME" --restart unless-stopped --init -p "${PORT}:3990" -v "${VOLUME}:/data" -e ADMIN_PASSWORD="$PASSWORD" "$IMAGE" >/dev/null
wait_healthy
ARCH="$(docker exec "$NAME" node -p process.arch)"
echo "process.arch nel container: $ARCH"
[ "$ARCH" = "$EXPECTED_ARCH" ] || { echo "architettura inattesa" >&2; exit 1; }
echo "utente: $(docker exec "$NAME" id)"
[ "$(docker exec "$NAME" id -u)" != 0 ] || { echo "il processo gira come root" >&2; exit 1; }
echo "Node: $(docker exec "$NAME" node -v)"
docker exec "$NAME" sh -c 'ls -la /data /data/keys && stat -c "%a %U %n" /data/keys/master.key'
[ "$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$NAME")" = unless-stopped ]

step "Smoke test end-to-end"
node scripts/smoke.mjs

step "Persistenza e recupero dopo docker restart"
node scripts/persistence-check.mjs write "$STATE"
docker restart -t 10 "$NAME" >/dev/null
wait_healthy
node scripts/persistence-check.mjs verify "$STATE"

step "Persistenza e recupero dopo un arresto brutale (SIGKILL)"
node scripts/persistence-check.mjs write "$STATE"
docker kill -s KILL "$NAME" >/dev/null
docker start "$NAME" >/dev/null
wait_healthy
node scripts/persistence-check.mjs verify "$STATE"

step "RAM e CPU a riposo (30 s dopo l'avvio)"
sleep 30
docker stats --no-stream --format 'CPU {{.CPUPerc}}  RAM {{.MemUsage}}' "$NAME"

step "Arresto pulito (SIGTERM, periodo di grazia 10 s)"
START=$(date +%s%N)
docker stop -t 10 "$NAME" >/dev/null
STOP_MS=$(( ($(date +%s%N) - START) / 1000000 ))
CODE="$(docker inspect -f '{{.State.ExitCode}}' "$NAME")"
echo "arresto in ${STOP_MS} ms, exit code ${CODE}"
# L'ultima riga di log deve essere quella dell'arresto. (Niente `docker logs | grep -q`: con
# pipefail, grep -q che esce alla prima corrispondenza fa fallire docker logs con SIGPIPE.
# Era la causa del fallimento intermittente nei run 46179871821 e 46180231043.)
LAST_LINE="$(docker logs "$NAME" 2>&1 | tail -n 1)"
case "$LAST_LINE" in *'Arresto completato'*) echo "ultima riga di log: Arresto completato" ;; *) docker logs --tail 20 "$NAME"; echo "manca il log di arresto completato" >&2; exit 1 ;; esac
[ "$CODE" = 0 ] || { echo "exit code diverso da 0" >&2; exit 1; }
[ "$STOP_MS" -lt 10000 ] || { echo "arresto oltre il periodo di grazia" >&2; exit 1; }

echo
echo "Prova del container superata ($EXPECTED_ARCH)"
