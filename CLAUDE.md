# ConnectaLive — notas del proyecto

Tres herramientas en una app. Al entrar (`/inicio`) la persona elige:

1. **Pizarra** (gratis) — escribe en la tableta o el celular y se proyecta en
   la PC en tiempo real. Es lo que era Pizarra en Vivo.
2. **Presentación remota** (gratis) — la PC muestra un PDF y el celular lo
   controla: cambiar, mirar la anterior/siguiente en privado, subrayar, zoom.
3. **Clase o taller en vivo** (con plan) — videollamada tipo Zoom donde el
   papel manda: el **dirigente** conduce, los **alumnos** hablan y comparten,
   los **oyentes** ven y escuchan y pueden pedir la palabra. Dentro de la
   clase también hay pizarra y diapositivas. Todo lo que se pasa —pantalla,
   archivos— llega primero al dirigente y él decide a quién le llega.

Pizarra y presentación NO usan LiveKit (sólo Supabase Realtime), por eso no
cuestan. Sólo **dar** una clase en vivo lleva plan; unirse es gratis.

## Identidad e infra

- **Dominio**: `connectalive.smrt-app.org` (subdominio de la casa).
- **Repo local**: `repos/connectalive`. Rama `master` (no hay `main`: es la
  que publica Netlify).
- **Netlify**: sin build. `publish = "."`, la carpeta se publica tal cual.
  Las funciones serverless viven en `netlify/functions/` con `esbuild` como
  bundler (para escribir `import`/`export` sin rollos).
- **Supabase**: comparte el proyecto `bckgumchkzlvbgcxjpwi`
  ("TERRENOS-DEL-VALLE", us-west-1) con Smartagent, Cancha y Market. Aquí
  vive el **esquema `connectalive`** (nadie más lo toca) y se apoya en
  `auth.users` común.
- **Publishable key** (pública, la seguridad la pone RLS):
  `sb_publishable_KGkAIOF6DhAK_O-YhA6phw_neDlCsBm` (misma que Smartagent).
- **LiveKit Cloud**: precios al 2026-09 (WebRTC minutos-participante):
  - **Build (gratis)**: 5 000 min/mes, hasta 100 concurrentes
  - **Ship** $50/mes: 150 000 min, extra $0.0005/min, hasta 1 000 concurrentes
  - **Scale** $500/mes: 1.5M min, extra $0.0004/min, hasta 5 000 concurrentes

  Cuando se cree, tres variables van al panel de Netlify (Site →
  Environment variables):
  - `LIVEKIT_URL` (ej: `wss://xxxxxxx.livekit.cloud`)
  - `LIVEKIT_API_KEY`
  - `LIVEKIT_API_SECRET`
  Y una para el back-office desde funciones:
  - `SUPABASE_SERVICE_ROLE_KEY` (solo servidor, jamás en el navegador)

## Autenticación

- `signUp` manda `emailRedirectTo: location.origin`. En Supabase → Auth →
  Redirect URLs están (desde 2026-09-23) `https://connectalive.smrt-app.org`,
  `https://connectalive.smrt-app.org/**` y lo mismo para
  `connectalive.netlify.app`. El Site URL del proyecto es LigaBC: si falta
  el dominio en esa lista, el correo de confirmación manda a LigaBC.

- **`salir()` cierra sesión sólo en este navegador** (`signOut({ scope:
  "local" })`). El `signOut()` de fábrica es global y revocaba la sesión del
  usuario en sus otras ventanas y en Smartagent, Cancha y Market. Eso se veía
  como `No se pudo conectar el video (401 — sesión inválida)`: la sala se
  pintaba entera (PostgREST y Realtime sólo miran la firma del JWT) y sólo
  moría el video, porque `token.js` pregunta por la sesión en `/auth/v1/user`.
- Todo `fetch` a `netlify/functions/*` va por `postConSesion()` (en
  `js/auth.js`): ante un 401 renueva la sesión una vez, reintenta, y si no,
  lanza un error con `sesionCaducada` para ofrecer «Volver a entrar».

**Todos los participantes se autentican con correo/contraseña**, mismo
patrón que Vitalia. No hay ruta de invitado anónimo. La regla vive donde
Juan la pidió: cualquiera con el link puede *intentar* entrar a una sala,
pero primero tiene que loguearse; el "código de alumno" que sólo el
dirigente reparte es lo que sube el rol de oyente → alumno. Si un colado
consigue el código, el dirigente lo baja a oyente desde la lista de gente.

## Quién puede CREAR clase (autorización + plan)

Crear clase consume min-participante de LiveKit (cuenta de Juan). Sólo
cuentas con **plan vigente** crean clase — el plan propio o el de la escuela
o empresa que las dio de alta como maestro.

### Planes (regla ×2 sobre el costo real)

