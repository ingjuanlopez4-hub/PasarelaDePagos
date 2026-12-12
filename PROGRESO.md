# PROGRESO · Cobros y apartados (piloto)

Última actualización: 2026-12-12 (UTC, sondeo de sandbox Stripe) · Rama `main` · Proveedor activo: **simulador local** (`PAYMENT_PROVIDER=simulator`)

> **Activación de cobros reales: NO autorizada.** El código bloquea claves `sk_live_`/`rk_live_` salvo que `LIVE_PAYMENTS_AUTHORIZED=true`, y esa variable solo la habilita el titular.

## Estado por módulo

| # | Módulo | Estado | Evidencia principal |
|---|---|---|---|
| 0 | Viabilidad (sandbox del proveedor) | **ABIERTO · rieles probados en sandbox; falta alta completa y recorrido de la app con webhook** | 2026-12-02: cuenta conectada MX v2 creada; tarjeta débito $1,200 y SPEI $1,000 cobrados como cargo directo; eventos emitidos en la cuenta conectada; comisiones reales leídas. Ver «Módulo 0 · Evidencia de sandbox». |
| 1 | Base técnica | Cerrado (local) | Migraciones, `.env.example`, `docker-compose.yml`, semilla de 2 comercios, CI (`.github/workflows/ci.yml`), build/tipos/lint/pruebas en verde |
| 2 | Comercios y permisos | Cerrado (local) · integración Stripe pendiente de M0 | Pruebas M2 + E2E «alta de comercio nuevo» y «otro comercio no ve ventas ajenas» |
| 3 | Ventas y apartados | Cerrado | 17 reglas puras + persistencia + vencimiento; E2E de validación y simulación |
| 4 | Enlace y caja móvil | Cerrado (local) | Doble toque, dos pestañas, respuesta perdida, revocado, pagada; E2E en Pixel 7 emulado |
| 5 | Confirmación y movimientos | Cerrado (local) | Evento repetido ×2, orden invertido, eventos distintos del mismo pago, worker caído a mitad → 1 abono |
| 6 | Tarjetas | Lógica cerrada · **cierre de integración pendiente de M0** | Débito/crédito, rechazo, 3DS, abandono, navegador cerrado (simulador) |
| 7 | SPEI y conciliación | Lógica cerrada · **cierre de integración pendiente de M0** | Exacto, inferior, excedente, tardía, evento omitido, 2 ventas mismo monto |
| 8 | Operación del negocio | Cerrado (local) | Devolución repetida = 1 operación; reducción de precio; cancelación con destino de fondos; CSV cuadra |
| 2+ | Control de acceso (incremento posterior) | Cerrado (local y staging) | 8 pruebas de integración (`tests/unit/access.test.ts`) + 3 E2E (`tests/e2e/access.spec.ts`) en local y staging HTTPS |
| 2++ | Enlaces de acceso: invitación y restablecimiento (incremento posterior) | Cerrado (local y staging) | 8 pruebas de integración (`tests/unit/access-links.test.ts`) + 2 E2E nuevos y 1 adaptado; staging 16/16 dos veces |
| 8+ | Cobranza de apartados (incremento posterior) | Cerrado (local y staging) | `collections.test.ts` (6) + `simulator.test.ts` (2) + 2 E2E; staging 18/18 tres veces |
| 8++ | Corte del día (incremento posterior) | Cerrado (local y staging) | `daily-close.test.ts` (3) + 2 E2E (`close.spec.ts`); staging 20/20 dos veces; cuadre contra SQL en staging |
| 9 | Piloto y salida | Cerrado en entorno de pruebas · **cobros reales NO autorizados** | Staging HTTPS (Docker+Caddy), 11/11 E2E móviles con 2 comercios, ensayo worker caído, respaldo→restauración aislada→COINCIDEN, invariantes 0 |

«Cerrado (local)» = verificado con base real de pruebas y simulador. **Una simulación demuestra lógica local; el cierre de integración exige evidencia del proveedor** (pendiente de M0).

