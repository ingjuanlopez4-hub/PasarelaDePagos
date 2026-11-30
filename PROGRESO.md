# PROGRESO · Cobros y apartados (piloto)

Última actualización: 2026-11-29 · Rama `main` · Proveedor activo: **simulador local** (`PAYMENT_PROVIDER=simulator`)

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
| 9 | Piloto y salida | En curso | ver sección M9 |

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
- Commits: los módulos 1–8 se construyeron como un incremento integrado (dependencias cruzadas); el punto de recuperación es el commit `módulos 1-8`. Desde M9, un commit por módulo.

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