Costo real de LiveKit Ship (desde 2026-12-25, con datos): **~$1.50 por 1 000 min** = $0.50 de minutos + ~7.5 GB
a $0.12 (1 Mbps por persona; ESTIMADO, falta medirlo con una clase real). Antes sólo se contaba el minuto
($0.33) y a tope se perdía dinero. `livekit.js` topa la cámara (1 Mbps dirigente, 0.6 los demás) y la pantalla
(1.5) para sostener ese número. Los $50 de Ship se recuperan con ~6 Básicos o 2 Premium.
Al cliente se le dice en **horas de clase con 10 personas** (`horasDeClase`, minutos/600).

| Slug | Nombre al cliente | Precio | Maestros (con el titular) | Min-participante/mes | Costo real Juan |
|---|---|---|---|---|---|
| `clase` | **Básico** | $9.99 | 1 | 3 000 | ~$4.50 |
| `grupo` | **Premium** | $29.99 | 5 | 10 000 | ~$15 |
| `escuela` | **Institucional** (escuelas y empresas) | $79.99 | 30 | 26 000 | ~$39 |

- Viven en `connectalive.planes` (`max_maestros`, `descripcion`; lectura
  pública). **Los slugs no cambian** (los usan las Edge Functions de Stripe);
  sólo cambió el nombre que ve el cliente (2026-09-23: "Empresarial" pasó a
  "Institucional" porque aplica a escuelas y a empresas).
- Cambiar un tope = `update connectalive.planes set max_maestros = …`. No
  hay que tocar código.
- Básico = una sola persona. Quien tenga su correo y contraseña también
  puede dar clases con él (es la misma cuenta).
- Los minutos son de TODA la cuenta (titular + maestros), no por maestro.

### Equipo: el titular da de alta maestros (`/panel`)

- Tabla `connectalive.maestros (titular_id, correo, nombre)`. RLS sin
  políticas: todo pasa por funciones.
- Se da de alta **por correo**: si la persona ya tiene cuenta entra hoy; si
  no, en cuanto se registre con ese correo (no hay que reclamar nada:
  `mi_cuenta()` compara contra el correo del usuario en `auth.users`).
- Si el titular baja de plan, los maestros que ya no caben quedan **en
  pausa** (los últimos por fecha de alta), no se borran.
- Funciones: `panel_resumen()` (plan, uso del mes, uso por maestro,
  maestros, de quién soy maestro), `equipo_agregar(correo, nombre)`,
  `equipo_quitar(id)`.

### Cómo funciona el candado

- `autorizados (user_id, plan_slug, vence_en, stripe_*)` = el **titular**.
  RLS niega lectura (`autorizados_nadie`).
- `mi_cuenta()` devuelve el titular con el que das clases (tú si tu plan
  está vigente; si no, el primer titular vigente que te tenga de maestro
  dentro de su tope). `puede_crear_sala()` = `mi_cuenta() is not null`.
- Política `salas_crear` exige `dirigente_id = auth.uid() AND puede_crear_sala()`.
- Trigger `salas_al_crear` pone `salas.cuenta_id = mi_cuenta()` (la base,
  no el navegador) y `salas_dirigente_participa` inscribe al dirigente.
- **Medición de minutos**: cada navegador conectado al video llama
  `latido(sala)` cada minuto (cuenta uno cada ≥55 s por participante) y suma
  en `uso_minutos (cuenta_id, mes, dirigente_id)`. `token.js` pregunta
  `sala_puede_transmitir(sala)` (sólo service_role) y **niega el token (402)**
  si la clase terminó, el plan venció o la cuenta ya gastó sus minutos del
  mes. Sólo bloquea al ENTRAR; quien ya está dentro termina su clase.

### Alta manual (sin Stripe)

```sql
insert into connectalive.autorizados (user_id, plan_slug, vence_en, notas)
select id, 'grupo', now() + interval '1 month', 'contratado por WhatsApp'
from auth.users where email = 'nuevo@correo.com'
on conflict (user_id) do update
set plan_slug = excluded.plan_slug,
    vence_en = excluded.vence_en,
    notas = excluded.notas;
```

Juan (`jasso8990@gmail.com`) y su cuenta de pruebas (`jasso-juan@hotmail.com`)
quedan en plan `escuela` con vencimiento 2099.

### Stripe Checkout (patrón "sin webhook")

Mismo patrón que Cancha, Smartagent, Vitalia: el navegador abre Checkout,
Stripe cobra, devuelve al frente en `/panel?stripe=ok`, y el frente llama
`cl-revisar-suscripcion` que le pregunta a Stripe qué pasó y escribe la
base con `connectalive.plan_amarrar_stripe`. No hay Stripe webhook.

**Renovación mensual**: como nadie escucha a Stripe, `js/plan.js` vuelve a
llamar `cl-revisar-suscripcion` al abrir Inicio, Panel o Crear cuando el
plan viene de Stripe y ya venció (o vence en <24 h). Sin esto el cliente que
sí pagó quedaba bloqueado cada mes.