## Módulo 0 · Evidencia de sandbox (2026-12-02 UTC)

Sandbox de Stripe del titular (`acct_1UiI…ZbR`), clave `sk_test_` en `.env.local` (no versionado), API `2026-11-18.endive`, SDK `stripe` 23.2.0. Cuenta conectada de prueba `acct_…sWwV` (`dashboard: full`, `fees_collector`/`losses_collector: stripe`, MX, MXN). **Evidencia del proveedor, no de producción.**

| Criterio M0 | Comando / consulta | Resultado |
|---|---|---|
| Comercio conectado | `npm run stripe:probe` | Cuenta v2 creada y enlace de alta alojado (`connect.stripe.com/setup/…`) |
| Tarjeta MXN, cargo directo | `npm run stripe:probe -- --account acct_…sWwV` → pago en Checkout alojado con 4000 0566 5566 5556 | Sesión `cs_…QzSY` `complete/paid` $1,200.00; cargo `ch_…MXh9` `succeeded`, Visa **débito** (emisor US), sin `on_behalf_of` ni `transfer_data` (cargo directo en la cuenta del comercio) |
| SPEI MXN, una CLABE por venta | mismo sondeo (`customer_balance` + `mx_bank_transfer`, fondeo con `testHelpers.customers.fundCashBalance`) | CLABE emitida (…2465, CITI MEXICO); PaymentIntent `pi_…bP7k` `requires_action` → `succeeded` al fondear $1,000.00 |
| Confirmación asíncrona | `GET /v1/events` con `Stripe-Account` | En la cuenta conectada: `checkout.session.completed`, `payment_intent.succeeded`, `charge.succeeded`, `customer_cash_balance_transaction.created` ×2, `charge.updated` (comisión, ~3 s después) |
| Cuenta receptora identificada | campo `account` de cada evento | `acct_…sWwV` en todos los eventos |
| Comisión SPEI | `balance_transaction` | **$8.12 sobre $1,000 = 0.7 % + IVA**: igual a la tarifa provisional del simulador |
| Comisión tarjeta | `balance_transaction.fee_details` | `stripe_fee` $52.20 + `tax` $8.35 = $60.55 sobre $1,200; neto $1,139.45; disponible el 2026-12-09. $52.20 = 4.1 % + $3: el simulador usa 3.6 % + $3; la diferencia de 0.5 % coincide con la tarjeta de prueba emitida en EE. UU. (inferencia por aritmética; **validar con tarjeta MX y contrato**) |

**Dudas abiertas resueltas:** (2) las cuentas v2 **sí emiten `account.updated` v1** y `capability.updated` en la cuenta conectada.

**Hallazgos:**
- Ambas capacidades (`card_payments`, `mx_bank_transfer_payments`) se solicitaron y aparecen **`restricted` (`requirements_past_due`)** porque el alta alojada no llegó a enviarse (`details_submitted: false`, dos intentos). Aun así el sandbox procesó tarjeta y SPEI: no tomarlo como comportamiento de producción. Duda (1) **parcialmente** resuelta: la capacidad SPEI existe y se puede solicitar en cuentas v2 MX con `dashboard: full`; falta verla `active`.
- Primera clave restringida: `Permission denied… Accounts v2` primero porque el sandbox no era plataforma Connect (`non_connect_platform_accounts_v2_access_blocked`) y después porque el editor no concedió escritura en Accounts v2. Se usó `sk_test_` del sandbox.
- Cuenta huérfana `acct_…FXdSg` creada por un sondeo que falló en el enlace de alta (defecto siguiente).

**Defecto corregido (solo visible contra el proveedor):** `accountLinks.create` enviaba `use_case.account_onboarding.configurations`, campo que no existe en la API `2026-11-18` (`Unknown field`). Un `as any` ocultaba el error de tipos y el simulador no podía detectarlo. Se quitó el campo y el `as any` en `src/provider/stripe.ts` y `scripts/stripe-probe.ts`; ahora `tsc` valida esos parámetros.

