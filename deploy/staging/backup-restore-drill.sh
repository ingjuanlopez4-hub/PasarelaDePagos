#!/usr/bin/env bash
# Ensayo de respaldo y restauración:
#  1) pg_dump del entorno de pruebas
#  2) restauración en un contenedor AISLADO (sin red: --network none)
#  3) cotejo de la huella contable (saldos por venta, totales por comercio, comprobantes, incidencias)
# Uso: deploy/staging/backup-restore-drill.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
COMPOSE=(docker compose -f deploy/staging/docker-compose.yml --env-file deploy/staging/staging.env)
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
mkdir -p backups
DUMP="backups/staging-$STAMP.dump"
SCRATCH="backups/drill-$STAMP"
mkdir -p "$SCRATCH"

echo "1) Respaldo -> $DUMP"
"${COMPOSE[@]}" exec -T db pg_dump -U pagos -d pagos -Fc > "$DUMP"
ls -l "$DUMP" | awk '{print "   tamaño:", $5, "bytes"}'
sha256sum "$DUMP" | awk '{print "   sha256:", $1}'

echo "2) Restauración en contenedor aislado (sin red)"
NAME="pagos-restore-drill-$STAMP"
docker run -d --rm --name "$NAME" --network none -e POSTGRES_USER=pagos -e POSTGRES_PASSWORD=drill -e POSTGRES_DB=pagos postgres:17-alpine >/dev/null
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT
for i in $(seq 1 60); do docker exec "$NAME" pg_isready -U pagos >/dev/null 2>&1 && break; sleep 1; done
sleep 2
docker exec -i "$NAME" pg_restore -U pagos -d pagos --no-owner --exit-on-error < "$DUMP"

echo "3) Cotejo de saldos"
"${COMPOSE[@]}" exec -T db psql -U pagos -d pagos -q -f - < deploy/staging/balances.sql > "$SCRATCH/origen.txt"
docker exec -i "$NAME" psql -U pagos -d pagos -q -f - < deploy/staging/balances.sql > "$SCRATCH/restaurada.txt"
echo "   filas origen: $(wc -l < "$SCRATCH/origen.txt") · filas restaurada: $(wc -l < "$SCRATCH/restaurada.txt")"
echo "   ventas: $(grep -c '^venta|' "$SCRATCH/origen.txt") · saldo total por cobrar: $(awk -F'|' '$1=="venta" && $7>0 {s+=$7} END {printf "%.2f MXN", s/100}' "$SCRATCH/origen.txt")"
if diff -u "$SCRATCH/origen.txt" "$SCRATCH/restaurada.txt" > "$SCRATCH/diff.txt"; then
  echo "   RESULTADO: COINCIDEN (huella sha256 $(sha256sum < "$SCRATCH/origen.txt" | cut -c1-16))"
else
  echo "   RESULTADO: DIFERENCIAS — ver $SCRATCH/diff.txt"; exit 1
fi