**Edge Functions** (viven en `supabase/functions/`, prefijo `cl-` porque
el proyecto Supabase es compartido y los slugs de Edge Functions NO se
separan por esquema — antes de desplegar cualquier función aquí,
`list_edge_functions` primero):

- `cl-crear-checkout` — recibe `{ plan: 'clase'|'grupo'|'escuela' }`,
  crea una sesión de Stripe Checkout con el `price_id` correspondiente y
  devuelve `{ url }`. El frente redirige. `verify_jwt=true`.
- `cl-portal-cliente` — abre el Customer Portal de Stripe (cambiar tarjeta,
  cambiar de plan con prorrateo, cancelar). Vuelve a `/panel?stripe=ok`.
  `verify_jwt=true`. Con plan de Stripe vigente, `cl-crear-checkout` se
  niega (409) para no crear una segunda suscripción: el cambio va por aquí.
- `cl-revisar-suscripcion` — sin body. Con el JWT del usuario, busca su
  customer de Stripe, saca la última sub, la mapea a plan por price_id
  y llama `plan_amarrar_stripe` (service_role) para grabar plan+vence_en+
  customer+subscription en `connectalive.autorizados`. `verify_jwt=true`.
  Sólo cuentan subs `active`, `trialing`, `past_due` o `canceled` (ésta,
  hasta el fin del periodo pagado); un pago rechazado ya no da plan.

**Secrets** que las Edge Functions leen de Supabase → Project Settings →
Edge Functions → Secrets:

- `STRIPE_SECRET_KEY`
- `CONNECT_PRICE_BASE` → slug interno `clase`
- `CONNECT_PRICE_PREMIUM` → slug interno `grupo`
- `CONNECT_PRICE_PROFECIONAL` → slug interno `escuela`

**Cuánto se cobra sale de `connectalive.planes.precio_usd`**, no del price de Stripe: si el price guardado no
coincide en monto y moneda (USD), `cl-crear-checkout` manda `price_data` con el mismo producto.
`cl-revisar-suscripcion` reconoce el plan por price y, si no, por producto. Hasta el 2026-12-25 el código buscaba
`Connect_Price_*` y los secretos se llaman en mayúsculas: contratar daba «Plan no configurado» siempre.
**Falta en Stripe**: prices nuevos en USD y ponerlos en el portal `CL_PORTAL_CONFIG` (hoy ofrece los viejos).

Ojo: los nombres de secrets NO son los slugs — son los nombres literales
que Juan usó al crear los productos en Stripe (con la 'c' de "Profecional"
adrede para que empate con el secret). El mapeo vive en las dos Edge
Functions; si Juan agrega un plan nuevo hay que tocar ambos archivos.
- `CL_APP_ORIGEN` opcional — el fallback ya apunta a
  `connectalive.smrt-app.org`. La función también acepta el origen del
  request si viene de `connectalive.smrt-app.org` o
  `connectalive.netlify.app` (whitelist).

**Funciones SQL de soporte** (`connectalive`):

- `plan_estatus()` — `SECURITY DEFINER`, devuelve `{ plan_slug, vence_en,
  con_stripe, stripe_customer_id }` del `auth.uid()` actual. La usan la
  UI y las Edge Functions. Otorgada a `authenticated`.
- `plan_amarrar_stripe(user_id, customer, sub, plan, vence_en)` —
  `SECURITY DEFINER`, hace upsert en `autorizados`. Otorgada SÓLO a
  `service_role` (un navegador nunca se puede subir el plan solo).

**Frontend** (`js/panel.js`):

- Al cargar `/panel?stripe=ok`, invoca `cl-revisar-suscripcion` y limpia el
  URL con `history.replaceState`.
- "Contratar" invoca `cl-crear-checkout`; "Administrar pago o cambiar de
  plan" invoca `cl-portal-cliente`.

## Pasos que hay que hacer una sola vez

1. ~~Exposed schemas~~ — hecho por migración
   (`ALTER ROLE authenticator SET pgrst.db_schemas` incluye `connectalive`).
2. ~~Bucket Storage `connectalive`~~ — creado con SQL con políticas por
   sala (leer/subir para participantes; borrar para el dirigente).
3. ~~Netlify~~ — sitio `connectalive` (`connectalive.netlify.app`, rama
   `master`), con las variables de LiveKit y `SUPABASE_SERVICE_ROLE_KEY`
   puestas. Dominio `connectalive.smrt-app.org` con certificado desde el
   2026-09-23 (antes estaba escrito `srmt-app.org` y el certificado nunca
   salía). Como las otras apps, lleva en Netlify una zona DNS
   `connectalive.smrt-app.org` con registro NETLIFY → `connectalive.netlify.app`;
   sin esa zona Netlify no emitía el certificado aunque el CNAME de Namecheap
   estuviera bien.

## Cómo funcionan los roles (esto es lo que hace la app)

- **Dirigente**: quien crea la sala. Es el único que aprueba solicitudes,
  cambia roles, deja pasar archivos y decide destinatarios. En LiveKit su
  token trae `roomAdmin=true` y `canPublish=true`.