**Alta alojada (4 intentos, sin éxito):** con enlaces nuevos cada vez (`collection_options.fields: eventually_due`), incluso en ventana privada de Firefox, la cuenta no recibió **ningún** dato: 0 eventos en la cuenta conectada tras cada intento, 24 requisitos `past_due` con `awaiting_action_from: user` (incluye `representative.verification.proof_of_liveness`), `details_submitted: false`. La plataforma **no puede** completar los datos por API: `forbidden … the Account was onboarded via an Account Link` (correcto para `dashboard: full`). Siguiente intento: capturas de cada pantalla del alta para ubicar dónde se pierde (hipótesis: primera pantalla de correo/inicio de sesión de Stripe).

**Falta para cerrar M0/M6/M7:** alta completa (capacidades `active`), recorrido de la app con `PAYMENT_PROVIDER=stripe` + `stripe listen --events-from @accounts` (el webhook real llega a `/api/webhooks/provider`), escenarios de rechazo/3DS/abandono y SPEI inferior/excedente contra el sandbox.

## Módulo 0 · Viabilidad

 **Estado inicial histórico (superado en diciembre):** nada contra Stripe — no hay credenciales de prueba en este equipo (`env | grep STRIPE` vacío; Stripe CLI no instalada). No se buscaron ni reutilizaron claves de otros proyectos.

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

## Incremento posterior · Corte del día (2026-12-02 UTC)

Antes de empezar se unió a `main` la rama `verificacion/reanudacion` (merge `70f93fe`; conflicto solo en la línea de fecha de PROGRESO.md) y se re-verificó `main`: typecheck, lint y `npm test` 69/69.

| Comportamiento | Evidencia |
|---|---|
| Página **Corte** (`/app/corte?fecha=AAAA-MM-DD`, propietario y vendedor): movimientos confirmados del día local del comercio, por método (débito, crédito, SPEI; «tarjeta sin tipo» solo si existe) con abonos, bruto, comisión y neto | `daily-close.test.ts` › desglose exacto ($1,200 débito; $3,500 crédito; $1,000 SPEI) + E2E |
| Por vendedor (quien creó la venta), ordenado por importe; la suma de vendedores y de canales = bruto del día | `daily-close.test.ts` |
| Devoluciones y disputas del día restan; totales **idénticos** a `merchantSummary` del mismo día y a la suma de la columna neto del CSV | `daily-close.test.ts` (devolución de $200 con reducción de precio) |
| Día local, no UTC (23:30 del 29 en CDMX va al 29); aislado por comercio; fecha inválida (`2026-02-30`, `29/11/2026`, inyección) → `invalid_date` y la página muestra hoy con aviso | `daily-close.test.ts` + E2E |
| Navegación de días, imprimir, CSV del día solo para propietario | E2E `close.spec.ts` (vendedora no ve exportar; Roble no ve cobros de La Forja) |
| Cuadre en staging con datos acumulados | script en el contenedor: El Roble 24 abonos $61,200.00, La Forja 19 abonos $18,300.00 = consulta SQL directa a `money_movements`; canales suman el bruto; neto = resumen |

**Defecto encontrado y corregido (en la prueba):** la 2.ª corrida en staging falló porque ventas «Reja corte…» de la corrida anterior también coincidían con el enlace «Corte» del menú (modo estricto de Playwright). Ahora la prueba usa coincidencia exacta; staging verde dos veces seguidas.

Verificación: typecheck y lint limpios · `npm test` **72 passed** · build ok · E2E local **20 passed** · staging HTTPS **20 passed** ×2 · `ops.spec.ts` **1 passed** · invariantes **0** · `/api/health` `ok`.

## Incremento posterior · Cobranza de apartados (2026-11-30 UTC)

