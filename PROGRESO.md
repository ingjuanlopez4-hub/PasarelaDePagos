# PROGRESO · Cobros y apartados (piloto)

Última actualización: 2026-11-30 (re-verificación en worktree aislado, ver «Reanudación») · Proveedor activo: **simulador local** (`PAYMENT_PROVIDER=simulator`)

> **Activación de cobros reales: NO autorizada.** El código bloquea claves `sk_live_`/`rk_live_` salvo que `LIVE_PAYMENTS_AUTHORIZED=true`, y esa variable solo la habilita el titular.

## Estado por módulo

| # | Módulo | Estado | Evidencia principal |
|---|---|---|---|
| 0 | Viabilidad (sandbox del proveedor) | **ABIERTO · bloqueado por credencial** | `npm run stripe:probe` → `BLOQUEO: falta STRIPE_SECRET_KEY de prueba` (exit 2). Adaptador Stripe y sondeo listos. |
| 1 | Base técnica | Cerrado (local) | Migraciones, `.env.example`, `docker-compose.yml`, semilla de 2 comercios, CI (`.github/workflows/ci.yml`), build/tipos/lint/pruebas en verde |
| 2 | Comercios y permisos | Cerrado (local) · integración Stripe pendiente de M0 | Pruebas M2 + E2E «alta de comercio nuevo» y «otro comercio no ve ventas ajenas» |
| 3 | Ventas y apartados | Cerrado | 17 reglas puras + persistencia + vencimiento; E2E de validación y simulación |
| 4 | Enlace y caja móvil | Cerrado (local) | Doble toque, dos pestañas, respuesta perdida, revocado, pagada; E2E en Pixel 7 emulado |
| 5 | Confirmación y movimientos | Cerrado (local) | Evento repetido ×2, orden invertido, eventos distintos del mismo pago, worker caído a mitad → 1 abono |
| 6 | Tarjetas | Lógica cerrada · **cierre de integración pendiente de M0** | Débito/crédito, rechazo, 3DS, abandono, navegador cerrado (simulador) |
| 7 | SPEI y conciliación | Lógica cerrada · **cierre de integración pendiente de M0** | Exacto, inferior, excedente, tardía, evento omitido, 2 ventas mismo monto |
| 8 | Operación del negocio | Cerrado (local) | Devolución repetida = 1 operación; reducción de precio; cancelación con destino de fondos; CSV cuadra |
| 9 | Piloto y salida | Cerrado en entorno de pruebas · **cobros reales NO autorizados** | Staging HTTPS (Docker+Caddy), 11/11 E2E móviles con 2 comercios, ensayo worker caído, respaldo→restauración aislada→COINCIDEN, invariantes 0 |

«Cerrado (local)» = verificado con base real de pruebas y simulador. **Una simulación demuestra lógica local; el cierre de integración exige evidencia del proveedor** (pendiente de M0).

## Módulo 0 · Viabilidad

**Qué se probó:** nada contra Stripe — no hay credenciales de prueba en este equipo (`env | grep STRIPE` vacío; Stripe CLI no instalada). No se buscaron ni reutilizaron claves de otros proyectos.

**Qué quedó listo para retomarlo:**
- `src/provider/stripe.ts`: Accounts v2 (`dashboard: full`, `fees_collector/losses_collector: stripe`, capacidades `card_payments` y `mx_bank_transfer_payments`), cargos directos con `Stripe-Account`, Checkout alojado (`allowed_payment_method_types: ['card']`, API `2026-11-18`), SPEI por `customer_balance` + `mx_bank_transfer` con **un Customer por venta → una CLABE por venta**, reembolsos, disputas, comisión vía `balance_transaction`, simulación SPEI con `testHelpers.customers.fundCashBalance`.
- `scripts/stripe-probe.ts`: crea cuenta conectada MX, imprime enlace de alta y, con `--account`, prueba ambos rieles e imprime IDs redactados + comisión.

**Qué lo desbloquea:** una clave de **sandbox** (`rk_test_…` restringida, preferida, o `sk_test_…`) en `.env.local` y un secreto de webhook de Connect (`whsec_…`). Pasos: ver README § «Sandbox de Stripe».