- **Alumno**: entra con voz y video. Puede pedir compartir pantalla o
  mandar archivo; el dirigente decide si sí. Token con `canPublish=true`.
- **Oyente**: entra sólo para ver y oír. Puede **pedir la palabra**
  (mano alzada). Cuando el dirigente aprueba, la función
  `netlify/functions/permiso.js` **rehace el token** y le sube los
  permisos técnicos en LiveKit (`UpdateParticipant`). Al quitarle voz,
  vuelve a bajarlos. Los oyentes NUNCA reciben archivos salvo que el
  dirigente ponga destinatarios = `todos`.

**Tres cosas distintas** (Juan lo aclaró el 2026-09-23; no mezclarlas):

1. **Dar la palabra** (mano alzada → «Dar la palabra»): `voz_activa = true`,
   **sigue siendo oyente**. Es momentánea: el oyente la suelta con «Ya
   terminé» (`soltar_palabra(sala)`, sólo apaga, y `permiso.js` acepta que
   cada quien refleje lo suyo) o el dirigente la quita desde Peticiones, donde
   arriba sale quién tiene la palabra ahora.
2. **Cambiar a alumno**: un alumno que entró con el enlace de oyentes.
3. **Cambiar a oyente**: alguien que consiguió el código de alumnos sin serlo.

**Cómo entra cada quien** (esta parte la pidió Juan explícitamente):

Cada sala tiene **DOS códigos**: `codigo` (oyentes) y `codigo_alumnos`.
El dirigente los ve al crear la sala y comparte cada uno donde toca —
el de alumnos por privado, el de oyentes por donde sea. La función
`unirse_a_sala(codigo)` (SECURITY DEFINER) recibe cualquiera de los dos y
**la base** decide el rol: oyente con el público, alumno con el de alumnos.
El navegador ya no inserta su propio renglón (antes podía ponerse de alumno
o de dirigente con sólo el enlace público). El código de alumnos sólo se lo
da `sala_codigo_alumnos(sala)` al dirigente (botón "Invitar" de la clase).

Si aún así alguien no deseado consigue el código de alumnos, el dirigente
puede **bajarlo a oyente** desde la lista de gente (queda `rol_fijado`: volver
a abrir el enlace de alumnos ya no lo sube); y si un alumno legítimo usó el
enlace de oyentes, puede **subirlo a alumno** con un botón. El rol
en el navegador es cosmético: la verdad vive en la tabla `participantes` y
LiveKit refleja el permiso técnico en caliente vía `permiso.js`.

## Tableta como control y vistas de la clase

- **Modo control** (`/sala/<id>?control=1`, botón «Tableta» del dirigente o
  «Como control» en Inicio): la PC transmite la cámara y la tableta, con la
  MISMA cuenta, escribe en la pizarra o pasa diapositivas. Ese modo **no se
  conecta a LiveKit**: la identidad de LiveKit es el id de participante y dos
  conexiones con la misma sacan a la primera (la PC). Tampoco gasta minutos.
  «Salir» en modo control NO llama `salir_de_sala` (el renglón es el mismo
  que el de la PC).
- **Mirar primero** (diapositivas de la clase, 2026-09-23): ya no hay
  flechas. Quien presenta ve **sólo dos miniaturas**, la anterior y la
  siguiente (`#dp-mini-ant` / `#dp-mini-sig`); toca una y ésa se ve grande en
  SU pantalla. La clase no cambia hasta «Mostrar a todos», y ese botón vive
  **encima de la diapositiva** (`.dp-mando`), no en una barra aparte; cuando
  ya estás parado en la que se está viendo, en su lugar sale el sello
  `● En pantalla`. El borde verde de una miniatura marca la que ve la clase.
  La previa vive en el navegador (`dpPrevia` en `sala.js`), así que la
  tableta mira mientras la PC y los alumnos siguen en la suya. Con teclado o
  clicker: las flechas mueven lo que miras, Enter proyecta. Las miniaturas
  las hace `visor.miniatura(n)` (`diapositivas.js`) en su propio canvas, de
  una en una y guardadas ya hechas. La presentación libre ya NO es así: ver «Vista del presentador».
- **Vista de cada quien** (Maestro / Ambos / Presentación o Pizarra):
  selector en la barra de arriba cuando hay pizarra o PDF abierto. Es de cada
  navegador (`localStorage cl-vista`), no cambia lo que ven los demás.
  Por defecto «Ambos»: contenido a la izquierda, videos en columna con el
  dirigente arriba.

## Estructura del repo

- `index.html` / `js/portada.js` / `css/portada.css` — **landing pública** (2026-10-01, estilo «Luz»): qué es,
  las tres herramientas con capturas reales (`assets/portada/*.webp`), pasos, precios y la caja «¿Te pasaron un
  código?» montada en el borde del héroe. Con sesión se va directo a `/inicio` (también al volver del correo de
  confirmación, que aterriza en `/`); un script en `<head>` esconde la página mientras lo confirma (2 s máx.).
  Los precios vienen escritos en el HTML y `portada.js` los corrige con `connectalive.planes`.
  Las capturas se rehicieron con la cuenta QA: si cambia la interfaz, conviene volver a sacarlas.