| Comportamiento | Evidencia |
|---|---|
| Tarjeta «Cobranza de apartados»: apartados con saldo, por vencer (7 días) y vencidos con saldo; aislada por comercio | `collections.test.ts` › resumen exacto + E2E «un apartado que vence en 5 días…» |
| Filtros nuevos «Apartados por vencer» (ordenado por fecha límite) y «Vencidas con saldo»; fecha límite visible en la lista | `collections.test.ts` + E2E |
| Recordatorio por WhatsApp con abonado, saldo, mínimo exacto de la caja (misma `paymentWindow` que valida el servidor), última cuota, fecha límite local y enlace; no se ofrece si la venta está liquidada, vencida, cancelada o en pausa | 4 pruebas puras + 2 E2E |

**Defectos encontrados y corregidos en este incremento:**
1. **Filtro por fechas del panel en UTC** (`listSales` comparaba `created_at >= 'AAAA-MM-DD'::date` en la zona de la sesión): una venta de las 23:00 del 29 en CDMX aparecía el 30. Ahora usa el día local del comercio, como ya lo hacía la exportación.
2. **Filtro por estado en memoria tras `LIMIT 500`**: con más de 500 ventas se perdían filas que sí cumplían el filtro. Ahora es SQL.
3. **CLABE del simulador repetida**: se derivaba de los primeros caracteres del id (`cus_sim_…`, constantes) y solo variaban 3 dígitos: 2,000 clientes → 861 CLABEs. En staging la transferencia del E2E «SPEI excedente» se abonó a otra venta (la 16) y el E2E falló de forma intermitente. Ahora: 11 dígitos de sha256 del id, verificación de unicidad al crear, y el banco simulado **rechaza** una CLABE ambigua en vez de elegir una. No afecta a Stripe (emite CLABEs únicas), pero el simulador fabricaba fallos falsos.
   - La app manejó correctamente el abono mal dirigido: quedó como incidencia «excedente» de $1,500.00 en la venta 16, sin aplicarse ni perderse. Restos de datos de prueba en staging: venta 29 con intento SPEI pendiente y esa incidencia abierta.

Verificación: typecheck y lint limpios · `npm test` **69 passed** · build ok · E2E local **18 passed** · staging HTTPS **18 passed** ×3 · `ops.spec.ts` **1 passed** · invariantes **0** · `/api/health` `ok`.

## Incremento posterior · Enlaces de acceso (2026-11-30 UTC)

Motivo: el propietario escribía la contraseña inicial del vendedor (y la conocía) y no había forma de recuperar una contraseña olvidada. Se resolvió sin servicio de correo, con enlaces de un solo uso que se envían por WhatsApp, igual que los enlaces de pago.

| Comportamiento | Evidencia |
|---|---|
| Invitación: el integrante se crea sin contraseña, no puede entrar hasta canjear; el canje define su contraseña e inicia sesión; el enlace no se reusa | `access-links.test.ts` + E2E «el propietario da de baja…» (ahora entra por invitación) |
| Token de 256 bits; en base solo su sha256 | `access-links.test.ts` (el token en claro no existe en `access_links`) |
| Restablecimiento: cierra sesiones previas, levanta el bloqueo por intentos, la contraseña anterior deja de servir | `access-links.test.ts` + E2E «olvidó su contraseña…» (teléfono anterior → /login) |
| Vigencia: invitación 72 h, restablecimiento 24 h; emitir otro anula el anterior; la baja lo anula aunque se reactive | `access-links.test.ts` |
| Dos canjes simultáneos: solo uno gana (`FOR UPDATE`) y la contraseña vigente es la del ganador | `access-links.test.ts`, repetido 3× |
| Límites: solo propietario, no para sí mismo, no a otro comercio; token inventado → «Enlace no válido» sin datos | `access-links.test.ts` + E2E |
| Operador (propietario único): `scripts/reset-link.ts`, bitácora «Sistema · emitido por el operador» | `access-links.test.ts`; script ejecutado en el contenedor de staging (correo inexistente → exit 1) y el enlace emitido se invalidó después |

Verificación: typecheck y lint limpios · `npm test` **61 passed** · build ok · E2E local **16 passed** · staging HTTPS **16 passed** ×2 · `ops.spec.ts` **1 passed** · invariantes **0** · `/api/health` `ok` · migración `003_access_links.sql` aplicada sobre datos existentes.