**Decisión de proveedor (provisional):** Stripe Connect, cargos directos, Checkout alojado, SPEI por saldo de cliente. Pendiente de confirmar en sandbox:
1. Que `mx_bank_transfer_payments` se active en cuentas v2 MX con `dashboard: full` y funcione con cargos directos.
2. Que Accounts v2 emita `account.updated` (v1) o solo eventos *thin* `v2.core.account[...]`; mientras, la conciliación consulta cuentas no habilitadas cada ciclo.
3. Reembolso de pagos SPEI: Stripe los devuelve al saldo del cliente; el envío al banco del cliente requiere un flujo adicional (la app lo deja como incidencia).
4. Costos: el simulador usa **tarifas provisionales** (tarjeta 3.6 % + $3 + IVA; SPEI 0.7 % + IVA). Validar contra contrato: titular de cada cobro, comisiones, plazos de depósito, devoluciones, contracargos y límites.

## Módulo 9 · Piloto y salida (evidencia, 2026-11-30 UTC)

| Criterio | Comando | Resultado |
|---|---|---|
| Despliegue en pruebas con HTTPS | `docker compose -f deploy/staging/docker-compose.yml --env-file deploy/staging/staging.env up -d --build` | db, migrate, app, worker, proxy Caddy (`tls internal`) en `https://localhost:8443`. `curl -sk /login` → 200; cabeceras `Strict-Transport-Security`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`; HTTP plano al puerto TLS → 400 |
| Monitoreo de eventos pendientes | `curl -sk https://localhost:8443/api/health` | `{"status":"ok","events_pending":0,"events_stuck":0,"jobs_failing":0,...}` |
| Recorrido completo desde móvil con dos comercios | `STAGING_URL=https://localhost:8443 npx playwright test` | **11 passed** (Pixel 7 emulado, Chrome): aceptación completa ($1,200 débito → $1,000 SPEI en verificación → $2,600 crédito → 3 comprobantes, saldo 0, 4.º intento cerrado), venta de contado, 2 pestañas, 3DS, revocado, validaciones, aislamiento Roble/Forja, alta pendiente/restringida/habilitada, devolución + CSV, pausa, excedente SPEI |
| Ensayo de conciliación con worker caído | `STAGING_URL=… OPS=1 npx playwright test tests/e2e/ops.spec.ts` | **1 passed**: worker detenido, el cliente paga y cierra el navegador (saldo sigue $2,300), worker reiniciado → saldo $0, 1 abono, `events_pending=0` |
| Restaurar respaldo en entorno aislado y cotejar saldos | `deploy/staging/backup-restore-drill.sh` | dump 79,448 bytes; restaurado en contenedor `--network none`; 20 filas de huella (12 ventas, por cobrar $16,000.00): **COINCIDEN** |
| Invariantes contables | `psql … -f deploy/staging/invariants.sql` | **0 violaciones** (también como prueba de regresión en `flows.test.ts`) |
| Incidencias registradas en staging | consulta a `incidents` | 1 abierta: excedente SPEI $250.00 (creado a propósito por el E2E «Portón», con referencia `PORTON-EXTRA`) |
| Guía de caja y pausa de enlaces | `docs/GUIA_CAJA.md`, `docs/OPERACION.md` | Pausa verificada por E2E «pausar enlaces bloquea cobros y se reanuda» |
| Autorización para cobros reales | — | **Pendiente del titular.** No se activó nada. |

## Matriz de resultados

| Criterio del plan | Local (base real + simulador) | Proveedor (sandbox Stripe) | Producción |
|---|---|---|---|
| M0 cuenta conectada, tarjeta y SPEI MXN, confirmación asíncrona, cuenta receptora | Simulador equivalente ✓ | **Pendiente (sin credencial)** | — |
| M1 clon limpio → app + base, 2 comercios, build y pruebas | ✓ | n/a | — |
| M2 cuentas habilitada/pendiente/restringida; aislamiento entre comercios | ✓ (unit + E2E) | Pendiente | — |
| M3 total, % con fracción de centavo, fijo, anticipo inválido, última cuota menor, vencimiento | ✓ | n/a | — |
| M4 teléfono, doble toque, 2 pestañas, revocado, pagada, estado tras volver | ✓ (E2E móvil) | Pendiente | — |
| M5 evento repetido, 2 eventos del mismo pago, orden alterado, reinicio del worker | ✓ | Pendiente | — |
| M6 débito, crédito, 3DS, rechazo, abandono, navegador cerrado | ✓ (simulador) | **Pendiente** | — |
| M7 exacto, inferior, excedente, tardío, evento omitido, 2 ventas mismo monto | ✓ (simulador) | **Pendiente** | — |
| M8 CSV cuadra, devolución repetida = 1, cancelación con destino | ✓ | Pendiente | — |
| M9 HTTPS, monitoreo, restauración, recorrido con 2 comercios | ✓ (staging local) | — | **No autorizado** |
| Aceptación del piloto (incl. SPEI duplicado y tarjeta omitida) | ✓ | Pendiente | — |