- `entrar.html` / `js/entrar.js` — login y alta (`/entrar`; `?registro=1` abre el alta, `?volver=` regresa).
  Antes era `index.html`: todo lo que manda a iniciar sesión ya usaba `/entrar`.
- `inicio.html` / `js/inicio.js` — **elegir**: Pizarra, Presentación o Clase;
  y "Tus clases abiertas".
- `panel.html` / `js/panel.js` — Mi plan y equipo (uso, maestros, planes, pago).
- `pizarra.html` / `js/pizarra-libre.js` — pizarra libre (`?c=CÓDIGO&modo=escribir`
  en la tableta, `?c=CÓDIGO` en la PC).
- `presentacion.html` / `js/presentacion-libre.js` — presentación remota
  (`/presentacion` la PC sube el PDF; `?c=CÓDIGO&modo=control` el celular).
- `crear.html` / `js/crear.js` — el dirigente crea la clase y ve sus enlaces.
- `unirse.html` / `js/unirse.js` — entrar a una clase con enlace o código.
- `sala.html` / `js/sala.js` — la clase en vivo (LiveKit + estado en Supabase).
- `js/lienzo.js` — motor de dibujo único (pizarra libre, anotaciones sobre
  diapositivas y pizarra de la clase). Trazos en vectores normalizados.
  El **texto** (herramienta `texto`, botón «T») es un trazo más: `g:"texto"`
  con `t` (lo escrito) y `s` (tamaño en milésimas del ancho); `p` son las dos
  esquinas del recuadro. Se escribe en un `<textarea>` puesto encima del
  lienzo —así sirven el teclado del celular y los acentos— y se manda
  mientras se escribe, como un trazo a medio dibujar. El deslizador de
  grosor cambia de significado: con la «T» puesta es el tamaño de la letra.
  El **marcador** (`g:"marcador"`) resalta una frase para darle relevancia,
  como cuando seleccionas texto: se arrastra encima y queda un **bloque**
  parejo, no un rayón. Es un trazo de dos puntos (como el recuadro), así que
  sale derecho aunque tiemble el pulso; el arrastre da el ancho y `w` el alto
  de la banda (mínimo 34 milésimas; regla práctica: para texto de tamaño `s`,
  banda ≈ `s * 1.2`). Va translúcido (alpha .38) para que la frase se siga
  leyendo, y un toque sin arrastrar no deja nada. Está en las dos pizarras y
  en la barra de «Subrayar» de `/presentacion`, donde es la herramienta de
  arranque en amarillo con la pluma delgada al lado. Por eso se le agregó el
  amarillo a la paleta de la pizarra de la clase: sin él no hay resaltador
  que valga.
- `js/tablero.js` — sincroniza pizarra/presentación libres (broadcast +
  `tableros` + control de un solo dispositivo con latido).
- `js/pizarra.js` — pizarra dentro de la clase (usa `lienzo.js`).
- `js/diapositivas.js` — visor PDF (pdf.js 3.11, a propósito: la 4/5 truena
  en Chrome 131 de las tabletas Android).
- `js/plan.js` — estado del plan y renovación contra Stripe.
- `js/util.js`, `js/config.js`, `js/supabase.js`, `js/auth.js`, `js/livekit.js`.
- `netlify/functions/token.js` — JWT de LiveKit; niega si no hay plan/minutos.
- `netlify/functions/permiso.js` — refleja en LiveKit el permiso que YA
  grabó el dirigente en la base (lo lee de ahí, no del navegador).
- `supabase/migrations/` — el esquema completo (las del 2026-09-22 que se
  aplicaron sin guardarse se trajeron el 2026-09-23 con sufijo a/b/c/d).
- `supabase/functions/cl-*` — Stripe.

### Pizarra y presentación libres (tablas y funciones)

- `tableros (codigo, tipo, dueno_id, trazos, pagina, paginas, zoom, pan_x,
  pan_y, pdf_path, control_token, control_visto)` + `tablero_vistas`. RLS sin
  políticas; todo por `tablero_crear / leer / tomar_control / latido /
  guardar / cerrar`.