## Incremento posterior · Control de acceso (2026-11-30 UTC)

Motivo: con M0 bloqueado por la credencial, se cubrieron huecos de acceso necesarios para un piloto con comercios reales sobre HTTPS público.

| Comportamiento | Evidencia |
|---|---|
| Límite de intentos: 5 fallos por correo / 30 por IP en 15 min → 429; no revela si el correo existe; un acceso correcto limpia los fallos | `access.test.ts` (3 casos) + E2E «tras 5 contraseñas incorrectas…» |
| IP real detrás de Caddy | En staging `login_failures` registró `ip:172.20.0.1` (cliente visto por el proxy), no la IP del contenedor |
| Baja de integrante: cierra sesiones al instante, impide entrar, conserva ventas; reactivación | `access.test.ts` + E2E móvil «el propietario da de baja a un vendedor…» |
| Reglas: solo propietario, nadie se da de baja a sí mismo, siempre ≥1 propietario activo (también con dos bajas simultáneas: bloqueo `FOR UPDATE` del comercio), sin alcance a otro comercio | `access.test.ts` (carrera repetida 3×: exactamente una baja se aplica; la otra se rechaza porque quien la pide ya no es propietario activo) |
| Cambio de contraseña: exige la actual, cierra las otras sesiones y conserva la actual | `access.test.ts` |
| Bitácora del propietario: aislada por comercio, filtro por origen, liga a la venta, paginación por cursor sin repetir filas; vendedor → 404 | `access.test.ts` + 2 E2E |
| Migración aditiva `002_access_control.sql` sobre datos existentes | Aplicada en staging sin reinicio de base |

Verificación: `npm run typecheck && npm run lint` limpios · `npm test` **53 passed** · `npm run build` ok · `npx playwright test` **14 passed** (local) · `STAGING_URL=https://localhost:8443 npx playwright test` **14 passed** dos veces seguidas · `OPS=1 … ops.spec.ts` **1 passed** · `invariants.sql` **0 violaciones** · `/api/health` `ok`.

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

1. ~~Clave de sandbox de Stripe~~ (puesta el 2026-12-02). Pendiente: **completar el alta alojada** de la cuenta conectada de prueba y correr la app contra el sandbox con webhook.
2. Confirmar en sandbox: `mx_bank_transfer_payments` en cuentas v2 MX con cargos directos; eventos de cuenta v2 (thin) vs `account.updated`; flujo de devolución SPEI al banco del cliente.
3. Contrato y tarifas reales del proveedor (las del simulador son provisionales).
4. Dominio público con HTTPS para un piloto con clientes reales (staging actual usa CA interna en `localhost`).
5. Un recorrido en teléfono físico (hecho en emulación Pixel 7).
6. **Autorización del titular** para habilitar cobros reales.

## Reanudación 2026-11-30 · re-verificación desde clon limpio

**Contexto:** al reanudar, otra sesión de Claude Code estaba editando el árbol principal (`main`, cambios sin commit de control de acceso: baja de integrantes, límite de intentos de inicio de sesión, cambio de contraseña, bitácora; `migrations/002_access_control.sql`, `tests/*/access.*`). Para no pisar su trabajo ni su base, esta verificación corrió en un **worktree aislado** (`../PAGOS-verif`, rama `verificacion/reanudacion`, desde `01a4c3e`) con bases propias `pagos_verif`, `pagos_verif_test`, `pagos_verif_e2e` y puertos 3300/3310. **El trabajo de control de acceso no está verificado aquí**; se entregó y verificó después (tag `control-acceso`, ver su sección). Rama unida a `main` el 2026-12-02.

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

