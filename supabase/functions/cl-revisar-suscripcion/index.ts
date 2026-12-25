/* ============================================================
   cl-revisar-suscripcion · pregúntale a Stripe qué pasó (ConnectaLive)
   ------------------------------------------------------------
   El navegador vuelve del Checkout: aquí se le pregunta a Stripe por el
   customer del usuario, se saca la última sub y se guarda en la base con
   `connectalive.plan_amarrar_stripe` (que sólo acepta service_role — un
   navegador no puede subirse el plan solo).

   No hay webhook: el frente dispara esta revisión al volver del Checkout
   con `?stripe=ok`. Menos partes móviles.

   El plan se reconoce por el price; si es otro price del mismo PRODUCTO
   (cambió la tarifa), por el producto. Secrets:
     CONNECT_PRICE_BASE        → slug 'clase'   (Básico)
     CONNECT_PRICE_PREMIUM     → slug 'grupo'   (Premium)
     CONNECT_PRICE_PROFECIONAL → slug 'escuela' (Institucional)
============================================================ */
import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const responde = (c: unknown, s = 200) =>
  new Response(JSON.stringify(c), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

function planDePrice(price?: string): string | null {
  if (!price) return null;
  if (price === Deno.env.get("CONNECT_PRICE_BASE"))     return "clase";
  if (price === Deno.env.get("CONNECT_PRICE_PREMIUM"))    return "grupo";
  if (price === Deno.env.get("CONNECT_PRICE_PROFECIONAL")) return "escuela";
  return null;
}

// Otra tarifa del mismo plan: se compara el producto. Si varios planes
// compartieran producto, decide lo que anotó cl-crear-checkout.
async function planDeProducto(producto: string | undefined, anotado: string | undefined, STRIPE: string) {
  if (!producto) return null;
  const ids = ["CONNECT_PRICE_BASE", "CONNECT_PRICE_PREMIUM", "CONNECT_PRICE_PROFECIONAL"].map((n) => Deno.env.get(n));
  const planes: string[] = [];
  for (const id of ids) {
    const r = await fetch(`https://api.stripe.com/v1/prices/${id}`, { headers: { Authorization: `Bearer ${STRIPE}` } });
    if (r.ok && (await r.json())?.product === producto) planes.push(planDePrice(id)!);
  }
  if (planes.length === 1) return planes[0];
  return anotado && planes.includes(anotado) ? anotado : null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  const STRIPE = Deno.env.get("STRIPE_SECRET_KEY");
  if (!STRIPE) return responde({ error: "Stripe no está configurado" }, 500);

  try {
    const supaUsuario = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      {
        db: { schema: "connectalive" },
        global: { headers: { Authorization: req.headers.get("Authorization")! } },
      },
    );
    const { data: yo, error: errYo } = await supaUsuario.auth.getUser();
    if (errYo || !yo?.user) return responde({ error: "Sesión inválida" }, 401);

    const { data: estatus } = await supaUsuario.rpc("plan_estatus");
    const estatus0 = Array.isArray(estatus) ? estatus[0] : estatus;
    let customer = estatus0?.stripe_customer_id as string | undefined;

    if (!customer) {
      const r = await fetch(
        `https://api.stripe.com/v1/customers?email=${encodeURIComponent(yo.user.email ?? "")}&limit=1`,
        { headers: { Authorization: `Bearer ${STRIPE}` } },
      );
      const rj = await r.json();
      customer = rj?.data?.[0]?.id;
    }
    if (!customer) return responde({ ok: true, cambio: false, mensaje: "Sin customer" });

    // Se buscan varias y se queda la que de verdad da acceso. Antes se
    // tomaba la última sin mirar su estado: un pago rechazado
    // (`incomplete`) también daba plan.
    const rs = await fetch(
      `https://api.stripe.com/v1/subscriptions?customer=${customer}&status=all&limit=10`,
      { headers: { Authorization: `Bearer ${STRIPE}` } },
    );
    const sj = await rs.json();
    type Sub = { status: string; current_period_end?: number };
    const PAGADAS = ["active", "trialing", "past_due", "canceled"];
    const candidatas = ((sj?.data ?? []) as Sub[])
      .filter((s) => PAGADAS.includes(s.status))
      // Primero las no canceladas; entre iguales, la que vence más tarde.
      .sort((a, b) =>
        (Number(b.status !== "canceled") - Number(a.status !== "canceled")) ||
        ((b.current_period_end ?? 0) - (a.current_period_end ?? 0)));
    // deno-lint-ignore no-explicit-any
    const sub = candidatas[0] as any;
    if (!sub) return responde({ ok: true, cambio: false, mensaje: "Sin suscripción pagada" });

    const price = sub?.items?.data?.[0]?.price;
    const plan  = planDePrice(price?.id) ?? await planDeProducto(price?.product, sub?.metadata?.plan, STRIPE);
    if (!plan) return responde({ ok: true, cambio: false, mensaje: "Price desconocido" });

    // El fin del periodo pagado es la fecha hasta la que vale el plan.
    // Una cancelada vale hasta el fin del periodo que ya pagó. Las versiones
    // nuevas del API de Stripe mueven current_period_end al item.
    const fin = sub.current_period_end ?? sub.items?.data?.[0]?.current_period_end;
    if (!fin) return responde({ ok: true, cambio: false, mensaje: "Suscripción sin periodo" });
    const vence_en = new Date(fin * 1000).toISOString();

    const admin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      { db: { schema: "connectalive" } },
    );
    const { error: errAma } = await admin.rpc("plan_amarrar_stripe", {
      p_user_id:  yo.user.id,
      p_customer: customer,
      p_sub:      sub.id,
      p_plan:     plan,
      p_vence_en: vence_en,
    });
    if (errAma) return responde({ error: errAma.message }, 500);

    return responde({ ok: true, cambio: true, plan, vence_en });
  } catch (e) {
    return responde({ error: String((e as Error)?.message ?? e) }, 500);
  }
});
