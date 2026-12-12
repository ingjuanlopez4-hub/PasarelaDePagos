# Cobros y apartados

Aplicación web móvil para comercios en México: el vendedor crea una venta en MXN (cobro total o apartado), comparte un enlace por WhatsApp y el cliente paga sin registrarse con débito, crédito o SPEI. Cada abono confirmado por la pasarela genera un comprobante; el cliente vuelve al mismo enlace para liquidar.

- **Stack:** Next.js 16 + TypeScript, PostgreSQL 17, worker con cola persistente en Postgres.
- **Proveedor:** interfaz única (`src/provider/types.ts`) con dos implementaciones: `stripe` (Stripe Connect, cargos directos, Checkout, SPEI por saldo de cliente) y `simulator` (local, misma semántica y firma de eventos, sin dinero real).
- **Estado del piloto:** ver [PROGRESO.md](PROGRESO.md). Los cobros reales **no** están habilitados.

## Requisitos

Node 22+, Docker (para PostgreSQL), y Google Chrome o `npx playwright install chromium` para las pruebas E2E.

## Levantar en local (desde un clon limpio)

```bash
npm ci
cp .env.example .env.local          # valores de desarrollo; proveedor = simulator
docker compose up -d db             # PostgreSQL en localhost:55432 (crea también pagos_test)
npm run db:migrate
npm run db:seed                     # 2 comercios ficticios (contraseña: piloto-pruebas-2026)
npm run dev                         # http://localhost:3000
npm run worker                      # en otra terminal: eventos, conciliación y entrega del simulador
```

Usuarios sembrados:

| Comercio | Propietario | Vendedor |
|---|---|---|
| Carpintería El Roble | dueno@roble.test | vendedor@roble.test |
| Herrería La Forja | duena@forja.test | vendedora@forja.test |

Páginas del simulador (solo con `PAYMENT_PROVIDER=simulator`): pago con tarjeta alojado (`/sim/checkout/…`, se llega desde el enlace), alta de cuenta (`/sim/onboarding/…`) y banco de pruebas SPEI en `/sim/banco`.

## Pruebas

```bash
npm run typecheck && npm run lint
npm test              # 69 pruebas: reglas puras + flujos de dinero/concurrencia en la base real pagos_test
npm run build
npm run test:e2e      # 18 recorridos en teléfono emulado (Pixel 7) contra next start + worker (base pagos_e2e)
```

Las pruebas de integración se niegan a correr si `TEST_DATABASE_URL` es igual a `DATABASE_URL`.

## Entorno de pruebas con HTTPS (staging)

```bash
cp deploy/staging/staging.env.example deploy/staging/staging.env   # cambia las claves
docker compose -f deploy/staging/docker-compose.yml --env-file deploy/staging/staging.env up -d --build
docker compose -f deploy/staging/docker-compose.yml --env-file deploy/staging/staging.env exec app npx tsx scripts/seed.ts
open https://localhost:8443          # certificado de CA interna de Caddy (aceptar en el navegador)

STAGING_URL=https://localhost:8443 npx playwright test                         # recorrido completo, 2 comercios
STAGING_URL=https://localhost:8443 OPS=1 npx playwright test tests/e2e/ops.spec.ts  # ensayo de worker caído
deploy/staging/backup-restore-drill.sh                                          # respaldo + restauración aislada + cotejo
```

Para un dominio público: cambia `localhost` por el dominio en `deploy/staging/Caddyfile`, quita `tls internal` y ajusta `STAGING_APP_URL`.

Monitoreo: `GET /api/health` devuelve 503 si hay eventos atascados (>5 min), trabajos fallando o la conciliación no corre hace más de 10 min.

## Correr el piloto (prueba de aceptación)

1. Como vendedor de El Roble: **Nueva venta** → «Puerta», $4,800, Apartado, 25 %, abono mínimo $500. La simulación muestra anticipo $1,200.
2. Abre el enlace en el teléfono (o «Ver como cliente»): elige débito, paga $1,200 con `4000 0566 5566 5556`.
3. Escribe $1,000, elige SPEI, copia la CLABE; en `/sim/banco` transfiere $1,000 a esa CLABE. Mientras tanto el enlace muestra $1,000 en verificación y $3,600 pendientes; al confirmarse, $2,600.
4. «Liquidar todo», crédito `4242 4242 4242 4242`. Resultado: tres abonos, tres comprobantes, saldo $0 y el enlace ya no acepta pagos.