- **Controlar** (escribir o mover diapositivas) sólo lo hace la **cuenta que
  abrió la sesión** — el código se proyecta frente a todos. Un dispositivo a
  la vez, y **el control es suyo hasta que lo suelte** (desde 2026-10-17):
  - En la **presentación** nadie lo quita forzando. Otro celular que entra
    queda en «Esperando» y entra solo cuando el primero toca «Dejar el
    control» o la PC toca «Liberar control» (`tablero_soltar_control`; la
    cuenta dueña sin token suelta el de cualquiera).
  - **Otra cuenta** (desde 2026-10-18, sólo presentación): su celular entra
    con el código y toca «Pedir el control» (`tablero_pedir_control`). La PC
    dueña ve «Fulano pide controlar… Darle el control / No»
    (`tablero_responder_pedido`); aceptar la deja como `delegado_id` y suelta
    el control que hubiera. «Liberar control» desde la PC o «Dejar el control»
    del delegado le quitan la delegación (tiene que volver a pedirlo). No
    basta el código porque se proyecta frente a todos.
  - En la **pizarra** sigue «Escribir desde aquí» (forzar).
  - Sólo vence tras **3 horas** sin latido. Antes eran 2 min y se caía con
    la pantalla del celular apagada: Android congela la pestaña y deja de
    latir.
  - El token vive en `localStorage cl_control_<código>`: si la app se cierra,
    al volver recupera el mismo control. Inicio ofrece «¿Seguir donde te
    quedaste?» (`localStorage cl-ultima`, 24 h); «No, gracias» suelta el
    control.
  - Pantalla despierta con Wake Lock (`mantenerDespierta()` en `util.js`) en
    la PC y en el celular. `tablero.js` reabre el canal de Realtime si murió
    y late de inmediato al volver al frente.
  Ver con el código lo puede cualquier cuenta.
- **Vista del presentador** (2027-01-01, pedida por Juan con una captura de la de PowerPoint): el que controla `/presentacion` ve
  la diapositiva, la siguiente, notas, cronómetro y hora (`js/presentador.js`, `css/presentador.css`). Aquí **las flechas sí
  mueven la pantalla**; para mirar sin mostrar está «Todas» → tocar una → «Mostrar en pantalla». Las notas salen del .pptx
  (`js/notas.js`, se lee en el aparato y queda en su `localStorage`) porque el PDF no las trae. «En negro» es un trazo que tapa y no
  se guarda: sirve con cualquier PC ya abierta. Con otra cuenta se ve todo desde que entra; moverla pide permiso a la PC.
- `/presentacion?modo=control` sin código: la tableta elige el PDF y la PC (con cualquier cuenta) sólo abre el enlace.
- **La app Lite (`../connectalive-lite`) copia estos archivos**: pizarra, presentación, borrar cuenta y sus módulos. Las rutas
  internas se escriben entre comillas (`"/inicio"`), que es como ella las reconoce; para enlaces que salen, `ORIGEN_WEB`.
- **Borrar cuenta** (`/borrar-cuenta`, `borrar_mi_cuenta()`): borra lo de Connectalive, y la cuenta sólo si ninguna otra app
  tiene algo suyo (lo pregunta a las llaves foráneas a `auth.users`, que borran en cascada).
- PDFs libres en `connectalive/libres/<dueño>/<código>/…`. Sólo los lee quien
  ya abrió ese código (`tablero_vistas`), así listar el bucket no revela nada.
  La política de Storage pregunta con `connectalive.vi_tablero()` (SECURITY
  DEFINER): un `exists` directo sobre `tablero_vistas` (RLS sin políticas) no
  veía nada y el celular de otra cuenta recibía «Object not found».
  Al crear un tablero se borran los propios de más de 2 días; el latido
  también cuenta como uso.

## Trampas conocidas

- **Exposed schemas**: si el navegador dice "relation connectalive.salas
  does not exist" pero SQL funciona, es que falta agregar el esquema en
  Settings → API. No es un `grant` que falte.
- **CORS de la Netlify Function**: el navegador llama a
  `/.netlify/functions/token` desde `connectalive.smrt-app.org`. Como la
  llamada es al mismo origen, no hay preflight — no confundir con
  Edge Functions de Supabase, que sí piden CORS explícito.
- **Voz temporal**: el token de LiveKit se firma al momento; cambiar el
  rol en la base NO desconecta al oyente. `permiso.js` llama a
  `RoomServiceClient.updateParticipant` con los permisos nuevos para que
  se actualice en caliente.
- **LiveKit desde CDN**: se carga `livekit-client` (cliente) por CDN. El
  SDK de servidor `livekit-server-sdk` va como dependencia en
  `package.json` porque las Netlify Functions sí corren en Node.
- **Los cuadros de video NO se rehacen** (2026-10-01). `pintarVideos()`
  (`sala.js`) mantiene un cuadro por participante en `cajas` y sólo le pone o
  quita pistas; para cambiarlo de la tarima a la tira lo mueve con
  `insertBefore`. Antes vaciaba todo y hacía `detach()`/`attach()` en cada
  evento: con `adaptiveStream`, soltar el `<video>` le dice al servidor «nadie
  lo ve», lo pausa y lo reanuda desde la capa baja. Se veía como parpadeo y
  video borroso en todos cada vez que alguien entraba o se silenciaba, y un
  corte de audio. Los `<audio>` viven en `#audios`, fuera de los cuadros.
  Cualquier cambio a la sala que «repinte» tiene que respetar esto.