## Dependencias externas pendientes

1. **Clave de sandbox de Stripe** (`rk_test_…`) y secreto de webhook de Connect → cierra M0 y la integración de M2/M4–M8.
2. Confirmar en sandbox: `mx_bank_transfer_payments` en cuentas v2 MX con cargos directos; eventos de cuenta v2 (thin) vs `account.updated`; flujo de devolución SPEI al banco del cliente.
3. Contrato y tarifas reales del proveedor (las del simulador son provisionales).
4. Dominio público con HTTPS para un piloto con clientes reales (staging actual usa CA interna en `localhost`).
5. Un recorrido en teléfono físico (hecho en emulación Pixel 7).
6. **Autorización del titular** para habilitar cobros reales.

## Reanudación 2026-11-30 · re-verificación desde clon limpio

**Contexto:** al reanudar, otra sesión de Claude Code estaba editando el árbol principal (`main`, cambios sin commit de control de acceso: baja de integrantes, límite de intentos de inicio de sesión, cambio de contraseña, bitácora; `migrations/002_access_control.sql`, `tests/*/access.*`). Para no pisar su trabajo ni su base, esta verificación corrió en un **worktree aislado** (`../PAGOS-verif`, rama `verificacion/reanudacion`, desde `01a4c3e`) con bases propias `pagos_verif`, `pagos_verif_test`, `pagos_verif_e2e` y puertos 3300/3310. **El trabajo de control de acceso no está verificado aquí**; se revisa cuando esa sesión lo entregue.

Evidencia **local (base real + simulador)**, ejecutada de nuevo; nada de esto es evidencia del proveedor:

| Criterio | Comando | Resultado |
|---|---|---|
| M1 clon limpio → app + base, 2 comercios | `npm ci` · `npm run db:migrate` · `npm run db:seed` | 405 paquetes; `001_base.sql` aplicada; El Roble y La Forja con 2 usuarios cada uno |
| M1 tipos, lint, pruebas, compilación | `npm run typecheck` · `npm run lint` · `npx vitest run` · `npm run build` | OK · OK · **45/45** · build OK |
| M2–M9 recorrido móvil (Pixel 7) | `E2E_PORT=3310 E2E_DATABASE_URL=…/pagos_verif_e2e npx playwright test tests/e2e/pilot.spec.ts` | **11/11** |
| Aceptación: cotejo en base | consulta a `sale_balances` + `money_movements` | «Puerta de pino»: débito 1,200 + SPEI 1,000 + crédito 2,600 → 3 abonos, 3 comprobantes, saldo 0, en verificación 0. «Puerta contado»: 1 abono, 1 comprobante |
| Aceptación: SPEI duplicado + tarjeta omitida → conciliación | `npx vitest run tests/unit/flows.test.ts -t "aceptación"` | 3/3 |
| Restauración aislada con 2 comercios | `pg_dump` de `pagos_verif_e2e` → `postgres:17-alpine --network none` → `deploy/staging/balances.sql` en ambos | dump 78,369 bytes; 19/19 filas **COINCIDEN** (2 comercios, 7 comprobantes, 1 devolución, 1 incidencia de excedente abierta, 29 eventos, 0 pendientes) |
| Invariantes contables | `deploy/staging/invariants.sql` en origen y restaurada | 0 violaciones |
| Ensayo con worker caído en staging HTTPS | — | **No se repitió** (habría compartido el staging con la otra sesión). Vigente la evidencia del 2026-11-30 arriba; la recuperación del evento omitido sí se repitió en la prueba de aceptación |