Automatizado: `npm test -- -t "aceptación"` (incluye confirmación SPEI duplicada y confirmación de tarjeta omitida recuperada por conciliación) y el E2E `pilot.spec.ts`.

## Sandbox de Stripe (módulo 0, pendiente)

1. Crea un **sandbox** de Stripe (no uses el modo prueba compartido ni claves live). Genera una clave restringida `rk_test_…` con permisos de Connect, Checkout, PaymentIntents, Customers, Refunds, Disputes y Balance.
2. En `.env.local`: `PAYMENT_PROVIDER=stripe`, `STRIPE_SECRET_KEY=rk_test_…`.
   Para una cuenta existente, usa `npm run stripe:probe -- --account acct_… --status` para consultar requisitos y capacidades. Sustituye `--status` por `--resume` para generar un enlace privado de alta. Ambas opciones evitan crear cuentas o iniciar pagos. Sin esas opciones, el sondeo inicia las operaciones descritas a continuación.

3. `npm run stripe:probe` → crea una cuenta conectada MX y muestra el enlace de alta. Completa el alta con datos de prueba.
4. `npm run stripe:probe -- --account acct_…` → prueba tarjeta (Checkout) y SPEI (`fundCashBalance`) e imprime IDs redactados y comisiones. Pega el JSON en PROGRESO.md.
5. Configura un endpoint de webhook **de Connect** hacia `https://<tu-dominio>/api/webhooks/provider` (o `stripe listen --events-from @accounts --forward-connect-to http://127.0.0.1:3000/api/webhooks/provider`) con los eventos `checkout.session.*`, `payment_intent.*`, `charge.*`, `refund.*`, `charge.dispute.*`, `customer_cash_balance_transaction.created`, `account.updated`; copia `whsec_…` a `STRIPE_WEBHOOK_SECRET`.

## Seguridad

- Sin credenciales del comercio ni datos de tarjeta en la app: alta y pago alojados por el proveedor.
- Webhooks con verificación de firma sobre el cuerpo crudo; persistencia antes del acuse.
- Enlaces opacos de 192 bits, revocables; `Referrer-Policy: no-referrer` para no filtrar el token.
- Sesiones con cookie `httpOnly`, contraseñas con scrypt; aislamiento por comercio en cada consulta.
- Límite de intentos de inicio de sesión (5 por correo, 30 por IP, ventana de 15 min); la IP se toma de la última entrada de `X-Forwarded-For` que agrega el proxy.
- Invitación y restablecimiento por enlace de un solo uso (256 bits, solo se guarda su hash, 72 h / 24 h, emitir otro anula el anterior); baja de integrantes con cierre inmediato de sesiones; cambio de contraseña cierra las demás sesiones; bitácora visible para el propietario.
- Claves `sk_live_`/`rk_live_` se rechazan salvo `LIVE_PAYMENTS_AUTHORIZED=true` (requiere autorización del titular).

### Verificar Connect sin efectuar un pago

Usa una base local vacía y migrada para esta prueba. Inicia el listener del paso 5 con la misma cuenta de sandbox, limita los eventos con `--events checkout.session.expired` y configura el secreto que muestra solo en el entorno del servidor. Inicia la aplicación y el worker contra la base aislada con el proveedor Stripe.

Crea una sesión de Checkout de prueba en la cuenta conectada desde el SDK, fuera de la aplicación, y expira esa misma sesión con `checkout.sessions.expire` usando la misma opción `stripeAccount`. El listener debe registrar HTTP 200. Comprueba que haya un evento procesado en `provider_events`, un trabajo terminado en `jobs`, una incidencia `unmatched` en `incidents` y cero filas en `money_movements`. Detén el listener al terminar. El caso automatizado con firma local se ejecuta con `npm test -- tests/unit/stripe.test.ts`.

### SPEI parcial y excedente en el sandbox

Ejecuta `npm run stripe:spei -- acct_…` con el identificador completo de una cuenta conectada MX de sandbox y una clave de prueba `sk_test_` en el entorno. Cada ejecución crea un cliente y una solicitud SPEI nuevos en Stripe. No requiere una venta local. Usa únicamente el sandbox dedicado.

El sondeo solicita 500 MXN y simula dos transferencias con el adaptador de la aplicación. La salida está en centavos. Con 200 MXN espera 300 pendientes y cero disponibles. Tras otros 350 MXN exige 550 depositados, 500 recibidos y 50 disponibles. Si los saldos no coinciden tras 15 consultas por etapa, termina con código 1. El sondeo no comprueba la contabilización local ni crea un comprobante de venta.