**Al reanudar (2026-12-02):** (1) repetir el alta de `acct_…sWwV` tomando captura de cada pantalla; (2) en paralelo, correr la app contra el sandbox (`PAYMENT_PROVIDER=stripe`, `stripe listen --events-from @accounts --forward-to localhost:3000/api/webhooks/provider`): el sandbox cobra aun con la cuenta restringida; (3) rotar la `sk_test_` al cerrar M0. Antes (histórico): con la clave de sandbox: `npm run stripe:probe`, completar el alta de prueba, `npm run stripe:probe -- --account acct_…`, configurar el webhook de Connect y repetir `npm test` + E2E con `PAYMENT_PROVIDER=stripe` sobre el entorno de pruebas. Registrar IDs redactados aquí y cerrar M0/M6/M7.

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
- Commits: los módulos 1–8 se construyeron como un incremento integrado (dependencias cruzadas); punto de recuperación: tag `modulos-1-8`. M9: tag `modulo-9`. Control de acceso: tag `control-acceso`. Enlaces de acceso: tag `enlaces-acceso`. Cobranza: tag `cobranza`. Corte del día: tag `corte-del-dia`.

## Defectos encontrados y corregidos (con prueba que los detecta)

| Defecto | Detectado por | Causa | Prueba conservada |
|---|---|---|---|
| Saldo posterior del comprobante ignoraba su propio abono ($4,800 en vez de $3,600) | E2E aceptación | Corte por `Date` de JS (pierde microsegundos) | `flows.test.ts` › escenario base (saldos posteriores 3,600/2,600/0) + E2E |
| Venta de otro comercio respondía 500 en vez de 404 | E2E permisos | La página no traducía `not_found` | E2E «otro comercio no ve ventas ajenas» |
| Tras un error de validación se borraba lo capturado | E2E validación | React 19 reinicia formularios tras la acción | E2E «validación: anticipo inválido…» |
| Panel filtraba fechas en UTC | Revisión de código | `::date` sin zona del comercio | `collections.test.ts` › «día local del comercio» |
| Filtro por estado perdía filas tras `LIMIT 500` | Revisión de código | Filtro en memoria después del límite | `collections.test.ts` › «el LIMIT ya no oculta ventas» |
| CLABE del simulador repetida → transferencia a otra venta | E2E «SPEI excedente» intermitente en staging | 3 dígitos variables en la CLABE | `simulator.test.ts` (2,000 CLABEs distintas; CLABE ambigua se rechaza) |
| E2E de devolución y de excedente SPEI fallaban al repetirse sobre staging con datos previos | 2.ª corrida de E2E en staging | Conceptos fijos («Puerta con bisagras», «Portón») colisionaban con ventas de corridas anteriores | Conceptos únicos por corrida; staging verde 2 veces seguidas |
| Aviso duplicado «saldo no cambió» tras rechazo | E2E dos pestañas | Dos condiciones solapadas | E2E «dos pestañas…» |
| `payment_method_types` no existe en SDK v23 | `tsc` | API `2026-11-18` usa `allowed_payment_method_types` | typecheck en CI |

## Defectos o limitaciones pendientes

- M0 bloqueado (credencial). M6/M7 sin evidencia de proveedor.
- Reserva física de inventario: fuera de alcance (plan).
- Ingreso multi-comercio por usuario: un usuario pertenece a un comercio en el piloto.
- Recuperación de contraseña autoservicio por correo: no existe (requiere proveedor de correo). Cubierto por enlaces que emite el propietario y, para propietario único, por el operador tras verificar identidad.
- Sin proxy delante (desarrollo), `X-Forwarded-For` lo controla el cliente y el límite por IP se puede eludir; el límite por correo se mantiene. En staging/producción Caddy fija la cabecera.
- Devolución de saldo SPEI del cliente a su banco: manual (incidencia con nota) hasta validar flujo en sandbox.
- Prueba en teléfono físico: hecha en Chrome con emulación Pixel 7; falta un recorrido en dispositivo real (requiere a una persona).

### M0 · Verificación del 12 de diciembre de 2026