- **Calidad y reconexión** (`livekit.js`, `livekit-client` 2.22.3): dirigente
  captura a 720p, los demás a 540p (simulcast + dynacast: la capa alta sólo
  viaja a quien lo ve en grande). Pantalla a 1080p con `contentHint: "detail"`;
  desde la 2.x el SDK ya pone `maintain-resolution` a la pantalla. Si LiveKit
  se rinde de reconectar (~48 s), `reconectar()` pide token nuevo y vuelve a
  prender mic/cámara según `quiero`. Con `DUPLICATE_IDENTITY` (misma cuenta en
  otra ventana) NO reintenta solo: se sacarían una a la otra sin fin.
- **Audio bloqueado**: iPhone/iPad (y Chrome sin gesto) no dejan sonar el
  audio; `#btn-sonido` («Activar sonido de la clase») sale con
  `AudioPlaybackStatusChanged` y llama `room.startAudio()`.
- **Aparatos**: botón de ajustes → micrófono, cámara y bocina; se recuerdan en
  `localStorage cl-aparatos` y van como preferencia (no `exact`) para que un
  aparato desconectado no rompa la entrada. La bocina sólo se aplica si sigue
  en la lista (un id de salida inexistente sí falla).
- **Probar la clase con dos cuentas**: servidor local que sirve el repo y
  manda `/.netlify/functions/*` a producción + puppeteer con
  `--use-fake-device-for-media-stream --use-fake-ui-for-media-stream`, cada
  cuenta en su `createBrowserContext()`. Sin red: CDP
  `Network.emulateNetworkConditions`. Sonido bloqueado:
  `--autoplay-policy=document-user-activation-required`. Cerrar la sala al
  final con `salir_de_sala(p_terminar => true)`.
- **Realtime de `salas`**: la tabla no estaba en la publicación
  `supabase_realtime` y nadie veía abrir la pizarra, cambiar de diapositiva
  ni terminar la clase. Ya está (migración 2026-09-23).
- **Columnas de `salas`**: después de `20260923b_cerrar_participantes.sql`
  el navegador NO tiene SELECT sobre `codigo_alumnos`. Un `select('*')` a
  `salas` truena: pedir columnas explícitas (`COLS_SALA` en `sala.js`).
- **Estado al 2026-09-23**: todas las migraciones del repo están aplicadas
  (la de cierre, `20260923b`, después del push, como pide la memoria
  "Migración que cierra acceso va DESPUÉS del push") y las tres `cl-*`
  desplegadas.
- **Un 401 en el video no se adivina, se parte en dos.** Antes de tocar
  variables de Netlify o la service key: se saca un token nuevecito por API
  con la cuenta QA y se le pega a la función del token pidiendo un
  participante que NO sea suyo.

  ```bash
  AT=$(curl -s -X POST "$SUPABASE_URL/auth/v1/token?grant_type=password" \
    -H "apikey: <publishable>" -H "content-type: application/json" \
    -d '{"email":"qa.connectalive@smrt-app.org","password":"..."}' \
    | sed -n 's/.*"access_token":"\([^"]*\)".*/\1/p')
  curl -s -i -X POST "https://connectalive.smrt-app.org/.netlify/functions/token" \
    -H "content-type: application/json" -H "authorization: Bearer $AT" \
    -d '{"salaId":"<sala>","participanteId":"<de otra persona>"}'
  ```

  **403 «no eres ese participante»** = el servidor está bien (leyó la sesión
  y buscó en la base) y el problema es el token que manda ESE navegador.
  **401 «sesión inválida»** = ahí sí es configuración. El `auth_logs` del
  proyecto lo confirma: los `GET /user` con `error_code: session_not_found`
  son sesiones revocadas (ver arriba, `salir()` con `scope: "local"`).
- **Cuentas QA**: `qa.connectalive@smrt-app.org` (Premium, titular) y
  `qa.alumno.connectalive@smrt-app.org` (sin plan). Contraseña en
  `.local/qa-user.md` (fuera de git). Creadas por SQL; no tienen perfil de
  Smartagent.

## Correr SQL y migraciones en Supabase

Proyecto: `bckgumchkzlvbgcxjpwi` (TERRENOS-DEL-VALLE).

Si el conector MCP de Supabase contesta `You do not have permission to perform
this action`, la cuenta SÍ tiene acceso: la CLI de esta PC tiene sesión. Usar:

```
npx -y supabase@2.121.0 db query --linked --project-ref bckgumchkzlvbgcxjpwi -f supabase/migrations/<archivo>.sql
npx -y supabase@2.121.0 db query --linked --project-ref bckgumchkzlvbgcxjpwi "select ..."
```

- `--project-ref` sin `--linked` falla (`DbQueryMutuallyExclusiveFlagsError`).
- Entra como `postgres` por la Management API (corre DDL, no pide contraseña).
- Si desde Bash truena con `"C:\Program" no se reconoce`, correrlo en PowerShell
  (con la versión fija `supabase@2.121.0` desde Bash sí funcionó el 2026-10-18).
