# Operación del piloto

## Pausar enlaces (procedimiento de emergencia)
Úsalo ante sospecha de fraude, error de precios, problema con la pasarela o incidente de seguridad.

1. Propietario → **Cuenta** → **Pausar todos los enlaces**. Efecto inmediato: ningún enlace del comercio crea intentos nuevos (el cliente ve «El comercio pausó temporalmente los cobros»).
2. Los pagos ya iniciados en la pasarela **se siguen registrando** (no se pierde dinero recibido).
3. Para un solo enlace: venta → **Desactivar enlace**.
4. Pausa global de la plataforma (operador): `UPDATE merchants SET links_paused = true;` y registrar en bitácora; o detener el contenedor `app` (el worker sigue registrando eventos ya persistidos).
5. Reanudar: **Reanudar cobros**. Verificar `/api/health` = `ok`.

## Monitoreo
- `GET /api/health` (sin datos personales): `events_pending`, `events_stuck` (>5 min sin procesar), `jobs_failing` (≥5 intentos), `attempts_active`, `incidents_open`, `last_reconcile`. HTTP 503 = degradado.
- Revisar diariamente **Incidencias** de cada comercio.
- Logs: `docker compose … logs -f worker app`.

## Conciliación
- Automática cada `RECONCILE_EVERY_S` (30 s en staging): consulta intentos pendientes en el proveedor (recupera eventos perdidos), vence intentos y ventas, revisa saldos SPEI por CLABE, completa comisiones, reintenta devoluciones pendientes y reencola eventos sin procesar.
- Si el worker cae: al reiniciar procesa lo pendiente; los trabajos tomados por un proceso caído se liberan tras `JOB_LOCK_TIMEOUT_S` (300 s).
- Verificación contable: `psql … -f deploy/staging/invariants.sql` debe devolver 0 filas.

## Respaldo y restauración
- Respaldo: `docker compose … exec -T db pg_dump -U pagos -d pagos -Fc > backups/<fecha>.dump` (programar diario; guardar fuera del servidor y cifrado).
- Ensayo completo: `deploy/staging/backup-restore-drill.sh` (respaldo → restauración en contenedor sin red → cotejo de huella contable). Debe terminar en `COINCIDEN`.
- Tras restaurar en producción: ejecutar conciliación antes de reabrir enlaces; los eventos posteriores al respaldo se recuperan consultando al proveedor.

## Activación de cobros reales (requiere autorización del titular)
No ejecutar sin autorización escrita. Checklist previa:
1. Módulo 0 cerrado con evidencia de sandbox (ambos rieles, webhook de Connect, comisiones).
2. Contrato revisado: titular de cada cobro, comisiones, plazos, devoluciones, contracargos, límites.
3. Dominio con HTTPS público; webhook live configurado; secretos en gestor de secretos.
4. Clave live **restringida** (`rk_live_…`), `PAYMENT_PROVIDER=stripe`, `LIVE_PAYMENTS_AUTHORIZED=true`.
5. Respaldo programado y ensayo de restauración reciente.