**Defecto encontrado y corregido:** `tests/e2e/global-setup.ts` creaba siempre `pagos_e2e` sin importar `E2E_DATABASE_URL`. Con otra base, el E2E fallaba con `database "pagos_verif_e2e" does not exist` (reproducido al borrar la base). Causa: nombre fijo en el código. Corrección: el nombre se toma de la URL y debe terminar en `_e2e`. Repetido tras borrar la base: se crea y pasan 11/11.

**M0 sigue bloqueado:** `STRIPE_SECRET_KEY` y `STRIPE_WEBHOOK_SECRET` vacías; Stripe CLI no instalada; el conector de Stripe requiere autenticación del titular. No se buscaron claves en otros lugares.

## Siguiente acción

Con la clave de sandbox: `npm run stripe:probe`, completar el alta de prueba, `npm run stripe:probe -- --account acct_…`, configurar el webhook de Connect y repetir `npm test` + E2E con `PAYMENT_PROVIDER=stripe` sobre el entorno de pruebas. Registrar IDs redactados aquí y cerrar M0/M6/M7.

## Decisiones

- **Confirmación por consulta autoritativa** (fetch-on-notify): todo evento o retorno dispara `syncAttempt`, que consulta el estado del proveedor y aplica idempotentemente. Es inmune al orden y a duplicados; la conciliación usa la misma función. Una redirección de éxito nunca confirma fondos.
- **Deduplicación doble:** evento por `(proveedor, id de evento)`; operación económica por `(proveedor, tipo, id de pago/reembolso/disputa)`.
- **Un intento activo por venta** (índice único parcial). Mismo método e importe → mismo intento (pestañas/doble toque). Cambio de método → se cierra el anterior en el proveedor; si ya estaba pagado se registra.
- **Clave idempotente por intento** creada antes de llamar al proveedor; si la respuesta se pierde, el reintento reusa la clave (prueba con fallo inyectado).
- **Saldo en una sola vista SQL** (`sale_balances`): total vigente − aplicado + reversiones aplicadas. Importes originales intactos; ajustes con motivo, actor y fecha.
- **Mínimo del proveedor ($10 MXN):** ningún abono deja saldo residual entre $0.01 y $9.99.
- **Porcentaje del anticipo** redondeado una sola vez (medio hacia arriba) y mostrado antes de crear la venta.
- **Devoluciones** consumen primero excedente no aplicado y luego lo aplicado; con «reducir precio» generan el ajuste comercial correspondiente.
- **Disputa perdida** revierte lo aplicado (saldo vuelve a exigirse); ganada se cierra sin efecto.
- Commits: los módulos 1–8 se construyeron como un incremento integrado (dependencias cruzadas); punto de recuperación: tag `modulos-1-8`. M9: tag `modulo-9`.

## Defectos encontrados y corregidos (con prueba que los detecta)

| Defecto | Detectado por | Causa | Prueba conservada |
|---|---|---|---|
| Saldo posterior del comprobante ignoraba su propio abono ($4,800 en vez de $3,600) | E2E aceptación | Corte por `Date` de JS (pierde microsegundos) | `flows.test.ts` › escenario base (saldos posteriores 3,600/2,600/0) + E2E |
| Venta de otro comercio respondía 500 en vez de 404 | E2E permisos | La página no traducía `not_found` | E2E «otro comercio no ve ventas ajenas» |
| Tras un error de validación se borraba lo capturado | E2E validación | React 19 reinicia formularios tras la acción | E2E «validación: anticipo inválido…» |
| Aviso duplicado «saldo no cambió» tras rechazo | E2E dos pestañas | Dos condiciones solapadas | E2E «dos pestañas…» |
| `payment_method_types` no existe en SDK v23 | `tsc` | API `2026-11-18` usa `allowed_payment_method_types` | typecheck en CI |

## Defectos o limitaciones pendientes

- M0 bloqueado (credencial). M6/M7 sin evidencia de proveedor.
- Reserva física de inventario: fuera de alcance (plan).
- Ingreso multi-comercio por usuario: un usuario pertenece a un comercio en el piloto.
- Devolución de saldo SPEI del cliente a su banco: manual (incidencia con nota) hasta validar flujo en sandbox.
- Prueba en teléfono físico: hecha en Chrome con emulación Pixel 7; falta un recorrido en dispositivo real (requiere a una persona).
