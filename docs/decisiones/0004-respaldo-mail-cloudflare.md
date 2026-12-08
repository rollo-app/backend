# 0004 — Respaldo de los mails de login por Cloudflare

- **Estado:** aceptada (Juani, 7/12/2026)
- **Fecha:** 7/12/2026
- **Revisar:** después del casamiento del 12/12/2026, para volver los topes por IP a 20 y decidir si todos los mails pasan a Cloudflare

Cubre solo `rollo-app/backend`. La app no cambia: los invitados usan la 1.6.0.

## Contexto

El 12/12/2026 hay un casamiento con unos 300 invitados. Los códigos de login salen por Resend, en el plan gratis: 100
mails por día. Por eso el backend tiene topes diarios (día UTC): 80 mails de login, de los cuales 40 para emails sin
cuenta, y 20 cuentas nuevas por IP. Pasado un tope de cuentas nuevas la API responde 204 y no manda nada, así que el
invitado espera un código que no llega. Además cada IP puede pedir 20 códigos por hora, y en un salón muchos invitados
comparten la IP.

Juani no va a pagar Resend Pro y cree que la mayoría va a entrar con Google. Workers Paid (US$ 5 por mes) incluye Email
Sending de Cloudflare: 3.000 mails por mes y después US$ 0,35 cada 1.000. Está en beta, y una cuenta nueva arranca con un
cupo diario "conservador" que Cloudflare no publica y que sube con las semanas.

## Alternativas

- **Resend Pro** (US$ 20 por mes, sin tope diario): descartado por Juani.
- **Pasar todos los mails a Cloudflare ahora:** descartado. El cupo diario inicial puede ser menor que el de Resend y no
  hay historial de entrega, a cinco días del evento.
- **No tocar nada** y depender de Google y Apple: quien elige mail después del tope se queda esperando un código.
- **Cloudflare como respaldo** (elegido por Juani el 7/12/2026): Resend sigue siendo el camino normal y Cloudflare manda
  solo lo que Resend ya no puede.

## Decisión

**Objetivo:** cuando el cupo diario de Resend para login se agota, o Resend falla, el código sale por Cloudflare. Si
Cloudflare tampoco puede, la API responde lo mismo que hoy.

**No entra:** migrar los demás mails, cambiar la app, cambiar qué responde la API cuando no hay cupo, el tope de espacio
ni los límites por IP de `wrangler.jsonc`.

**No puede pasar:** que un problema del respaldo rompa un login que hoy funciona, ni que la respuesta revele si un email
tiene cuenta.

### Cómo

- Binding `send_email` llamado `EMAIL` en `wrangler.jsonc`, limitado al remitente `no-reply@rolloproject.com`. En `Env`
  es opcional: sin binding no hay respaldo y todo queda como hoy.
- `sendLoginCode` puede mandar por Resend o por Cloudflare, con el mismo contenido (`renderLoginEmail`), el mismo
  remitente y la respuesta dirigida a soporte.
- Contador diario nuevo `login_overflow` en `email_counters`, con un tope de 300 por día (freno de abuso y de costo).
  No hace falta migración.
- En `startLogin`:
  - Un pedido que no entra en el cupo de Resend (40 de cuentas nuevas u 80 en total) toma un lugar de `login_overflow`
    y sale por Cloudflare.
  - Si Resend falla al mandar, se intenta una vez por Cloudflare.
  - Si no hay lugar o Cloudflare falla, se devuelven los lugares tomados, se borra el código y se responde lo de hoy
    para ese caso: 204 sin mandar (tope de cuentas nuevas), 429 "Hay muchos pedidos de código ahora. Probá en un rato."
    (tope total) o 502 (falló el envío).
- Topes por IP, para que una IP compartida no frene antes que el respaldo: cuentas nuevas por IP por día de 20 a 300
  (el diseño aprobado decía 100; ver "Decidido al implementar"), y códigos por IP por hora de 20 a 60. Es temporal.
- Ruta de prueba fuera del contrato, `POST /admin/email/test` `{ to, via }` (`via`: `resend` o `cloudflare`; token de
  admin o sesión de superadmin). Manda el mail de login con un código de muestra y devuelve `{ ok: true, messageId }` o
  `{ ok: false, code }`. Es la forma de comprobar antes del sábado que Cloudflare manda y que el mail llega a la bandeja
  de entrada.
- Registro: `console.warn` cada vez que se usa el respaldo y cada vez que Cloudflare rechaza, con su código de error.

### Contrato

`POST /auth/email/start` no cambia: 204, 429 y 502 con los mismos mensajes, y ningún 429 suma `Retry-After`.

### Puesta en marcha