- No contestar "no tengo acceso a Supabase" sin haber probado la CLI.
- Sigue valiendo: nada de migraciones sin que Juan diga «súbelo».

## Legal y portal de Stripe (2026-11-02)

- **`/privacidad` y `/terminos`** (`privacidad.html`, `terminos.html`, rutas en `netlify.toml`), enlazados en el pie
  de la portada. Responsable «SMRT-APP (Juan Jasso)», contacto `soporte@smrt-app.org`. Si cambia lo que se guarda
  (LiveKit, archivos, grabación), los planes o la regla de minutos, se cambia el texto Y la fecha.
- **Portal propio de Stripe** `bpc_1UXMzF65kQ3Uqrs0S1FTkX3J` («ConnectaLive»): cambiar entre los 3 precios con
  prorrateo, cancelar al final del periodo, razón de cancelación, términos y privacidad. `cl-portal-cliente` lo usa
  por el secreto **`CL_PORTAL_CONFIG`**; sin el secreto cae al portal por defecto de la cuenta, que es el genérico
  de SMRT-APP y **no deja cambiar de plan** (y el botón del panel dice «cambiar de plan»).
- **Plan o precio nuevo** → agregarlo también a `features.subscription_update.products` de ese portal, o el
  cliente no lo ve al cambiar de plan.
- La cuenta de Stripe es una para todas las apps: nunca escoger un portal con `configurations.list()`.

## Revisión del video (2026-12-25) — SUBIDO

- **Pantalla compartida en su propio cuadro** (`<id>:pantalla` en `cajas`). Iba en el mismo que la cámara, debajo y
  cortada: con la cámara prendida nadie la veía. Pasa al frente al empezar (`pantallaAlFrente`); gana lo último que
  se abrió entre pantalla, pizarra y PDF.
- **Fin de pantalla**: LiveKit tarda de 6 a 30 s en avisarlo. Se manda `finPantalla` por el canal de datos
  (`topic: "cl-control"`). Por ahí van también «Silenciar» y «Quitar su pantalla» (sólo se obedece al dirigente).
- **Relectura** (`resincronizar`): al conectarse el canal, al volver a la pestaña o a la red y cada 15 s (dirigente)
  o 45 s (los demás). Antes se perdía lo que pasaba entre la carga y la suscripción.
- **Gente** compara contra LiveKit: quien cerró la pestaña sale «sin conexión» y no cuenta.
- Si la red falla al entrar, `reconectar()` insiste solo. El enlace de alumnos (`?a=`) entra directo: `abrir()` va al
  final de `unirse.js`, ya con los botones conectados. El correo de confirmación regresa a la clase (`?volver=`).
- **Probar con la PC saturada engaña**: con la CPU al 100 % se congelan los WebSockets de Chrome y parece falla de la
  app. Un Chrome por persona y con prioridad alta.
- **Costo por revisar**: la regla ×2 sólo cuenta minutos. LiveKit cobra además la descarga (Ship: 250 GB y luego
  $0.12/GB). El plan Build es tope duro: 5 000 min, 50 GB y 100 personas a la vez entre TODOS los clientes.

### Chat y sacar a alguien (2026-12-25) — SUBIDO

- **Orden para subir: PRIMERO `20261225_chat_y_sacar.sql`, luego el push.** El código nuevo lee `expulsado_en`,
  `chat_abierto` y la tabla `mensajes`; sin la migración la clase no abre. La migración sola no rompe lo publicado.
- **Chat**: `mensajes`, sólo se escribe con `chat_enviar` / `chat_borrar`. Escriben todos, también oyentes; el dirigente
  puede dejarlo en «Sólo yo puedo escribir» (`salas.chat_abierto`). Quitar un mensaje lo vacía (`borrado`), no borra el
  renglón: Realtime no filtra los DELETE por sala. Al terminar la clase se borra.
- **Sacar**: `sacar_de_sala(participante, p_volver)` marca `expulsado_en`. `es_participante_de`, `mi_participante_en` y
  `mi_rol_en` ya no lo cuentan, así que pierde todo de golpe; `unirse_a_sala` y `token.js` lo rechazan y `permiso.js` lo
  desconecta de LiveKit. El token de LiveKit dura 10 min (sólo cuenta para entrar). «Dejar volver» lo deshace.
- **Falta probar ya subido**: chat por Realtime y que LiveKit desconecte de verdad al expulsado.

## Video de la portada (subido el 2026-12-27)

«De la mano al pizarrón» (13.6 s), entre el código y las herramientas de `index.html`; lógica en `js/portada.js`, estilo `.video-portada`
en `css/portada.css`, archivos `assets/portada/de-la-mano-al-pizarron.mp4|webp`. Se arma en `repos/connectalive-reel` (leer su
`GUION.md`). Arranca solo y en silencio a la vista; `preload="none"`, así no pesa al abrir. Lleva el crédito de la música.