| Criterio | Prueba | Esperado y observado | Estado | Evidencia |
| --- | --- | --- | --- | --- |
| Consultar alta existente | npm run stripe:probe -- --account acct_… --status | Estado sin iniciar pagos | Aprobado | 24 vencidos, detailsSubmitted=false, ambas capacidades restricted |
| Retomar alta | Mismo comando con --resume | Enlace nuevo para la cuenta existente | Aprobado | Stripe devolvió URL privada, omitida |
| Rechazar entrada incompleta | npm run stripe:probe -- --resume | Salida 1 sin crear cuenta | Aprobado | Solicita --account |
| Webhook de Connect | npm test -- tests/unit/stripe.test.ts | Evento sintético firmado de otro entorno, antes 200, ahora 400. Cuerpo alterado 400. Dos entregas válidas dejan una fila | Aprobado | SDK de Stripe y PostgreSQL de prueba |
| Alta y abono de extremo a extremo | Completar alta alojada y recibir evento desde Stripe CLI | Se necesitan dos capacidades activas y un solo abono | Pendiente | Falta intervención del titular y prueba del webhook desde Stripe |

Comprobaciones locales aprobadas con npm test (73), npm run typecheck, npm run lint y npm run build. El simulador sigue activo.

### M0 · Entrega de Connect comprobada el 12 de diciembre de 2026

Stripe CLI recibió desde la cuenta conectada del sandbox un evento real de prueba `checkout.session.expired` a las 11:17:08, hora de Mazatlán. Se usaron Next en el puerto local 3987, PostgreSQL aislado y el worker de la aplicación. El recorrido se documenta en README.

| Criterio | Prueba | Esperado y observado | Estado | Evidencia |
| --- | --- | --- | --- | --- |
| Firma obligatoria | POST sin firma | HTTP 400 | Aprobado | Respuesta de Next |
| Entrega desde Stripe | Crear y expirar Checkout sin venta asociada | HTTP 200 | Aprobado | Stripe CLI, POST /api/webhooks/provider |
| Procesamiento | Ejecutar drain() | Un trabajo terminado, una incidencia, cero movimientos | Aprobado | PostgreSQL, processed=true, jobs=1, incidents=1, movements=0 |
| Alta y cobro asociado a venta | Consultar cuenta y completar alta alojada | Se esperan capacidades activas | Pendiente | details_submitted=false, 24 requisitos vencidos |

La revisión independiente del cambio inicial de CLI y firma no detectó bloqueos. La sesión expirada comprueba el transporte y el tratamiento de eventos sin venta. Sigue pendiente verificar el abono de una venta desde Stripe.

### M0 y M7 · SPEI parcial y excedente en Stripe Sandbox

Prueba directa de `StripeProvider` con `npm run stripe:spei -- acct_…` sobre una solicitud por 500 MXN. Importes de la evidencia en centavos.

| Criterio | Prueba | Esperado y observado | Estado | Evidencia |
| --- | --- | --- | --- | --- |
| Depósito inferior | Simular 200 MXN | 300 MXN pendientes, sin saldo disponible | Aprobado | open, remaining=30000, available=0 |
| Excedente | Simular otros 350 MXN | 500 MXN recibidos y 50 disponibles | Aprobado | succeeded, funded=55000, received=50000, available=5000 |
| Validación local | Sin cuenta y con clave ficticia live | Rechazo antes de contactar al proveedor | Aprobado | Salida 1 en ambos casos |

El sondeo no modifica las restricciones de la cuenta. Queda por probar la venta de la aplicación, el abono y el comprobante contra Stripe cuando el alta permita iniciar pagos.

El segundo recorrido SPEI reprodujo ambos saldos con la aserción estricta del parcial. Revisión estática independiente aprobada tras corregir esa aserción. Pasaron npm test (73), npm run typecheck, npm run lint y git diff --check.

El alta en Chrome aislado llegó a connect.stripe.com. Tras esperar 60 segundos había tres marcos y ningún control visible en el documento principal. No se verificó el contenido interno de los marcos ni se enviaron datos. La consulta del sandbox mostró 24 requisitos vencidos, entre ellos la verificación de presencia del representante y la aceptación de términos.