1. Juani contrata Workers Paid. Sin eso Cloudflare solo manda a direcciones verificadas de la cuenta.
2. Juani da de alta `rolloproject.com` en Compute → Email Service → Email Sending → Onboard Domain. Cloudflare agrega
   registros en `cf-bounce.rolloproject.com` (MX y SPF) y en `cf-bounce._domainkey` (DKIM). El DMARC que ya existe no se
   toca y Resend sigue funcionando.
3. PR a `develop`, release a `main` y deploy.
4. Prueba con la ruta de admin a casillas de Gmail, iCloud y Outlook.
5. Opcional: pedir más cupo diario con el formulario de Cloudflare.

### Queda a criterio de quien lo implemente

Los nombres internos, cómo se elige el proveedor dentro de `email.ts` y el texto del aviso a soporte cuando se llega a un
tope (hoy dice que los pedidos de más reciben 429).

### Decidido al implementar

- El respaldo se activa solo si están `RESEND_API_KEY` y el binding `EMAIL`. Sin la key (desarrollo y tests) no se manda
  nada de verdad, así que no hay nada que respaldar.
- Cuando se llega a un tope de Resend y el respaldo está activo, el aviso a soporte dice que los pedidos de más salen por
  Cloudflare (hasta 300 por día).
- Aviso nuevo a soporte, una vez por día: el respaldo no pudo mandar, con el motivo (se llegó a los 300 o Cloudflare
  rechazó, con su código de error). No estaba en el diseño; sigue la regla de los otros topes de login.
- El tope de cuentas nuevas por IP por día quedó en 300 y no en 100 (Juani, 7/12/2026, después de la revisión final).
  Con 100, la IP compartida de un salón frenaba antes que el respaldo, y lo hacía sin mostrar un error.
- Un pedido que Resend no pudo mandar y Cloudflare rescató conserva sus lugares del cupo de Resend. Es a propósito:
  mientras Resend siga fallando esos contadores se llenan y los pedidos siguientes van directo a Cloudflare.
- El mail de prueba de la ruta de admin lleva, además del código, un link de muestra, para parecerse al mail real.
  Ninguno de los dos se guarda: no sirven para entrar.
- Plan de implementación: `docs/superpowers/plans/2026-12-07-respaldo-mail-cloudflare.md`.

## Riesgos

- El cupo diario inicial de Cloudflare es desconocido: el respaldo suma hasta donde dé.
- Sin historial de envío, los primeros mails pueden caer en spam. Para eso es el paso 4.
- No está verificado si el deploy acepta el binding antes del paso 2. Por eso el orden.
- Con los topes por IP más altos, una sola IP puede pedir más códigos. Vuelven a 20 después del casamiento.
- El tope de cuentas nuevas por IP por día (300) sigue respondiendo 204 sin mandar nada: pasado ese número desde una
  misma IP en un día UTC, el resto no recibe el código ni ve un error. Con 300 queda igual al cupo del respaldo. El día
  UTC cambia a las 21:00 de Uruguay.
- Antes, un pedido de un email sin cuenta que pasaba el tope de 40 no mandaba nada. Ahora sale por Cloudflare, hasta 300
  por día: una tanda de pedidos a direcciones falsas puede gastar ese cupo y hacer rebotar mails desde un remitente sin
  historial. Con el tope por IP en 300, una sola IP alcanza para gastarlo todo; el freno que queda es el de 60 códigos
  por IP por hora.
- El cupo del respaldo (300) es uno solo para cuentas nuevas y existentes. El de Resend les reserva lugar a las cuentas
  que ya existen (40 de 80); el del respaldo no: una tanda de altas falsas puede gastarlo entero y dejarlas sin
  respaldo. Nunca quedan peor que antes de este cambio, porque su parte del cupo de Resend no se toca. Queda así para el
  12/12, cuando casi todos los pedidos son de cuentas nuevas; revisarlo después, junto con los topes por IP.
- El aviso de que el respaldo no pudo mandar sale por Resend y se marca como enviado antes de mandarlo. Si Resend es
  justo lo que falla, o ya no queda cupo de soporte, ese día el aviso no llega y queda solo el `console.warn` (se ve con
  `npx wrangler tail rollo-api`).
- La ruta de prueba no pasa por los contadores: cada mail que manda gasta cupo real del proveedor elegido.

## Fuentes

Documentación de Cloudflare Email Service, leída el 7/12/2026:
[precios](https://developers.cloudflare.com/email-service/platform/pricing/),
[límites](https://developers.cloudflare.com/email-service/platform/limits/),
[API de Workers](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/) y
[alta del dominio](https://developers.cloudflare.com/email-service/get-started/send-emails/).
